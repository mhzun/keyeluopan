// 课业罗盘 · 提醒（截止提醒 / 每日小结 / 新增待办）与后台自动同步调度、角标。
use crate::model;
use crate::store;
use crate::toast;
use crate::util::{asia_date, asia_hour_min, now_ms};
use crate::Ctx;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::Manager;

fn notifications_enabled(st: &Value) -> bool {
    st.get("settings")
        .and_then(|s| s.get("notifications"))
        .and_then(|x| x.as_bool())
        .unwrap_or(true)
}

/// 在 store 锁内发送并记录日志（调用方已在锁内完成忽略/待办校验）。
fn send_locked(
    ctx: &Ctx,
    st: &Value,
    title: &str,
    body: &str,
    tag: &str,
    nav: Option<toast::NavPayload>,
) {
    if !notifications_enabled(st) {
        append_notify_log(ctx, title, body, "disabled-by-settings");
        return;
    }
    match toast::show(ctx, title, body, tag, nav) {
        Ok(()) => append_notify_log(ctx, title, body, "ok"),
        Err(e) => append_notify_log(ctx, title, body, &format!("err:{e}")),
    }
}

/// 发送截止提醒：store 锁内二次确认待办仍存在且未被忽略，并与 ignore_todo 串行化。
/// 点击通知会跳转到该待办所属课程。
pub fn notify_deadline(ctx: &Ctx, key: &str, body: &str) {
    let tag = toast::todo_tag(key);
    let nav = toast::NavPayload {
        course_id: model::course_id_from_todo_key(key),
    };
    store::with_state(&ctx.state_path, |st| {
        if model::ignored_keys(st).contains(key) {
            append_notify_log(ctx, "截止提醒", body, "skipped:ignored");
            return;
        }
        if !model::official_todos(st).iter().any(|t| t.key == key) {
            append_notify_log(ctx, "截止提醒", body, "skipped:not-pending");
            return;
        }
        send_locked(ctx, st, "截止提醒", body, &tag, Some(nav));
    });
}

/// 发送每日小结：锁内用最新 state 重算待办数，为 0 则不发。
/// 点击通知跳到待办清单（聚合通知无单一课程）。
pub fn notify_digest(ctx: &Ctx) {
    store::with_state(&ctx.state_path, |st| {
        if !notifications_enabled(st) {
            append_notify_log(ctx, "今日待办小结", "", "disabled-by-settings");
            return;
        }
        let pending = model::official_pending_count(st);
        if pending == 0 {
            append_notify_log(ctx, "今日待办小结", "", "skipped:no-pending");
            return;
        }
        let body = format!("还有 {} 项官方待办未完成，记得安排时间处理。", pending);
        send_locked(
            ctx,
            st,
            "今日待办小结",
            &body,
            toast::TAG_DIGEST,
            Some(toast::NavPayload { course_id: None }),
        );
    });
}

/// 发送「有新的待办」：发送前在锁内按最新 state 过滤掉已忽略/已不存在的待办。
/// 点击通知跳到待办清单（聚合通知无单一课程）。
pub fn notify_new_pending(ctx: &Ctx, fresh: &[model::OfficialTodo]) {
    store::with_state(&ctx.state_path, |st| {
        if !notifications_enabled(st) {
            append_notify_log(ctx, "有新的待办", "", "disabled-by-settings");
            return;
        }
        let ign = model::ignored_keys(st);
        let pending: HashSet<String> = model::official_todos(st)
            .into_iter()
            .map(|t| t.key)
            .collect();
        let remaining: Vec<&model::OfficialTodo> = fresh
            .iter()
            .filter(|t| !ign.contains(&t.key) && pending.contains(&t.key))
            .collect();
        if remaining.is_empty() {
            append_notify_log(ctx, "有新的待办", "", "skipped:ignored");
            return;
        }
        let head: Vec<&str> = remaining.iter().take(3).map(|t| t.title.as_str()).collect();
        let body = format!("新增 {} 项待办：{}", remaining.len(), head.join("、"));
        send_locked(
            ctx,
            st,
            "有新的待办",
            &body,
            toast::TAG_NEW_PENDING,
            Some(toast::NavPayload { course_id: None }),
        );
    });
}

/// 用户忽略待办时清理通知中心里可能仍残留的相关 Toast。
pub fn clear_ignored_todo_toasts(key: &str) {
    toast::clear_for_todo(key);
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

enum PendingNotice {
    Deadline { key: String, body: String },
    Digest,
}

/// 截止提醒去重标记：新格式记录提醒时的 deadlineMs；兼容旧格式 bool / 字符串 / 数字。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum NotifiedMark {
    Deadline(i64),
    /// 旧版布尔 true：只表示「提醒过」，不区分截止时间
    LegacyDone,
}

