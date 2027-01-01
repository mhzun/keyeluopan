// 课业罗盘 · 同步引擎：雨课堂（JSON 接口）+ 学习通（页面/接口混合，尽力采集）
// 产出结构与 extension/data/seed.js 完全同构，前端 model.js 可直接消费。
use crate::http;
use crate::model;
use crate::util::{asia_datetime_to_ms, asia_parts, now_ms};
use crate::{Ctx, Platform};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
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
            // 课程级 university_id：优先当前课程的 university_id，缺失时回退全局首个可用值
            let uv_owned = item
                .get("course")
                .and_then(|c| c.get("university_id"))
                .map(model::vstr)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| uv2.clone());
            let uv = &uv_owned;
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
                    // 课堂信息失败导致章节无法采集：写失败标记，供同步合并时保留旧章节
                    course.insert("chaptersError".into(), json!(e.clone()));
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
                course.insert("chaptersError".into(), json!(e.clone()));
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
        (idx, course_val, warnings, uv_owned)
        });
    }

    // 归并并发结果（保持课程列表原顺序）
    let mut warnings: Vec<String> = Vec::new();
    let mut collected: Vec<(usize, Value, Vec<String>, String)> = Vec::new();
    while let Some(j) = set.join_next().await {
        match j {
            Ok(t) => collected.push(t),
            Err(e) => warnings.push(format!("雨课堂课程采集任务异常：{}", e)),
        }
    }
    collected.sort_by_key(|(i, _, _, _)| *i);
    let mut courses: Vec<(Value, String)> = Vec::with_capacity(collected.len());
    for (_, c, w, course_uv) in collected {
        warnings.extend(w);
        courses.push((c, course_uv));
    }

    // 公告：第二轮并发抓取（此时 comment_uid 基本已确定，已读判定口径与旧版一致）
    let cu_final = comment_uid.lock().map(|g| *g).unwrap_or(None);
    let ann_done = Arc::new(AtomicUsize::new(0));
    let ann_sem = Arc::new(tokio::sync::Semaphore::new(COURSE_CONCURRENCY));
    let ann_total = courses.len();
    let mut aset = tokio::task::JoinSet::new();
    for (idx, (course, course_uv)) in courses.into_iter().enumerate() {
        let ctx2 = ctx.clone();
        let ad = ann_done.clone();
        let asm = ann_sem.clone();
        aset.spawn(async move {
            let _permit = asm.acquire().await.expect("同步信号量");
            let ctx = &ctx2;
            let uv = &course_uv;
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
        .map(|s| clean_name(&decode_basic_entities(&s)))
        .unwrap_or_default();
    let school_name = re_first(&base_html, r#"(?is)<[^>]*id="siteName"[^>]*>([^<]+)<"#)
        .map(|s| clean_school_name(&decode_basic_entities(&s)))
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
    let list_html = list.text();
    dbg(ctx, &format!("chaoxing fid={} list_url={} status={} len={}", fid, list_url, list.status, list_html.len()));
    let list_hrefs = re_all(&list_html, r#"(?is)href="([^"]*stucoursemiddle[^"]*)""#);
    let hrefs = if list_hrefs.is_empty() {
        // 兜底：若平台改回服务端直出列表，再扫一遍 interaction 页
        re_all(&inter_html, r#"(?is)href="([^"]*stucoursemiddle[^"]*)""#)
    } else {
        list_hrefs
    };
    // 教师名从课程列表卡片解析（可能多个，按分隔符拆分）；列表与 interaction 页都尝试
    let mut teacher_map = parse_cx_course_teachers(&list_html);
    for (cid, names) in parse_cx_course_teachers(&inter_html) {
        teacher_map.entry(cid).or_insert(names);
    }
    let teacher_map = Arc::new(teacher_map);
    let student_name = name.clone();

    // 预解析课程链接：缺 courseid 的跳过、按 courseid 去重（与旧串行逻辑一致）
    let mut inputs: Vec<(String, String)> = Vec::new();
    {
        let mut seen = HashSet::new();
        for raw_href in &hrefs {
            let href = unescape_amp(raw_href);
            let cid = match course_id_from_href(&href) {
                Some(c) => c,
                None => continue,
            };
            if !seen.insert(cid.clone()) {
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
        let tmap = teacher_map.clone();
        let self_name = student_name.clone();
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
        let work_enc = hid("workEnc");
        let course_teachers: Vec<String> = tmap
            .get(&course_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && (self_name.is_empty() || s != &self_name))
            .collect();
        let teacher_text = course_teachers.join("、");

        let mut course = Map::new();
        course.insert("id".into(), json!(format!("cx-{}", course_id)));
        course.insert("platform".into(), json!("chaoxing"));
        course.insert("courseId".into(), json!(course_id.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(course_id))));
        course.insert("clazzid".into(), json!(clazzid.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(clazzid))));
        course.insert("cpi".into(), json!(cpi.parse::<i64>().map(|x| json!(x)).unwrap_or(json!(cpi))));
        course.insert("bbsid".into(), json!(bbsid));
        course.insert("name".into(), json!(if course_name.is_empty() { "学习通课程".to_string() } else { course_name.clone() }));
        course.insert("teacher".into(), json!(teacher_text));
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
            match cx_fetch_discussions(
                ctx,
                &bbsid,
                &course_id,
                &clazzid,
                &final_url,
                &fid,
                &course_teachers,
                &self_name,
            )
            .await
            {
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

        // 考试（解析 exam-list 页面；失败写明 examError，不再静默空数组）
        let exam_url = cx_build_exam_url(
            &html,
            &course_id,
            &clazzid,
            &cpi,
            &stuenc,
            user_id.as_deref().unwrap_or(""),
            &enc2,
        );
        match cx_fetch_exams(ctx, &exam_url).await {
            Ok((exams, text)) => {
                let status = if exams.is_empty() { "none" } else { "some" };
                course.insert("exams".into(), json!(exams));
                course.insert("examText".into(), json!(text));
                course.insert("examStatus".into(), json!(status));
            }
            Err(e) => {
                course.insert("examError".into(), json!(e.clone()));
                warnings.push(format!("{} 考试：{}", course_name, e));
            }
        }

        // 课堂任务（课堂活动接口，带 cookie；失败写 tasksError）
        match cx_fetch_tasks(ctx, &fid, &course_id, &clazzid).await {
            Ok(tasks) => {
                let status = if tasks.is_empty() { "none" } else { "some" };
                course.insert("tasks".into(), json!(tasks));
                course.insert("taskStatus".into(), json!(status));
                course.insert("taskText".into(), json!(""));
            }
            Err(e) => {
                course.insert("tasksError".into(), json!(e.clone()));
                warnings.push(format!("{} 任务：{}", course_name, e));
            }
        }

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
    teachers: &[String],
    self_name: &str,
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
    // 教师判定：优先用课程列表卡片解析到的教师名集合（可能多个），排除当前登录学生自己
    let self_trim = self_name.trim();
    let teacher_names: Vec<String> = teachers
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && (self_trim.is_empty() || s != self_trim))
        .collect();
    let teacher_set: HashSet<String> = teacher_names.iter().cloned().collect();

    let is_teacher = |t: &Value| -> bool {
        let author = js(t, "createrName").trim().to_string();
        if !self_trim.is_empty() && !author.is_empty() && author == self_trim {
            return false;
        }
        if !teacher_set.is_empty() {
            return teacher_set.contains(&author);
        }
        // 无教师信息时兜底：创建者 fid 与当前学校 fid 不同 → 视为教师（仍需排除自己）
        if !fid.is_empty() {
            if let Some(cf) = t.get("createrFid") {
                let cf_s = model::vstr(cf);
                if !cf_s.is_empty() {
                    return cf_s != fid;
                }
            }
        }
        false
    };

    // 课程卡片没有教师信息时，才用话题作者众数兜底作为课程教师展示
    let teacher = if !teacher_names.is_empty() {
        teacher_names.join("、")
    } else {
        let mut name_counter: HashMap<String, i64> = HashMap::new();
        for t in &topics {
            let n = js(t, "createrName").trim().to_string();
            if n.is_empty() {
                continue;
            }
            if !self_trim.is_empty() && n == self_trim {
                continue;
            }
            *name_counter.entry(n).or_insert(0) += 1;
        }
        name_counter
            .into_iter()
            .max_by_key(|(_, c)| *c)
            .map(|(n, _)| n)
            .unwrap_or_default()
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

/// 基础 HTML 实体解码（属性值和片段文本共用）
fn decode_basic_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
}

/// 学习通学校名清理：去掉尾部「（学生）」等标注（不误删学校名自带的合法括号）
fn clean_school_name(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for suffix in ["（学生）", "(学生)", "（学生)", "(学生）"] {
        if let Some(t) = s.strip_suffix(suffix) {
            s = t.trim().to_string();
            break;
        }
    }
    s
}

/// 从 stucoursemiddle 链接里提取 courseid / courseId
fn course_id_from_href(href: &str) -> Option<String> {
    let href = unescape_amp(href);
    let u = reqwest::Url::parse(&href).ok()?;
    let mut cid = String::new();
    for (k, v) in u.query_pairs() {
        if k == "courseid" || k == "courseId" {
            cid = v.to_string();
        }
    }
    if cid.is_empty() {
        None
    } else {
        Some(cid)
    }
}

/// 拆分教师名（可能多个，支持中英文顿号/逗号/斜杠/分号）
fn split_teacher_names(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(|c: char| matches!(c, '、' | ',' | '，' | '/' | ';' | '；')) {
        let name = part.trim();
        if !name.is_empty() {
            out.push(name.to_string());
        }
    }
    out
}

fn teacher_names_from_scope(scope: &str) -> String {
    let p_re = match regex::Regex::new(r#"(?is)<p\b([^>]*)>(.*?)</p>"#) {
        Ok(r) => r,
        Err(_) => return String::new(),
    };
    let class_re = regex::Regex::new(r#"(?is)\bclass\s*=\s*"([^"]*)""#).ok();
    let title_re = regex::Regex::new(r#"(?is)\btitle\s*=\s*"([^"]*)""#).ok();
    let mut color3 = String::new();
    let mut last_non_empty = String::new();
    for c in p_re.captures_iter(scope) {
        let attrs = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let inner = c.get(2).map(|m| m.as_str()).unwrap_or("");
        let cls = class_re
            .as_ref()
            .and_then(|re| re.captures(attrs))
            .and_then(|x| x.get(1))
            .map(|m| m.as_str())
            .unwrap_or("");
        let title_attr = title_re
            .as_ref()
            .and_then(|re| re.captures(attrs))
            .and_then(|x| x.get(1))
            .map(|m| m.as_str())
            .unwrap_or("");
        let text = decode_basic_entities(&strip_html(inner));
        let attr = decode_basic_entities(title_attr);
        // 扩展口径：title 属性优先，其次 textContent
        let val = if !attr.trim().is_empty() {
            attr.trim().to_string()
        } else {
            text.trim().to_string()
        };
        if val.is_empty() {
            continue;
        }
        if cls
            .split_whitespace()
            .any(|t| t.eq_ignore_ascii_case("color3"))
            && color3.is_empty()
        {
            color3 = val.clone();
        }
        last_non_empty = val;
    }
    if !color3.is_empty() {
        color3
    } else {
        last_non_empty
    }
}

fn extract_cx_teacher_from_card(card: &str) -> String {
    // 优先课程卡片里的 .course-info 容器（内部常嵌套多个 <p>，取到该块 </div> 为止）；取不到再退回整张卡片
    if let Ok(info_re) = regex::Regex::new(
        r#"(?is)<[a-z0-9]+\b[^>]*class\s*=\s*"[^"]*course-info[^"]*"[^>]*>(.*?)</div>"#,
    ) {
        if let Some(c) = info_re.captures(card) {
            let inner = c.get(1).map(|m| m.as_str()).unwrap_or("");
            let t = teacher_names_from_scope(inner);
            if !t.is_empty() {
                return t;
            }
        }
    }
    teacher_names_from_scope(card)
}

/// 解析课程列表 HTML 中每门课的教师名（课程卡片 → courseid → 教师名列表）
fn parse_cx_course_teachers(html: &str) -> HashMap<String, Vec<String>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let tag_re = match regex::Regex::new(r#"(?is)<([a-z0-9]+)\b[^>]*>"#) {
        Ok(r) => r,
        Err(_) => return map,
    };
    let class_re = match regex::Regex::new(r#"(?is)\bclass\s*=\s*"([^"]*)""#) {
        Ok(r) => r,
        Err(_) => return map,
    };
    let mut starts: Vec<usize> = Vec::new();
    for m in tag_re.find_iter(html) {
        let tag = m.as_str();
        if let Some(cap) = class_re.captures(tag) {
            let classes = cap.get(1).map(|x| x.as_str()).unwrap_or("");
            let is_card = classes
                .split_whitespace()
                .any(|c| c.eq_ignore_ascii_case("course") || c.eq_ignore_ascii_case("learnCourse"));
            if is_card {
                starts.push(m.start());
            }
        }
    }
    let href_re = match regex::Regex::new(r#"(?is)href\s*=\s*"([^"]*stucoursemiddle[^"]*)""#) {
        Ok(r) => r,
        Err(_) => return map,
    };
    if starts.is_empty() {
        // 没有识别到卡片容器时按整页尝试（仅第一个链接，避免误配）
        if let Some(cap) = href_re.captures(html) {
            let href = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            if let Some(cid) = course_id_from_href(href) {
                let names = split_teacher_names(&extract_cx_teacher_from_card(html));
                if !names.is_empty() {
                    map.insert(cid, names);
                }
            }
        }
        return map;
    }
    for i in 0..starts.len() {
        let end = starts.get(i + 1).copied().unwrap_or(html.len());
        let region = &html[starts[i]..end];
        let Some(cap) = href_re.captures(region) else { continue };
        let href = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(cid) = course_id_from_href(href) else { continue };
        let names = split_teacher_names(&extract_cx_teacher_from_card(region));
        if !names.is_empty() {
            map.entry(cid).or_insert(names);
        }
    }
    map
}

fn cx_page_error(status: u16, final_url: &str, what: &str) -> Option<String> {
    if final_url.contains("passport") || final_url.contains("/login") {
        return Some(format!("{}请求被重定向到登录页，登录状态可能已失效", what));
    }
    if !(200..300).contains(&status) {
        return Some(format!("{}返回 HTTP {}", what, status));
    }
    None
}

fn cx_first_text(html: &str, pats: &[&str]) -> Option<String> {
    for pat in pats {
        if let Ok(re) = regex::Regex::new(pat) {
            if let Some(c) = re.captures(html) {
                if let Some(m) = c.get(1) {
                    let t = decode_basic_entities(&strip_html(m.as_str()));
                    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !t.trim().is_empty() {
                        return Some(t.trim().to_string());
                    }
                }
            }
        }
    }
    None
}

/// 解析考试列表页（exam-list）：暂无考试 → 成功空列表；解析期结构异常 → Err（写 examError）
fn cx_parse_exams(html: &str, base_url: &str) -> Result<(Vec<Value>, String), String> {
    let flat = strip_html(html)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if flat.contains("暂无考试") {
        return Ok((Vec::new(), flat.chars().take(400).collect()));
    }
    let li_re = regex::Regex::new(r#"(?is)<li\b[^>]*>(.*?)</li>"#).map_err(|e| e.to_string())?;
    let href_re = regex::Regex::new(r#"(?is)<a\b[^>]*href\s*=\s*"([^"]*)""#).ok();
    let mut items: Vec<Value> = Vec::new();
    for c in li_re.captures_iter(html) {
        let block = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let title = cx_first_text(
            block,
            &[
                r#"(?is)<[^>]*class\s*=\s*"[^"]*(?:exam-title|\btitle\b)[^"]*"[^>]*>(.*?)</[a-z0-9]+>"#,
                r#"(?is)<h3\b[^>]*>(.*?)</h3>"#,
                r#"(?is)<h4\b[^>]*>(.*?)</h4>"#,
                r#"(?is)<p\b[^>]*>(.*?)</p>"#,
            ],
        )
        .unwrap_or_else(|| {
            let t = decode_basic_entities(&strip_html(block));
            t.split_whitespace().collect::<Vec<_>>().join(" ")
        });
        let title: String = title.trim().chars().take(120).collect();
        if title.is_empty() {
            continue;
        }
        let href = href_re
            .as_ref()
            .and_then(|re| re.captures(block))
            .and_then(|x| x.get(1))
            .map(|m| unescape_amp(m.as_str()))
            .unwrap_or_default();
        let url = if href.is_empty() {
            String::new()
        } else {
            reqwest::Url::parse(base_url)
                .ok()
                .and_then(|b| b.join(&href).ok())
                .map(|u| u.to_string())
                .unwrap_or(href)
        };
        let raw_text = decode_basic_entities(&strip_html(block))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let raw_text: String = raw_text.chars().take(200).collect();
        items.push(json!({ "title": title, "url": url, "rawText": raw_text }));
        if items.len() >= 30 {
            break;
        }
    }
    if flat.contains("参数传递不正确") {
        return Err("考试列表参数无效（参数传递不正确）".to_string());
    }
    if items.is_empty() {
        return Err("未能解析考试列表（页面结构可能已变化）".to_string());
    }
    Ok((items, flat.chars().take(400).collect()))
}

/// 构建考试列表（exam-list）地址：
/// 课程页导航的 data-url 只有 `/exam-ans/mooc2/exam/exam-list`，不带查询参数；
/// 按 course-stu.js 的规则补齐隐藏令牌，否则服务端会返回「参数传递不正确！」
fn cx_build_exam_url(
    stu_html: &str,
    course_id: &str,
    clazzid: &str,
    cpi: &str,
    stuenc: &str,
    user_id: &str,
    enc2: &str,
) -> String {
    let hid = |id: &str| -> String {
        // 先锁定对应 input 标签，再从中取 value，兼容属性顺序与单双引号不同
        re_first(
            stu_html,
            &format!(r#"(?is)(<input[^>]*\bid=["']{id}["'][^>]*>)"#),
        )
        .and_then(|tag| {
            regex::Regex::new(r#"(?is)\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')"#)
                .ok()
                .and_then(|re| re.captures(&tag))
                .and_then(|c| {
                    c.get(1)
                        .or_else(|| c.get(2))
                        .map(|m| m.as_str().to_string())
                })
        })
        .unwrap_or_default()
    };
    let with_fallback = |v: String, fallback: &str| -> String {
        if v.trim().is_empty() {
            fallback.to_string()
        } else {
            v
        }
    };

    // 优先取导航 data-url（兼容域名/路径变化），缺失时用固定地址
    let mut base = re_first(
        stu_html,
        r#"(?is)data-url\s*=\s*["']([^"']*exam-list[^"']*)["']"#,
    )
    .map(|s| unescape_amp(s.trim()))
    .filter(|s| !s.is_empty())
    .unwrap_or_else(|| {
        "https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list".to_string()
    });
    if let Some(cut) = base.find('?') {
        base.truncate(cut);
    }
    if base.starts_with("//") {
        base = format!("https:{}", base);
    } else if base.starts_with('/') {
        base = format!("https://mooc1.chaoxing.com{}", base);
    }

    let courseid_v = with_fallback(hid("courseid"), course_id);
    let clazzid_v = with_fallback(hid("clazzid"), clazzid);
    let cpi_v = with_fallback(hid("cpi"), cpi);
    let ut_v = with_fallback(hid("heardUt"), "s");
    let mut t_v = hid("t");
    if t_v.trim().is_empty() {
        t_v = crate::util::now_ms().to_string();
    }
    let uid_v = with_fallback(hid("userId"), user_id);
    let enc2_v = with_fallback(hid("enc2"), enc2);
    let stuenc_v = with_fallback(hid("enc"), stuenc);
    let exam_enc_v = hid("examEnc");
    let openc_v = hid("openc");

    format!(
        "{}?courseid={}&clazzid={}&cpi={}&ut={}&t={}&userId={}&enc2={}&stuenc={}&enc={}&openc={}",
        base,
        urlenc(&courseid_v),
        urlenc(&clazzid_v),
        urlenc(&cpi_v),
        urlenc(&ut_v),
        urlenc(&t_v),
        urlenc(&uid_v),
        urlenc(&enc2_v),
        urlenc(&stuenc_v),
        urlenc(&exam_enc_v),
        urlenc(&openc_v),
    )
}

async fn cx_fetch_exams(ctx: &Ctx, exam_url: &str) -> Result<(Vec<Value>, String), String> {
    let resp = http::get_text(ctx, Platform::Chaoxing, exam_url, &[]).await?;
    if let Some(e) = cx_page_error(resp.status, &resp.final_url, "考试列表") {
        return Err(e);
    }
    let html = resp.text();
    if html.trim().is_empty() {
        return Err("考试列表页面为空".to_string());
    }
    cx_parse_exams(&html, &resp.final_url)
}

fn cx_tasks_url(fid: &str, course_id: &str, clazzid: &str, now: i64) -> String {
    format!(
        "https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist?fid={}&courseId={}&classId={}&showNotStartedActive=0&_={}",
        urlenc(fid),
        urlenc(course_id),
        urlenc(clazzid),
        now
    )
}

fn parse_cx_task_list(j: &Value) -> Result<Vec<Value>, String> {
    let arr = j
        .pointer("/data/activeList")
        .and_then(|x| x.as_array())
        .ok_or_else(|| "课堂活动接口返回格式异常".to_string())?;
    let mut items: Vec<Value> = Vec::new();
    for a in arr.iter().take(50) {
        let id = a
            .get("id")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| a.get("activeId").filter(|v| !v.is_null()).cloned())
            .unwrap_or(Value::Null);
        let title = ["name", "title", "activeName", "activeTitle"]
            .iter()
            .find_map(|k| {
                a.get(*k)
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| "课堂活动".to_string());
        let raw_type = a
            .get("activeType")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| a.get("type").filter(|v| !v.is_null()).cloned())
            .unwrap_or(Value::Null);
        items.push(json!({ "id": id, "title": title, "rawType": raw_type }));
    }
    Ok(items)
}

async fn cx_fetch_tasks(
    ctx: &Ctx,
    fid: &str,
    course_id: &str,
    clazzid: &str,
) -> Result<Vec<Value>, String> {
    if course_id.is_empty() || clazzid.is_empty() {
        return Err("缺少课程参数，无法读取课堂任务".to_string());
    }
    let url = cx_tasks_url(fid, course_id, clazzid, now_ms());
    let resp = http::request(ctx, Platform::Chaoxing, "GET", &url, &[], None).await?;
    if let Some(e) = cx_page_error(resp.status, &resp.final_url, "课堂任务") {
        return Err(e);
    }
    let j: Value = serde_json::from_slice(&resp.body)
        .map_err(|e| format!("返回非 JSON（HTTP {}）：{}", resp.status, e))?;
    parse_cx_task_list(&j)
}

/// 解析作业列表页的 li 行：同一行取 data 链接、p.overHidden2 标题、p.status 状态
fn parse_cx_work_rows(html: &str, base_url: &str) -> Result<Vec<(String, String, String)>, String> {
    let li_re = regex::Regex::new(r#"(?is)<li\b([^>]*)>(.*?)</li>"#).map_err(|e| e.to_string())?;
    let data_re = regex::Regex::new(r#"(?is)\bdata\s*=\s*"([^"]*)""#).ok();
    let title_re =
        regex::Regex::new(r#"(?is)<p\b[^>]*class\s*=\s*"[^"]*\boverHidden2\b[^"]*"[^>]*>(.*?)</p>"#)
            .ok();
    let status_re =
        regex::Regex::new(r#"(?is)<p\b[^>]*class\s*=\s*"[^"]*\bstatus\b[^"]*"[^>]*>(.*?)</p>"#)
            .ok();
    let base = reqwest::Url::parse(base_url).ok();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for c in li_re.captures_iter(html) {
        let attrs = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let inner = c.get(2).map(|m| m.as_str()).unwrap_or("");
        let raw_data = data_re
            .as_ref()
            .and_then(|re| re.captures(attrs))
            .and_then(|x| x.get(1))
            .map(|m| m.as_str())
            .unwrap_or("");
        if raw_data.is_empty() {
            continue;
        }
        let raw_data = unescape_amp(raw_data);
        if !(raw_data.contains("work/task") || raw_data.contains("workId")) {
            continue;
        }
        let abs = base
            .as_ref()
            .and_then(|b| b.join(&raw_data).ok())
            .map(|u| u.to_string())
            .unwrap_or(raw_data);
        let title = title_re
            .as_ref()
            .and_then(|re| re.captures(inner))
            .and_then(|x| x.get(1))
            .map(|m| clean_name(&decode_basic_entities(&strip_html(m.as_str()))))
            .unwrap_or_default();
        let status_text = status_re
            .as_ref()
            .and_then(|re| re.captures(inner))
            .and_then(|x| x.get(1))
            .map(|m| decode_basic_entities(&strip_html(m.as_str())).trim().to_string())
            .unwrap_or_default();
        rows.push((abs, title, status_text));
    }
    if rows.is_empty() {
        let plain = strip_html(html);
        if !(plain.contains("暂无") || plain.contains("没有") || plain.trim().is_empty()) {
            return Err("未能解析作业列表（页面结构可能已变化）".to_string());
        }
    }
    Ok(rows)
}

#[derive(Default, Debug)]
struct WorkDetail {
    title: Option<String>,
    answer_window: Option<String>,
    answer_start_ms: Option<i64>,
    answer_end_ms: Option<i64>,
    deadline_ms: Option<i64>,
    submitted_at_text: Option<String>,
    submitted_at_ms: Option<i64>,
    full_score: Option<f64>,
    question_count: Option<i64>,
    submitted_success: bool,
}

/// 学习通作业页「月-日 时:分」→ 毫秒时间戳（Asia/Shanghai，当年；超过当前 +60 天视为去年）
fn parse_mdhm_to_ms(mdhm: &str, now_ref: i64) -> Option<i64> {
    let re = regex::Regex::new(r#"(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})"#).ok()?;
    let c = re.captures(mdhm)?;
    let month: u32 = c.get(1)?.as_str().parse().ok()?;
    let day: u32 = c.get(2)?.as_str().parse().ok()?;
    let hour: u32 = c.get(3)?.as_str().parse().ok()?;
    let minute: u32 = c.get(4)?.as_str().parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 {
        return None;
    }
    let year = asia_parts(now_ref).0;
    let mut ms = asia_datetime_to_ms(year, month, day, hour, minute);
    if ms > now_ref + 60 * 86_400_000 {
        ms = asia_datetime_to_ms(year - 1, month, day, hour, minute);
    }
    Some(ms)
}

fn parse_work_detail(html: &str, now_ref: i64) -> WorkDetail {
    let mut d = WorkDetail::default();
    let body_text = strip_html(html);
    let right_text = regex::Regex::new(
        r#"(?is)<div\b[^>]*class\s*=\s*"[^"]*rightBord[^"]*"[^>]*>(.*?)</div>"#,
    )
    .ok()
    .and_then(|re| re.captures(html))
    .map(|c| strip_html(c.get(1).map(|m| m.as_str()).unwrap_or("")))
    .unwrap_or_default();

    let right_win_re = regex::Regex::new(
        r#"(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s*至\s*(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})"#,
    )
    .ok();
    let body_win_re = regex::Regex::new(
        r#"作答时间[:：]?\s*(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s*至\s*(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})"#,
    )
    .ok();
    let win_caps = right_win_re
        .as_ref()
        .and_then(|re| re.captures(&right_text))
        .or_else(|| body_win_re.as_ref().and_then(|re| re.captures(&body_text)));
    if let Some(c) = win_caps {
        let g = |i: usize| c.get(i).map(|m| m.as_str()).unwrap_or("");
        let start_mdhm = format!("{}-{} {}:{}", g(1), g(2), g(3), g(4));
        let end_mdhm = format!("{}-{} {}:{}", g(5), g(6), g(7), g(8));
        d.answer_window = Some(format!(
            "{}-{} {}:{} 至 {}-{} {}:{}",
            g(1),
            g(2),
            g(3),
            g(4),
            g(5),
            g(6),
            g(7),
            g(8)
        ));
        d.answer_start_ms = parse_mdhm_to_ms(&start_mdhm, now_ref);
        d.answer_end_ms = parse_mdhm_to_ms(&end_mdhm, now_ref);
        d.deadline_ms = d.answer_end_ms;
    }
    if let Ok(re) = regex::Regex::new(r#"题量[:：]\s*(\d+)"#) {
        if let Some(c) = re.captures(&body_text) {
            d.question_count = c.get(1).and_then(|m| m.as_str().parse::<i64>().ok());
        }
    }
    if let Ok(re) = regex::Regex::new(r#"满分[:：]\s*(\d+(?:\.\d+)?)"#) {
        if let Some(c) = re.captures(&body_text) {
            d.full_score = c.get(1).and_then(|m| m.as_str().parse::<f64>().ok());
        }
    }
    if let Ok(re) = regex::Regex::new(r#"提交时间[:：]\s*(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})"#) {
        if let Some(c) = re.captures(&body_text) {
            if let Some(m) = c.get(1) {
                let t = m.as_str().to_string();
                d.submitted_at_ms = parse_mdhm_to_ms(&t, now_ref);
                d.submitted_at_text = Some(t);
            }
        }
    }
    if let Ok(re) = regex::Regex::new(
        r#"(?is)<[^>]*class\s*=\s*"[^"]*mark_title[^"]*"[^>]*>(.*?)</[a-z0-9]+>"#,
    ) {
        if let Some(c) = re.captures(html) {
            if let Some(m) = c.get(1) {
                let t = decode_basic_entities(&strip_html(m.as_str()));
                let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
                if !t.trim().is_empty() {
                    d.title = Some(t.trim().to_string());
                }
            }
        }
    }
    d.submitted_success = body_text.contains("提交成功");
    d
}

fn apply_work_detail(work: &mut Value, d: &WorkDetail) {
    let Some(obj) = work.as_object_mut() else { return };
    if let Some(t) = &d.title {
        let cur = obj.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
        if cur.is_empty() && !t.trim().is_empty() {
            obj.insert("title".into(), json!(t.trim()));
        }
    }
    if let Some(n) = d.question_count {
        obj.insert("questionCount".into(), json!(n));
    }
    if let Some(f) = d.full_score {
        let v = if f.fract() == 0.0 { json!(f as i64) } else { json!(f) };
        obj.insert("fullScore".into(), v);
    }
    if let Some(w) = &d.answer_window {
        obj.insert("answerWindow".into(), json!(w));
        if let Some(ms) = d.answer_start_ms {
            obj.insert("answerStartMs".into(), json!(ms));
        }
        if let Some(ms) = d.answer_end_ms {
            obj.insert("answerEndMs".into(), json!(ms));
        }
        if let Some(ms) = d.deadline_ms {
            obj.insert("deadlineMs".into(), json!(ms));
        }
    }
    if let Some(t) = &d.submitted_at_text {
        obj.insert("submittedAtText".into(), json!(t));
        if let Some(ms) = d.submitted_at_ms {
            obj.insert("submittedAtMs".into(), json!(ms));
        }
    }
    if d.submitted_success {
        let already = obj.get("submitted").and_then(|v| v.as_bool()).unwrap_or(false);
        if !already {
            obj.insert("submitted".into(), json!(true));
            let sk = obj.get("statusKey").and_then(|v| v.as_str()).unwrap_or("");
            if sk == "unsubmitted" {
                obj.insert("statusKey".into(), json!("pending_review"));
                obj.insert("statusLabel".into(), json!("已提交"));
            }
        }
    }
}

async fn cx_fetch_works(ctx: &Ctx, work_url: &str) -> Result<Vec<Value>, String> {
    let resp = http::get_text(ctx, Platform::Chaoxing, work_url, &[]).await?;
    if let Some(e) = cx_page_error(resp.status, &resp.final_url, "作业列表") {
        return Err(e);
    }
    let html = resp.text();
    let rows = parse_cx_work_rows(&html, &resp.final_url)?;
    let row_count = rows.len();
    let now_ref = now_ms();
    let mut works: Vec<Value> = Vec::with_capacity(row_count);
    for (idx, (abs, title, status_text)) in rows.into_iter().enumerate() {
        let (work_id, answer_id, enc) = parse_work_url(&abs);
        let (submitted, status_key, status_label) = classify_work_status(&status_text, answer_id.is_some());
        let mut work = json!({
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
        });
        // 逐条抓详情页（限流保护：单课程内串行 + ~30ms 间隔；外层课程并发受信号量限制）
        match http::get_text(ctx, Platform::Chaoxing, &abs, &[]).await {
            Ok(dr) => {
                if let Some(e) = cx_page_error(dr.status, &dr.final_url, "作业详情") {
                    if let Some(o) = work.as_object_mut() {
                        o.insert("detailError".into(), json!(e));
                    }
                } else {
                    let detail = parse_work_detail(&dr.text(), now_ref);
                    apply_work_detail(&mut work, &detail);
                }
            }
            Err(e) => {
                if let Some(o) = work.as_object_mut() {
                    o.insert("detailError".into(), json!(e));
                }
            }
        }
        works.push(work);
        if idx + 1 < row_count {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    }
    Ok(works)
}

/// 章节 HTML 纯解析（不发网络请求）：按起始标签位置切块，提取 chapter_unit 与 chapter_item。
/// regex crate 不支持环视（look-around），不能用 (?=...) 表达「直到下一个单元/条目」；
/// 改为记录全部起始标签位置、在相邻位置之间切片，正则也只编译一次（避免循环内重复编译）。
fn cx_parse_chapters(html: &str) -> Result<(Vec<Value>, Option<i64>, Option<i64>), String> {
    let mut points_done: Option<i64> = None;
    let mut points_total: Option<i64> = None;
    if let Ok(re) = regex::Regex::new(r"(?:已完成任务点[:：]\s*)?(\d+)\s*/\s*(\d+)") {
        if let Some(c) = re.captures(html) {
            points_done = c.get(1).and_then(|x| x.as_str().parse::<i64>().ok());
            points_total = c.get(2).and_then(|x| x.as_str().parse::<i64>().ok());
        }
    }
    let unit_open_re = regex::Regex::new(r#"(?is)<div[^>]*class="[^"]*chapter_unit[^"]*"[^>]*>"#)
        .map_err(|e| format!("章节正则编译失败：{e}"))?;
    let item_open_re = regex::Regex::new(r#"(?is)<div[^>]*id="cur(\d+)"[^>]*>"#)
        .map_err(|e| format!("章节条目正则编译失败：{e}"))?;
    // 单元块：第 i 个单元起始标签的末尾 → 第 i+1 个起始标签的开头（最后一个到文末）
    let units: Vec<(usize, usize)> = unit_open_re.find_iter(html).map(|m| (m.start(), m.end())).collect();
    let mut chapters: Vec<Value> = Vec::new();
    for (i, (_, unit_end)) in units.iter().enumerate() {
        let block_end = units.get(i + 1).map(|(s, _)| *s).unwrap_or(html.len());
        let block = &html[*unit_end..block_end];
        let unit_name = re_first(block, r#"(?is)<[^>]*class="[^"]*catalog_name[^"]*"[^>]*>([^<]*)<"#)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "未命名章节".to_string());
        // 条目块：同样按 cur 起始标签位置切
        let items: Vec<(String, usize, usize)> = item_open_re
            .captures_iter(block)
            .map(|c| {
                let m = c.get(0).expect("captures_iter 必带完整匹配");
                (c.get(1).map(|x| x.as_str().to_string()).unwrap_or_default(), m.start(), m.end())
            })
            .collect();
        let mut sections: Vec<Value> = Vec::new();
        for (j, (sid, item_end, _)) in items.iter().enumerate() {
            let sec_end = items.get(j + 1).map(|(_, s, _)| *s).unwrap_or(block.len());
            let ib = &block[*item_end..sec_end];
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
    Ok((chapters, points_done, points_total))
}

async fn cx_fetch_chapters(ctx: &Ctx, chapter_url: &str) -> Result<(Vec<Value>, Option<i64>, Option<i64>), String> {
    let resp = http::get_text(ctx, Platform::Chaoxing, chapter_url, &[]).await?;
    if let Some(e) = cx_page_error(resp.status, &resp.final_url, "章节") {
        return Err(e);
    }
    cx_parse_chapters(&resp.text())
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

/// 采集失败时可保留旧数据的分区（新数据字段 → 对应失败标记字段）
const PRESERVE_FIELDS: [(&str, &str); 5] = [
    ("discussions", "discussionsError"),
    ("works", "worksError"),
    ("chapters", "chaptersError"),
    ("exams", "examError"),
    ("tasks", "tasksError"),
];

fn has_error_field(course: &Value, error_key: &str) -> bool {
    match course.get(error_key) {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(_) => true,
    }
}

/// PRESERVE 语义：
/// - 仅当对应 `*Error` 字段存在（真正采集失败）且新列表为空、旧列表非空时，保留旧数据并移除失败标记；
/// - 成功且为空时接受空数组；
/// - 无失败信号但结果为空且旧数据非空时，不保留旧数据，仅记录提示。
fn apply_preserve(new_courses: &mut [Value], old_courses: &[Value], warnings: &mut Vec<String>) {
    for c in new_courses.iter_mut() {
        let Some(cid) = c.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            continue;
        };
        if cid.is_empty() {
            continue;
        }
        let Some(old) = old_courses
            .iter()
            .find(|x| x.get("id").and_then(|v| v.as_str()) == Some(cid.as_str()))
        else {
            continue;
        };
        let cname = c
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("课程")
            .to_string();
        let mut preserved: Vec<String> = Vec::new();
        let mut emptied: Vec<String> = Vec::new();
        for (key, err_key) in PRESERVE_FIELDS {
            let old_has = old
                .get(key)
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            if !old_has {
                continue;
            }
            let new_has = c
                .get(key)
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            if new_has {
                continue;
            }
            if has_error_field(c, err_key) {
                if let Some(o) = c.as_object_mut() {
                    if let Some(v) = old.get(key) {
                        o.insert(key.to_string(), v.clone());
                    }
                    // 旧数据已回填，去掉失败标记，避免 UI 用错误块盖住保留的数据
                    o.remove(err_key);
                }
                preserved.push(key.to_string());
            } else {
                emptied.push(key.to_string());
            }
        }
        if !preserved.is_empty() {
            warnings.push(format!(
                "{} 的 {} 本次采集失败，已保留上次结果",
                cname,
                preserved.join("、")
            ));
        }
        if !emptied.is_empty() {
            warnings.push(format!(
                "{} 的 {} 本次结果为空，已按空结果更新",
                cname,
                emptied.join("、")
            ));
        }
    }
}

/// 按扩展 background.js:325-334 的口径更新 state.user：
/// 雨课堂有 name 就覆盖并补 schoolNumber；学习通补 school，name 仅在当前为空时补。
fn apply_user_from_account(state: &mut Value, platform: &str, account: &Value) {
    let Some(root) = state.as_object_mut() else {
        return;
    };
    let user = root.entry("user".to_string()).or_insert_with(|| json!({}));
    if !user.is_object() {
        *user = json!({});
    }
    let Some(u) = user.as_object_mut() else {
        return;
    };
    for k in ["name", "schoolNumber", "school"] {
        let entry = u.entry(k.to_string()).or_insert_with(|| json!(""));
        if !entry.is_string() {
            *entry = json!("");
        }
    }
    let acc_name = account
        .get("name")
        .map(model::vstr)
        .unwrap_or_default()
        .trim()
        .to_string();
    match platform {
        "yuketang" => {
            if !acc_name.is_empty() {
                u.insert("name".to_string(), json!(acc_name));
                let num = account
                    .get("schoolNumber")
                    .map(model::vstr)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                if !num.is_empty() {
                    u.insert("schoolNumber".to_string(), json!(num));
                }
            }
        }
        "chaoxing" => {
            let school = account
                .get("schoolName")
                .map(model::vstr)
                .unwrap_or_default()
                .trim()
                .to_string();
            if !school.is_empty() {
                u.insert("school".to_string(), json!(school));
            }
            let cur_name_empty = u
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            if cur_name_empty && !acc_name.is_empty() {
                u.insert("name".to_string(), json!(acc_name));
            }
        }
        _ => {}
    }
}

/// 汇总同步结果：ok 仅全部平台成功时为 true，partial 部分成功，failed 无一成功；空平台按失败处理。
fn summarize_sync(total: usize, succeeded: usize) -> (bool, bool, bool, &'static str) {
    let all_ok = total > 0 && succeeded == total;
    let any_ok = succeeded > 0;
    let partial = any_ok && !all_ok;
    let failed = !any_ok;
    let message = if all_ok {
        "同步完成"
    } else if partial {
        "部分平台同步成功"
    } else {
        "同步未成功"
    };
    (all_ok, partial, failed, message)
}

fn make_result(ok: bool, status: &str, courses: usize, warnings: Vec<String>, message: &str) -> Value {
    json!({
        "ok": ok,
        "status": status,
        "courses": courses,
        "warnings": warnings,
        "message": message,
    })
}

fn cap_warnings(warnings: &[String]) -> Vec<String> {
    warnings.iter().take(20).cloned().collect()
}

fn success_message(courses: usize, warning_count: usize) -> String {
    if warning_count == 0 {
        format!("{} 门课程", courses)
    } else {
        format!("{} 门课程，{} 项提示", courses, warning_count)
    }
}

/// 同步锁的 RAII 守卫：无论正常返回、提前返回还是 panic，都保证复位 syncing 标志
struct SyncGuard(std::sync::Arc<std::sync::atomic::AtomicBool>);

impl Drop for SyncGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

pub async fn sync_platform(ctx: &Ctx, platforms: &[String]) -> Value {
    // 并发保护
    if ctx
        .syncing
        .compare_exchange(false, true, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst)
        .is_err()
    {
        return json!({
            "ok": false,
            "partial": false,
            "failed": false,
            "alreadyRunning": true,
            "message": "同步正在进行中，请稍候",
            "results": {},
        });
    }
    let _guard = SyncGuard(ctx.syncing.clone());
    do_sync(ctx, platforms).await
}

/// 单平台同步结果：result 严格为 {ok,status,courses,warnings,message}；
/// outcome 为 Some 时才落库 platforms.<p> 与更新 user。
struct PlatformSyncResult {
    key: String,
    result: Value,
    outcome: Option<CollectOutcome>,
}

/// 单平台同步：登录预检 → 采集 → 按失败信号保留旧数据 → 生成结果。
/// 两平台彼此并发执行，总耗时 ≈ 较慢的一方，而不是两边相加。
async fn sync_one_platform(
    ctx: Ctx,
    p: String,
    old_state0: Arc<Value>,
) -> PlatformSyncResult {
    let plat = match Platform::from_key(&p) {
        Some(x) => x,
        None => {
            let msg = format!("不支持的平台：{}", p);
            return PlatformSyncResult {
                key: p,
                result: make_result(false, "error", 0, vec![msg.clone()], &msg),
                outcome: None,
            };
        }
    };
    let label = match plat { Platform::Yuketang => "雨课堂", Platform::Chaoxing => "学习通" };
    // 登录态预检：未登录时先尝试用保存的 Auth 免扫码续期；仍失败才标记 login_required。
    // 雨课堂网络/服务端异常导致暂时无法确认时保留旧数据并报普通错误，不误报「请扫码登录」。
    let logged_in = match plat {
        Platform::Yuketang => match crate::login::yuketang_auth_state(&ctx).await {
            crate::login::YtSessionProbe::Valid => true,
            crate::login::YtSessionProbe::Unavailable => {
                let msg = "雨课堂暂时无法连接或验证登录状态，登录态已保留，请稍后重试".to_string();
                return PlatformSyncResult {
                    key: p,
                    result: make_result(false, "error", 0, vec![msg.clone()], &msg),
                    outcome: None,
                };
            }
            crate::login::YtSessionProbe::Invalid => false,
        },
        Platform::Chaoxing => crate::login::chaoxing_logged_in(&ctx).await,
    };
    if !logged_in {
        let msg = format!("{} 登录已失效，请在 App 内扫码登录", label);
        return PlatformSyncResult {
            key: p,
            result: make_result(false, "login_required", 0, vec![msg.clone()], &msg),
            outcome: None,
        };
    }
    let outcome: Result<CollectOutcome, CollectError> = match plat {
        Platform::Yuketang => collect_yuketang(&ctx).await,
        Platform::Chaoxing => collect_chaoxing(&ctx).await,
    };
    match outcome {
        Ok(mut o) => {
            let old_courses: Vec<Value> = old_state0
                .pointer(&format!("/platforms/{}/courses", p))
                .and_then(|x| x.as_array())
                .cloned()
                .unwrap_or_default();
            // 采集失败（存在对应 *Error 字段）且新列表为空时保留旧数据；成功为空则接受空数组
            if !old_courses.is_empty() {
                apply_preserve(&mut o.courses, &old_courses, &mut o.warnings);
            }
            let count = o.courses.len();
            if count == 0 && !old_courses.is_empty() {
                // 采集异常（0 门）但已有数据：保留旧数据，不覆盖，也不算平台成功
                let msg = format!("{} 本次未取到课程数据，已保留上次结果", label);
                let mut warnings = vec![msg.clone()];
                warnings.extend(o.warnings.iter().cloned());
                return PlatformSyncResult {
                    key: p,
                    result: make_result(false, "error", old_courses.len(), cap_warnings(&warnings), &msg),
                    outcome: None,
                };
            }
            let warnings = cap_warnings(&o.warnings);
            let status = if o.warnings.is_empty() { "ok" } else { "partial" };
            let message = success_message(count, o.warnings.len());
            PlatformSyncResult {
                key: p,
                result: make_result(true, status, count, warnings, &message),
                outcome: Some(o),
            }
        }
        Err(CollectError::LoginRequired(msg)) => PlatformSyncResult {
            key: p,
            result: make_result(false, "login_required", 0, vec![msg.clone()], &msg),
            outcome: None,
        },
        Err(CollectError::Other(msg)) => PlatformSyncResult {
            key: p,
            result: make_result(false, "error", 0, vec![msg.clone()], &msg),
            outcome: None,
        },
    }
}

async fn do_sync(ctx: &Ctx, platforms: &[String]) -> Value {
    let started_at = now_ms();
    // 去重但保留请求顺序；空 platforms 也走完流程并按失败处理
    let mut targets: Vec<String> = Vec::new();
    for p in platforms {
        if !targets.iter().any(|x| x == p) {
            targets.push(p.clone());
        }
    }
    let old_state0 = Arc::new(store_load(ctx));

    // 两平台并发抓取，一边失败不拖累另一边
    let mut set = tokio::task::JoinSet::new();
    for p in &targets {
        let ctx2 = ctx.clone();
        let p2 = p.clone();
        let old2 = old_state0.clone();
        set.spawn(sync_one_platform(ctx2, p2, old2));
    }
    let mut collected: Vec<PlatformSyncResult> = Vec::new();
    while let Some(j) = set.join_next().await {
        match j {
            Ok(t) => collected.push(t),
            Err(e) => dbg(ctx, &format!("同步任务异常：{}", e)),
        }
    }
    let mut by_key: HashMap<String, PlatformSyncResult> = HashMap::new();
    for r in collected {
        by_key.insert(r.key.clone(), r);
    }

    // 按请求顺序组装结果；任务异常缺失的平台按 error 处理
    let mut results = Map::new();
    let mut per_platform: Vec<PlatformSyncResult> = Vec::new();
    for p in &targets {
        let ps = match by_key.remove(p) {
            Some(r) => r,
            None => {
                let msg = "同步任务异常，请重试".to_string();
                PlatformSyncResult {
                    key: p.clone(),
                    result: make_result(false, "error", 0, vec![msg.clone()], &msg),
                    outcome: None,
                }
            }
        };
        results.insert(p.clone(), ps.result.clone());
        per_platform.push(ps);
    }

    let succeeded = per_platform
        .iter()
        .filter(|ps| ps.result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false))
        .count();
    let (all_ok, partial, failed, summary_message) = summarize_sync(targets.len(), succeeded);
    let now = now_ms();

    // 在 store 锁内基于最新 state 合并平台数据并更新 knownPending 基线：
    // 保留并发发生的 ignore/restore/settings 修改，且新增待办判定始终使用最新 ignored 集合。
    let mut fresh: Vec<model::OfficialTodo> = Vec::new();
    let mut had_baseline = false;
    let mut persisted = false;
    let committed = match crate::store::mutate(&ctx.state_path, |cur| {
        if !cur.is_object() {
            *cur = crate::store::default_state();
        }
        for ps in &per_platform {
            let entry = &ps.result;
            let status = entry.get("status").and_then(|v| v.as_str()).unwrap_or("error");
            let message = entry.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let warns: Vec<String> = entry
                .get("warnings")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(model::vstr).collect())
                .unwrap_or_default();
            if let Some(o) = &ps.outcome {
                if let Some(root) = cur.as_object_mut() {
                    let platforms = root
                        .entry("platforms".to_string())
                        .or_insert_with(|| json!({}));
                    if !platforms.is_object() {
                        *platforms = json!({});
                    }
                    if let Some(obj) = platforms.as_object_mut() {
                        obj.insert(
                            ps.key.clone(),
                            json!({
                                "platform": ps.key,
                                "account": o.account,
                                "courses": o.courses,
                            }),
                        );
                    }
                }
                apply_user_from_account(cur, &ps.key, &o.account);
            }
            set_source(cur, &ps.key, status, now, message, &warns);
        }
        if let Some(o) = cur.as_object_mut() {
            // syncedAt 仅至少一平台成功时推进；attemptedAt 每次同步都更新
            if !failed {
                o.insert("syncedAt".into(), json!(now));
            }
            o.insert("attemptedAt".into(), json!(now));
            o.insert(
                "syncStatus".into(),
                json!({
                    "running": false,
                    "current": null,
                    "message": summary_message,
                    "startedAt": started_at,
                    "finishedAt": now,
                    "results": Value::Object(results.clone()),
                    "ok": all_ok,
                    "partial": partial,
                    "platforms": targets,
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
        "ok": all_ok,
        "partial": partial,
        "failed": failed,
        "alreadyRunning": false,
        "message": summary_message,
        "results": Value::Object(results),
    })
}

fn set_source(state: &mut Value, platform: &str, status: &str, at: i64, message: &str, warnings: &[String]) {
    if let Some(o) = state.as_object_mut() {
        let sources = o.entry("sources".to_string()).or_insert_with(|| json!({}));
        if !sources.is_object() {
            *sources = json!({});
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> String {
        v.to_string()
    }

    #[test]
    fn cx_parse_chapters_extracts_units_and_items() {
        let html = concat!(
            r#"<div id="head"><p>已完成任务点：12 / 30</p></div>"#,
            r#"<div class="chapter_unit jianao"><div class="catalog_name">第一单元</div>"#,
            r#"<div id="cur101"><div class="catalog_name">视频一</div><i class="icon_yiwanc"></i></div>"#,
            r#"<div id="cur102"><div class="catalog_name">测验一</div></div>"#,
            r#"</div>"#,
            r#"<div class="chapter_unit"><div class="catalog_name">第二单元</div>"#,
            r#"<div id="cur201"><div class="catalog_name">阅读二</div></div>"#,
            r#"</div>"#,
        );
        let (chapters, done, total) = cx_parse_chapters(html).expect("正则应能编译");
        assert_eq!((done, total), (Some(12), Some(30)));
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[0]["name"], "第一单元");
        let secs = chapters[0]["sections"].as_array().unwrap();
        assert_eq!(secs.len(), 2);
        assert_eq!(secs[0]["id"], "101");
        assert_eq!(secs[0]["title"], "视频一");
        assert_eq!(secs[0]["completed"], true);
        assert_eq!(secs[0]["statusLabel"], "已完成");
        assert_eq!(secs[1]["completed"], false);
        assert_eq!(chapters[1]["name"], "第二单元");
        assert_eq!(chapters[1]["sections"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn cx_parse_chapters_handles_empty_and_unit_without_name() {
        let (chapters, done, total) = cx_parse_chapters("<html><body>没有章节</body></html>").unwrap();
        assert!(chapters.is_empty());
        assert_eq!(done, None);
        assert_eq!(total, None);
        let html = r#"<div class="chapter_unit"><div id="cur9"><span>无题条目</span></div></div>"#;
        let (chapters, _, _) = cx_parse_chapters(html).unwrap();
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0]["name"], "未命名章节");
        assert_eq!(chapters[0]["sections"].as_array().unwrap()[0]["title"], "章节 9");
    }

    #[test]
    fn summary_rules_for_all_partial_failed_and_empty() {
        assert_eq!(summarize_sync(2, 2), (true, false, false, "同步完成"));
        assert_eq!(summarize_sync(2, 1), (false, true, false, "部分平台同步成功"));
        assert_eq!(summarize_sync(2, 0), (false, false, true, "同步未成功"));
        assert_eq!(summarize_sync(0, 0), (false, false, true, "同步未成功"));
    }

    #[test]
    fn success_message_and_result_shape_are_strict() {
        assert_eq!(success_message(3, 0), "3 门课程");
        assert_eq!(success_message(3, 2), "3 门课程，2 项提示");
        let r = make_result(true, "partial", 3, vec![s("提示")], "3 门课程，1 项提示");
        let mut keys: Vec<String> = r.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, vec![s("courses"), s("message"), s("ok"), s("status"), s("warnings")]);
        assert_eq!(r["ok"], true);
        assert_eq!(r["status"], "partial");
        assert_eq!(r["courses"], 3);
        assert_eq!(r["warnings"][0], "提示");
        assert_eq!(r["message"], "3 门课程，1 项提示");
    }

    #[test]
    fn set_source_overwrites_all_fields_even_when_sources_not_object() {
        let mut st = json!({ "sources": Value::Null });
        set_source(&mut st, "yuketang", "partial", 40000000, "2 门课程，1 项提示", &[s("提示")]);
        let src = &st["sources"]["yuketang"];
        assert_eq!(src["status"], "partial");
        assert_eq!(src["at"], 40000000);
        assert_eq!(src["message"], "2 门课程，1 项提示");
        assert_eq!(src["warnings"][0], "提示");
        assert_eq!(src.as_object().unwrap().len(), 4);
        set_source(&mut st, "yuketang", "error", 40000001, "失败", &[s("失败")]);
        assert_eq!(st["sources"]["yuketang"]["status"], "error");
        assert_eq!(st["sources"]["yuketang"]["warnings"][0], "失败");
    }

    #[test]
    fn preserve_only_happens_on_error_field() {
        let old = vec![json!({
            "id": "cx-40000001",
            "name": "示例课程甲",
            "discussions": [{ "id": "40000002", "title": "旧话题" }],
            "works": [{ "id": "40000003", "title": "旧作业" }],
            "chapters": []
        })];
        let mut new_courses = vec![json!({
            "id": "cx-40000001",
            "name": "示例课程甲",
            "discussions": [],
            "discussionsError": "没有权限读取讨论列表",
            "works": [],
            "chapters": []
        })];
        let mut warnings: Vec<String> = Vec::new();
        apply_preserve(&mut new_courses, &old, &mut warnings);
        assert_eq!(new_courses[0]["discussions"][0]["id"], "40000002");
        assert!(new_courses[0].get("discussionsError").is_none(), "保留后应移除失败标记");
        assert_eq!(new_courses[0]["works"].as_array().unwrap().len(), 0, "无失败信号时空结果应被接受");
        assert!(warnings.iter().any(|w| w.contains("已保留上次结果") && w.contains("discussions")));
        assert!(warnings.iter().any(|w| w.contains("已按空结果更新") && w.contains("works")));

        // 有失败标记但新列表非空：不保留旧数据，失败标记与提示都不动
        let mut new_courses = vec![json!({
            "id": "cx-40000001",
            "name": "示例课程甲",
            "discussions": [{ "id": "40000009", "title": "新话题" }],
            "discussionsError": "偶发失败"
        })];
        let mut warnings: Vec<String> = Vec::new();
        apply_preserve(&mut new_courses, &old, &mut warnings);
        assert_eq!(new_courses[0]["discussions"][0]["id"], "40000009");
        assert_eq!(new_courses[0]["discussionsError"], "偶发失败");
        // works 缺失且无 worksError → 不保留旧数据，仅提示
        assert!(new_courses[0].get("works").is_none());
        assert!(warnings.iter().all(|w| !w.contains("已保留上次结果")));
        assert!(warnings.iter().any(|w| w.contains("works")));
    }

    #[test]
    fn user_update_matches_extension_rules() {
        let mut st = json!({ "user": { "name": "", "schoolNumber": "", "school": "" } });
        // 学习通先同步：name 为空可补，school 来自 schoolName
        apply_user_from_account(&mut st, "chaoxing", &json!({ "name": "李同学", "schoolName": "示例大学" }));
        assert_eq!(st["user"]["name"], "李同学");
        assert_eq!(st["user"]["school"], "示例大学");
        assert_eq!(st["user"]["schoolNumber"], "");

        // 雨课堂有 name 时覆盖并补 schoolNumber
        apply_user_from_account(&mut st, "yuketang", &json!({ "name": "张同学", "schoolNumber": "40000001" }));
        assert_eq!(st["user"]["name"], "张同学");
        assert_eq!(st["user"]["schoolNumber"], "40000001");

        // 学习通不再覆盖已有 name，但 school 仍更新
        apply_user_from_account(&mut st, "chaoxing", &json!({ "name": "另一名字", "schoolName": "另一学校" }));
        assert_eq!(st["user"]["name"], "张同学");
        assert_eq!(st["user"]["school"], "另一学校");

        // 雨课堂 name 为空时不改动 name / schoolNumber
        apply_user_from_account(&mut st, "yuketang", &json!({ "name": "", "schoolNumber": "99999999" }));
        assert_eq!(st["user"]["name"], "张同学");
        assert_eq!(st["user"]["schoolNumber"], "40000001");

        // 雨课堂有 name 但 schoolNumber 为空时保留原学号
        apply_user_from_account(&mut st, "yuketang", &json!({ "name": "王同学", "schoolNumber": "" }));
        assert_eq!(st["user"]["name"], "王同学");
        assert_eq!(st["user"]["schoolNumber"], "40000001");
    }

    #[test]
    fn sync_guard_resets_flag_on_drop_and_panic() {
        let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        {
            let _g = SyncGuard(flag.clone());
            assert!(flag.load(Ordering::SeqCst));
        }
        assert!(!flag.load(Ordering::SeqCst), "Drop 后应复位");
        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let flag2 = flag.clone();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _g = SyncGuard(flag2);
            panic!("模拟同步任务 panic");
        }));
        std::panic::set_hook(prev_hook);
        assert!(r.is_err());
        assert!(!flag.load(Ordering::SeqCst), "panic 后也应复位");
    }

    #[test]
    fn helpers_for_school_and_course_id_and_teacher_split() {
        assert_eq!(clean_school_name(" 示例大学（学生） "), "示例大学");
        assert_eq!(clean_school_name("示例大学(学生)"), "示例大学");
        assert_eq!(clean_school_name("示例大学（威海）"), "示例大学（威海）");
        assert_eq!(
            course_id_from_href(
                "https://mooc2-ans.chaoxing.com/x/stucoursemiddle?courseid=40000051&amp;clazzid=40000052"
            ),
            Some(s("40000051"))
        );
        assert_eq!(
            course_id_from_href("https://mooc2-ans.chaoxing.com/x/stucoursemiddle?classId=40000052"),
            None
        );
        assert_eq!(
            split_teacher_names("张老师，李老师/王老师;赵老师；钱老师,孙老师、周老师"),
            vec![
                s("张老师"),
                s("李老师"),
                s("王老师"),
                s("赵老师"),
                s("钱老师"),
                s("孙老师"),
                s("周老师")
            ]
        );
    }

    #[test]
    fn parse_course_teachers_from_list_cards() {
        let html = r#"
          <div id="stuNormalCourseListDiv">
            <div class="course learnCourse" id="c_1">
              <a href="https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stucoursemiddle?courseid=40000001&clazzid=40000002&cpi=40000003">示例课程甲</a>
              <div class="course-info">
                <p>示例大学</p>
                <p class="color3" title="张老师、李老师">张老师、李老师</p>
              </div>
            </div>
            <div class="course learnCourse" id="c_2">
              <a href="https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stucoursemiddle?courseid=40000011&amp;clazzid=40000012&amp;cpi=40000013">示例课程乙</a>
              <div class="course-info">
                <p>示例学院</p>
                <p class="teacher" title="王老师">王老师</p>
              </div>
            </div>
          </div>
        "#;
        let map = parse_cx_course_teachers(html);
        assert_eq!(map.get("40000001").unwrap(), &vec![s("张老师"), s("李老师")]);
        assert_eq!(map.get("40000011").unwrap(), &vec![s("王老师")]);
        assert!(map.get("40000099").is_none());
    }

    #[test]
    fn mdhm_year_inference_only_rolls_back_future_over_60_days() {
        let now_ref = asia_datetime_to_ms(2026, 12, 27, 12, 0);
        // 过去日期保持当年（不会推到明年）
        assert_eq!(
            parse_mdhm_to_ms("01-05 10:00", now_ref),
            Some(asia_datetime_to_ms(2026, 1, 5, 10, 0))
        );
        // 60 天内的未来日期保持当年
        assert_eq!(
            parse_mdhm_to_ms("12-31 10:00", now_ref),
            Some(asia_datetime_to_ms(2026, 12, 31, 10, 0))
        );
        // 超过当前 +60 天的「未来」视为去年
        let now_jan = asia_datetime_to_ms(2026, 1, 3, 12, 0);
        assert_eq!(
            parse_mdhm_to_ms("12-31 23:00", now_jan),
            Some(asia_datetime_to_ms(2025, 12, 31, 23, 0))
        );
        assert_eq!(parse_mdhm_to_ms("无时间", now_ref), None);
        assert_eq!(parse_mdhm_to_ms("13-40 25:99", now_ref), None);
    }

    #[test]
    fn work_rows_detail_and_status() {
        let html = r#"
          <ul class="bottomList">
            <li data="https://mooc1.chaoxing.com/mooc2/work/task?workId=40000021&amp;answerId=40000022&amp;enc=abc">
              <p class="overHidden2">第一次作业</p>
              <p class="status">待批阅</p>
            </li>
            <li data="/mooc2/work/task?workId=40000023">
              <p class="overHidden2">第二次作业</p>
              <p class="status">未提交</p>
            </li>
            <li><p>无 data 的行忽略</p></li>
          </ul>
        "#;
        let rows = parse_cx_work_rows(html, "https://mooc1.chaoxing.com/mooc2/work/list").unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].0.contains("workId=40000021"));
        assert_eq!(rows[0].1, "第一次作业");
        assert_eq!(rows[0].2, "待批阅");
        assert_eq!(rows[1].0, "https://mooc1.chaoxing.com/mooc2/work/task?workId=40000023");
        assert_eq!(rows[1].1, "第二次作业");
        assert_eq!(rows[1].2, "未提交");

        let (wid, aid, enc) = parse_work_url(&rows[0].0);
        assert_eq!(wid, Some(40000021));
        assert_eq!(aid, Some(40000022));
        assert_eq!(enc, "abc");

        assert_eq!(
            classify_work_status("已完成", false),
            (true, s("completed"), s("已完成"))
        );
        assert_eq!(
            classify_work_status("待批阅", false),
            (true, s("pending_review"), s("待批阅"))
        );
        assert_eq!(
            classify_work_status("未提交", false),
            (false, s("unsubmitted"), s("未提交"))
        );
        assert_eq!(
            classify_work_status("", true),
            (true, s("pending_review"), s("已提交"))
        );

        assert!(parse_cx_work_rows("<html><body>暂无作业</body></html>", "https://mooc1.chaoxing.com/")
            .unwrap()
            .is_empty());
        assert!(parse_cx_work_rows("<html><body><div>未知结构</div></body></html>", "https://mooc1.chaoxing.com/")
            .is_err());

        let now_ref = asia_datetime_to_ms(2026, 12, 27, 12, 0);
        let detail_html = r#"
          <div class="mark_title">第一次作业</div>
          <div class="rightBord">作答时间：12-28 08:00 至 12-30 23:59</div>
          <p>题量：10</p>
          <p>满分：100.5</p>
          <p>提交时间：12-27 11:30</p>
          <p>提交成功</p>
        "#;
        let d = parse_work_detail(detail_html, now_ref);
        assert_eq!(d.title.as_deref(), Some("第一次作业"));
        assert_eq!(d.question_count, Some(10));
        assert_eq!(d.full_score, Some(100.5));
        assert_eq!(d.answer_window.as_deref(), Some("12-28 08:00 至 12-30 23:59"));
        assert_eq!(d.answer_start_ms, Some(asia_datetime_to_ms(2026, 12, 28, 8, 0)));
        assert_eq!(d.deadline_ms, Some(asia_datetime_to_ms(2026, 12, 30, 23, 59)));
        assert_eq!(d.submitted_at_text.as_deref(), Some("12-27 11:30"));
        assert_eq!(d.submitted_at_ms, Some(asia_datetime_to_ms(2026, 12, 27, 11, 30)));
        assert!(d.submitted_success);

        let mut work = json!({
            "id": "40000021",
            "workId": 40000021,
            "title": "",
            "submitted": false,
            "statusKey": "unsubmitted",
            "statusLabel": "未提交",
            "answerWindow": null,
            "answerStartMs": null,
            "answerEndMs": null,
            "deadlineMs": null,
            "submittedAtText": null,
            "submittedAtMs": null,
            "fullScore": null,
            "questionCount": null
        });
        apply_work_detail(&mut work, &d);
        assert_eq!(work["title"], "第一次作业");
        assert_eq!(work["questionCount"], 10);
        assert_eq!(work["fullScore"], 100.5);
        assert_eq!(work["answerWindow"], "12-28 08:00 至 12-30 23:59");
        assert_eq!(work["deadlineMs"], asia_datetime_to_ms(2026, 12, 30, 23, 59));
        assert_eq!(work["submitted"], true);
        assert_eq!(work["statusKey"], "pending_review");
        assert_eq!(work["statusLabel"], "已提交");

        // 已提交的作业不因详情页「提交成功」改写状态
        let mut submitted = json!({
            "submitted": true,
            "statusKey": "completed",
            "statusLabel": "已完成"
        });
        apply_work_detail(&mut submitted, &d);
        assert_eq!(submitted["statusKey"], "completed");
        assert_eq!(submitted["statusLabel"], "已完成");
    }

    #[test]
    fn parse_tasks_and_exams() {
        let j = json!({
            "data": { "activeList": [
                { "id": 40000031, "name": "签到活动", "activeType": 2 },
                { "activeId": "40000032", "title": "问卷", "type": 5 },
                { "id": null, "activeName": "无标题" }
            ] }
        });
        let items = parse_cx_task_list(&j).unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], 40000031);
        assert_eq!(items[0]["title"], "签到活动");
        assert_eq!(items[0]["rawType"], 2);
        assert_eq!(items[1]["id"], "40000032");
        assert_eq!(items[1]["title"], "问卷");
        assert_eq!(items[1]["rawType"], 5);
        assert_eq!(items[2]["id"], Value::Null);
        assert_eq!(items[2]["title"], "无标题");
        assert!(parse_cx_task_list(&json!({ "data": {} })).is_err());

        let empty_html = "<html><body><div class=\"empty\">暂无考试</div></body></html>";
        let (items, text) =
            cx_parse_exams(empty_html, "https://mooc1.chaoxing.com/mooc2/exam/exam-list").unwrap();
        assert!(items.is_empty());
        assert!(text.contains("暂无考试"));

        let html = r#"
          <ul class="exam-list">
            <li>
              <a href="/mooc2/exam/exam-ans/exam/test?examId=40000041">期末考试</a>
              <h3 class="exam-title">期末考试</h3>
              <p>2026-12-30 09:00 开考</p>
            </li>
          </ul>
        "#;
        let (items, _) = cx_parse_exams(
            html,
            "https://mooc1.chaoxing.com/mooc2/exam/exam-list?courseId=40000001",
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "期末考试");
        assert_eq!(
            items[0]["url"],
            "https://mooc1.chaoxing.com/mooc2/exam/exam-ans/exam/test?examId=40000041"
        );
        assert!(items[0]["rawText"].as_str().unwrap().contains("期末考试"));

        assert!(cx_parse_exams(
            "<html><body><div>未知结构</div></body></html>",
            "https://mooc1.chaoxing.com/"
        )
        .is_err());
        assert!(cx_parse_exams(
            "<html><body><div>提示</div><p>参数传递不正确！</p></body></html>",
            "https://mooc1.chaoxing.com/"
        )
        .is_err());
    }

    #[test]
    fn build_exam_url_carries_hidden_tokens() {
        let stu = r#"
          <li dataname="ks">
            <a href="javascript:void(0);" title="考试"
               data-url="https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list">考试</a>
          </li>
          <input type="hidden" id="courseid" name="courseid" value="268368274"/>
          <input type="hidden" id="clazzid" name="clazzid" value="157858183"/>
          <input type="hidden" id="cpi" name="cpi" value="594489941"/>
          <input type="hidden" id="heardUt" name="heardUt" value="s"/>
          <input type="hidden" id="userId" name="userId" value="488368236"/>
          <input type="hidden" value='openc123' id='openc'/>
          <input type="hidden" id="enc" name="enc" value="stuenc456"/>
          <input type="hidden" id="examEnc" name="examEnc" value="exam789"/>
          <input type="hidden" id="t" name="t" value="111"/>
          <input type="hidden" id="enc2" name="enc2" value="enc2abc"/>
        "#;
        let url = cx_build_exam_url(stu, "1", "2", "3", "4", "5", "6");
        assert!(
            url.starts_with("https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list?"),
            "unexpected url: {url}"
        );
        for part in [
            "courseid=268368274",
            "clazzid=157858183",
            "cpi=594489941",
            "ut=s",
            "t=111",
            "userId=488368236",
            "enc2=enc2abc",
            "stuenc=stuenc456",
            "enc=exam789",
            "openc=openc123",
        ] {
            assert!(url.contains(part), "missing {part} in {url}");
        }

        let fallback = cx_build_exam_url("<html></html>", "10", "20", "30", "40", "50", "60");
        assert!(
            fallback.starts_with("https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list?"),
            "unexpected fallback url: {fallback}"
        );
        assert!(fallback.contains("courseid=10"));
        assert!(fallback.contains("clazzid=20"));
        assert!(fallback.contains("cpi=30"));
        assert!(fallback.contains("stuenc=40"));
        assert!(fallback.contains("userId=50"));
        assert!(fallback.contains("enc2=60"));
    }
}
