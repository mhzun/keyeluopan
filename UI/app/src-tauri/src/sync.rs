// 课业罗盘 · 同步引擎：雨课堂（JSON 接口）+ 学习通（页面/接口混合，尽力采集）
// 产出结构与 extension/data/seed.js 完全同构，前端 model.js 可直接消费。
use crate::http;
use crate::model;
use crate::util::now_ms;
use crate::{Ctx, Platform};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::Emitter;

const DEFAULT_DEADLINE_MS: i64 = 1801411199000;

/// 同一平台内并发抓取的课程数（过高可能被平台限流，过低则慢；4 路是速度与稳定的平衡点）
const COURSE_CONCURRENCY: usize = 4;

/// 发同步进度事件：前端侧边栏据此实时显示「某平台 x/y 门」，用户不必干等全部抓完。
fn emit_sync_progress(ctx: &Ctx, platform: &str, label: &str, phase: &str, done: usize, total: usize, course: &str) {
    let _ = ctx.app.emit(
        "sync-progress",
        json!({
            "platform": platform,
            "label": label,
            "phase": phase,
            "done": done,
            "total": total,
            "course": course,
        }),
    );
}

pub struct CollectOutcome {
    pub account: Value,
    pub courses: Vec<Value>,
    pub warnings: Vec<String>,
}

pub enum CollectError {
    LoginRequired(String),
    Other(String),
}

fn yt_headers(uv: &str) -> Vec<(String, String)> {
    // uv 为空时只带 xtbz：userinfo / courses-list 等入口接口实测不需要学校 id（与浏览器扩展同口径）；
    // 学校 id 在拿到课程列表后从 course.university_id 动态获取，仅用于逐课程接口。
    let mut h = vec![("xtbz".to_string(), "ykt".to_string())];
    if !uv.is_empty() {
        h.push(("university-id".to_string(), uv.to_string()));
        h.push(("uv-id".to_string(), uv.to_string()));
    }
    h
}

fn gv(v: &Value, k: &str) -> Value {
    v.get(k).cloned().unwrap_or(Value::Null)
}

fn js(v: &Value, k: &str) -> String {
    v.get(k).map(model::vstr).unwrap_or_default()
}

fn ji(v: &Value, k: &str) -> Option<i64> {
    v.get(k).and_then(|x| {
        x.as_i64()
            .or_else(|| x.as_f64().map(|f| f as i64))
            .or_else(|| x.as_str().and_then(|s| s.parse::<i64>().ok()))
    })
}

fn jb(v: &Value, k: &str) -> Option<bool> {
    v.get(k).and_then(|x| x.as_bool())
}