fn parse_notified_mark(v: &Value) -> Option<NotifiedMark> {
    match v {
        Value::Bool(true) => Some(NotifiedMark::LegacyDone),
        Value::Bool(false) | Value::Null => None,
        _ => model::num_value(v).map(NotifiedMark::Deadline),
    }
}

fn parse_notified_map(st: &Value) -> HashMap<String, Option<NotifiedMark>> {
    st.get("meta")
        .and_then(|m| m.get("notifiedDeadlines"))
        .and_then(|x| x.as_object())
        .map(|o| {
            o.iter()
                .map(|(k, v)| (k.clone(), parse_notified_mark(v)))
                .collect()
        })
        .unwrap_or_default()
}

/// 该待办在当前截止时间下是否已经提醒过（截止时间变化后重新提醒）
fn already_notified(
    notified: &HashMap<String, Option<NotifiedMark>>,
    key: &str,
    deadline_ms: i64,
) -> bool {
    match notified.get(key) {
        Some(Some(NotifiedMark::Deadline(d))) => *d == deadline_ms,
        Some(Some(NotifiedMark::LegacyDone)) => true,
        _ => false,
    }
}

/// 计算本轮需要发送的截止提醒：(key, deadlineMs, 正文)。
fn due_deadline_notices(st: &Value, settings: &Value, now: i64) -> Vec<(String, i64, String)> {
    let lead_hours = settings
        .get("deadlineLeadHours")
        .and_then(model::num_value)
        .unwrap_or(72)
        .max(0);
    let due = model::deadlines_within(st, lead_hours, now);
    if due.is_empty() {
        return Vec::new();
    }
    let notified = parse_notified_map(st);
    let mut out = Vec::new();
    for t in &due {
        let Some(d) = t.deadline_ms else { continue };
        if already_notified(&notified, &t.key, d) {
            continue;
        }
        let remain_h = ((d - now) as f64 / 3_600_000.0).max(0.0);
        let body = format!(
            "「{}」（{}）将于约 {:.1} 小时后截止",
            t.title, t.course_name, remain_h
        );
        out.push((t.key.clone(), d, body));
    }
    out
}

/// 每日小结是否到点：开关开启、今天未发过、已过设定时间，且当前未忽略官方待办数 > 0。
pub(crate) fn digest_is_due(st: &Value, settings: &Value, last_digest: &str, now: i64) -> bool {
    let daily_on = settings
        .get("daily_digest")
        .and_then(|x| x.as_bool())
        .or_else(|| settings.get("dailyDigest").and_then(|x| x.as_bool()))
        .unwrap_or(true);
    if !daily_on || last_digest == asia_date(now) {
        return false;
    }
    let digest_time = settings
        .get("digestTime")
        .and_then(|x| x.as_str())
        .unwrap_or("20:00");
    let Some((h, m)) = parse_hhmm(digest_time) else {
        return false;
    };
    let (nh, nm) = asia_hour_min(now);
    let now_min = (nh as i64) * 60 + (nm as i64);
    let target = h * 60 + m;
    now_min >= target && model::official_pending_count(st) > 0
}

