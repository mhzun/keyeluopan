// 课业罗盘 · 桌面通知（Windows 原生 Toast）
// 解决两件事：
// 1. 点击 Toast 主动唤起并把主窗口带到前台（附 Activated 回调 → tray::show_main_window）；
// 2. 设置稳定的 group/tag 并支持按 tag 清理通知中心里的旧 Toast
//    （用户忽略待办后同步清掉可能仍残留的相关提醒）。
// 非 Windows 平台保留 tauri-plugin-notification 兜底。
use crate::Ctx;

/// 通知分组：同一应用的所有 Toast 都放这个 group，便于按 tag 精准清理。
pub const GROUP: &str = "compass";
pub const TAG_NEW_PENDING: &str = "new-pending";
pub const TAG_DIGEST: &str = "digest";

/// 把待办 key 稳定映射到 16 位十六进制 tag（Windows Toast Tag 限制 16 字符）。
pub fn todo_tag(key: &str) -> String {
    format!("{:016x}", fnv1a64(key.as_bytes()))
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// 点击通知后的跳转目标载荷。course_id 为前端课程 id（`yt-xxx` / `cx-xxx`）；
/// 为 None 表示「跳到待办清单」（小结 / 新增等待办聚合通知没有单一课程）。
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NavPayload {
    pub course_id: Option<String>,
}

/// 发送系统通知（受调用方的 settings.notifications 检查控制），tag 用于后续清理/更新。
/// nav 为点击通知后要跳转的目标（仅 Windows 原生 Toast 的点击回调会用到）。
pub fn show(ctx: &Ctx, title: &str, body: &str, tag: &str, nav: Option<NavPayload>) -> Result<(), String> {
    imp::show(ctx, title, body, tag, nav)
}

/// 一次性取出并清空通知点击后记录的跳转目标。
pub fn take_pending_navigation(ctx: &Ctx) -> Option<NavPayload> {
    let mut guard = ctx
        .pending_nav
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.take()
}

/// 用户忽略某个待办时：清掉该任务专属的截止提醒，以及可能包含该任务的汇总类通知。
pub fn clear_for_todo(key: &str) {
    clear_tag(&todo_tag(key));
    clear_tag(TAG_NEW_PENDING);
    clear_tag(TAG_DIGEST);
}

/// 按 tag 清理本应用通知中心里对应的 Toast（不考虑当前是否还在屏幕上）。
pub fn clear_tag(tag: &str) {
    #[cfg(windows)]
    {
        imp::remove_tag(tag);
    }
    #[cfg(not(windows))]
    {
        let _ = tag;
    }
}

#[cfg(windows)]
mod imp {
    use super::{NavPayload, GROUP};
    use std::collections::VecDeque;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use tauri::Emitter;
    use windows::core::{HSTRING, IInspectable, Interface};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{DateTime, IReference, PropertyValue, TypedEventHandler};
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    /// 通知中心保留 3 天，超过该时间的 Toast 对象已不可能被点击，可从保活队列淘汰。
    const KEEP_ALIVE_TTL: Duration = Duration::from_secs(3 * 86_400);
    /// 保活队列上限（放大上限避免长跑期间频繁丢弃仍可点击的 Toast，同时防止无限增长）。
    const KEEP_ALIVE_LIMIT: usize = 1024;

    struct LiveToast {
        _toast: ToastNotification,
        at: Instant,
    }

    /// 保持 ToastNotification 对象存活：点击事件（Activated）要在用户操作时仍能回调到处理器。
    /// 先清理超过 3 天的过期项，再限制队列长度上限。
    static LIVE_TOASTS: OnceLock<Mutex<VecDeque<LiveToast>>> = OnceLock::new();

    fn keep_alive(toast: ToastNotification) {
        let q = LIVE_TOASTS.get_or_init(|| Mutex::new(VecDeque::new()));
        let mut q = q.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        while let Some(front) = q.front() {
            if now.duration_since(front.at) >= KEEP_ALIVE_TTL {
                q.pop_front();
            } else {
                break;
            }
        }
        q.push_back(LiveToast {
            _toast: toast,
            at: now,
        });
        while q.len() > KEEP_ALIVE_LIMIT {
            q.pop_front();
        }
    }

    fn xml_escape(input: &str) -> String {
        let mut out = String::with_capacity(input.len() + 16);
        for ch in input.chars() {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&apos;"),
                // XML 1.0 不允许的控制字符直接丢弃
                c if (c as u32) < 0x20 && c != '\n' && c != '\r' && c != '\t' => {}
                c => out.push(c),
            }
        }
        out
    }

    fn toast_xml(title: &str, body: &str) -> String {
        format!(
            concat!(
                r#"<toast activationType="foreground"><visual>"#,
                r#"<binding template="ToastGeneric">"#,
                r#"<text>{}</text><text>{}</text>"#,
                r#"</binding></visual></toast>"#
            ),
            xml_escape(title),
            xml_escape(body)
        )
    }

    /// 让 Toast 在通知中心保留 3 天后自动过期，减少陈旧提醒残留。
    fn expiration_ref() -> Option<IReference<DateTime>> {
        let unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        // Windows FILETIME 纪元 1601-01-01（单位 100ns）
        let ticks = (unix_secs + 11_644_473_600 + 3 * 86_400) * 10_000_000;
        let insp = PropertyValue::CreateDateTime(DateTime {
            UniversalTime: ticks,
        })
        .ok()?;
        insp.cast::<IReference<DateTime>>().ok()
    }

    pub fn show(
        ctx: &crate::Ctx,
        title: &str,
        body: &str,
        tag: &str,
        nav: Option<NavPayload>,
    ) -> Result<(), String> {
        let xml = toast_xml(title, body);
        let doc = XmlDocument::new().map_err(|e| format!("toast xml init: {e}"))?;
        doc.LoadXml(&HSTRING::from(xml.as_str()))
            .map_err(|e| format!("toast xml load: {e}"))?;
        let toast = ToastNotification::CreateToastNotification(&doc)
            .map_err(|e| format!("toast create: {e}"))?;
        toast
            .SetTag(&HSTRING::from(tag))
            .map_err(|e| format!("toast set tag: {e}"))?;
        toast
            .SetGroup(&HSTRING::from(GROUP))
            .map_err(|e| format!("toast set group: {e}"))?;
        if let Some(exp) = expiration_ref() {
            let _ = toast.SetExpirationTime(&exp);
        }

        // 点击 Toast（正文或默认激活）→ 后台线程把主窗口显示/重建并置前，
        // 并向前端发 toast-navigate 事件跳转到对应课程（或待办清单）。
        let app = ctx.app.clone();
        let pending_nav = ctx.pending_nav.clone();
        let handler =
            TypedEventHandler::<ToastNotification, IInspectable>::new(move |_sender, _args| {
                let app2 = app.clone();
                let nav2 = nav.clone();
                let pending = pending_nav.clone();
                std::thread::spawn(move || {
                    // 先记录跳转目标再唤起主窗口：窗口被重建时前端可补取，不会丢事件
                    if let Some(n) = nav2 {
                        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
                        *guard = Some(n.clone());
                        drop(guard);
                        crate::tray::show_main_window(&app2);
                        let _ = app2.emit("toast-navigate", n);
                    } else {
                        crate::tray::show_main_window(&app2);
                    }
                });
                Ok(())
            });
        toast
            .Activated(&handler)
            .map_err(|e| format!("toast set activated handler: {e}"))?;

        let app_id = HSTRING::from(crate::identity::APP_USER_MODEL_ID);
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id)
            .map_err(|e| format!("toast notifier: {e}"))?;
        notifier
            .Show(&toast)
            .map_err(|e| format!("toast show: {e}"))?;
        keep_alive(toast);
        Ok(())
    }

    pub fn remove_tag(tag: &str) {
        let Ok(history) = ToastNotificationManager::History() else {
            return;
        };
        let _ = history.RemoveGroupedTagWithId(
            &HSTRING::from(tag),
            &HSTRING::from(GROUP),
            &HSTRING::from(crate::identity::APP_USER_MODEL_ID),
        );
    }
}

#[cfg(not(windows))]
mod imp {
    use super::NavPayload;
    use crate::Ctx;
    use tauri_plugin_notification::NotificationExt;

    pub fn show(
        ctx: &Ctx,
        title: &str,
        body: &str,
        _tag: &str,
        _nav: Option<NavPayload>,
    ) -> Result<(), String> {
        // 非 Windows 平台：tauri-plugin-notification 不支持保留点击回调，仅展示通知，忽略跳转载荷。
        ctx.app
            .notification()
            .builder()
            .title(title.to_string())
            .body(body.to_string())
            .show()
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn todo_tag_is_stable_16_hex_and_collision_resistant() {
        let a = todo_tag("yt:assignment:40000000:40000137");
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, todo_tag("yt:assignment:40000000:40000137"));
        assert_ne!(a, todo_tag("yt:assignment:40000000:40000274"));
        assert_ne!(a, todo_tag(""));
    }
}
