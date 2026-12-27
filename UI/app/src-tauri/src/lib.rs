// 课业罗盘 · Tauri 2 后端入口（库）
// 模块：state 落库 / 持久 Cookie / 扫码登录 / 同步引擎 / 提醒导出。
mod cookie_jar;
mod http;
mod identity;
mod login;
mod model;
mod remind;
mod store;
mod sync;
mod toast;
mod tray;
mod update;
mod util;
mod webview_spike;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Yuketang,
    Chaoxing,
}

impl Platform {
    pub fn as_key(&self) -> &'static str {
        match self {
            Platform::Yuketang => "yuketang",
            Platform::Chaoxing => "chaoxing",
        }
    }
    pub fn from_key(s: &str) -> Option<Platform> {
        match s {
            "yuketang" => Some(Platform::Yuketang),
            "chaoxing" => Some(Platform::Chaoxing),
            _ => None,
        }
    }
}

#[derive(Clone)]
pub struct Ctx {
    pub state_path: PathBuf,
    pub data_dir: PathBuf,
    pub client: reqwest::Client,
    pub jars: Arc<Mutex<HashMap<String, Arc<Mutex<cookie_jar::CookieJar>>>>>,
    pub logins: Arc<Mutex<HashMap<String, login::LoginSession>>>,
    pub syncing: Arc<AtomicBool>,
    /// 雨课堂会话检查 / 续期 / 登录建立的串行锁（防止并发续期互踢 sessionid）
    pub yt_auth_lock: Arc<tokio::sync::Mutex<()>>,
    /// 通知点击后待前端取走的跳转目标（一次性；窗口重建导致事件丢失时由 take_pending_navigation 补取）
    pub pending_nav: Arc<Mutex<Option<toast::NavPayload>>>,
    pub app: tauri::AppHandle,
}

/// 注入到每个页面：将 window.open 劫持为调用后端 open_url（用系统浏览器打开外链）。
const OPEN_URL_OVERRIDE_JS: &str = r#"
(function () {
  try {
    var internals = window.__TAURI_INTERNALS__;
    var invoke = internals && internals.invoke;
    if (!invoke) return;
    var nativeOpen = window.open ? window.open.bind(window) : null;
    window.open = function (url, target, features) {
      try {
        if (url && /^https?:\/\//i.test(String(url))) {
          invoke('open_url', { url: String(url) });
          return null;
        }
      } catch (e) {}
      try { return nativeOpen ? nativeOpen(url, target, features) : null; } catch (e) { return null; }
    };
  } catch (e) {}
})();
"#;

// ------------------------------------------------------------------
// IPC 命令
// ------------------------------------------------------------------

#[tauri::command]
fn ping() -> Value {
    json!({ "ok": true, "version": env!("CARGO_PKG_VERSION"), "time": util::now_ms() })
}

/// 检查更新：请求发布服务器，比较版本号，返回是否有新版本及下载地址。
/// 始终返回对象（失败时 ok=false + error），避免把网络错误抛成 IPC 异常丢失细节。
#[tauri::command]
async fn check_update() -> Value {
    match update::check(env!("CARGO_PKG_VERSION")).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// 下载更新包（流式，带 update-progress 进度事件）。sha256 可选，提供时校验安装包完整性。
#[tauri::command]
async fn download_update(
    app: tauri::AppHandle,
    url: String,
    sha256: Option<String>,
) -> Result<Value, String> {
    update::download_update(&app, &url, sha256.as_deref()).await
}

/// 应用更新：拉起「退出→覆盖自身→重启」辅助脚本，稍延迟退出应用让 IPC 响应送达前端。
#[tauri::command]
fn apply_update(app: tauri::AppHandle, path: String) -> Result<Value, String> {
    update::apply_update(&path)?;
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(400));
        app2.exit(0);
    });
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn get_state(state: tauri::State<'_, Ctx>) -> Value {
    store::load_state(&state.state_path)
}