/// 检查截止提醒与每日小结：在 store 锁内基于最新 state 原子判定并写 meta 去重，
/// 发送阶段还会在锁内按最新 state 逐条复核 ignored / 待办数。
pub fn check_reminders(ctx: &Ctx) {
    let now = now_ms();
    let mut notices: Vec<PendingNotice> = Vec::new();
    let _ = store::mutate_checked(&ctx.state_path, |st| {
        if !notifications_enabled(st) {
            return false;
        }
        let settings = st.get("settings").cloned().unwrap_or(Value::Null);

        // 截止提醒（去重记录按 deadlineMs 比较，截止时间变化会重新提醒）
        let new_notified = due_deadline_notices(st, &settings, now);

        // 每日小结
        let last_digest = st
            .get("meta")
            .and_then(|m| m.get("lastDigestDate"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let today = asia_date(now);
        let digest_due = digest_is_due(st, &settings, &last_digest, now);

        if new_notified.is_empty() && !digest_due {
            return false;
        }

        // 落库 meta（同锁内基于最新状态，避免覆盖并发 ignore 对通知基线的修改）
        let meta = st
            .as_object_mut()
            .map(|o| o.entry("meta").or_insert(json!({})));
        if let Some(meta) = meta.and_then(|m| m.as_object_mut()) {
            if !new_notified.is_empty() {
                let nd = meta.entry("notifiedDeadlines").or_insert(json!({}));
                if !nd.is_object() {
                    *nd = json!({});
                }
                if let Some(nd) = nd.as_object_mut() {
                    for (k, deadline_ms, _) in &new_notified {
                        nd.insert(k.clone(), json!(deadline_ms));
                    }
                }
            }
            if digest_due {
                meta.insert("lastDigestDate".to_string(), json!(today));
            }
        }
        for (key, _, body) in new_notified {
            notices.push(PendingNotice::Deadline { key, body });
        }
        if digest_due {
            notices.push(PendingNotice::Digest);
        }
        true
    });

    // 发送阶段：notify_deadline / notify_digest 在 store 锁内按最新 state 再校验一次
    for n in notices {
        match n {
            PendingNotice::Deadline { key, body } => notify_deadline(ctx, &key, &body),
            PendingNotice::Digest => notify_digest(ctx),
        }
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
                .and_then(model::num_value)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn state_with_one_assignment(ignored: &[&str]) -> Value {
        json!({
            "ignored": ignored,
            "platforms": {
                "yuketang": {
                    "courses": [{
                        "courseId": "40000000",
                        "name": "示例课程",
                        "assignments": [{
                            "id": "40000137",
                            "name": "作业一",
                            "completed": false,
                            "deadlineIsDefault": false,
                            "deadlineMs": 1800000000000_i64
                        }],
                        "discussions": []
                    }]
                }
            }
        })
    }

    #[test]
    fn digest_requires_unignored_pending_and_schedule() {
        let settings = json!({ "dailyDigest": true, "digestTime": "00:00" });
        let now = 1_800_000_000_000_i64;
        let st = state_with_one_assignment(&[]);
        assert!(
            digest_is_due(&st, &settings, "", now),
            "有未忽略待办且到点应发小结"
        );
        let today = asia_date(now);
        assert!(
            !digest_is_due(&st, &settings, &today, now),
            "同一天已发过不应重复"
        );
        // 唯一待办被忽略 → 官方待办数为 0，绝不能发「还有 0 项…」
        let only_ignored = state_with_one_assignment(&["yt:assignment:40000000:40000137"]);
        assert!(!digest_is_due(&only_ignored, &settings, "", now));
        // 关闭每日小结
        let off = json!({ "dailyDigest": false, "digestTime": "00:00" });
        assert!(!digest_is_due(&st, &off, "", now));
    }

    #[test]
    fn ignored_todo_is_excluded_from_deadline_candidates() {
        let deadline = 1_800_000_000_000_i64;
        let now = deadline - 3_600_000; // 截止前 1 小时
        let st = state_with_one_assignment(&[]);
        let due = model::deadlines_within(&st, 72, now);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].key, "yt:assignment:40000000:40000137");

        let ignored = state_with_one_assignment(&["yt:assignment:40000000:40000137"]);
        assert!(
            model::deadlines_within(&ignored, 72, now).is_empty(),
            "已忽略待办不应进入截止提醒候选"
        );
        assert!(model::new_pending(&ignored).is_empty(), "已忽略待办不应被当成新增待办");
    }

    #[test]
    fn deadline_dedupe_tracks_deadline_change_and_tolerates_old_formats() {
        let deadline = 1_800_000_000_000_i64;
        let now = deadline - 3_600_000;
        let settings = json!({ "deadlineLeadHours": "72.0" });
        let key = "yt:assignment:40000000:40000137";

        let mut st = state_with_one_assignment(&[]);
        st["meta"] = json!({ "notifiedDeadlines": {} });
        assert_eq!(due_deadline_notices(&st, &settings, now).len(), 1, "首次应提醒");

        // 旧版扩展存的是字符串形式的 deadlineMs
        st["meta"]["notifiedDeadlines"] = json!({ key: deadline.to_string() });
        assert!(due_deadline_notices(&st, &settings, now).is_empty(), "同截止时间不重复提醒");

        // 新版存数值 deadlineMs
        st["meta"]["notifiedDeadlines"] = json!({ key: deadline });
        assert!(due_deadline_notices(&st, &settings, now).is_empty(), "数值格式同样去重");

        // 截止时间变化 → 重新提醒
        st["meta"]["notifiedDeadlines"] = json!({ key: deadline - 86_400_000_i64 });
        assert_eq!(
            due_deadline_notices(&st, &settings, now).len(),
            1,
            "截止时间变化后应重新提醒"
        );

        // 旧版 bool true 视为已提醒
        st["meta"]["notifiedDeadlines"] = json!({ key: true });
        assert!(due_deadline_notices(&st, &settings, now).is_empty());

        // 设置值解析容错：数字 / 小数字符串 / 0 / 非法值回退 72
        let strict = json!({ "deadlineLeadHours": 0 });
        assert!(due_deadline_notices(&st, &strict, now).is_empty(), "提前 0 小时不提醒");
        let decimal = json!({ "deadlineLeadHours": 0.5 });
        assert!(due_deadline_notices(&st, &decimal, now).is_empty(), "提前 0.5 小时、剩 1 小时不提醒");
        let bad = json!({ "deadlineLeadHours": "abc" });
        st["meta"]["notifiedDeadlines"] = json!({});
        assert_eq!(due_deadline_notices(&st, &bad, now).len(), 1, "非法设置回退默认 72");
    }
}