fn strip_html(s: &str) -> String {
    let re = regex::Regex::new(r"(?is)<[^>]+>").unwrap();
    let t = re.replace_all(s, " ");
    t.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn re_first(html: &str, pat: &str) -> Option<String> {
    regex::Regex::new(pat)
        .ok()
        .and_then(|re| re.captures(html))
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

fn re_all(html: &str, pat: &str) -> Vec<String> {
    regex::Regex::new(pat)
        .map(|re| {
            re.captures_iter(html)
                .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn unescape_amp(s: &str) -> String {
    s.replace("&amp;", "&")
}

/// 调试日志：写到 app data 目录的 sync-debug.log（排查采集问题时看）
fn dbg(ctx: &Ctx, msg: &str) {
    let path = ctx.data_dir.join("sync-debug.log");
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", crate::util::now_ms(), msg);
    }
}

// ==================================================================
// 雨课堂采集
// ==================================================================

fn yt_classify_leaf(leaf: &Value, val: Option<&Value>) -> Value {
    let ty = ji(leaf, "leaf_type").unwrap_or(-1);
    let type_label = match ty {
        0 => "视频",
        5 => "考核",
        6 => "作业",
        7 => "练习/试卷",
        8 => "课堂",
        9 => "考试/练习",
        _ => "其他",
    };
    let deadline_ms = leaf.get("score_deadline").cloned().unwrap_or(Value::Null);
    let deadline_is_default = ji(leaf, "score_deadline") == Some(DEFAULT_DEADLINE_MS);
    let mut out = json!({
        "id": gv(leaf, "id"),
        "leafinfoId": gv(leaf, "leafinfo_id"),
        "name": clean_name(&js(leaf, "name")),
        "type": ty,
        "typeLabel": type_label,
        "isScore": jb(leaf, "is_score").unwrap_or(false),
        "deadlineMs": deadline_ms,
        "deadlineIsDefault": deadline_is_default,
        "completed": false,
        "status": "undone",
        "statusLabel": if ty == 8 { "未签到" } else { "未完成" },
        "score": Value::Null,
        "scoreText": Value::Null,
        "schedule": val.cloned().unwrap_or(Value::Null),
        "hasObjectSchedule": false,
    });
    let set = |o: &mut Value, k: &str, v: Value| {
        if let Some(m) = o.as_object_mut() {
            m.insert(k.to_string(), v);
        }
    };
    match val {
        Some(Value::Number(n)) if n.as_i64() == Some(1) => {
            set(&mut out, "completed", json!(true));
            set(&mut out, "status", json!("done"));
            set(&mut out, "statusLabel", json!(if ty == 8 { "已签到" } else { "已完成" }));
        }
        Some(v) if v.is_object() => {
            set(&mut out, "hasObjectSchedule", json!(true));
            let total = ji(v, "total").unwrap_or(0);
            let done = ji(v, "done").unwrap_or(0);
            let score = v.get("score").cloned().unwrap_or(Value::Null);
            if v.get("status").is_some() {
                let st = ji(v, "status").unwrap_or(0);
                set(&mut out, "score", score.clone());
                match st {
                    1 => {
                        set(&mut out, "completed", json!(false));
                        set(&mut out, "status", json!("not_started"));
                        set(&mut out, "statusLabel", json!("未开始"));
                    }
                    3 => {
                        set(&mut out, "completed", json!(true));
                        set(&mut out, "status", json!("submitted_pending"));
                        set(&mut out, "statusLabel", json!("待批阅"));
                        set(&mut out, "scoreText", json!("--"));
                    }
                    4 => {
                        let sc = model::vstr(&score);
                        set(&mut out, "completed", json!(true));
                        set(&mut out, "status", json!("submitted"));
                        set(&mut out, "statusLabel", json!("已提交"));
                        set(&mut out, "scoreText", json!(format!("{}+", if sc.is_empty() { "0".to_string() } else { sc })));
                    }
                    5 => {
                        let sc = model::vstr(&score);
                        set(&mut out, "completed", json!(true));
                        set(&mut out, "status", json!("graded"));
                        set(&mut out, "statusLabel", json!("已完成"));
                        set(&mut out, "scoreText", json!(if sc.is_empty() { "--".to_string() } else { sc }));
                    }
                    _ => {
                        let completed = total > 0 && done >= total;
                        set(&mut out, "completed", json!(completed));
                        set(&mut out, "status", json!(if completed { "done" } else { "undone" }));
                        set(&mut out, "statusLabel", json!(if completed { "已完成" } else { "未完成" }));
                    }
                }
            } else {
                let completed = total > 0 && done >= total;
                set(&mut out, "completed", json!(completed));
                set(&mut out, "status", json!(if completed { "practice_done" } else { "practice_undone" }));
                set(
                    &mut out,
                    "statusLabel",
                    json!(if completed { "已完成" } else if done > 0 { "进行中" } else { "未完成" }),
                );
            }
        }
        _ => {}
    }
    out
}

fn clean_name(s: &str) -> String {
    s.replace(['\u{200b}', '\u{200c}', '\u{200d}', '\u{feff}'], "")
        .trim()
        .to_string()
}

#[derive(Clone)]
struct YtMe {
    name: String,
    number: String,
}

fn yt_match_me(comment: &Value, me: &YtMe, comment_uid: Option<i64>) -> bool {
    if let Some(cu) = comment_uid {
        if ji(comment, "user_id") == Some(cu) {
            return true;
        }
        if let Some(ui) = comment.get("user_info") {
            if ji(ui, "user_id") == Some(cu) {
                return true;
            }
        }
    }
    if let Some(ui) = comment.get("user_info") {
        let num = js(ui, "school_number");
        if !me.number.is_empty() && !num.is_empty() && num == me.number {
            return true;
        }
        if me.number.is_empty() && !me.name.is_empty() && js(ui, "name") == me.name {
            return true;
        }
    }
    false
}

async fn yt_find_comment_uid(ctx: &Ctx, uv: &str, cid: &str, topic_id: &str, me: &YtMe) -> Option<i64> {
    let url = format!(
        "https://www.yuketang.cn/v/discussion/v2/student/comment/info/?classroom_id={}&topic_id={}",
        cid, topic_id
    );
    let j = http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(uv)).await.ok()?;
    let d = j.get("data").cloned().unwrap_or(Value::Null);
    for key in ["commented", "have_not_comment", "await_comment"] {
        if let Some(arr) = d.get(key).and_then(|x| x.as_array()) {
            for x in arr {
                let hit = (!me.number.is_empty() && js(x, "number") == me.number)
                    || (me.number.is_empty() && !me.name.is_empty() && js(x, "name") == me.name);
                if hit {
                    if let Some(id) = ji(x, "id") {
                        return Some(id);
                    }
                }
            }
        }
    }
    None
}

pub async fn collect_yuketang(ctx: &Ctx) -> Result<CollectOutcome, CollectError> {
    // 用户
    let uj = http::get_json(
        ctx,
        Platform::Yuketang,
        "https://www.yuketang.cn/v2/api/web/userinfo",
        &yt_headers(""),
    )
    .await
    .map_err(CollectError::Other)?;
    let me_v = uj
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|a| a.first())
        .cloned();
    let me_v = match me_v {
        Some(v) if !v.is_null() => v,
        _ => return Err(CollectError::LoginRequired("雨课堂登录状态已失效，请扫码登录".to_string())),
    };
    let me = YtMe {
        name: js(&me_v, "name"),
        number: js(&me_v, "school_number"),
    };
    let my_user_id = ji(&me_v, "user_id");

    // 课程列表
    let cj = http::get_json(
        ctx,
        Platform::Yuketang,
        "https://www.yuketang.cn/v2/api/web/courses/list?identity=2",
        &yt_headers(""),
    )
    .await
    .map_err(CollectError::Other)?;
    let list = cj
        .get("data")
        .and_then(|d| d.get("list"))
        .and_then(|l| l.as_array())
        .cloned();
    let list = match list {
        Some(l) => l,
        None => {
            return Err(CollectError::LoginRequired(
                "读取雨课堂课程列表失败，登录状态可能已失效".to_string(),
            ))
        }
    };

    // uv
    let mut uv = String::new();
    for c in &list {
        if let Some(u) = c.get("course").and_then(|x| x.get("university_id")) {
            let s = model::vstr(u);
            if !s.is_empty() {
                uv = s;
                break;
            }
        }
    }

    let total = list.len();
    emit_sync_progress(ctx, "yuketang", "雨课堂", "start", 0, total, "");

    // 我的评论 uid：并发任务共享，只探测一次（短临界区，绝不持锁跨 await）
    let comment_uid: Arc<std::sync::Mutex<Option<i64>>> = Arc::new(std::sync::Mutex::new(None));
    let done_count = Arc::new(AtomicUsize::new(0));
    let sem = Arc::new(tokio::sync::Semaphore::new(COURSE_CONCURRENCY));
    let mut set = tokio::task::JoinSet::new();
    for (idx, item) in list.iter().enumerate() {
        let ctx2 = ctx.clone();
        let item = item.clone();
        let uv2 = uv.clone();
        let me2 = me.clone();
        let cu = comment_uid.clone();
        let dc = done_count.clone();
        let sm = sem.clone();
        set.spawn(async move {
            let _permit = sm.acquire().await.expect("同步信号量");
            let ctx = &ctx2;
            let item = &item;
            let uv = &uv2;
            let me = &me2;
            let mut warnings: Vec<String> = Vec::new();
        let cid_v = gv(item, "classroom_id");
        let cid = model::vstr(&cid_v);
        let course_url = format!(
            "https://www.yuketang.cn/v2/web/studentLog/{}?university_id={}&platform_id=3&classroom_id={}&content_url=&tab=content",
            cid, uv, cid
        );
        let discuss_url = format!(
            "https://www.yuketang.cn/v2/web/studentLog/{}?university_id={}&platform_id=3&classroom_id={}&content_url=&tab=discuss",
            cid, uv, cid
        );
        let mut course = Map::new();
        course.insert("id".into(), json!(format!("yt-{}", cid)));
        course.insert("platform".into(), json!("yuketang"));
        course.insert("courseId".into(), json!(cid));
        course.insert("classroomId".into(), cid_v.clone());
        course.insert(
            "name".into(),
            json!(item
                .get("course")
                .and_then(|c| c.get("name"))
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("课程 {}", cid))),
        );
        course.insert(
            "teacher".into(),
            json!(item
                .get("teacher")
                .and_then(|t| t.get("name"))
                .and_then(|x| x.as_str())
                .unwrap_or("")),
        );
        course.insert("className".into(), json!(""));
        course.insert("courseSign".into(), json!(""));
        course.insert("sku".into(), Value::Null);
        course.insert("url".into(), json!(course_url));
        course.insert("discussUrl".into(), json!(discuss_url));
        course.insert("progress".into(), json!(0));
        course.insert("score".into(), json!(0));
        course.insert("unitDone".into(), json!(0));
        course.insert("unitTotal".into(), json!(0));
        course.insert("chapters".into(), json!([]));
        course.insert("assignments".into(), json!([]));
        course.insert("discussions".into(), json!([]));
        course.insert("announcements".into(), json!([]));
        course.insert("discussionEnabled".into(), json!(true));

        // 课堂信息
        let sign;
        let sku;
        {
            let url = format!("https://www.yuketang.cn/v2/api/web/classrooms/{}?role=5", cid);
            match http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(&uv)).await {
                Ok(cls) => {
                    let cd = cls.get("data").cloned().unwrap_or(Value::Null);
                    sign = {
                        let s = js(&cd, "course_sign");
                        if s.is_empty() {
                            js(item, "course_sign")
                        } else {
                            s
                        }
                    };
                    sku = ji(&cd, "free_sku_id").or_else(|| ji(item, "free_sku_id"));
                    if !js(&cd, "course_name").is_empty() {
                        course.insert("name".into(), json!(js(&cd, "course_name")));
                    }
                    if !js(&cd, "teacher_name").is_empty() {
                        course.insert("teacher".into(), json!(js(&cd, "teacher_name")));
                    }
                    if !js(&cd, "name").is_empty() {
                        course.insert("className".into(), json!(js(&cd, "name")));
                    }
                    if let Some(disc) = cd
                        .get("settings")
                        .and_then(|s| s.get("discussion"))
                        .and_then(|x| x.as_bool())
                    {
                        if !disc {
                            course.insert("discussionEnabled".into(), json!(false));
                        }
                    }
                    course.insert("courseSign".into(), json!(sign));
                    course.insert("sku".into(), sku.map(|s| json!(s)).unwrap_or(Value::Null));
                }
                Err(e) => {
                    course.insert("error".into(), json!(e.clone()));
                    warnings.push(format!("{}：{}", js(item, "name"), e));
                    sign = String::new();
                    sku = None;
                }
            }
        }

        // 章节 + 完成状态
        if !sign.is_empty() {
            let q = format!("term=latest&uv_id={}&classroom_id={}", uv, cid);
            let chap_url = format!(
                "https://www.yuketang.cn/mooc-api/v1/lms/learn/course/chapter?cid={}&sign={}&{}",
                cid,
                urlenc(&sign),
                q
            );
            let sched_url = format!(
                "https://www.yuketang.cn/mooc-api/v1/lms/learn/course/schedule?cid={}&sign={}&{}",
                cid,
                urlenc(&sign),
                q
            );
            let chap = http::get_json(ctx, Platform::Yuketang, &chap_url, &yt_headers(&uv)).await;
            let sched = http::get_json(ctx, Platform::Yuketang, &sched_url, &yt_headers(&uv)).await;
            if let (Ok(chap), Ok(sched)) = (chap, sched) {
                let schedules = sched
                    .get("data")
                    .and_then(|d| d.get("leaf_schedules"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let chapters = chap
                    .get("data")
                    .and_then(|d| d.get("course_chapter"))
                    .and_then(|c| c.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut chapters_out: Vec<Value> = Vec::new();
                let mut assignments: Vec<Value> = Vec::new();
                for ch in &chapters {
                    let mut leaves_out: Vec<Value> = Vec::new();
                    if let Some(items) = ch.get("section_leaf_list").and_then(|l| l.as_array()) {
                        for item in items {
                            // section_leaf_list 里的项有两种形态：
                            //  1)「节」容器：带嵌套 leaf_list，真正的任务点（视频/作业等）在其内；
                            //  2) 直接任务点叶子：带 leaf_type、无 leaf_list。
                            // 必须展开容器，否则会拿「节 id」去查 leaf_schedules（永远查不到，
                            // 因为该表以真实任务点 id 为键），导致视频全部显示「未完成」，
                            // 而平台侧与 unit_progress 实为已完成。
                            let leaf_list: Vec<&Value> = match item.get("leaf_list").and_then(|l| l.as_array()) {
                                Some(inner) => inner.iter().collect(),
                                None => vec![item],
                            };
                            for leaf in leaf_list {
                                let lid = model::vstr(&gv(leaf, "id"));
                                let raw = schedules.get(&lid);
                                let classified = yt_classify_leaf(leaf, raw);
                                if classified
                                    .get("hasObjectSchedule")
                                    .and_then(|x| x.as_bool())
                                    .unwrap_or(false)
                                {
                                    assignments.push(classified.clone());
                                }
                                leaves_out.push(classified);
                            }
                        }
                    }
                    chapters_out.push(json!({
                        "name": ch.get("name").and_then(|x| x.as_str()).unwrap_or("未分类"),
                        "leaves": leaves_out,
                    }));
                }
                course.insert("chapters".into(), json!(chapters_out));
                course.insert("assignments".into(), json!(assignments));
            } else {
                let e = "章节或完成状态获取失败".to_string();
                course.insert("error".into(), json!(e.clone()));
                warnings.push(format!("{}：{}", js(item, "name"), e));
            }
        }

        // 学习统计
        if let Some(sku_i) = sku {
            let url = format!(
                "https://www.yuketang.cn/c27/online_courseware/course/classroom/{}/{}/study_stat/?classroom_id={}&term=latest&uv_id={}",
                cid, sku_i, cid, uv
            );
            if let Ok(stat) = http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(&uv)).await {
                let sd = stat.get("data").cloned().unwrap_or(Value::Null);
                course.insert("progress".into(), json!(ji(&sd, "study_progress").unwrap_or(0)));
                course.insert("score".into(), json!(ji(&sd, "score").unwrap_or(0)));
                course.insert(
                    "unitDone".into(),
                    json!(sd.get("unit_progress").and_then(|u| u.get("completed")).and_then(|x| x.as_i64()).unwrap_or(0)),
                );
                course.insert(
                    "unitTotal".into(),
                    json!(sd.get("unit_progress").and_then(|u| u.get("total")).and_then(|x| x.as_i64()).unwrap_or(0)),
                );
            }
        }

        // 讨论区
        let discussion_enabled = course.get("discussionEnabled").and_then(|x| x.as_bool()).unwrap_or(true);
        let mut discussions: Vec<Value> = Vec::new();
        if discussion_enabled {
            let mut topics: Vec<Value> = Vec::new();
            let mut offset = 0i64;
            for _page in 0..20 {
                let url = format!(
                    "https://www.yuketang.cn/v/discussion/v2/topics/?limit=100&offset={}&cid={}&ol=1&rank=1&name=",
                    offset, cid
                );
                match http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(&uv)).await {
                    Ok(j) => {
                        let results = j
                            .get("data")
                            .and_then(|d| d.get("results"))
                            .and_then(|r| r.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let count = j
                            .get("data")
                            .and_then(|d| d.get("count"))
                            .and_then(|c| c.as_i64())
                            .unwrap_or(0);
                        let n = results.len() as i64;
                        topics.extend(results);
                        offset += n;
                        if n == 0 || n < 100 || offset >= count {
                            break;
                        }
                    }
                    Err(e) => {
                        course.insert("discussionsError".into(), json!(e.clone()));
                        warnings.push(format!("{} 讨论区：{}", js(item, "name"), e));
                        break;
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            }
            for t in &topics {
                let tid = model::vstr(&gv(t, "id"));
                if !tid.is_empty() && cu.lock().map(|g| g.is_none()).unwrap_or(false) {
                    if let Some(uid) = yt_find_comment_uid(ctx, &uv, &cid, &tid, &me).await {
                        if let Ok(mut g) = cu.lock() {
                            if g.is_none() {
                                *g = Some(uid);
                            }
                        }
                    }
                }
                let comment_uid = cu.lock().map(|g| *g).unwrap_or(None);
                let mut my_comments: Vec<Value> = Vec::new();
                let mut fetched = 0i64;
                let mut reported = ji(t, "commented").unwrap_or(0);
                let mut off = 0i64;
                for _p in 0..20 {
                    let url = format!(
                        "https://www.yuketang.cn/v/discussion/v2/comment/list/{}/?cid={}&limit=100&offset={}",
                        tid, cid, off
                    );
                    match http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(&uv)).await {
                        Ok(j) => {
                            let results = j
                                .get("data")
                                .and_then(|d| d.get("results"))
                                .and_then(|r| r.as_array())
                                .cloned()
                                .unwrap_or_default();
                            if let Some(cnt) = j.get("data").and_then(|d| d.get("count")).and_then(|c| c.as_i64()) {
                                reported = cnt;
                            }
                            let n = results.len() as i64;
                            fetched += n;
                            walk_comments(&results, &me, comment_uid, &mut my_comments);
                            off += n;
                            if n == 0 || n < 100 || off >= reported {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                }
                let content = t.get("content").cloned().unwrap_or(Value::Null);
                let snippet = {
                    let app_text = js(&content, "app_text");
                    if app_text.is_empty() {
                        strip_html(&js(&content, "text"))
                    } else {
                        app_text
                    }
                };
                discussions.push(json!({
                    "id": gv(t, "id"),
                    "title": clean_name(&js(t, "topic_name")).chars().take(200).collect::<String>(),
                    "publishTimeMs": gv(t, "publish_time"),
                    "topicType": t.get("topic_type").cloned().unwrap_or(Value::Null),
                    "commentCount": fetched,
                    "commentsReported": reported,
                    "iCommented": !my_comments.is_empty(),
                    "myComments": my_comments,
                    "contentSnippet": snippet.chars().take(200).collect::<String>(),
                    "url": discuss_url,
                }));
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        }
        course.insert("discussions".into(), json!(discussions));

        let course_val = Value::Object(course);
        let n = dc.fetch_add(1, Ordering::SeqCst) + 1;
        emit_sync_progress(ctx, "yuketang", "雨课堂", "course", n, total, &js(&course_val, "name"));
        (idx, course_val, warnings)
        });
    }

    // 归并并发结果（保持课程列表原顺序）
    let mut warnings: Vec<String> = Vec::new();
    let mut collected: Vec<(usize, Value, Vec<String>)> = Vec::new();
    while let Some(j) = set.join_next().await {
        match j {
            Ok(t) => collected.push(t),
            Err(e) => warnings.push(format!("雨课堂课程采集任务异常：{}", e)),
        }
    }
    collected.sort_by_key(|(i, _, _)| *i);
    let mut courses: Vec<Value> = Vec::with_capacity(collected.len());
    for (_, c, w) in collected {
        warnings.extend(w);
        courses.push(c);
    }

    // 公告：第二轮并发抓取（此时 comment_uid 基本已确定，已读判定口径与旧版一致）
    let cu_final = comment_uid.lock().map(|g| *g).unwrap_or(None);
    let ann_done = Arc::new(AtomicUsize::new(0));
    let ann_sem = Arc::new(tokio::sync::Semaphore::new(COURSE_CONCURRENCY));
    let ann_total = courses.len();
    let mut aset = tokio::task::JoinSet::new();
    for (idx, course) in courses.into_iter().enumerate() {
        let ctx2 = ctx.clone();
        let uv3 = uv.clone();
        let ad = ann_done.clone();
        let asm = ann_sem.clone();
        aset.spawn(async move {
            let _permit = asm.acquire().await.expect("同步信号量");
            let ctx = &ctx2;
            let uv = &uv3;
            let mut course = course;
            let mut warnings: Vec<String> = Vec::new();
        let cid = js(&course, "courseId");
        let discuss_url = js(&course, "discussUrl");
        let course_name = js(&course, "name");
        let mut anns: Vec<Value> = Vec::new();
        let mut offset = 0i64;
        let mut failed = false;
        for _p in 0..10 {
            let url = format!(
                "https://www.yuketang.cn/v/discussion/v2/announcements/?cid={}&limit=100&offset={}",
                cid, offset
            );
            match http::get_json(ctx, Platform::Yuketang, &url, &yt_headers(&uv)).await {
                Ok(j) => {
                    let mut results = j
                        .get("data")
                        .and_then(|d| d.get("results"))
                        .and_then(|r| r.as_array())
                        .cloned()
                        .unwrap_or_default();
                    if results.is_empty() {
                        if let Some(arr) = j
                            .get("data")
                            .and_then(|d| d.get("data"))
                            .and_then(|d| d.as_array())
                        {
                            results = arr.clone();
                        }
                    }
                    let n = results.len() as i64;
                    for a in &results {
                        let content = a.get("content").cloned().unwrap_or(Value::Null);
                        let text = {
                            let at = js(&content, "app_text");
                            if at.is_empty() {
                                strip_html(&js(&content, "text"))
                            } else {
                                at
                            }
                        };
                        let read_users: Vec<i64> = a
                            .get("read_users")
                            .and_then(|r| r.as_array())
                            .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect())
                            .unwrap_or_default();
                        let read = cu_final.map(|cu| read_users.contains(&cu));
                        let mut attachments: Vec<Value> = Vec::new();
                        if let Some(list) = content.get("accessory_list").and_then(|x| x.as_array()) {
                            for f in list {
                                attachments.push(json!({
                                    "name": js(f, "file_name"),
                                    "url": js(f, "file_url"),
                                    "size": js(f, "file_size"),
                                    "type": js(f, "file_type"),
                                }));
                            }
                        }
                        let publisher = {
                            let p = js(a, "publisher_name");
                            if p.is_empty() {
                                a.get("user_info")
                                    .and_then(|u| u.get("name"))
                                    .map(|x| x.as_str().unwrap_or("").to_string())
                                    .unwrap_or_default()
                            } else {
                                p
                            }
                        };
                        anns.push(json!({
                            "id": gv(a, "id"),
                            "title": clean_name(&js(a, "topic_name")),
                            "publishTimeMs": a.get("publish_time").cloned().unwrap_or(Value::Null),
                            "publisher": publisher,
                            "read": read.map(|r| json!(r)).unwrap_or(Value::Null),
                            "readCount": read_users.len(),
                            "text": text,
                            "attachments": attachments,
                            "url": discuss_url,
                        }));
                    }
                    offset += n;
                    if n == 0 || n < 100 {
                        break;
                    }
                }
                Err(e) => {
                    course.as_object_mut().map(|o| o.insert("announcementsError".into(), json!(e.clone())));
                    failed = true;
                    warnings.push(format!("{} 公告：{}", course_name, e));
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
        let _ = failed;
        course.as_object_mut().map(|o| o.insert("announcements".into(), json!(anns)));
        let n = ad.fetch_add(1, Ordering::SeqCst) + 1;
        let cname = js(&course, "name");
        emit_sync_progress(ctx, "yuketang", "雨课堂", "ann", n, ann_total, &cname);
        (idx, course, warnings)
        });
    }

    // 归并公告结果
    let mut ann_collected: Vec<(usize, Value, Vec<String>)> = Vec::new();
    while let Some(j) = aset.join_next().await {
        match j {
            Ok(t) => ann_collected.push(t),
            Err(e) => warnings.push(format!("雨课堂公告采集任务异常：{}", e)),
        }
    }
    ann_collected.sort_by_key(|(i, _, _)| *i);
    let mut courses: Vec<Value> = Vec::with_capacity(ann_collected.len());
    for (_, c, w) in ann_collected {
        warnings.extend(w);
        courses.push(c);
    }
    emit_sync_progress(ctx, "yuketang", "雨课堂", "done", total, total, "");

    Ok(CollectOutcome {
        account: json!({
            "userId": my_user_id.map(|x| json!(x)).unwrap_or(Value::Null),
            "commentUserId": comment_uid.lock().map(|g| *g).unwrap_or(None).map(|x| json!(x)).unwrap_or(Value::Null),
            "universityId": uv.parse::<i64>().unwrap_or(0),
            "name": me.name,
            "schoolNumber": me.number,
        }),
        courses,
        warnings,
    })
}

fn walk_comments(list: &[Value], me: &YtMe, comment_uid: Option<i64>, out: &mut Vec<Value>) {
    for c in list {
        if c.get("deleted").and_then(|x| x.as_bool()) != Some(true) && yt_match_me(c, me, comment_uid) {
            let content = c.get("content").cloned().unwrap_or(Value::Null);
            let text = {
                let at = js(&content, "app_text");
                if at.is_empty() {
                    strip_html(&js(&content, "text"))
                } else {
                    at
                }
            };
            out.push(json!({
                "id": gv(c, "id"),
                "text": text.chars().take(200).collect::<String>(),
                "score": c.get("score").cloned().unwrap_or(Value::Null),
                "timeMs": gv(c, "create_time"),
            }));
        }
        if let Some(replys) = c.get("replys").and_then(|r| r.as_array()) {
            if !replys.is_empty() {
                walk_comments(replys, me, comment_uid, out);
            }
        }
    }
}

// ==================================================================
// 学习通采集（尽力而为）
// ==================================================================

pub async fn collect_chaoxing(ctx: &Ctx) -> Result<CollectOutcome, CollectError> {
    // 个人空间
    let base = http::request(
        ctx,
        Platform::Chaoxing,
        "GET",
        "https://i.chaoxing.com/base",
        &[],
        None,
    )
    .await
    .map_err(CollectError::Other)?;
    if base.final_url.contains("passport") || base.final_url.contains("/login") {
        return Err(CollectError::LoginRequired("学习通登录已失效，请扫码登录".to_string()));
    }
    let base_html = base.text();
    dbg(ctx, &format!("chaoxing base status={} final={} len={}", base.status, base.final_url, base_html.len()));
    let name = re_first(&base_html, r#"(?is)<p[^>]*class="[^"]*user-name[^"]*"[^>]*>([^<]+)</p>"#)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let school_name = re_first(&base_html, r#"(?is)<[^>]*id="siteName"[^>]*>([^<]+)<"#)
        .map(|s| {
            let s = s.trim().to_string();
            s.trim_end_matches(|c| c == '（' || c == '(').to_string()
        })
        .unwrap_or_default();
    let interaction = re_first(
        &base_html,
        r#"(https?://mooc2-ans\.chaoxing\.com/visit/interaction\?s=[A-Za-z0-9]+)"#,
    )
    .map(|s| unescape_amp(&s));
    let interaction = match interaction {
        Some(u) => u,
        None => {
            return Err(CollectError::LoginRequired(
                "未找到学习通课程入口，请确认已登录学习通后重试".to_string(),
            ))
        }
    };

    // 课程列表
    let inter = http::request(ctx, Platform::Chaoxing, "GET", &interaction, &[], None)
        .await
        .map_err(CollectError::Other)?;
    let inter_html = inter.text();
    // 课程列表：interaction 页的列表由 JS 渲染，原始 HTML 容器为空；
    // 真实数据在 /mooc2-ans/visit/courselistdata?fid=&courseType=1 返回的 HTML 片段里。
    let fid = re_first(&inter_html, r#"fid=(\d+)"#).unwrap_or_default();
    let list_url = if fid.is_empty() {
        "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata?courseType=1".to_string()
    } else {
        format!("https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata?fid={fid}&courseType=1")
    };
    let list = http::request(ctx, Platform::Chaoxing, "GET", &list_url, &[], None)
        .await
        .map_err(CollectError::Other)?;
    dbg(ctx, &format!("chaoxing fid={} list_url={} status={} len={}", fid, list_url, list.status, list.text().len()));
    let hrefs = re_all(&list.text(), r#"(?is)href="([^"]*stucoursemiddle[^"]*)""#);
    let hrefs = if hrefs.is_empty() {
        // 兜底：若平台改回服务端直出列表，再扫一遍 interaction 页
        re_all(&inter_html, r#"(?is)href="([^"]*stucoursemiddle[^"]*)""#)
    } else {
        hrefs
    };

    // 预解析课程链接：缺 courseid 的跳过、按 courseid 去重（与旧串行逻辑一致）
    let mut inputs: Vec<(String, String)> = Vec::new();
    {
        let mut seen = std::collections::HashSet::new();
        for raw_href in &hrefs {
            let href = unescape_amp(raw_href);
            let mut cid = String::new();
            if let Ok(u) = reqwest::Url::parse(&href) {
                for (k, v) in u.query_pairs() {
                    if k == "courseid" || k == "courseId" {
                        cid = v.to_string();
                    }
                }
            }
            if cid.is_empty() || !seen.insert(cid.clone()) {
                continue;
            }
            inputs.push((href, cid));
        }
    }

    let total = inputs.len();
    emit_sync_progress(ctx, "chaoxing", "学习通", "start", 0, total, "");
    let done_count = Arc::new(AtomicUsize::new(0));
    let sem = Arc::new(tokio::sync::Semaphore::new(COURSE_CONCURRENCY));
    let mut set = tokio::task::JoinSet::new();
    for (idx, (href, _cid0)) in inputs.into_iter().enumerate() {
        let ctx2 = ctx.clone();
        let dc = done_count.clone();
        let sm = sem.clone();
        set.spawn(async move {
            let _permit = sm.acquire().await.expect("同步信号量");
            let ctx = &ctx2;
            let mut warnings: Vec<String> = Vec::new();
        dbg(ctx, &format!("chaoxing href {}", href.chars().take(90).collect::<String>()));
        let (mut course_id, mut clazzid, mut cpi) = (String::new(), String::new(), String::new());
        if let Ok(u) = reqwest::Url::parse(&href) {
            for (k, v) in u.query_pairs() {
                match k.as_ref() {
                    "courseid" | "courseId" => course_id = v.to_string(),
                    "clazzid" | "classId" => clazzid = v.to_string(),
                    "cpi" => cpi = v.to_string(),
                    _ => {}
                }
            }
        }
        if course_id.is_empty() {
            return (idx, None, None, String::new(), warnings);
        }
        // 打开课程主页（跟随到 stu 页）
        let stu = match http::request(ctx, Platform::Chaoxing, "GET", &href, &[], None).await {
            Ok(r) => r,
            Err(e) => {
                warnings.push(format!("课程 {}：{}", course_id, e));
                return (idx, None, None, String::new(), warnings);
            }
        };
        let final_url = stu.final_url.clone();
        dbg(ctx, &format!("chaoxing stu status={} final={}", stu.status, final_url.chars().take(90).collect::<String>()));
        if let Ok(u) = reqwest::Url::parse(&final_url) {
            for (k, v) in u.query_pairs() {
                match k.as_ref() {
                    "courseid" | "courseId" => {
                        if course_id.is_empty() {
                            course_id = v.to_string()
                        }
                    }
                    "clazzid" | "classId" => {
                        if clazzid.is_empty() {
                            clazzid = v.to_string()
                        }
                    }
                    "cpi" => {
                        if cpi.is_empty() {
                            cpi = v.to_string()
                        }
                    }
                    _ => {}
                }
            }
        }
        let html = stu.text();
        let fid = re_first(&html, r#"(?is)<input[^>]*id="fid"[^>]*value="([^"]*)""#).unwrap_or_default();
        let user_id = re_first(&html, r#"(?is)<input[^>]*id="userId"[^>]*value="([^"]*)""#)
            .or_else(|| re_first(&html, r#"(?is)userId=(\d+)"#));
        let bbsid = re_first(&html, r#"(?is)<input[^>]*id="bbsid"[^>]*value="([^"]*)""#)
            .or_else(|| re_first(&html, r#"(?is)bbsid=([a-f0-9]{16,})"#))
            .unwrap_or_default();
        let account_uid = user_id.as_deref().and_then(|s| s.parse::<i64>().ok());
        let account_fid = fid.clone();
        let title = re_first(&html, r#"(?is)<title>([^<]+)</title>"#).unwrap_or_default();
        let course_name = title.replace("超星学习通", "").trim().to_string();

        // tokens（供各 tab iframe 使用）：从 stu 页隐藏 input 取，比扫字面量可靠
        let hid = |id: &str| -> String {
            re_first(&html, &format!(r#"id="{id}"[^>]*value="([^"]*)""#)).unwrap_or_default()
        };
        let stuenc = hid("enc");
        let enc2 = hid("enc2");
        let enc = stuenc.clone();
        let work_enc = hid("workEnc");

        let mut course = Map::new();
        course.insert("id".into(), json!(format!("cx-{}", course_id)));
        course.insert("platform".into(), json!("chaoxing"));
        course.insert("courseId".into(), json!(course_id.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(course_id))));
        course.insert("clazzid".into(), json!(clazzid.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(clazzid))));
        course.insert("cpi".into(), json!(cpi.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(cpi))));
        course.insert("bbsid".into(), json!(bbsid));
        course.insert("name".into(), json!(if course_name.is_empty() { "学习通课程".to_string() } else { course_name.clone() }));
        course.insert("teacher".into(), json!(""));
        course.insert("className".into(), json!(""));
        course.insert("fid".into(), json!(fid));
        course.insert("url".into(), json!(final_url));
        course.insert("taskPoints".into(), json!(""));
        course.insert("pointsDone".into(), Value::Null);
        course.insert("pointsTotal".into(), Value::Null);
        course.insert("taskProgress".into(), Value::Null);
        course.insert("chapters".into(), json!([]));
        course.insert("works".into(), json!([]));
        course.insert("discussions".into(), json!([]));
        course.insert("exams".into(), json!([]));
        course.insert("tasks".into(), json!([]));
        course.insert("examStatus".into(), json!("unknown"));
        course.insert("examText".into(), json!(""));
        course.insert("taskStatus".into(), json!("unknown"));
        course.insert("taskText".into(), json!(""));

        // 讨论区（groupweb JSON，较可靠）
        if !bbsid.is_empty() {
            match cx_fetch_discussions(ctx, &bbsid, &course_id, &clazzid, &final_url, &fid).await {
                Ok((discussions, teacher)) => {
                    course.insert("discussions".into(), json!(discussions));
                    if !teacher.is_empty() {
                        course.insert("teacher".into(), json!(teacher));
                    }
                }
                Err(e) => {
                    course.insert("discussionsError".into(), json!(e.clone()));
                    warnings.push(format!("{} 讨论：{}", course_name, e));
                }
            }
        } else {
            course.insert("discussionsError".into(), json!("缺少 bbsid，跳过讨论采集"));
        }

        // 作业（若取到 stuenc/enc）
        if !stuenc.is_empty() {
            let work_url = format!(
                "https://mooc1.chaoxing.com/mooc2/work/list?courseId={}&classId={}&cpi={}&ut=s&stuenc={}&enc={}",
                course_id, clazzid, cpi, stuenc, urlenc(&work_enc)
            );
            match cx_fetch_works(ctx, &work_url).await {
                Ok(works) => {
                    course.insert("works".into(), json!(works));
                }
                Err(e) => {
                    course.insert("worksError".into(), json!(e.clone()));
                    warnings.push(format!("{} 作业：{}", course_name, e));
                }
            }
        } else {
            course.insert("worksError".into(), json!("缺少学习通页面令牌（stuenc），作业采集跳过"));
        }

        // 章节（若取到 stuenc/enc2）
        if !stuenc.is_empty() && !enc2.is_empty() {
            let chapter_url = format!(
                "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid={}&clazzid={}&cpi={}&ut=s&t={}&userId={}&enc2={}&stuenc={}",
                course_id, clazzid, cpi, now_ms(), user_id.clone().unwrap_or_default(), enc2, stuenc
            );
            match cx_fetch_chapters(ctx, &chapter_url).await {
                Ok((chapters, done, total)) => {
                    course.insert("chapters".into(), json!(chapters));
                    if let Some(d) = done {
                        course.insert("pointsDone".into(), json!(d));
                    }
                    if let Some(t) = total {
                        course.insert("pointsTotal".into(), json!(t));
                    }
                }
                Err(e) => {
                    course.insert("chaptersError".into(), json!(e.clone()));
                    warnings.push(format!("{} 章节：{}", course_name, e));
                }
            }
        }

        // 考试 / 任务：默认无（如需可扩展），保持结构与 seed 同构
        course.insert("examStatus".into(), json!("none"));
        course.insert("examText".into(), json!(""));
        course.insert("taskStatus".into(), json!("none"));
        course.insert("taskText".into(), json!(""));

        let course_val = Value::Object(course);
        let n = dc.fetch_add(1, Ordering::SeqCst) + 1;
        emit_sync_progress(ctx, "chaoxing", "学习通", "course", n, total, &js(&course_val, "name"));
        (idx, Some(course_val), account_uid, account_fid, warnings)
        });
    }

    // 归并并发结果（保持课程列表原顺序；账号信息按序取首个非空）
    let mut collected: Vec<(usize, Option<Value>, Option<i64>, String, Vec<String>)> = Vec::new();
    while let Some(j) = set.join_next().await {
        match j {
            Ok(t) => collected.push(t),
            Err(e) => dbg(ctx, &format!("chaoxing 课程采集任务异常：{}", e)),
        }
    }
    collected.sort_by_key(|(i, _, _, _, _)| *i);
    let mut warnings: Vec<String> = Vec::new();
    let mut courses: Vec<Value> = Vec::with_capacity(collected.len());
    let mut account_uid: Option<i64> = None;
    let mut account_fid = String::new();
    for (_, course, uid, fid, w) in collected {
        warnings.extend(w);
        if let Some(c) = course {
            courses.push(c);
        }
        if account_uid.is_none() {
            account_uid = uid;
        }
        if account_fid.is_empty() {
            account_fid = fid;
        }
    }
    emit_sync_progress(ctx, "chaoxing", "学习通", "done", total, total, "");

    dbg(ctx, &format!("chaoxing done courses={} warnings={}", courses.len(), warnings.len()));
    Ok(CollectOutcome {
        account: json!({
            "uid": account_uid.map(|x| json!(x)).unwrap_or(Value::Null),
            "fid": account_fid,
            "name": name,
            "schoolName": school_name,
        }),
        courses,
        warnings,
    })
}

async fn cx_fetch_discussions(
    ctx: &Ctx,
    bbsid: &str,
    course_id: &str,
    clazzid: &str,
    course_url: &str,
    fid: &str,
) -> Result<(Vec<Value>, String), String> {
    // groupweb 的 getTopicList 只认"会话 cookie"：必须先按浏览器 iframe 的完整参数
    // GET 一次 topicList 页（种下 268…cpi/ut/t/enc + JSESSIONID），再 POST 才放行。
    let stu = http::request(ctx, Platform::Chaoxing, "GET", course_url, &[], None)
        .await?;
    let stu_html = stu.text();
    let hid = |id: &str| -> String {
        re_first(&stu_html, &format!(r#"id="{id}"[^>]*value="([^"]*)""#)).unwrap_or_default()
    };
    let user_id = hid("userId");
    let enc2 = hid("enc2");
    let t_param = hid("t");
    let show_ai_enc = hid("showAIEnc");
    let cpi = hid("cpi");
    let enc = hid("enc");
    let iframe_url = format!(
        "https://groupweb.chaoxing.com/course/topic/topicList?courseid={course_id}&clazzid={clazzid}&cpi={cpi}&ut=s&t={t_param}&userId={user_id}&enc2={enc2}&stuenc={enc}&bbsid={bbsid}&learnSilverStartTime=&learnSilverEndTime=&showAIEnc={show_ai_enc}&supportAI=true&enc={enc}"
    );
    let _ = http::request(ctx, Platform::Chaoxing, "GET", &iframe_url, &[], None).await;

    let mut headers = vec![
        ("Content-Type".to_string(), "application/x-www-form-urlencoded; charset=UTF-8".to_string()),
        ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
    ];
    let _ = &mut headers;
    let form = format!("tags=classId{}&courseId={}", clazzid, course_id);
    let mut topics: Vec<Value> = Vec::new();
    for page in 1..=10 {
        let url = format!(
            "https://groupweb.chaoxing.com/course/topic/{}/getTopicList?folder_uuid=&page={}&pageSize=50&kw=&courseId={}&isSetTop=&selectedStartTime=&selectedEndTime=&selectedType=0&learnSilverStartTime=&learnSilverEndTime=&lastAuxValue=",
            bbsid, page, course_id
        );
        let resp = http::post_form(ctx, Platform::Chaoxing, &url, &[], &form).await?;
        let j = resp.json()?;
        if j.get("status").and_then(|x| x.as_bool()) == Some(false) {
            return Err(j.get("msg").and_then(|x| x.as_str()).unwrap_or("没有权限读取讨论列表").to_string());
        }
        let ds = j.get("datas").and_then(|x| x.as_array()).cloned().unwrap_or_default();
        let n = ds.len();
        topics.extend(ds);
        if n < 50 {
            break;
        }
    }
    // 我回复的
    let mut replied: std::collections::HashSet<String> = std::collections::HashSet::new();
    let url = format!(
        "https://groupweb.chaoxing.com/course/topic/{}/getMyReplyList?lastValue=null",
        bbsid
    );
    if let Ok(resp) = http::get_text(ctx, Platform::Chaoxing, &url, &[]).await {
        if let Ok(j) = resp.json() {
            if let Some(datas) = j.get("datas").and_then(|x| x.as_array()) {
                for r in datas {
                    let tid = r
                        .get("topic")
                        .and_then(|t| t.get("topicId"))
                        .map(model::vstr)
                        .or_else(|| r.get("topicId").map(model::vstr));
                    if let Some(tid) = tid {
                        if !tid.is_empty() {
                            replied.insert(tid);
                        }
                    }
                }
            }
        }
    }
    // 教师名：多数话题 createrName 相同，取众数
    let mut name_counter: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for t in &topics {
        let n = js(t, "createrName");
        if !n.is_empty() {
            *name_counter.entry(n).or_insert(0) += 1;
        }
    }
    let teacher = name_counter
        .into_iter()
        .max_by_key(|(_, c)| *c)
        .map(|(n, _)| n)
        .unwrap_or_default();

    let is_teacher = |t: &Value| -> bool {
        if !teacher.is_empty() {
            return js(t, "createrName") == teacher;
        }
        if !fid.is_empty() {
            if let Some(cf) = t.get("createrFid") {
                return model::vstr(cf) != fid;
            }
        }
        false
    };

    let mut out: Vec<Value> = Vec::new();
    for t in &topics {
        let id = model::vstr(&gv(t, "id"));
        if id.is_empty() {
            continue;
        }
        let title = {
            let raw = js(t, "title");
            let decoded = unescape_amp(&raw.replace("&quot;", "\"").replace("&#39;", "'"));
            if decoded.trim().is_empty() {
                "（无标题话题）".to_string()
            } else {
                decoded.trim().to_string()
            }
        };
        out.push(json!({
            "id": id,
            "topicId": gv(t, "id"),
            "uuid": js(t, "uuid"),
            "title": title,
            "author": js(t, "createrName"),
            "isTeacherTopic": is_teacher(t),
            "createTimeMs": gv(t, "create_time"),
            "replyCount": ji(t, "reply_count").or_else(|| ji(t, "s_replycount")).unwrap_or(0),
            "contentSnippet": strip_html(&js(t, "content")).chars().take(200).collect::<String>(),
            "iReplied": replied.contains(&id),
            "myReply": Value::Null,
            "url": course_url,
        }));
    }
    out.sort_by(|a, b| {
        ji(b, "createTimeMs")
            .unwrap_or(0)
            .cmp(&ji(a, "createTimeMs").unwrap_or(0))
    });
    Ok((out, teacher))
}

async fn cx_fetch_works(ctx: &Ctx, work_url: &str) -> Result<Vec<Value>, String> {
    let resp = http::get_text(ctx, Platform::Chaoxing, work_url, &[]).await?;
    let html = resp.text();
    let data_urls = re_all(&html, r#"(?is)data="([^"]*work/task[^"]*)""#);
    let titles = re_all(&html, r#"(?is)<p[^>]*class="[^"]*overHidden2[^"]*"[^>]*>([^<]*)</p>"#);
    let statuses = re_all(&html, r#"(?is)<p[^>]*class="[^"]*status[^"]*"[^>]*>([^<]*)</p>"#);
    let mut works: Vec<Value> = Vec::new();
    for (i, raw) in data_urls.iter().enumerate() {
        let abs = unescape_amp(raw);
        let (work_id, answer_id, enc) = parse_work_url(&abs);
        let title = titles.get(i).map(|s| s.trim().to_string()).unwrap_or_default();
        let status_text = statuses.get(i).map(|s| s.trim().to_string()).unwrap_or_default();
        let (submitted, status_key, status_label) = classify_work_status(&status_text, answer_id.is_some());
        works.push(json!({
            "id": work_id.map(|x| json!(x.to_string())).unwrap_or(json!(abs)),
            "workId": work_id.map(|x| json!(x)).unwrap_or(Value::Null),
            "answerId": answer_id.map(|x| json!(x)).unwrap_or(Value::Null),
            "enc": enc,
            "title": title,
            "statusLabel": status_label,
            "statusKey": status_key,
            "submitted": submitted,
            "answerWindow": Value::Null,
            "answerStartMs": Value::Null,
            "answerEndMs": Value::Null,
            "deadlineMs": Value::Null,
            "submittedAtText": Value::Null,
            "submittedAtMs": Value::Null,
            "fullScore": Value::Null,
            "questionCount": Value::Null,
            "url": abs,
        }));
    }
    Ok(works)
}

async fn cx_fetch_chapters(ctx: &Ctx, chapter_url: &str) -> Result<(Vec<Value>, Option<i64>, Option<i64>), String> {
    let resp = http::get_text(ctx, Platform::Chaoxing, chapter_url, &[]).await?;
    let html = resp.text();
    let mut points_done: Option<i64> = None;
    let mut points_total: Option<i64> = None;
    if let Ok(re) = regex::Regex::new(r"(?:已完成任务点[:：]\s*)?(\d+)\s*/\s*(\d+)") {
        if let Some(c) = re.captures(&html) {
            points_done = c.get(1).and_then(|x| x.as_str().parse::<i64>().ok());
            points_total = c.get(2).and_then(|x| x.as_str().parse::<i64>().ok());
        }
    }
    // 章节：chapter_unit 块 + chapter_item[id^=cur]
    let unit_re = regex::Regex::new(r#"(?is)<div[^>]*class="[^"]*chapter_unit[^"]*"[^>]*>(.*?)</div>\s*(?=<div[^>]*class="[^"]*chapter_unit|$)"#).ok();
    let mut chapters: Vec<Value> = Vec::new();
    if let Some(unit_re) = unit_re {
        for cap in unit_re.captures_iter(&html) {
            let block = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let unit_name = re_first(block, r#"(?is)<[^>]*class="[^"]*catalog_name[^"]*"[^>]*>([^<]*)<"#)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "未命名章节".to_string());
            let item_re = regex::Regex::new(r#"(?is)<div[^>]*id="cur(\d+)"[^>]*>(.*?)(?=<div[^>]*id="cur|$)"#).unwrap();
            let mut sections: Vec<Value> = Vec::new();
            for ic in item_re.captures_iter(block) {
                let sid = ic.get(1).map(|m| m.as_str()).unwrap_or("");
                let ib = ic.get(2).map(|m| m.as_str()).unwrap_or("");
                let title = re_first(ib, r#"(?is)<[^>]*class="[^"]*catalog_name[^"]*"[^>]*>([^<]*)<"#)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("章节 {}", sid));
                let completed = ib.contains("icon_yiwanc") || ib.contains("已完成");
                sections.push(json!({
                    "id": sid,
                    "title": title,
                    "completed": completed,
                    "status": if completed { "done" } else { "undone" },
                    "statusLabel": if completed { "已完成" } else { "未完成" },
                }));
            }
            if !sections.is_empty() {
                chapters.push(json!({ "name": unit_name, "sections": sections }));
            }
        }
    }
    Ok((chapters, points_done, points_total))
}

fn parse_work_url(url: &str) -> (Option<i64>, Option<i64>, String) {
    if let Ok(u) = reqwest::Url::parse(url) {
        let mut work_id = None;
        let mut answer_id = None;
        let mut enc = String::new();
        for (k, v) in u.query_pairs() {
            match k.as_ref() {
                "workId" => work_id = v.parse::<i64>().ok(),
                "answerId" => answer_id = v.parse::<i64>().ok(),
                "enc" => enc = v.to_string(),
                _ => {}
            }
        }
        (work_id, answer_id, enc)
    } else {
        (None, None, String::new())
    }
}

fn classify_work_status(status_text: &str, has_answer: bool) -> (bool, String, String) {
    let s = status_text;
    let has = |kw: &[&str]| kw.iter().any(|k| s.contains(k));
    if has(&["已完成", "已批阅", "已批改"]) {
        return (true, "completed".to_string(), if s.is_empty() { "已完成".to_string() } else { s.to_string() });
    }
    if has(&["待批阅", "已提交", "待批改"]) {
        return (true, "pending_review".to_string(), if s.is_empty() { "待批阅".to_string() } else { s.to_string() });
    }
    if has(&["未提交", "未交", "待提交", "未完成", "未开始", "待完成"]) {
        return (false, "unsubmitted".to_string(), if s.is_empty() { "未提交".to_string() } else { s.to_string() });
    }
    let submitted = has_answer;
    (
        submitted,
        if submitted { "pending_review".to_string() } else { "unsubmitted".to_string() },
        if s.is_empty() {
            if submitted { "已提交".to_string() } else { "未提交".to_string() }
        } else {
            s.to_string()
        },
    )
}

fn urlenc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

// ==================================================================
// 同步编排
// ==================================================================

pub async fn sync_platform(ctx: &Ctx, platforms: &[String]) -> Value {
    // 并发保护
    if ctx
        .syncing
        .compare_exchange(false, true, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst)
        .is_err()
    {
        return json!({ "ok": false, "message": "同步正在进行中，请稍候", "results": {} });
    }
    let result = do_sync(ctx, platforms).await;
    ctx.syncing.store(false, std::sync::atomic::Ordering::SeqCst);
    result
}

/// 单平台同步：登录预检 → 采集 → 与旧数据合并（失败保留讨论区等）。
/// 两平台彼此并发执行，总耗时 ≈ 较慢的一方，而不是两边相加。
async fn sync_one_platform(
    ctx: Ctx,
    p: String,
    old_state0: Arc<Value>,
) -> (String, Value, Option<CollectOutcome>, Option<(bool, String)>) {
    let plat = match Platform::from_key(&p) {
        Some(x) => x,
        None => return (p, json!({}), None, None),
    };
    let label = match plat { Platform::Yuketang => "雨课堂", Platform::Chaoxing => "学习通" };
    // 登录态预检：未登录时先尝试用保存的 Auth 免扫码续期；仍失败才标记 login_required
    let logged_in = match plat {
        Platform::Yuketang => crate::login::yuketang_ensure_logged_in(&ctx).await,
        Platform::Chaoxing => crate::login::chaoxing_logged_in(&ctx).await,
    };
    if !logged_in {
        let msg = format!("{} 登录已失效，请在 App 内扫码登录", label);
        return (
            p,
            json!({ "ok": false, "courses": 0, "warnings": [msg.clone()], "loginRequired": true, "message": msg }),
            None,
            Some((true, msg)),
        );
    }
    let outcome: Result<CollectOutcome, CollectError> = match plat {
        Platform::Yuketang => collect_yuketang(&ctx).await,
        Platform::Chaoxing => collect_chaoxing(&ctx).await,
    };
    match outcome {
        Ok(mut o) => {
                // 讨论区采集失败时保留上次结果（groupweb 对纯 HTTP 请求返回"你没有权限操作"，
                // 浏览器内才放行；这里不覆盖旧数据，避免同步后讨论区被清空）
                if let Some(old_courses) = old_state0
                    .pointer(&format!("/platforms/{}/courses", p))
                    .and_then(|x| x.as_array())
                {
                    const PRESERVE: [&str; 5] = ["discussions", "works", "chapters", "exams", "tasks"];
                    for c in o.courses.iter_mut() {
                        let cid = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let old = old_courses.iter().find(|x| x.get("id").and_then(|v| v.as_str()) == Some(cid));
                        let old = match old { Some(x) => x, None => continue };
                        let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("课程").to_string();
                        let mut preserved = Vec::new();
                        for key in PRESERVE {
                            let new_empty = c.get(key).and_then(|v| v.as_array()).map(|a| a.is_empty()).unwrap_or(true);
                            let old_has = old.get(key).and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
                            if new_empty && old_has {
                                if let Some(m) = c.as_object_mut() {
                                    if let Some(v) = old.get(key) {
                                        m.insert(key.to_string(), v.clone());
                                    }
                                }
                                preserved.push(key.to_string());
                            }
                        }
                        if !preserved.is_empty() {
                            // 讨论区采集失败时额外去掉错误标记，避免 UI 显示红字
                            if c.get("discussionsError").is_some() && preserved.contains(&"discussions".to_string()) {
                                if let Some(m) = c.as_object_mut() {
                                    m.remove("discussionsError");
                                }
                            }
                            o.warnings.push(format!(
                                "{} 的 {} 本次未取到（平台限制），已保留上次结果",
                                cname,
                                preserved.join("、")
                            ));
                        }
                    }
                }
                let count = o.courses.len();
                let old_count = old_state0
                    .pointer(&format!("/platforms/{}/courses", p))
                    .and_then(|x| x.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                if count == 0 && old_count > 0 {
                    // 采集异常（0 门）但已有数据：保留旧数据，不覆盖
                    let msg = format!("{} 本次未取到课程数据，已保留上次结果", label);
                    return (
                        p,
                        json!({ "ok": false, "courses": old_count, "partial": true, "warnings": [msg.clone()], "message": msg }),
                        None,
                        Some((false, msg)),
                    );
                }
                (
                    p,
                    json!({
                        "ok": true,
                        "courses": count,
                        "warnings": o.warnings,
                        "message": "已同步",
                    }),
                    Some(o),
                    None,
                )
            }
            Err(CollectError::LoginRequired(msg)) => (
                p,
                json!({ "ok": false, "courses": 0, "warnings": [msg.clone()], "loginRequired": true, "message": msg }),
                None,
                Some((true, msg)),
            ),
            Err(CollectError::Other(msg)) => (
                p,
                json!({ "ok": false, "courses": 0, "warnings": [msg.clone()], "message": msg }),
                None,
                Some((false, msg)),
            ),
    }
}

async fn do_sync(ctx: &Ctx, platforms: &[String]) -> Value {
    let now = now_ms();
    let old_state0 = Arc::new(store_load(ctx));

    // 两平台并发抓取，一边失败不拖累另一边
    let mut set = tokio::task::JoinSet::new();
    for p in platforms {
        let ctx2 = ctx.clone();
        let p2 = p.clone();
        let old2 = old_state0.clone();
        set.spawn(sync_one_platform(ctx2, p2, old2));
    }
    let mut collected: Vec<(String, Value, Option<CollectOutcome>, Option<(bool, String)>)> = Vec::new();
    while let Some(j) = set.join_next().await {
        match j {
            Ok(t) => collected.push(t),
            Err(e) => dbg(ctx, &format!("同步任务异常：{}", e)),
        }
    }
    let mut by_key: std::collections::HashMap<String, (Value, Option<CollectOutcome>, Option<(bool, String)>)> =
        std::collections::HashMap::new();
    for (k, entry, outcome, err) in collected {
        by_key.insert(k, (entry, outcome, err));
    }

    // 按原平台顺序组装结果
    let mut results = Map::new();
    let mut any_ok = false;
    let mut per_platform: Vec<(String, Option<CollectOutcome>, Option<(bool, String)>)> = Vec::new();
    for p in platforms {
        match by_key.remove(p) {
            Some((entry, outcome, err)) => {
                if entry.get("ok").and_then(|x| x.as_bool()).unwrap_or(false) {
                    any_ok = true;
                }
                results.insert(p.clone(), entry);
                per_platform.push((p.clone(), outcome, err));
            }
            None => {
                results.insert(
                    p.clone(),
                    json!({ "ok": false, "courses": 0, "warnings": ["同步任务异常，请重试"], "message": "同步任务异常" }),
                );
                per_platform.push((p.clone(), None, Some((false, "同步任务异常".to_string()))));
            }
        }
    }

    // 在 store 锁内基于最新 state 合并平台数据并更新 knownPending 基线：
    // 保留并发发生的 ignore/restore/settings 修改，且新增待办判定始终使用最新 ignored 集合。
    let mut fresh: Vec<model::OfficialTodo> = Vec::new();
    let mut had_baseline = false;
    let mut persisted = false;
    let committed = match crate::store::mutate(&ctx.state_path, |cur| {
        for (p, outcome, err) in &per_platform {
            match outcome {
                Some(o) => {
                    if let Some(obj) = cur.get_mut("platforms").and_then(|x| x.as_object_mut()) {
                        obj.insert(
                            p.clone(),
                            json!({
                                "platform": p,
                                "account": o.account,
                                "courses": o.courses,
                            }),
                        );
                    }
                    set_source(cur, p, "ok", now, "已同步", &o.warnings);
                }
                None => {
                    if let Some((login_required, msg)) = err {
                        let status = if *login_required { "login_required" } else { "error" };
                        set_source(cur, p, status, now, msg, &[msg.clone()]);
                    }
                }
            }
        }
        if let Some(o) = cur.as_object_mut() {
            o.insert("syncedAt".into(), json!(now));
            o.insert("attemptedAt".into(), json!(now));
            o.insert(
                "syncStatus".into(),
                json!({
                    "running": false, "current": null, "message": "同步完成",
                    "startedAt": null, "finishedAt": now, "results": results.clone(),
                }),
            );
        }

        // 新增待办：cur 保留同步前已知基线与最新 ignored，叠加本次采集数据后计算
        fresh = model::new_pending(cur);
        let known_before: Vec<String> = cur
            .get("knownPending")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().map(model::vstr).collect())
            .unwrap_or_default();
        had_baseline = !known_before.is_empty();

        // 更新 knownPending 基线为当前「未忽略」的官方待办 key
        let ign = model::ignored_keys(cur);
        let mut keys: Vec<String> = model::official_key_list(cur)
            .into_iter()
            .filter(|k| !ign.contains(k))
            .collect();
        keys.sort();
        keys.dedup();
        if let Some(o) = cur.as_object_mut() {
            o.insert("knownPending".into(), json!(keys));
        }
    }) {
        Ok(st) => {
            persisted = true;
            st
        }
        Err(e) => {
            dbg(ctx, &format!("同步结果写库失败：{}", e));
            store_load(ctx)
        }
    };

    // 通知：新增待办（仅在首次有基线之后）；发送前会按最新 state 再次过滤 ignored
    if persisted && had_baseline && !fresh.is_empty() {
        crate::remind::notify_new_pending(ctx, &fresh);
    }

    let _ = ctx.app.emit("state_changed", committed.clone());

    json!({
        "ok": any_ok,
        "results": Value::Object(results),
    })
}

fn set_source(state: &mut Value, platform: &str, status: &str, at: i64, message: &str, warnings: &[String]) {
    if let Some(o) = state.as_object_mut() {
        let sources = o.entry("sources").or_insert(json!({}));
        if let Some(sm) = sources.as_object_mut() {
            sm.insert(
                platform.to_string(),
                json!({
                    "status": status,
                    "at": at,
                    "message": message,
                    "warnings": warnings,
                }),
            );
        }
    }
}

fn store_load(ctx: &Ctx) -> Value {
    crate::store::load_state(&ctx.state_path)
}