#[tauri::command]
fn ignore_todo(state: tauri::State<'_, Ctx>, key: String) -> Result<Value, String> {
    let updated = store::ignore_todo(&state.state_path, &key)?;
    // 忽略后立即清理通知中心里仍可能残留的该任务提醒/汇总通知
    remind::clear_ignored_todo_toasts(&key);
    let _ = state.app.emit("state_changed", updated.clone());
    Ok(updated)
}

#[tauri::command]
fn restore_todo(state: tauri::State<'_, Ctx>, key: String) -> Result<Value, String> {
    let updated = store::restore_todo(&state.state_path, &key)?;
    let _ = state.app.emit("state_changed", updated.clone());
    Ok(updated)
}

#[tauri::command]
fn update_settings(
    state: tauri::State<'_, Ctx>,
    patch: serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let updated = store::update_settings(&state.state_path, &patch)?;
    let _ = state.app.emit("state_changed", updated.clone());
    Ok(updated)
}

#[tauri::command]
fn reset_seed(state: tauri::State<'_, Ctx>) -> Result<Value, String> {
    let updated = store::reset_seed(&state.state_path)?;
    let _ = state.app.emit("state_changed", updated.clone());
    Ok(updated)
}

/// 一次性取出并清空后端记录的通知跳转目标；没有时返回 null。
#[tauri::command]
fn take_pending_navigation(state: tauri::State<'_, Ctx>) -> Value {
    match toast::take_pending_navigation(&state.inner()) {
        Some(nav) => serde_json::to_value(nav).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

#[tauri::command]
async fn sync_platform(state: tauri::State<'_, Ctx>, platforms: Vec<String>) -> Result<Value, String> {
    let ctx = state.inner().clone();
    drop(state);
    Ok(sync::sync_platform(&ctx, &platforms).await)
}

#[tauri::command]
async fn login_start(state: tauri::State<'_, Ctx>, platform: String) -> Result<Value, String> {
    let ctx = state.inner().clone();
    drop(state);
    Ok(login::start(&ctx, &platform).await)
}

#[tauri::command]
async fn login_status(state: tauri::State<'_, Ctx>, platform: String) -> Result<Value, String> {
    let ctx = state.inner().clone();
    drop(state);
    Ok(login::status(&ctx, &platform).await)
}

#[tauri::command]
async fn login_refresh(state: tauri::State<'_, Ctx>, platform: String) -> Result<Value, String> {
    let ctx = state.inner().clone();
    drop(state);
    Ok(login::refresh(&ctx, &platform).await)
}

#[tauri::command]
fn login_stop(state: tauri::State<'_, Ctx>, platform: String) -> Value {
    login::stop(&state.inner(), &platform)
}

#[tauri::command]
fn export_json(state: tauri::State<'_, Ctx>) -> Value {
    match store::export_json(&state.state_path, &state.data_dir) {
        Ok(path) => json!({ "ok": true, "path": path }),
        Err(e) => json!({ "ok": false, "message": e }),
    }
}

#[tauri::command]
fn export_csv(state: tauri::State<'_, Ctx>) -> Value {
    match store::export_csv(&state.state_path, &state.data_dir) {
        Ok(path) => json!({ "ok": true, "path": path }),
        Err(e) => json!({ "ok": false, "message": e }),
    }
}

#[tauri::command]
fn check_reminders(state: tauri::State<'_, Ctx>) -> Value {
    remind::check_reminders(&state.inner());
    json!({ "ok": true, "badge": remind::badge_count(&state.inner()) })
}

#[tauri::command]
fn badge_count(state: tauri::State<'_, Ctx>) -> Value {
    json!({ "count": remind::badge_count(&state.inner()) })
}

/// 查询系统「开机自启」是否已注册（Windows 为登录时 Run 项）。
#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

/// 注册 / 注销开机自启。自启启动带 --bg 参数，是否显示界面由设置 autostartShowWindow 决定。
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let m = app.autolaunch();
    if enabled {
        m.enable().map_err(|e| e.to_string())?;
    } else {
        m.disable().map_err(|e| e.to_string())?;
    }
    m.is_enabled().map_err(|e| e.to_string())
}

/// 导入扩展导出的 JSON（支持 {state:...} 包装或裸 state），严格校验并规范化后覆盖落库。
#[tauri::command]
fn import_state(state: tauri::State<'_, Ctx>, data: Value) -> Result<Value, String> {
    let inner = if data.get("state").is_some() {
        data.get("state").cloned().unwrap_or(Value::Null)
    } else {
        data.clone()
    };
    let normalized = store::normalize_import(inner)?;
    store::save_state(&state.state_path, &normalized)?;
    let updated = store::load_state(&state.state_path);
    let _ = state.app.emit("state_changed", updated.clone());
    Ok(updated)
}

/// 用系统默认浏览器打开外部链接（仅 http/https）。用于「去提交 / 去回复 / 附件 / 进入课程」等按钮。
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = url.trim().to_string();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("仅允许打开 http/https 链接".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        return std::process::Command::new("rundll32")
            .arg("url.dll,FileProtocolHandler")
            .arg(&u)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[cfg(target_os = "linux")]
    {
        return std::process::Command::new("xdg-open")
            .arg(&u)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[cfg(target_os = "macos")]
    {
        return std::process::Command::new("open")
            .arg(&u)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[allow(unreachable_code)]
    Err("当前系统不支持打开外部链接".to_string())
}

// ------------------------------------------------------------------
// 应用入口
// ------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Windows：尽早设置进程 AUMID + 注册通知显示名「课业罗盘」（修复通知栏显示 PowerShell）
    identity::init();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // 已有实例在运行、又一个实例被启动：把主窗口拉到前台（若窗口已销毁则重建）
            tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(
            // 开机自启：自启启动时带 --bg 参数，启动时据此 + 设置决定显示界面还是只留托盘后台
            tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                Some(vec!["--bg"]),
            ),
        )
        .on_window_event(|window, event| {
            // 关窗 = 收进托盘：销毁窗口释放 WebView 内存，后端（通知 / 定时同步）继续运行
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.destroy();
            }
        })
        .on_page_load(|webview, _payload| {
            // 把页面内的 window.open 劫持为「用系统浏览器打开」，修复 Tauri 默认拦截新窗口导致的“点了没反应”。
            let _ = webview.eval(OPEN_URL_OVERRIDE_JS);
        })
        .setup(|app| {
            let dir = app.path().app_data_dir().expect("app data dir");
            let _ = std::fs::create_dir_all(&dir);
            let state_path = dir.join("state.json");
            if !state_path.exists() {
                let d = store::default_state();
                let _ = store::save_state(&state_path, &d);
            }
            // 自启启动（--bg）按设置决定：显示界面 or 只留托盘微后端；普通启动一律显示
            let bg_launch = std::env::args().any(|a| a == "--bg");
            let show_window = if !bg_launch {
                true
            } else {
                store::load_state(&state_path)
                    .get("settings")
                    .and_then(|s| s.get("autostartShowWindow"))
                    .and_then(|x| x.as_bool())
                    .unwrap_or(true)
            };
            let spike_dir = dir.clone();
            let ctx = Ctx {
                state_path,
                data_dir: dir,
                client: http::build_client(),
                jars: Arc::new(Mutex::new(HashMap::new())),
                logins: Arc::new(Mutex::new(HashMap::new())),
                syncing: Arc::new(AtomicBool::new(false)),
                yt_auth_lock: Arc::new(tokio::sync::Mutex::new(())),
                pending_nav: Arc::new(Mutex::new(None)),
                app: app.handle().clone(),
            };
            app.manage(ctx);
            remind::start_scheduler(app.handle().clone());
            // 系统托盘：关窗不退出，通知 / 定时同步 / 角标照常工作
            tray::build_tray(app)?;
            if show_window {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            } else if let Some(w) = app.get_webview_window("main") {
                // 自启且选择「不显示界面」：销毁窗口只留微后端；托盘打开时再重建界面
                let _ = w.destroy();
            }
            // spike：数据目录里有 spike.flag 时跑一次 WebView 可行性验证
            if spike_dir.join("spike.flag").exists() {
                let handle = app.handle().clone();
                let d = spike_dir.clone();
                tauri::async_runtime::spawn(async move {
                    webview_spike::run_spike(handle, d).await;
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ping,
            get_state,
            ignore_todo,
            restore_todo,
            update_settings,
            reset_seed,
            sync_platform,
            login_start,
            login_status,
            login_refresh,
            login_stop,
            export_json,
            export_csv,
            check_reminders,
            badge_count,
            import_state,
            take_pending_navigation,
            open_url,
            check_update,
            download_update,
            apply_update,
            get_autostart,
            set_autostart,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // Windows 上最后一个窗口被销毁时（关窗收进托盘），tao 会触发 ExitRequested(code: None)。
            // 这里拦截它保住进程，让托盘 / 通知 / 定时同步微后端继续运行。
            // 不受影响的退出路径：
            // - 托盘「退出」走 app.exit(0)，code 为 Some，不拦截；
            // - 更新重启走 app.restart()，code 为 Some(RESTART_EXIT_CODE)，不拦截；
            // - 系统关机 / 注销走 tao 的 WM_ENDSESSION → 直接 process::exit(0)，不经过此事件，不会卡关机。
            if let tauri::RunEvent::ExitRequested {
                code: None,
                api,
                ..
            } = event
            {
                api.prevent_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;


    fn tmp_state_path(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hc_{}_{}", tag, util::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("state.json")
    }

    /// 测试 fixture：完全虚构的数据（ID 全部落在 40000000–40999999 段），
    /// 不依赖 seed.json、不含任何真实平台 ID。生成 4 个官方待办：
    ///   yt:assignment:40000000:40000137（未完成作业）
    ///   yt:discussion:40000000:40000411（未评论讨论）
    ///   cx:work:40000685:40000822（未提交作业）
    ///   cx:discussion:40000685:40000959（教师话题未回复）
    fn synthetic_state() -> Value {
        // 用原始 JSON 字符串 + from_str：毫秒时间戳（如 1800000000000）若作为 json! 里的
        // 无后缀字面量，会因 impl Serialize 的类型推断默认 i32 而溢出；放进原始字符串则
        // 由 serde 按 JSON number 解析为 i64，规避该问题。
        serde_json::from_str(r#"{
            "schemaVersion": 1,
            "seededAt": null, "syncedAt": null, "attemptedAt": null,
            "sources": {
                "yuketang": { "status": "seed", "at": null, "message": "", "warnings": [] },
                "chaoxing": { "status": "seed", "at": null, "message": "", "warnings": [] }
            },
            "user": { "name": "", "schoolNumber": "", "school": "" },
            "platforms": {
                "yuketang": {
                    "platform": "yuketang", "account": null,
                    "courses": [{
                        "id": "yt-40000000", "courseId": "40000000",
                        "name": "示例课程甲", "teacher": "张老师", "url": "https://example.invalid/yt/40000000",
                        "assignments": [
                            { "id": "40000137", "name": "作业一", "completed": false, "deadlineIsDefault": false, "deadlineMs": 1800000000000 },
                            { "id": "40000274", "name": "作业二", "completed": true,  "deadlineIsDefault": false, "deadlineMs": 1800000000000 }
                        ],
                        "discussions": [
                            { "id": "40000411", "title": "讨论一", "iCommented": false },
                            { "id": "40000548", "title": "讨论二", "iCommented": true }
                        ],
                        "announcements": [], "chapters": []
                    }]
                },
                "chaoxing": {
                    "platform": "chaoxing", "account": null,
                    "courses": [{
                        "id": "cx-40000685", "courseId": "40000685",
                        "name": "示例课程乙", "teacher": "李老师", "url": "https://example.invalid/cx/40000685",
                        "works": [
                            { "workId": "40000822", "title": "作业三", "submitted": false, "deadlineMs": 1800000000000 }
                        ],
                        "discussions": [
                            { "id": "40000959", "title": "教师话题", "isTeacherTopic": true,  "iReplied": false },
                            { "id": "40001096", "title": "同学话题", "isTeacherTopic": false, "iReplied": false }
                        ],
                        "announcements": [], "chapters": []
                    }]
                }
            },
            "ignored": [], "knownPending": [],
            "settings": { "autoSyncMinutes": 60, "notifications": true, "deadlineLeadHours": 72, "dailyDigest": true, "digestTime": "20:00", "theme": "system" },
            "syncStatus": { "running": false, "current": null, "message": "", "startedAt": null, "finishedAt": null, "results": null },
            "meta": { "notifiedDeadlines": {}, "lastDigestDate": "" }
        }"#).expect("synthetic fixture 应为合法 JSON")
    }

    #[test]
    fn default_state_fills_runtime_fields() {
        let st = store::default_state();
        // 空 seed：课程数组存在但为空（App 首启需登录同步）
        let yt = st.pointer("/platforms/yuketang/courses").unwrap().as_array().unwrap();
        let cx = st.pointer("/platforms/chaoxing/courses").unwrap().as_array().unwrap();
        assert!(yt.is_empty(), "空 seed 下雨课堂课程应为空");
        assert!(cx.is_empty(), "空 seed 下学习通课程应为空");
        // default_state 补齐全部运行期字段
        assert!(st.pointer("/settings/autoSyncMinutes").is_some());
        assert!(st.pointer("/meta/notifiedDeadlines").is_some());
        assert!(st.pointer("/ignored").is_some());
        assert!(st.pointer("/knownPending").is_some());
        assert!(st.pointer("/syncStatus/running").is_some());
        for p in ["yuketang", "chaoxing"] {
            assert!(st.pointer(&format!("/sources/{}/warnings", p)).is_some(), "sources.{}.warnings 应存在", p);
        }
    }

    #[test]
    fn official_todos_use_fictional_keys() {
        let st = synthetic_state();
        assert_eq!(model::official_todos(&st).len(), 4, "fixture 应生成 4 个官方待办");
        assert_eq!(model::official_pending_count(&st), 4, "officialPending 应为 4");
        let keys = model::official_key_list(&st);
        assert_eq!(keys.len(), 4);
        // 所有 key 的数字段都必须落在虚构 ID 段（防止真实 ID 混入）
        for k in &keys {
            for seg in k.split(':') {
                if let Ok(n) = seg.parse::<i64>() {
                    assert!((40000000..41000000).contains(&n), "待办 key 含非虚构 ID：{}", k);
                }
            }
        }
        assert!(keys.contains(&"yt:assignment:40000000:40000137".to_string()));
        assert!(keys.contains(&"cx:work:40000685:40000822".to_string()));
        assert!(keys.contains(&"cx:discussion:40000685:40000959".to_string()));
    }

    #[test]
    fn ignore_and_restore_updates_counts() {
        let p = tmp_state_path("ignore");
        let st = synthetic_state();
        store::save_state(&p, &st).unwrap();
        let key = "yt:assignment:40000000:40000137";
        let after = store::ignore_todo(&p, key).unwrap();
        assert_eq!(model::official_pending_count(&after), 3, "忽略后应剩 3");
        let after2 = store::restore_todo(&p, key).unwrap();
        assert_eq!(model::official_pending_count(&after2), 4, "恢复后应回 4");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn ignore_clears_reminder_meta_and_restore_rebaselines() {
        let p = tmp_state_path("ignore_meta");
        let key = "yt:assignment:40000000:40000137";
        let deadline = 1_800_000_000_000_i64;
        let mut st = synthetic_state();
        st["knownPending"] = json!([
            "yt:assignment:40000000:40000137",
            "cx:work:40000685:40000822"
        ]);
        st["meta"]["notifiedDeadlines"] =
            json!({ "yt:assignment:40000000:40000137": 1_790_000_000_000_i64 });
        store::save_state(&p, &st).unwrap();

        // 忽略前：该待办在截止提醒候选内
        let before = store::load_state(&p);
        let due_before = model::deadlines_within(&before, 72, deadline - 3_600_000);
        assert!(due_before.iter().any(|t| t.key == key));

        let after = store::ignore_todo(&p, key).unwrap();
        assert!(model::ignored_keys(&after).contains(key));
        assert!(
            after["meta"]["notifiedDeadlines"].get(key).is_none(),
            "忽略后应清除截止提醒去重记录"
        );
        assert!(
            !after["knownPending"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x.as_str() == Some(key)),
            "忽略后应从 knownPending 基线移除"
        );
        assert!(
            !model::deadlines_within(&after, 72, deadline - 3_600_000)
                .iter()
                .any(|t| t.key == key),
            "忽略后不应再进入截止提醒候选"
        );

        let restored = store::restore_todo(&p, key).unwrap();
        assert!(!model::ignored_keys(&restored).contains(key));
        assert!(restored["meta"]["notifiedDeadlines"].get(key).is_none());
        assert!(
            restored["knownPending"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x.as_str() == Some(key)),
            "恢复当前官方待办应加回 knownPending，避免被当成新增待办"
        );
        assert!(
            !model::new_pending(&restored).iter().any(|t| t.key == key),
            "恢复后不应被误判为新增待办"
        );
        // 恢复且去重记录已清 → 仍临近截止，可再次进入提醒候选
        assert!(model::deadlines_within(&restored, 72, deadline - 3_600_000)
            .iter()
            .any(|t| t.key == key));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn restore_non_official_key_does_not_enter_baseline() {
        let p = tmp_state_path("restore_unknown");
        store::save_state(&p, &synthetic_state()).unwrap();
        let key = "yt:assignment:49999999:49999999";
        store::ignore_todo(&p, key).unwrap();
        let restored = store::restore_todo(&p, key).unwrap();
        let kp = restored["knownPending"].as_array().cloned().unwrap_or_default();
        assert!(!kp.iter().any(|x| x.as_str() == Some(key)));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn concurrent_ignores_are_not_lost_by_state_mutations() {
        let p = tmp_state_path("concurrent_ignore");
        let keys = [
            "yt:assignment:40000000:40000137",
            "yt:discussion:40000000:40000411",
            "cx:work:40000685:40000822",
            "cx:discussion:40000685:40000959",
        ];
        let mut st = synthetic_state();
        st["knownPending"] = json!(keys);
        let mut nd = serde_json::Map::new();
        for k in keys {
            nd.insert(k.to_string(), json!(1_790_000_000_000_i64));
        }
        st["meta"]["notifiedDeadlines"] = Value::Object(nd);
        store::save_state(&p, &st).unwrap();

        // 模拟并发：4 个忽略操作 + 一个仍在进行的写库（mutate）
        let handles: Vec<_> = keys
            .iter()
            .map(|k| {
                let p = p.clone();
                let k = k.to_string();
                std::thread::spawn(move || {
                    store::ignore_todo(&p, &k).unwrap();
                })
            })
            .collect();
        let p2 = p.clone();
        let writer = std::thread::spawn(move || {
            store::mutate(&p2, |s| {
                if let Some(o) = s.as_object_mut() {
                    o.insert("note".into(), json!("concurrent-write"));
                }
            })
            .unwrap();
        });
        for h in handles {
            h.join().unwrap();
        }
        writer.join().unwrap();

        let after = store::load_state(&p);
        assert_eq!(model::ignored_keys(&after).len(), 4, "并发忽略不能丢失");
        assert_eq!(model::official_pending_count(&after), 0);
        assert!(
            after["knownPending"].as_array().unwrap().is_empty(),
            "忽略项不应留在基线"
        );
        assert!(
            after["meta"]["notifiedDeadlines"].as_object().unwrap().is_empty(),
            "并发写库不应把已清理的提醒去重记录写回来"
        );
        assert_eq!(after["note"], "concurrent-write");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn export_csv_has_rows() {
        let p = tmp_state_path("csv");
        let st = synthetic_state();
        store::save_state(&p, &st).unwrap();
        let rows = model::csv_rows(&st);
        assert!(rows.len() >= 5, "CSV 至少应包含表头与官方待办行");
        let csv = model::to_csv(&rows);
        assert!(csv.starts_with('\u{feff}'), "CSV 应带 BOM");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn time_zone_helpers() {
        assert_eq!(util::asia_date(0), "1970-01-01");
        // 固定时间戳 → Asia/Shanghai 日期换算
        assert_eq!(util::asia_date(1797647400000), "2026-12-19");
    }
}
