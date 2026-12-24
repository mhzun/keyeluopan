// 课业罗盘 · 提醒（截止提醒 / 每日小结 / 新增待办）与后台自动同步调度、角标。
use crate::model;
use crate::store;
use crate::util::{asia_date, asia_hour_min, now_ms};
use crate::Ctx;
use serde_json::{json, Value};
use std::collections::HashMap;
use tauri::Manager;
use tauri_plugin_notification::NotificationExt;

/// 发送系统通知（受 settings.notifications 控制）
pub fn notify(ctx: &Ctx, title: &str, body: &str) {
    let st = store::load_state(&ctx.state_path);
    let enabled = st
        .get("settings")
        .and_then(|s| s.get("notifications"))
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    if !enabled {
        append_notify_log(ctx, title, body, "disabled-by-settings");
        return;
    }
    let res = ctx
        .app
        .notification()
        .builder()
        .title(title.to_string())
        .body(body.to_string())
        .show();
    match res {
        Ok(()) => append_notify_log(ctx, title, body, "ok"),
        Err(e) => append_notify_log(ctx, title, body, &format!("err:{e}")),
    }
}

fn append_notify_log(ctx: &Ctx, title: &str, body: &str, result: &str) {
    use std::io::Write;
    let path = ctx.data_dir.join("notify.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {} | {} | {}", crate::util::now_ms(), title, body.replace('\n', " "), result);
    }
}

fn parse_hhmm(s: &str) -> Option<(i64, i64)> {
    let mut it = s.split(':');
    let h = it.next()?.trim().parse::<i64>().ok()?;
    let m = it.next().unwrap_or("0").trim().parse::<i64>().ok()?;
    Some((h, m))
}

/// 检查截止提醒与每日小结；更新 meta 去重后落库。
pub fn check_reminders(ctx: &Ctx) {
    let st = store::load_state(&ctx.state_path);
    let settings = st.get("settings").cloned().unwrap_or(Value::Null);
    let notifications = settings
        .get("notifications")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    if !notifications {
        return;
    }
    let now = now_ms();
    let lead_hours = settings
        .get("deadlineLeadHours")
        .and_then(|x| x.as_i64())
        .unwrap_or(72);

    // 截止提醒
    let due = model::deadlines_within(&st, lead_hours, now);
    let notified: HashMap<String, i64> = st
        .get("meta")
        .and_then(|m| m.get("notifiedDeadlines"))
        .and_then(|x| x.as_object())
        .map(|o| o.iter().map(|(k, v)| (k.clone(), v.as_i64().unwrap_or(0))).collect())
        .unwrap_or_default();
    let mut new_notified: Vec<(String, String, i64)> = Vec::new();
    for t in &due {
        if !notified.contains_key(&t.key) {
            if let Some(d) = t.deadline_ms {
                let remain_h = ((d - now) as f64 / 3_600_000.0).max(0.0);
                let body = format!(
                    "「{}」（{}）将于约 {:.1} 小时后截止",
                    t.title, t.course_name, remain_h
                );
                new_notified.push((t.key.clone(), body, d));
            }
        }
    }

    // 每日小结
    let daily_on = settings
        .get("daily_digest")
        .and_then(|x| x.as_bool())
        .or_else(|| settings.get("dailyDigest").and_then(|x| x.as_bool()))
        .unwrap_or(true);
    let digest_time = settings
        .get("digestTime")
        .and_then(|x| x.as_str())
        .unwrap_or("20:00")
        .to_string();
    let last_digest = st
        .get("meta")
        .and_then(|m| m.get("lastDigestDate"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let today = asia_date(now);
    let mut digest_due = false;
    if daily_on && last_digest != today {
        if let Some((h, m)) = parse_hhmm(&digest_time) {
            let (nh, nm) = asia_hour_min(now);
            let now_min = (nh as i64) * 60 + (nm as i64);
            let target = h * 60 + m;
            let pending = model::official_pending_count(&st);
            if now_min >= target && pending > 0 {
                digest_due = true;
            }
        }
    }

    if new_notified.is_empty() && !digest_due {
        return;
    }

    // 落库 meta
    let mut need_save = false;
    let _ = store::mutate(&ctx.state_path, |s| {
        let meta = s
            .as_object_mut()
            .map(|o| o.entry("meta").or_insert(json!({})));
        if let Some(meta) = meta.and_then(|m| m.as_object_mut()) {
            if !new_notified.is_empty() {
                let nd = meta
                    .entry("notifiedDeadlines")
                    .or_insert(json!({}));
                if let Some(nd) = nd.as_object_mut() {
                    for (k, _, _) in &new_notified {
                        nd.insert(k.clone(), json!(now));
                    }
                }
            }
            if digest_due {
                meta.insert("lastDigestDate".to_string(), json!(today));
            }
        }
        need_save = true;
    });
    let _ = need_save;

    // 发送通知
    for (_, body, _) in &new_notified {
        notify(ctx, "截止提醒", body);
    }
    if digest_due {
        let pending = model::official_pending_count(&st);
        notify(
            ctx,
            "今日待办小结",
            &format!("还有 {} 项官方待办未完成，记得安排时间处理。", pending),
        );
    }
}

/// 后台调度：每 60 秒检查提醒；按 autoSyncMinutes 触发自动同步。
pub fn start_scheduler(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        // 启动后稍等，避免和界面首次加载抢资源
        std::thread::sleep(std::time::Duration::from_secs(30));
        let mut last_yt_ping: i64 = 0;
        loop {
            let ctx = match app.try_state::<Ctx>() {
                Some(s) => s.inner().clone(),
                None => break,
            };
            let now = now_ms();
            // 雨课堂会话保活：12h 滑动 Cookie，每 30 分钟一次轻量已授权请求续期；
            // 睡眠唤醒 / 重启开机后 now-last 远超间隔，会立即补一次；失效则自动用保存的 Auth 续期。
            if now - last_yt_ping >= 30 * 60_000 {
                last_yt_ping = now;
                let c = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    crate::login::yuketang_keepalive(&c).await;
                });
            }
            // 自动同步（异步执行）
            let st = store::load_state(&ctx.state_path);
            let minutes = st
                .get("settings")
                .and_then(|s| s.get("autoSyncMinutes"))
                .and_then(|x| x.as_i64())
                .unwrap_or(60);
            let last = st
                .get("syncedAt")
                .and_then(|x| x.as_i64())
                .unwrap_or(0);
            let should_sync = minutes > 0 && now - last >= minutes * 60_000 && !ctx.syncing.load(std::sync::atomic::Ordering::SeqCst);
            if should_sync {
                let c = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::sync::sync_platform(&c, &["yuketang".to_string(), "chaoxing".to_string()]).await;
                });
            }
            // 提醒检查
            check_reminders(&ctx);
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
    });
}

/// 角标数（官方待办数，忽略不计）。桌面端可据此更新托盘/标题。
pub fn badge_count(ctx: &Ctx) -> usize {
    let st = store::load_state(&ctx.state_path);
    model::official_pending_count(&st)
}
