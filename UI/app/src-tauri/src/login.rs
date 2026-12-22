// 课业罗盘 · 扫码登录（学习通 passport2 / 雨课堂 app-web）
// 二维码以 data URL 返回给前端 <img>；Cookie 由持久 jar 落盘，重启不丢。
use crate::http;
use crate::util::now_ms;
use crate::{Ctx, Platform};
use base64::Engine as _;
use serde_json::{json, Value};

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
    // 1) 先探测登录态，已登录直接确认
    if yuketang_logged_in(ctx).await {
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
                sess.state = "confirmed".to_string();
                sess.message = "雨课堂登录成功".to_string();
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

pub async fn yuketang_logged_in(ctx: &Ctx) -> bool {
    match http::request(
        ctx,
        Platform::Yuketang,
        "GET",
        "https://www.yuketang.cn/v2/api/web/userinfo",
        &yt_headers(),
        None,
    )
    .await
    {
        Ok(r) => {
            if r.status != 200 {
                return false;
            }
            match r.json() {
                Ok(j) => j
                    .get("data")
                    .and_then(|d| d.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false),
                Err(_) => false,
            }
        }
        Err(_) => false,
    }
}

pub async fn yuketang_nickname(ctx: &Ctx) -> Option<String> {
    let j = http::get_json(
        ctx,
        Platform::Yuketang,
        "https://www.yuketang.cn/v2/api/web/userinfo",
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
