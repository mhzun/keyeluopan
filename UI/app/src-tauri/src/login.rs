// 课业罗盘 · 扫码登录（学习通 passport2 / 雨课堂 app-web）
// 二维码以 data URL 返回给前端 <img>；Cookie 由持久 jar 落盘，重启不丢。
use crate::cookie_jar::StoredCookie;
use crate::http;
use crate::util::now_ms;
use crate::{Ctx, Platform};
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::Mutex;

const YT_USERINFO_URL: &str = "https://www.yuketang.cn/v2/api/web/userinfo";
const YT_WEB_LOGIN_URL: &str = "https://www.yuketang.cn/pc/web_login";
/// 与官方网页 `/pc/web_login` 同口径：JSON 字符串 body，但 Content-Type 是 form-urlencoded。
const YT_WEB_LOGIN_CONTENT_TYPE: &str = "application/x-www-form-urlencoded; charset=UTF-8";
/// 同一份失效凭据 10 分钟内不重复尝试 /pc/web_login，避免并发/高频同步反复打 401。
const RENEW_FAIL_BACKOFF_MS: i64 = 10 * 60_000;
/// `/pc/web_login` 成功后服务端下发的长期 sessionid 应约 14 天（1209600s）。
const YT_LONG_SESSION_TTL_SECS: i64 = 1_209_600;
/// 会话仍然有效时，最多每 6 小时用保存的 UserID/Auth 主动轮换一次长期 session；
/// 趁 Auth 尚可用时换新，避免等服务端把旧会话判失效后才续期（那时 Auth 往往已过期）。
const YT_PROACTIVE_REFRESH_INTERVAL_MS: i64 = 6 * 60 * 60 * 1000;

/// 最近一次续期失败记录：(凭据指纹, 失败时间)。指纹只存内存，绝不写日志。
static RENEW_FAILED: Mutex<Option<(u64, i64)>> = Mutex::new(None);

#[derive(Clone, Debug)]
pub struct LoginSession {
    pub platform: String,
    pub state: String, // starting | waiting | scanned | confirmed | expired | error
    pub qr_image: String,
    pub message: String,
    pub nickname: String,
    pub uuid: String,
    pub enc: String,
    pub token: String,
    pub scan_url: String,
    pub created_at: i64,
    pub expires_at: i64,
}

impl LoginSession {
    fn new(platform: &str) -> Self {
        LoginSession {
            platform: platform.to_string(),
            state: "starting".to_string(),
            qr_image: String::new(),
            message: "正在获取登录二维码…".to_string(),
            nickname: String::new(),
            uuid: String::new(),
            enc: String::new(),
            token: String::new(),
            scan_url: String::new(),
            created_at: now_ms(),
            expires_at: now_ms() + 240_000,
        }
    }
    fn public_json(&self) -> Value {
        json!({
            "state": self.state,
            "qrImage": self.qr_image,
            "message": self.message,
            "nickname": self.nickname,
        })
    }
}

fn yt_headers() -> Vec<(String, String)> {
    // 登录相关接口（app-web-pre-info / app-web-login / userinfo）实测只需要 xtbz 标识，
    // 不需要学校 id；学校 id 只在同步阶段的逐课程接口使用，且从课程响应动态获取。
    vec![("xtbz".to_string(), "ykt".to_string())]
}

// ------------------------------------------------------------------
// 雨课堂会话续期凭据（扫码确认时下发 UserID/Auth，可免扫码换新 sessionid）
// ------------------------------------------------------------------

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct YuketangRenew {
    #[serde(rename = "userId")]
    user_id: String,
    auth: String,
}

fn yt_log(ctx: &Ctx, msg: &str) {
    crate::util::append_debug_log(&ctx.data_dir, "yt-auth", msg);
}

fn valid_yt_user_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_digit())
}

fn valid_yt_auth(s: &str) -> bool {
    !s.is_empty() && s.len() <= 16384 && !s.bytes().any(|b| b == b'\r' || b == b'\n')
}

fn yt_renew_path(ctx: &Ctx) -> PathBuf {
    ctx.data_dir.join("yuketang_renew.json")
}

fn parse_yt_renew(raw: &str) -> Option<YuketangRenew> {
    let creds: YuketangRenew = serde_json::from_str(raw).ok()?;
    if valid_yt_user_id(&creds.user_id) && valid_yt_auth(&creds.auth) {
        Some(creds)
    } else {
        None
    }
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(format!(
            "DPAPI 加密失败（{}）",
            std::io::Error::last_os_error()
        ));
    }
    let bytes = unsafe {
        if output.pbData.is_null() || output.cbData == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        }
    };
    unsafe {
        let _ = LocalFree(output.pbData as _);
    }
    if bytes.is_empty() {
        return Err("DPAPI 加密返回空数据".to_string());
    }
    Ok(bytes)
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(format!(
            "DPAPI 解密失败（{}）",
            std::io::Error::last_os_error()
        ));
    }
    let bytes = unsafe {
        if output.pbData.is_null() || output.cbData == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        }
    };
    unsafe {
        let _ = LocalFree(output.pbData as _);
    }
    Ok(bytes)
}

/// 续期凭据落盘编码：Windows 用 DPAPI（当前用户）加密后存 `{"v":2,"dpapi":"<base64>"}`；
/// 非 Windows 保持旧明文格式。
fn encode_renew_store(creds: &YuketangRenew) -> Result<String, String> {
    let plain = serde_json::to_vec(creds).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let encrypted = dpapi_protect(&plain)?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(encrypted);
        serde_json::to_string(&json!({ "v": 2, "dpapi": b64 })).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        String::from_utf8(plain).map_err(|e| e.to_string())
    }
}

/// 读取续期凭据：兼容旧版明文 `{userId, auth}`，新版 DPAPI 密文信封。
fn decode_renew_store(raw: &str) -> Option<YuketangRenew> {
    if let Some(creds) = parse_yt_renew(raw) {
        return Some(creds);
    }
    #[cfg(windows)]
    {
        let env: Value = serde_json::from_str(raw).ok()?;
        if env.get("v").and_then(|x| x.as_u64()) != Some(2) {
            return None;
        }
        let b64 = env.get("dpapi")?.as_str()?;
        let encrypted = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
        let plain = dpapi_unprotect(&encrypted).ok()?;
        let text = String::from_utf8(plain).ok()?;
        parse_yt_renew(&text)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn load_yt_renew_file(path: &std::path::Path) -> Option<YuketangRenew> {
    decode_renew_store(&fs::read_to_string(path).ok()?)
}

fn save_yt_renew_file(path: &std::path::Path, creds: &YuketangRenew) -> Result<(), String> {
    let text = encode_renew_store(creds)?;
    // 原子写：避免崩溃时把凭据文件写坏
    crate::util::atomic_write(path, text.as_bytes())
}

fn load_yt_renew(ctx: &Ctx) -> Option<YuketangRenew> {
    load_yt_renew_file(&yt_renew_path(ctx))
}

fn save_yt_renew(ctx: &Ctx, creds: &YuketangRenew) -> Result<(), String> {
    save_yt_renew_file(&yt_renew_path(ctx), creds)
}

/// 非敏感会话刷新元数据：只记录上次主动刷新尝试的时间（毫秒），用于跨重启限频。
fn yt_session_meta_path(ctx: &Ctx) -> PathBuf {
    ctx.data_dir.join("yuketang_session_meta.json")
}

fn load_yt_last_refresh_attempt(path: &std::path::Path) -> i64 {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("lastAttemptAt").and_then(|x| x.as_i64()))
        .unwrap_or(0)
}

fn save_yt_last_refresh_attempt(path: &std::path::Path, at: i64) {
    let text = json!({ "lastAttemptAt": at }).to_string();
    let _ = crate::util::atomic_write(path, text.as_bytes());
}

fn proactive_refresh_due(last_attempt: i64, now: i64) -> bool {
    last_attempt <= 0
        || now < last_attempt
        || now - last_attempt >= YT_PROACTIVE_REFRESH_INTERVAL_MS
}

/// 构造 /pc/web_login 的 JSON 请求体：ID 可解析为 i64 时保持数字类型（与官方登录页一致）。
fn yt_web_login_body(creds: &YuketangRenew) -> Value {
    match creds.user_id.parse::<i64>() {
        Ok(n) => json!({ "UserID": n, "Auth": creds.auth }),
        Err(_) => json!({ "UserID": creds.user_id, "Auth": creds.auth }),
    }
}

type SessionSnap = (String, Option<i64>);

/// 官方网页登录协议头：X-Client=web（不是 App 的 h5）、Xt-Agent=h5、xtbz=ykt，
/// jQuery $.ajax 默认带 X-Requested-With；body 为 JSON 字符串但 Content-Type 用 form-urlencoded。
fn yt_web_login_headers() -> Vec<(String, String)> {
    vec![
        (
            "Content-Type".to_string(),
            YT_WEB_LOGIN_CONTENT_TYPE.to_string(),
        ),
        ("Accept".to_string(), "*/*".to_string()),
        ("xtbz".to_string(), "ykt".to_string()),
        ("X-Client".to_string(), "web".to_string()),
        ("Xt-Agent".to_string(), "h5".to_string()),
        ("Origin".to_string(), "https://www.yuketang.cn".to_string()),
        ("Referer".to_string(), "https://www.yuketang.cn/web".to_string()),
        ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
    ]
}

/// 本次响应是否新下发/轮换了 sessionid（对比请求前后快照，仅看元数据，不记录 value）。
/// 兼容服务端换值，以及同一值但过期时间被显著延长（如 12h → 14d）的情况。
fn session_newly_issued(before: Option<&SessionSnap>, after: Option<&SessionSnap>) -> bool {
    match after {
        None => false,
        Some((after_value, after_exp)) => match before {
            None => true,
            Some((before_value, before_exp)) => {
                if before_value != after_value {
                    return true;
                }
                match (before_exp, after_exp) {
                    (Some(b), Some(a)) => *a - *b >= 60_000,
                    (None, Some(_)) => true,
                    _ => false,
                }
            }
        },
    }
}

fn session_ttl_secs(snap: Option<&SessionSnap>, now: i64) -> Option<i64> {
    snap.and_then(|(_, expires)| expires.map(|e| ((e - now) / 1000).max(0)))
}

fn creds_fingerprint(creds: &YuketangRenew) -> u64 {
    let mut h = DefaultHasher::new();
    creds.user_id.hash(&mut h);
    0xffu8.hash(&mut h);
    creds.auth.hash(&mut h);
    h.finish()
}

fn renew_backoff_active(last: Option<(u64, i64)>, fp: u64, now: i64) -> bool {
    matches!(last, Some((f, t)) if f == fp && now >= t && now - t < RENEW_FAIL_BACKOFF_MS)
}

fn last_renew_failure() -> Option<(u64, i64)> {
    RENEW_FAILED.lock().ok().and_then(|g| *g)
}

fn record_renew_failure(fp: u64, now: i64) {
    if let Ok(mut g) = RENEW_FAILED.lock() {
        *g = Some((fp, now));
    }
}

fn clear_renew_failure() {
    if let Ok(mut g) = RENEW_FAILED.lock() {
        *g = None;
    }
}

struct WebLoginOutcome {
    /// 本次响应是否真正下发/轮换了 sessionid（而非沿用旧的 12h 会话）
    new_session: bool,
    ttl_secs: Option<i64>,
    summary: String,
}

fn yt_session_cookie_snapshot(ctx: &Ctx) -> Vec<StoredCookie> {
    http::jar_of(ctx, Platform::Yuketang)
        .lock()
        .ok()
        .map(|j| j.snapshot_named("sessionid"))
        .unwrap_or_default()
}

fn yt_restore_session_cookie(ctx: &Ctx, saved: &[StoredCookie]) -> bool {
    http::jar_of(ctx, Platform::Yuketang)
        .lock()
        .ok()
        .map(|mut j| j.restore_named("sessionid", saved))
        .unwrap_or(false)
}

/// 单次 POST /pc/web_login（官方口径，不重试）；成功后以响应是否新下发 sessionid 判定，
/// 不再用「jar 里是否已有 sessionid」以免旧的 12h 会话导致误判成功。
/// 失败响应（HTML 登录页）会带 `Set-Cookie: sessionid=; Max-Age=0`，因此未换到新会话时
/// 必须恢复请求前的 sessionid，绝不能因为一次续期失败把可能仍有效的会话删掉。
async fn post_yt_web_login(ctx: &Ctx, body: Vec<u8>) -> WebLoginOutcome {
    let saved_sid = yt_session_cookie_snapshot(ctx);
    let before: Option<SessionSnap> = http::jar_of(ctx, Platform::Yuketang)
        .lock()
        .ok()
        .and_then(|j| j.live_cookie_snapshot(YT_USERINFO_URL, "sessionid"));
    let headers = yt_web_login_headers();
    match http::request(
        ctx,
        Platform::Yuketang,
        "POST",
        YT_WEB_LOGIN_URL,
        &headers,
        Some(body),
    )
    .await
    {
        Ok(resp) => {
            let now = now_ms();
            let after: Option<SessionSnap> = http::jar_of(ctx, Platform::Yuketang)
                .lock()
                .ok()
                .and_then(|j| j.live_cookie_snapshot(YT_USERINFO_URL, "sessionid"));
            let new_session = session_newly_issued(before.as_ref(), after.as_ref());
            let restored = if new_session {
                false
            } else {
                yt_restore_session_cookie(ctx, &saved_sid)
            };
            let ttl_secs = session_ttl_secs(after.as_ref(), now);
            let has_sid = after.is_some();
            let ct = resp
                .content_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            let body_ok = serde_json::from_slice::<Value>(&resp.body)
                .ok()
                .and_then(|v| {
                    v.get("success")
                        .and_then(|x| x.as_bool())
                        .or_else(|| {
                            v.get("code")
                                .and_then(|x| x.as_i64())
                                .map(|c| c == 0 || c == 200)
                        })
                });
            let summary = format!(
                "POST /pc/web_login => http {} ct={} body_ok={} new_session={} sessionid={} ttl={}{}",
                resp.status,
                if ct.is_empty() { "-" } else { &ct },
                match body_ok {
                    Some(true) => "true",
                    Some(false) => "false",
                    None => "-",
                },
                if new_session { "yes" } else { "no" },
                if has_sid { "yes" } else { "no" },
                ttl_secs
                    .map(|s| format!("{}s", s))
                    .unwrap_or_else(|| "-".to_string()),
                if restored {
                    " restored_previous_sessionid=yes"
                } else {
                    ""
                },
            );
            WebLoginOutcome {
                new_session,
                ttl_secs,
                summary,
            }
        }
        Err(e) => {
            let _ = yt_restore_session_cookie(ctx, &saved_sid);
            let now = now_ms();
            let after: Option<SessionSnap> = http::jar_of(ctx, Platform::Yuketang)
                .lock()
                .ok()
                .and_then(|j| j.live_cookie_snapshot(YT_USERINFO_URL, "sessionid"));
            WebLoginOutcome {
                new_session: false,
                ttl_secs: session_ttl_secs(after.as_ref(), now),
                summary: format!("POST /pc/web_login failed: {}", e),
            }
        }
    }
}

fn extract_yt_renew(v: &Value) -> Option<YuketangRenew> {
    let data = match v.get("data").and_then(|d| d.as_object()) {
        Some(d) => d,
        None => v.as_object()?,
    };
    let uid = data
        .get("UserID")
        .or_else(|| data.get("user_id"))
        .or_else(|| data.get("UserId"))
        .or_else(|| data.get("userid"))?;
    let user_id = match uid {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    if !valid_yt_user_id(&user_id) {
        return None;
    }
    let auth = data
        .get("Auth")
        .or_else(|| data.get("auth"))?
        .as_str()?
        .trim()
        .to_string();
    if !valid_yt_auth(&auth) {
        return None;
    }
    Some(YuketangRenew { user_id, auth })
}

/// 用保存的 UserID/Auth 调 POST /pc/web_login 换新的 sessionid 并验证可用。
/// 只发一次官方口径请求（不再用 application/json 重试）；以本次响应是否新下发/轮换
/// sessionid 判定成功，避免旧的 12h 会话造成误判。同一份凭据失败后 10 分钟内退避。
async fn renew_yuketang_session_ex(ctx: &Ctx, force: bool) -> bool {
    let creds = match load_yt_renew(ctx) {
        Some(c) => c,
        None => {
            yt_log(ctx, "renew skipped: no saved UserID/Auth");
            return false;
        }
    };
    let fp = creds_fingerprint(&creds);
    let now = now_ms();
    if !force && renew_backoff_active(last_renew_failure(), fp, now) {
        yt_log(ctx, "renew skipped: same credential failed within 10min backoff");
        return false;
    }
    let body_val = yt_web_login_body(&creds);
    let body_bytes = match serde_json::to_vec(&body_val) {
        Ok(b) => b,
        Err(_) => return false,
    };
    let outcome = post_yt_web_login(ctx, body_bytes).await;
    yt_log(ctx, &outcome.summary);
    if outcome.new_session {
        let probe = yuketang_session_probe(ctx).await;
        if probe != YtSessionProbe::Invalid {
            // Valid：确认成功；Unavailable：新 sessionid 已下发，但验证请求遇到网络/5xx，
            // 不应把刚拿到的新会话判失败（下次检查会确认）。
            clear_renew_failure();
            let ttl = outcome.ttl_secs.unwrap_or(-1);
            let long_lived = outcome
                .ttl_secs
                .map(|s| s >= YT_LONG_SESSION_TTL_SECS / 2)
                .unwrap_or(false);
            yt_log(
                ctx,
                &format!(
                    "renew verified: /pc/web_login issued new sessionid (ttl={}s long_lived={} verify={})",
                    ttl,
                    if long_lived { "yes" } else { "no" },
                    if probe == YtSessionProbe::Valid {
                        "ok"
                    } else {
                        "inconclusive"
                    }
                ),
            );
            save_yt_last_refresh_attempt(&yt_session_meta_path(ctx), now_ms());
            return true;
        }
        record_renew_failure(fp, now_ms());
        yt_log(
            ctx,
            "renew failed: new sessionid issued but userinfo verification failed",
        );
        return false;
    }
    record_renew_failure(fp, now_ms());
    false
}

async fn renew_yuketang_session(ctx: &Ctx) -> bool {
    renew_yuketang_session_ex(ctx, false).await
}

/// 扫码确认成功后：保存续期凭据，并**立即**用 UserID/Auth 调 /pc/web_login 换取官方网页端
/// 长期 sessionid（约 14 天滑动续期）。扫码响应自带的 sessionid 只有约 12h，不能当作长期会话。
/// 若长期会话建立失败，只要 12h sessionid 仍有效则本次登录可用（并记录明确日志）。
async fn establish_yt_session_after_login(ctx: &Ctx, response: &Value) -> bool {
    let mut have_creds = false;
    match extract_yt_renew(response) {
        Some(creds) => match save_yt_renew(ctx, &creds) {
            Ok(()) => {
                have_creds = true;
                yt_log(ctx, "saved renew credential (UserID/Auth)");
            }
            Err(e) => yt_log(ctx, &format!("save renew credential failed: {}", e)),
        },
        None => yt_log(
            ctx,
            "app-web-login ok but response has no usable UserID/Auth; auto-renew unavailable",
        ),
    }
    let _guard = ctx.yt_auth_lock.lock().await;
    if have_creds {
        yt_log(
            ctx,
            "exchanging UserID/Auth via /pc/web_login for long-lived session",
        );
        if renew_yuketang_session_ex(ctx, true).await {
            yt_log(ctx, "long-lived session ready after /pc/web_login");
            return true;
        }
    } else {
        yt_log(ctx, "skip /pc/web_login exchange: no saved UserID/Auth");
    }
    if yuketang_logged_in(ctx).await {
        yt_log(
            ctx,
            "long-lived session setup failed; falling back to short-lived sessionid from app-web-login",
        );
        return true;
    }
    yt_log(ctx, "session still not ready after login");
    false
}

/// 会话仍有效且距上次刷新尝试超过间隔时，用保存的 UserID/Auth 调 `/pc/web_login`
/// 主动轮换新的长期 sessionid；失败时 `post_yt_web_login` 会恢复旧 sessionid，不影响当前登录。
async fn maybe_proactive_yt_refresh(ctx: &Ctx) {
    if load_yt_renew(ctx).is_none() {
        return;
    }
    let path = yt_session_meta_path(ctx);
    let now = now_ms();
    if !proactive_refresh_due(load_yt_last_refresh_attempt(&path), now) {
        return;
    }
    // 先记录尝试时间：即使失败也 6 小时后再试，避免每次保活都重复请求 /pc/web_login。
    save_yt_last_refresh_attempt(&path, now);
    yt_log(ctx, "proactive refresh: rotating long-lived session via /pc/web_login");
    if renew_yuketang_session_ex(ctx, true).await {
        yt_log(ctx, "proactive refresh ok: long-lived session refreshed");
    } else {
        yt_log(ctx, "proactive refresh failed; keeping current session");
    }
}

/// 雨课堂登录态预检（同步前 / 保活心跳 / 点登录时调用）：
/// - `Valid`：sessionid 探测有效；顺带在到期间隔时主动用 Auth 轮换长期会话。
/// - `Unavailable`：本地有 sessionid 但网络/服务端异常导致暂时无法确认，保留登录态与 Cookie。
/// - `Invalid`：确认失效或缺失，尝试用保存的 UserID/Auth 免扫码换新 sessionid 再校验。
/// 只有明确 401/403（或明确未登录错误码）才认定登录失效并触发续期。
pub async fn yuketang_auth_state(ctx: &Ctx) -> YtSessionProbe {
    let _guard = ctx.yt_auth_lock.lock().await;
    let has_sid = http::jar_of(ctx, Platform::Yuketang)
        .lock()
        .map(|j| j.has_live_cookie(YT_USERINFO_URL, "sessionid"))
        .unwrap_or(false);
    if has_sid {
        match yuketang_session_probe(ctx).await {
            YtSessionProbe::Valid => {
                maybe_proactive_yt_refresh(ctx).await;
                return YtSessionProbe::Valid;
            }
            YtSessionProbe::Unavailable => {
                yt_log(
                    ctx,
                    "session check unavailable (network/server/parse); keeping existing session",
                );
                return YtSessionProbe::Unavailable;
            }
            YtSessionProbe::Invalid => {}
        }
    }
    if load_yt_renew(ctx).is_none() {
        if has_sid {
            yt_log(ctx, "session check failed and no saved UserID/Auth (scan required)");
        }
        return YtSessionProbe::Invalid;
    }
    yt_log(
        ctx,
        if has_sid {
            "session check failed; trying renew with saved UserID/Auth"
        } else {
            "sessionid missing/expired; trying renew with saved UserID/Auth"
        },
    );
    let ok = renew_yuketang_session(ctx).await;
    if ok {
        yt_log(ctx, "session renewed successfully (no QR scan needed)");
        YtSessionProbe::Valid
    } else {
        yt_log(ctx, "renew failed (no sessionid or verification failed)");
        YtSessionProbe::Invalid
    }
}

pub async fn yuketang_ensure_logged_in(ctx: &Ctx) -> bool {
    yuketang_auth_state(ctx).await == YtSessionProbe::Valid
}

/// 会话保活心跳：探测登录态并触发定时主动轮换；失效则自动用 Auth 续期。
pub async fn yuketang_keepalive(ctx: &Ctx) {
    let _ = yuketang_auth_state(ctx).await;
}

fn get_session(ctx: &Ctx, platform: &str) -> Option<LoginSession> {
    ctx.logins.lock().ok()?.get(platform).cloned()
}

fn put_session(ctx: &Ctx, s: LoginSession) {
    if let Ok(mut map) = ctx.logins.lock() {
        map.insert(s.platform.clone(), s);
    }
}

fn render_qr_data_url(content: &str) -> Result<String, String> {
    use qrcode::QrCode;
    let code = QrCode::new(content.as_bytes()).map_err(|e| e.to_string())?;
    let svg: String = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .quiet_zone(true)
        .build();
    let b64 = base64::engine::general_purpose::STANDARD.encode(svg.as_bytes());
    Ok(format!("data:image/svg+xml;base64,{}", b64))
}

fn img_data_url(content_type: &str, bytes: &[u8]) -> String {
    let ct = if content_type.contains("image") {
        content_type.split(';').next().unwrap_or("image/png").trim().to_string()
    } else {
        "image/png".to_string()
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{};base64,{}", ct, b64)
}

fn extract_input_value(html: &str, id: &str) -> Option<String> {
    // 兼容属性顺序：id 在 value 前，或 value 在 id 前
    let pat1 = format!(r#"(?is)<input[^>]*\bid=["']{}["'][^>]*\bvalue=["']([^"']*)["']"#, regex::escape(id));
    let pat2 = format!(r#"(?is)<input[^>]*\bvalue=["']([^"']*)["'][^>]*\bid=["']{}["']"#, regex::escape(id));
    for pat in [pat1, pat2] {
        if let Ok(re) = regex::Regex::new(&pat) {
            if let Some(c) = re.captures(html) {
                if let Some(m) = c.get(1) {
                    return Some(m.as_str().to_string());
                }
            }
        }
    }
    None
}

// ------------------------------------------------------------------
// 对外命令实现
// ------------------------------------------------------------------

pub async fn start(ctx: &Ctx, platform: &str) -> Value {
    let p = match Platform::from_key(platform) {
        Some(p) => p,
        None => return json!({ "ok": false, "message": "未知平台" }),
    };
    let mut sess = LoginSession::new(platform);
    put_session(ctx, sess.clone());
    let result = match p {
        Platform::Yuketang => start_yuketang(ctx, &mut sess).await,
        Platform::Chaoxing => start_chaoxing(ctx, &mut sess).await,
    };
    put_session(ctx, sess.clone());
    match result {
        Ok(()) => json!({ "ok": true, "session": sess.public_json(), "confirmed": sess.state == "confirmed" }),
        Err(msg) => {
            sess.state = "error".to_string();
            sess.message = msg.clone();
            put_session(ctx, sess.clone());
            json!({ "ok": false, "message": msg, "session": sess.public_json() })
        }
    }
}

async fn start_yuketang(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    // 1) 先探测登录态；若 sessionid 过期但已保存续期凭据，会先尝试免扫码续期
    if yuketang_ensure_logged_in(ctx).await {
        sess.state = "confirmed".to_string();
        sess.message = "检测到雨课堂登录态有效，无需扫码".to_string();
        sess.nickname = yuketang_nickname(ctx).await.unwrap_or_default();
        return Ok(());
    }
    // 2) 取 app-web-pre-info 二维码内容
    let j = http::get_json(
        ctx,
        Platform::Yuketang,
        "https://www.yuketang.cn/api/v3/user/login/app-web-pre-info",
        &yt_headers(),
    )
    .await?;
    let data = j.get("data").cloned().unwrap_or(j.clone());
    let qr_content = data
        .get("qrContent")
        .or_else(|| data.get("qr_content"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let token = data
        .get("token")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if qr_content.is_empty() {
        return Err("未能获取雨课堂二维码内容（可能接口有变），请稍后重试".to_string());
    }
    sess.qr_image = render_qr_data_url(&qr_content)?;
    sess.token = token;
    sess.scan_url = qr_content;
    sess.state = "waiting".to_string();
    sess.message = "请使用微信或雨课堂 App 扫码登录".to_string();
    sess.expires_at = now_ms() + 240_000;
    Ok(())
}

async fn start_chaoxing(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    if chaoxing_logged_in(ctx).await {
        sess.state = "confirmed".to_string();
        sess.message = "检测到学习通登录态有效，无需扫码".to_string();
        return Ok(());
    }
    // 不带 fid 即学习通通用登录页（页面自身按 fid=-1 出码），适用于任何学校
    let login_url = "https://passport2.chaoxing.com/login?refer=https%3A%2F%2Fwww.chaoxing.com%2F";
    let resp = http::get_text(ctx, Platform::Chaoxing, login_url, &[]).await?;
    let html = resp.text();
    let uuid = extract_input_value(&html, "uuid")
        .ok_or_else(|| "未能从学习通登录页取得 uuid（可能已登录或页面结构变化）".to_string())?;
    let enc = extract_input_value(&html, "enc").unwrap_or_default();
    let img = chaoxing_qr_image(ctx, &uuid).await?;
    sess.uuid = uuid;
    sess.enc = enc;
    sess.qr_image = img;
    sess.state = "waiting".to_string();
    sess.message = "请使用学习通 App 扫码登录".to_string();
    sess.expires_at = now_ms() + 240_000;
    Ok(())
}

async fn chaoxing_qr_image(ctx: &Ctx, uuid: &str) -> Result<String, String> {
    // fid=-1 是学习通通用登录页自身使用的参数（实测返回二维码图片；完全省略 fid 会返回错误页）
    let url = format!(
        "https://passport2.chaoxing.com/createqr?uuid={}&fid=-1",
        urlencode(uuid)
    );
    let resp = http::request(ctx, Platform::Chaoxing, "GET", &url, &[], None).await?;
    if resp.body.is_empty() {
        return Err("学习通二维码图片为空".to_string());
    }
    if !resp.content_type.contains("image") && resp.body.len() < 200 {
        return Err(format!("学习通二维码获取失败：{}", resp.text().chars().take(80).collect::<String>()));
    }
    Ok(img_data_url(&resp.content_type, &resp.body))
}

pub async fn status(ctx: &Ctx, platform: &str) -> Value {
    let p = match Platform::from_key(platform) {
        Some(p) => p,
        None => return json!({ "ok": true, "session": Value::Null, "state": "none" }),
    };
    let mut sess = match get_session(ctx, platform) {
        Some(s) => s,
        None => return json!({ "ok": true, "session": Value::Null, "state": "none" }),
    };
    if matches!(sess.state.as_str(), "confirmed" | "error" | "expired" | "starting") {
        return json!({ "ok": true, "session": sess.public_json(), "state": sess.state });
    }
    match p {
        Platform::Yuketang => {
            let _ = poll_yuketang(ctx, &mut sess).await;
        }
        Platform::Chaoxing => {
            let _ = poll_chaoxing(ctx, &mut sess).await;
        }
    }
    put_session(ctx, sess.clone());
    json!({ "ok": true, "session": sess.public_json(), "state": sess.state })
}

async fn poll_yuketang(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    // 优先用课程接口探测登录态（最可靠）
    if yuketang_logged_in(ctx).await {
        sess.state = "confirmed".to_string();
        sess.message = "雨课堂登录成功".to_string();
        sess.nickname = yuketang_nickname(ctx).await.unwrap_or_default();
        return Ok(());
    }
    // 再尝试完成 app-web-login 长轮询
    if !sess.token.is_empty() {
        let body = json!({ "token": sess.token });
        if let Ok(r) = http::post_json(
            ctx,
            Platform::Yuketang,
            "https://www.yuketang.cn/api/v3/user/login/app-web-login",
            &yt_headers(),
            &body,
        )
        .await
        {
            let j = r.json().unwrap_or(Value::Null);
            let d = j.get("data").cloned().unwrap_or(j.clone());
            let ok = d
                .get("status")
                .and_then(|x| x.as_bool())
                .or_else(|| j.get("success").and_then(|x| x.as_bool()))
                .or_else(|| j.get("code").and_then(|x| x.as_i64()).map(|c| c == 0 || c == 200))
                .unwrap_or(false);
            if ok {
                // 保存 UserID/Auth 用于以后免扫码续期，并确保 sessionid 已建立
                let established = establish_yt_session_after_login(ctx, &j).await;
                sess.state = "confirmed".to_string();
                sess.message = if established {
                    "雨课堂登录成功".to_string()
                } else {
                    "雨课堂登录成功（会话建立待确认）".to_string()
                };
                sess.nickname = yuketang_nickname(ctx).await.unwrap_or_default();
                return Ok(());
            }
            if d.get("scanned").and_then(|x| x.as_bool()).unwrap_or(false) {
                sess.state = "scanned".to_string();
                sess.message = "已扫码，请在手机上确认".to_string();
                return Ok(());
            }
        }
    }
    // 二维码过期 → 自动刷新
    if now_ms() > sess.expires_at {
        return refresh_yuketang(ctx, sess).await;
    }
    Ok(())
}

async fn poll_chaoxing(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    if sess.uuid.is_empty() {
        // 会话信息缺失，重新发起
        return start_chaoxing(ctx, sess).await;
    }
    let form = format!(
        "enc={}&uuid={}&doubleFactorLogin=0&forbidotherlogin=0",
        urlencode(&sess.enc),
        urlencode(&sess.uuid)
    );
    let resp = http::post_form(
        ctx,
        Platform::Chaoxing,
        "https://passport2.chaoxing.com/getauthstatus/v2",
        &[],
        &form,
    )
    .await?;
    let j = resp.json().unwrap_or(Value::Null);
    let d = j.get("data").cloned().unwrap_or(j.clone());
    let status_true = d.get("status").and_then(|x| x.as_bool()).unwrap_or(false);
    if status_true {
        sess.state = "confirmed".to_string();
        sess.message = "学习通登录成功".to_string();
        sess.nickname = d
            .get("nickname")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        return Ok(());
    }
    let ty = d
        .get("type")
        .and_then(|x| x.as_i64())
        .or_else(|| d.get("type").and_then(|x| x.as_str()).and_then(|s| s.parse().ok()));
    match ty {
        Some(4) => {
            sess.state = "scanned".to_string();
            sess.message = "已扫码，请在手机上确认登录".to_string();
            sess.nickname = d.get("nickname").and_then(|x| x.as_str()).unwrap_or("").to_string();
        }
        Some(2) => {
            // 二维码失效 → 续期
            if let Err(e) = refresh_chaoxing(ctx, sess).await {
                sess.state = "expired".to_string();
                sess.message = format!("二维码已失效，请点击刷新（{}）", e);
            }
        }
        Some(6) | Some(7) => {
            sess.state = "waiting".to_string();
            sess.message = d
                .get("mes")
                .and_then(|x| x.as_str())
                .unwrap_or("扫码被取消，请重新扫码")
                .to_string();
        }
        _ => {}
    }
    // 兜底：探测已登录（扫码确认后登录页会写会话 Cookie）
    if sess.state != "confirmed" && chaoxing_logged_in(ctx).await {
        sess.state = "confirmed".to_string();
        sess.message = "学习通登录成功".to_string();
    }
    Ok(())
}

async fn refresh_yuketang(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    let j = http::get_json(
        ctx,
        Platform::Yuketang,
        "https://www.yuketang.cn/api/v3/user/login/app-web-pre-info",
        &yt_headers(),
    )
    .await?;
    let data = j.get("data").cloned().unwrap_or(j.clone());
    let qr_content = data
        .get("qrContent")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if qr_content.is_empty() {
        return Err("二维码刷新失败".to_string());
    }
    sess.qr_image = render_qr_data_url(&qr_content)?;
    sess.token = data.get("token").and_then(|x| x.as_str()).unwrap_or("").to_string();
    sess.state = "waiting".to_string();
    sess.message = "二维码已刷新，请重新扫码".to_string();
    sess.expires_at = now_ms() + 240_000;
    Ok(())
}

async fn refresh_chaoxing(ctx: &Ctx, sess: &mut LoginSession) -> Result<(), String> {
    let resp = http::post_form(
        ctx,
        Platform::Chaoxing,
        "https://passport2.chaoxing.com/refreshQRCode",
        &[],
        "",
    )
    .await?;
    let j = resp.json().unwrap_or(Value::Null);
    let d = j.get("data").cloned().unwrap_or(j.clone());
    let uuid = d.get("uuid").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let enc = d.get("enc").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if uuid.is_empty() {
        return Err("二维码续期失败".to_string());
    }
    let img = chaoxing_qr_image(ctx, &uuid).await?;
    sess.uuid = uuid;
    sess.enc = enc;
    sess.qr_image = img;
    sess.state = "waiting".to_string();
    sess.message = "二维码已刷新，请重新扫码".to_string();
    sess.expires_at = now_ms() + 240_000;
    Ok(())
}

pub async fn refresh(ctx: &Ctx, platform: &str) -> Value {
    let p = match Platform::from_key(platform) {
        Some(p) => p,
        None => return json!({ "ok": false, "message": "未知平台" }),
    };
    let mut sess = match get_session(ctx, platform) {
        Some(s) => s,
        None => return start(ctx, platform).await,
    };
    let r = match p {
        Platform::Yuketang => refresh_yuketang(ctx, &mut sess).await,
        Platform::Chaoxing => {
            if sess.uuid.is_empty() {
                start_chaoxing(ctx, &mut sess).await
            } else {
                refresh_chaoxing(ctx, &mut sess).await
            }
        }
    };
    match r {
        Ok(()) => {
            put_session(ctx, sess.clone());
            json!({ "ok": true, "session": sess.public_json() })
        }
        Err(e) => {
            sess.state = "error".to_string();
            sess.message = e.clone();
            put_session(ctx, sess.clone());
            json!({ "ok": false, "message": e, "session": sess.public_json() })
        }
    }
}

pub fn stop(ctx: &Ctx, platform: &str) -> Value {
    if let Ok(mut map) = ctx.logins.lock() {
        map.remove(platform);
    }
    json!({ "ok": true, "platform": platform })
}

// ------------------------------------------------------------------
// 登录态探测（供 sync 复用）
// ------------------------------------------------------------------

/// userinfo 探测结果：明确区分「登录失效」和「暂时探测不了」。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum YtSessionProbe {
    Valid,
    /// 服务端明确判定会话不存在/未登录（401/403 或对应错误码）。
    Invalid,
    /// 网络错误、超时、429/5xx、非 JSON/接口异常：不能据此清除登录态。
    Unavailable,
}

/// 纯函数分类便于单测：过期 sessionid 访问 userinfo 实测返回
/// HTTP 401 + `{"errcode":401000,"errmsg":"Session not exists"}`。
fn classify_yt_userinfo(status: u16, body: &[u8]) -> YtSessionProbe {
    if status == 401 || status == 403 {
        return YtSessionProbe::Invalid;
    }
    if status == 429 || status >= 500 || status != 200 {
        return YtSessionProbe::Unavailable;
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(j) => {
            if j.get("data")
                .and_then(|d| d.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false)
            {
                YtSessionProbe::Valid
            } else if matches!(
                j.get("errcode").and_then(|x| x.as_i64()),
                Some(401) | Some(403) | Some(401000)
            ) {
                YtSessionProbe::Invalid
            } else {
                // 200 但没有用户信息（例如接口变更/风控校验页），先保留现有会话
                YtSessionProbe::Unavailable
            }
        }
        Err(_) => YtSessionProbe::Unavailable,
    }
}

pub async fn yuketang_session_probe(ctx: &Ctx) -> YtSessionProbe {
    match http::request(
        ctx,
        Platform::Yuketang,
        "GET",
        YT_USERINFO_URL,
        &yt_headers(),
        None,
    )
    .await
    {
        Ok(r) => classify_yt_userinfo(r.status, &r.body),
        Err(_) => YtSessionProbe::Unavailable,
    }
}

pub async fn yuketang_logged_in(ctx: &Ctx) -> bool {
    yuketang_session_probe(ctx).await == YtSessionProbe::Valid
}

pub async fn yuketang_nickname(ctx: &Ctx) -> Option<String> {
    let j = http::get_json(
        ctx,
        Platform::Yuketang,
        YT_USERINFO_URL,
        &yt_headers(),
    )
    .await
    .ok()?;
    j.get("data")
        .and_then(|d| d.as_array())
        .and_then(|a| a.first())
        .and_then(|m| m.get("name"))
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
}

pub async fn chaoxing_logged_in(ctx: &Ctx) -> bool {
    match http::request(
        ctx,
        Platform::Chaoxing,
        "GET",
        "https://i.chaoxing.com/base",
        &[],
        None,
    )
    .await
    {
        Ok(r) => {
            let final_url = r.final_url.clone();
            if final_url.contains("passport") || final_url.contains("/login") {
                return false;
            }
            let t = r.text();
            t.contains("user-name") || t.contains("我的课程") || t.contains("退出登录") || t.contains("个人空间")
        }
        Err(_) => false,
    }
}

fn urlencode(s: &str) -> String {
    // 简单 percent-encode（仅用于 query 值，uuid/enc 为十六进制或数字）
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn userinfo_probe_distinguishes_invalid_from_transient_failures() {
        // 过期会话的真实响应：401 + errcode 401000
        assert_eq!(
            classify_yt_userinfo(401, br#"{"errcode":401000,"errmsg":"Session not exists"}"#),
            YtSessionProbe::Invalid
        );
        assert_eq!(classify_yt_userinfo(403, b""), YtSessionProbe::Invalid);
        assert_eq!(
            classify_yt_userinfo(200, br#"{"errcode":401000,"errmsg":"Session not exists"}"#),
            YtSessionProbe::Invalid
        );
        // 正常响应：data 数组非空
        assert_eq!(
            classify_yt_userinfo(200, br#"{"errcode":0,"data":[{"name":"fixture"}]}"#),
            YtSessionProbe::Valid
        );
        // 网络/服务端异常、限流、HTML 挑战页、200 空 data 都只能算暂时不可用，
        // 不能触发续期更不能清除现有 sessionid
        assert_eq!(classify_yt_userinfo(500, b"oops"), YtSessionProbe::Unavailable);
        assert_eq!(classify_yt_userinfo(502, b""), YtSessionProbe::Unavailable);
        assert_eq!(classify_yt_userinfo(429, b"slow down"), YtSessionProbe::Unavailable);
        assert_eq!(classify_yt_userinfo(404, b"not found"), YtSessionProbe::Unavailable);
        assert_eq!(
            classify_yt_userinfo(200, b"<html>challenge</html>"),
            YtSessionProbe::Unavailable
        );
        assert_eq!(
            classify_yt_userinfo(200, br#"{"errcode":0,"data":[]}"#),
            YtSessionProbe::Unavailable
        );
        assert_eq!(
            classify_yt_userinfo(200, br#"{"errcode":500,"errmsg":"server busy"}"#),
            YtSessionProbe::Unavailable
        );
    }

    #[test]
    fn proactive_refresh_is_due_after_interval_and_resists_clock_rollback() {
        let t0 = 1_700_000_000_000;
        assert!(proactive_refresh_due(0, t0));
        assert!(!proactive_refresh_due(t0, t0 + 60_000));
        assert!(!proactive_refresh_due(
            t0,
            t0 + YT_PROACTIVE_REFRESH_INTERVAL_MS - 1
        ));
        assert!(proactive_refresh_due(
            t0,
            t0 + YT_PROACTIVE_REFRESH_INTERVAL_MS
        ));
        assert!(proactive_refresh_due(t0 + 60_000, t0));
    }

    #[test]
    fn extracts_login_renew_credentials() {
        let camel = json!({
            "code": 0,
            "data": { "UserID": 1770874855697768320u64, "Auth": "fixture-auth-a" }
        });
        let c = extract_yt_renew(&camel).expect("camelCase fields should parse");
        assert_eq!(c.user_id, "1770874855697768320");
        assert_eq!(c.auth, "fixture-auth-a");

        let snake = json!({
            "code": 0,
            "data": { "user_id": "42", "auth": "fixture-auth-b" }
        });
        let d = extract_yt_renew(&snake).expect("snake_case fields should parse");
        assert_eq!(d.user_id, "42");
        assert_eq!(d.auth, "fixture-auth-b");

        assert!(extract_yt_renew(&json!({ "data": { "UserID": true, "Auth": "x" } })).is_none());
        assert!(extract_yt_renew(&json!({ "data": { "UserID": "42", "Auth": "" } })).is_none());
        assert!(
            extract_yt_renew(&json!({ "data": { "UserID": "42", "Auth": "bad\nline" } })).is_none()
        );
        assert!(extract_yt_renew(&json!({ "data": { "UserID": "abc", "Auth": "x" } })).is_none());
    }

    #[test]
    fn renew_credentials_roundtrip_and_validation() {
        let dir = std::env::temp_dir().join(format!("hc_yt_renew_{}", now_ms()));
        let path = dir.join("yuketang_renew.json");
        let creds = YuketangRenew {
            user_id: "1770874855697768320".to_string(),
            auth: "fixture-auth-roundtrip".to_string(),
        };
        save_yt_renew_file(&path, &creds).unwrap();
        let loaded = load_yt_renew_file(&path).expect("saved credentials should load");
        assert_eq!(loaded.user_id, creds.user_id);
        assert_eq!(loaded.auth, creds.auth);
        #[cfg(windows)]
        {
            let raw = fs::read_to_string(&path).unwrap();
            let env: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(env.get("v").and_then(|x| x.as_u64()), Some(2), "Windows 应写 DPAPI 信封");
            assert!(env.get("dpapi").and_then(|x| x.as_str()).is_some());
            assert!(!raw.contains(&creds.auth), "密文文件不应出现明文 Auth");
        }
        // 旧版明文格式必须仍可读取（升级兼容）
        fs::write(&path, r#"{"userId":"40000042","auth":"fixture-legacy-auth"}"#).unwrap();
        let legacy = load_yt_renew_file(&path).expect("legacy plaintext credentials should load");
        assert_eq!(legacy.user_id, "40000042");
        assert_eq!(legacy.auth, "fixture-legacy-auth");
        // 再次保存后迁移为新格式
        save_yt_renew_file(&path, &legacy).unwrap();
        let migrated = load_yt_renew_file(&path).expect("migrated credentials should load");
        assert_eq!(migrated.auth, "fixture-legacy-auth");
        #[cfg(windows)]
        {
            let raw = fs::read_to_string(&path).unwrap();
            assert!(!raw.contains("fixture-legacy-auth"), "重新保存后应已加密");
        }

        // 非法 / 损坏凭据不会被采用
        fs::write(&path, r#"{"userId":"not-digits","auth":"x"}"#).unwrap();
        assert!(load_yt_renew_file(&path).is_none());
        fs::write(&path, "not json").unwrap();
        assert!(load_yt_renew_file(&path).is_none());
        assert!(load_yt_renew_file(&dir.join("missing.json")).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn web_login_body_keeps_numeric_user_id_when_possible() {
        let numeric = YuketangRenew {
            user_id: "1770874855697768320".to_string(),
            auth: "fixture-auth".to_string(),
        };
        let b = yt_web_login_body(&numeric);
        assert!(b.get("UserID").map(|x| x.is_i64() || x.is_u64()).unwrap_or(false));
        assert_eq!(b.get("UserID").and_then(|x| x.as_i64()), Some(1770874855697768320));

        let non_numeric = YuketangRenew {
            user_id: "123456789012345678901234567890".to_string(),
            auth: "fixture-auth".to_string(),
        };
        let s = yt_web_login_body(&non_numeric);
        assert!(s.get("UserID").map(|x| x.is_string()).unwrap_or(false));
    }

    #[test]
    fn web_login_headers_match_official_browser_protocol() {
        let headers = yt_web_login_headers();
        let get = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("X-Client"), Some("web"), "官网页 X-Client 必须是 web 而非 h5");
        assert_eq!(get("Xt-Agent"), Some("h5"));
        assert_eq!(get("xtbz"), Some("ykt"));
        assert_eq!(get("X-Requested-With"), Some("XMLHttpRequest"));
        assert_eq!(get("Origin"), Some("https://www.yuketang.cn"));
        assert_eq!(get("Referer"), Some("https://www.yuketang.cn/web"));
        assert!(get("Content-Type")
            .unwrap_or("")
            .starts_with("application/x-www-form-urlencoded"));
    }

    #[test]
    fn session_newly_issued_detects_rotation_not_old_cookie() {
        let snap = |v: &str, exp: Option<i64>| (v.to_string(), exp);
        // 之前无有效 sessionid（缺失或已过期），响应后有了 → 新下发
        assert!(session_newly_issued(None, Some(&snap("a", Some(2_000)))));
        // 响应后没有 → 不算
        assert!(!session_newly_issued(Some(&snap("a", Some(1_000))), None));
        assert!(!session_newly_issued(None, None));
        // 旧的 12h 会话还在，响应没有轮换 → 绝不能误判成功
        assert!(!session_newly_issued(
            Some(&snap("old-12h", Some(1_000_000))),
            Some(&snap("old-12h", Some(1_000_000)))
        ));
        // 下发新值 → 成功
        assert!(session_newly_issued(
            Some(&snap("old-12h", Some(1_000_000))),
            Some(&snap("new-14d", Some(1_000_000)))
        ));
        // 同一值但过期时间显著延长（12h → 14d）→ 成功
        assert!(session_newly_issued(
            Some(&snap("sid", Some(1_000_000_000))),
            Some(&snap("sid", Some(1_000_000_000 + 1_209_600_000)))
        ));
        // 同一值、过期仅微小差异 → 不算轮换
        assert!(!session_newly_issued(
            Some(&snap("sid", Some(1_000_000_000))),
            Some(&snap("sid", Some(1_000_030_000)))
        ));
    }

    #[test]
    fn renew_backoff_is_scoped_to_credential_and_window() {
        let t0 = 1_000_000_i64;
        let fp_a = creds_fingerprint(&YuketangRenew {
            user_id: "42".into(),
            auth: "fixture-a".into(),
        });
        let fp_b = creds_fingerprint(&YuketangRenew {
            user_id: "42".into(),
            auth: "fixture-b".into(),
        });
        assert_ne!(fp_a, fp_b);
        assert_eq!(
            fp_a,
            creds_fingerprint(&YuketangRenew {
                user_id: "42".into(),
                auth: "fixture-a".into(),
            })
        );
        assert!(renew_backoff_active(Some((fp_a, t0)), fp_a, t0 + 1));
        assert!(renew_backoff_active(
            Some((fp_a, t0)),
            fp_a,
            t0 + RENEW_FAIL_BACKOFF_MS - 1
        ));
        assert!(!renew_backoff_active(
            Some((fp_a, t0)),
            fp_a,
            t0 + RENEW_FAIL_BACKOFF_MS
        ));
        // 换了一份新凭据（重新扫码）不受旧凭据退避影响
        assert!(!renew_backoff_active(Some((fp_a, t0)), fp_b, t0 + 1));
        assert!(!renew_backoff_active(None, fp_a, t0));
    }
}
