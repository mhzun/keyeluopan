// 课业罗盘 · 纯逻辑：官方待办口径、忽略、角标、新增待办检测、CSV 行。
// 与 extension/lib/model.js 的 buildTodos / computeStats 口径保持一致，
// 但这里只用 Rust 侧需要的最小集（提醒、角标、导出）。
use crate::util::asia_datetime;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::OnceLock;

fn arr<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(|x| x.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[])
}

fn arr_direct(v: &Value) -> &[Value] {
    v.as_array().map(|a| a.as_slice()).unwrap_or(&[])
}

/// JSON 值转成与 JS String() 接近的字符串（整数不带小数）
pub fn vstr(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 {
                    format!("{:.0}", f)
                } else {
                    f.to_string()
                }
            } else {
                String::new()
            }
        }
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        _ => v.to_string(),
    }
}

fn s(v: &Value, key: &str) -> String {
    v.get(key).map(vstr).unwrap_or_default()
}

fn as_bool(v: &Value, key: &str) -> bool {
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(false)
}

/// 容错数字解析：接受数字、数字字符串（含小数）与浮点数；非法返回 None。
pub fn num_value(x: &Value) -> Option<i64> {
    match x {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => {
            let t = s.trim();
            t.parse::<i64>()
                .ok()
                .or_else(|| t.parse::<f64>().ok().map(|f| f as i64))
        }
        _ => None,
    }
}

fn num_opt(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(num_value)
}

/// 学习通作业待办 key 的 id 段：与前端 workIdOf 一致，优先 id，缺失（或 null）再用 workId。
pub fn work_id_of(work: &Value) -> String {
    match work.get("id") {
        Some(Value::Null) | None => work.get("workId").map(vstr).unwrap_or_default(),
        Some(v) => vstr(v),
    }
}

pub fn has_action_hint(text: &str) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"(上传|提交|摘抄|截止|完成|填写|打卡|作业|任务|报告|发送|发给|发给老师|整理|撰写|制作)")
            .unwrap()
    });
    re.is_match(text)
}

/// 忽略集合：兼容 [ "key" ] 与 [ { key, at } ] 两种写法
pub fn ignored_keys(state: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Some(list) = state.get("ignored").and_then(|x| x.as_array()) {
        for item in list {
            let key = match item {
                Value::String(k) => Some(k.clone()),
                _ => item.get("key").map(vstr),
            };
            if let Some(k) = key {
                if !k.is_empty() {
                    set.insert(k);
                }
            }
        }
    }
    set
}

#[derive(Clone)]
pub struct OfficialTodo {
    pub key: String,
    pub title: String,
    pub course_name: String,
    pub category: String,
    pub deadline_ms: Option<i64>,
}

/// 生成全部官方待办（未过滤忽略）
pub fn official_todos(state: &Value) -> Vec<OfficialTodo> {
    let mut out = Vec::new();
    let yt = state.get("platforms").and_then(|p| p.get("yuketang"));
    if let Some(yt) = yt {
        for c in arr(yt, "courses") {
            let course_id = s(c, "courseId");
            let course_name = s(c, "name");
            for a in arr(c, "assignments") {
                if as_bool(a, "completed") {
                    continue;
                }
                let id = s(a, "id");
                let deadline = if as_bool(a, "deadlineIsDefault") {
                    None
                } else {
                    num_opt(a, "deadlineMs")
                };
                out.push(OfficialTodo {
                    key: format!("yt:assignment:{}:{}", course_id, id),
                    title: s(a, "name"),
                    course_name: course_name.clone(),
                    category: "assignment".to_string(),
                    deadline_ms: deadline,
                });
            }
            for t in arr(c, "discussions") {
                if as_bool(t, "iCommented") {
                    continue;
                }
                out.push(OfficialTodo {
                    key: format!("yt:discussion:{}:{}", course_id, s(t, "id")),
                    title: s(t, "title"),
                    course_name: course_name.clone(),
                    category: "discussion".to_string(),
                    deadline_ms: None,
                });
            }
        }
    }
    let cx = state.get("platforms").and_then(|p| p.get("chaoxing"));
    if let Some(cx) = cx {
        for c in arr(cx, "courses") {
            let course_id = s(c, "courseId");
            let course_name = s(c, "name");
            for w in arr(c, "works") {
                if as_bool(w, "submitted") {
                    continue;
                }
                out.push(OfficialTodo {
                    key: format!("cx:work:{}:{}", course_id, work_id_of(w)),
                    title: s(w, "title"),
                    course_name: course_name.clone(),
                    category: "assignment".to_string(),
                    deadline_ms: num_opt(w, "deadlineMs"),
                });
            }
            let disc_err = c.get("discussionsError").and_then(|x| x.as_str());
            if disc_err.is_none() {
                for t in arr(c, "discussions") {
                    if !as_bool(t, "isTeacherTopic") || as_bool(t, "iReplied") {
                        continue;
                    }
                    out.push(OfficialTodo {
                        key: format!("cx:discussion:{}:{}", course_id, s(t, "id")),
                        title: s(t, "title"),
                        course_name: course_name.clone(),
                        category: "discussion".to_string(),
                        deadline_ms: None,
                    });
                }
            }
        }
    }
    out
}

/// 角标 = 官方待办数（忽略项不计）
pub fn official_pending_count(state: &Value) -> usize {
    let ign = ignored_keys(state);
    official_todos(state)
        .into_iter()
        .filter(|t| !ign.contains(&t.key))
        .count()
}

/// 同步后用于对比的新增待办（排除已忽略、排除已知基线）
pub fn new_pending(state: &Value) -> Vec<OfficialTodo> {
    let ign = ignored_keys(state);
    let known: HashSet<String> = state
        .get("knownPending")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().map(vstr).collect())
        .unwrap_or_default();
    official_todos(state)
        .into_iter()
        .filter(|t| !ign.contains(&t.key) && !known.contains(&t.key))
        .collect()
}

/// 需要提醒的临近截止官方待办
pub fn deadlines_within(state: &Value, lead_hours: i64, now_ms: i64) -> Vec<OfficialTodo> {
    let ign = ignored_keys(state);
    let window = lead_hours.saturating_mul(3_600_000);
    official_todos(state)
        .into_iter()
        .filter(|t| !ign.contains(&t.key))
        .filter(|t| match t.deadline_ms {
            Some(d) => d > now_ms && (d - now_ms) <= window,
            None => false,
        })
        .collect()
}

/// 导出 CSV 的行（官方 / 课堂 / 公告 / 已忽略 四类）
pub fn csv_rows(state: &Value) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    rows.push(
        ["分类", "平台", "类型", "课程", "教师", "标题", "状态", "截止时间", "详情", "链接"]
            .iter()
            .map(|s| s.to_string())
            .collect(),
    );
    let ign = ignored_keys(state);
    let yt = state.get("platforms").and_then(|p| p.get("yuketang"));
    let cx = state.get("platforms").and_then(|p| p.get("chaoxing"));

    let mut push = |group: &str,
                    platform: &str,
                    type_label: &str,
                    course: &str,
                    teacher: &str,
                    title: &str,
                    status: &str,
                    deadline: Option<i64>,
                    detail: &str,
                    url: &str| {
        rows.push(vec![
            group.to_string(),
            platform.to_string(),
            type_label.to_string(),
            course.to_string(),
            teacher.to_string(),
            title.to_string(),
            status.to_string(),
            deadline.map(asia_datetime).unwrap_or_default(),
            detail.replace(['\r', '\n'], " "),
            url.to_string(),
        ]);
    };

    if let Some(yt) = yt {
        for c in arr(yt, "courses") {
            let cid = s(c, "courseId");
            let name = s(c, "name");
            let teacher = s(c, "teacher");
            let url = s(c, "url");
            // 作业
            for a in arr(c, "assignments") {
                let key = format!("yt:assignment:{}:{}", cid, s(a, "id"));
                if as_bool(a, "completed") {
                    continue;
                }
                let grp = if ign.contains(&key) { "已忽略" } else { "官方待办" };
                let deadline = if as_bool(a, "deadlineIsDefault") {
                    None
                } else {
                    num_opt(a, "deadlineMs")
                };
                push(
                    grp,
                    "雨课堂",
                    &s(a, "typeLabel"),
                    &name,
                    &teacher,
                    &s(a, "name"),
                    &s(a, "statusLabel"),
                    deadline,
                    &s(a, "status"),
                    &url,
                );
            }
            // 讨论
            for t in arr(c, "discussions") {
                let key = format!("yt:discussion:{}:{}", cid, s(t, "id"));
                if as_bool(t, "iCommented") {
                    continue;
                }
                let grp = if ign.contains(&key) { "已忽略" } else { "官方待办" };
                push(
                    grp,
                    "雨课堂",
                    "讨论区",
                    &name,
                    &teacher,
                    &s(t, "title"),
                    "我未评论",
                    None,
                    &s(t, "contentSnippet"),
                    &url,
                );
            }
            // 课堂活动
            for ch in arr(c, "chapters") {
                for l in arr(ch, "leaves") {
                    if num_opt(l, "type") != Some(8) || as_bool(l, "completed") {
                        continue;
                    }
                    let key = format!("yt:classroom:{}:{}", cid, s(l, "id"));
                    let grp = if ign.contains(&key) { "已忽略" } else { "课堂活动" };
                    push(
                        grp,
                        "雨课堂",
                        "课堂活动",
                        &name,
                        &teacher,
                        &s(l, "name"),
                        &s(l, "statusLabel"),
                        None,
                        "",
                        &url,
                    );
                }
            }
            // 公告提醒
            for a in arr(c, "announcements") {
                let text = s(a, "text");
                if !has_action_hint(&text) {
                    continue;
                }
                let key = format!("yt:announcement:{}:{}", cid, s(a, "id"));
                let grp = if ign.contains(&key) { "已忽略" } else { "公告提醒" };
                push(
                    grp,
                    "雨课堂",
                    "公告",
                    &name,
                    &teacher,
                    &s(a, "title"),
                    if as_bool(a, "read") { "已读" } else { "未读" },
                    None,
                    &text,
                    &s(c, "discussUrl"),
                );
            }
        }
    }
    if let Some(cx) = cx {
        for c in arr(cx, "courses") {
            let cid = s(c, "courseId");
            let name = s(c, "name");
            let teacher = s(c, "teacher");
            let url = s(c, "url");
            for w in arr(c, "works") {
                let key = format!("cx:work:{}:{}", cid, work_id_of(w));
                if as_bool(w, "submitted") {
                    continue;
                }
                let grp = if ign.contains(&key) { "已忽略" } else { "官方待办" };
                push(
                    grp,
                    "学习通",
                    "作业",
                    &name,
                    &teacher,
                    &s(w, "title"),
                    &s(w, "statusLabel"),
                    num_opt(w, "deadlineMs"),
                    &s(w, "answerWindow"),
                    &s(w, "url"),
                );
            }
            if c.get("discussionsError").and_then(|x| x.as_str()).is_none() {
                for t in arr(c, "discussions") {
                    if !as_bool(t, "isTeacherTopic") || as_bool(t, "iReplied") {
                        continue;
                    }
                    let key = format!("cx:discussion:{}:{}", cid, s(t, "id"));
                    let grp = if ign.contains(&key) { "已忽略" } else { "官方待办" };
                    push(
                        grp,
                        "学习通",
                        "讨论区",
                        &name,
                        &teacher,
                        &s(t, "title"),
                        "我未回复",
                        None,
                        &s(t, "contentSnippet"),
                        &url,
                    );
                }
            }
        }
    }
    rows
}

pub fn to_csv(rows: &[Vec<String>]) -> String {
    let body: Vec<String> = rows
        .iter()
        .map(|r| {
            r.iter()
                .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(",")
        })
        .collect();
    format!("\u{feff}{}", body.join("\r\n"))
}

/// 当前官方待办 key 集合（用于更新 knownPending 基线）
pub fn official_key_list(state: &Value) -> Vec<String> {
    official_todos(state).into_iter().map(|t| t.key).collect()
}

/// 从待办 key 反推前端课程 id（用于「点击通知跳转到对应课程」）。
/// key 形如 `yt:assignment:{courseId}:{itemId}` / `cx:work:{courseId}:{workId}`；
/// 前端课程 id 为 `yt-{courseId}` / `cx-{courseId}`（见 sync.rs 建课程处的 id 拼接）。
/// 第 3 段即平台原生 courseId，经 vstr 归一为整数字符串，与 id 后缀一致。
pub fn course_id_from_todo_key(key: &str) -> Option<String> {
    let mut seg = key.split(':');
    let plat = seg.next()?;
    let _kind = seg.next()?;
    let cid = seg.next()?;
    if cid.is_empty() {
        return None;
    }
    match plat {
        "yt" => Some(format!("yt-{}", cid)),
        "cx" => Some(format!("cx-{}", cid)),
        _ => None,
    }
}

// 供其它模块使用的小工具
pub fn state_courses_count(state: &Value, platform: &str) -> usize {
    state
        .get("platforms")
        .and_then(|p| p.get(platform))
        .map(|p| arr_direct(p.get("courses").unwrap_or(&Value::Null)).len())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::{course_id_from_todo_key, num_value, work_id_of};
    use serde_json::json;

    // 测试用 ID 一律取虚构段 40000000–40999999（脱敏扫描要求）
    #[test]
    fn work_id_prefers_id_field_then_work_id() {
        assert_eq!(work_id_of(&json!({ "id": "40000822", "workId": 40000999 })), "40000822");
        // id 存在但为空串时按 JS ?? 语义保留空串，不回退 workId
        assert_eq!(work_id_of(&json!({ "id": "", "workId": "40000999" })), "");
        assert_eq!(work_id_of(&json!({ "id": null, "workId": "40000999" })), "40000999");
        assert_eq!(work_id_of(&json!({ "workId": 40000999 })), "40000999");
        assert_eq!(work_id_of(&json!({})), "");
    }

    #[test]
    fn num_value_accepts_numbers_and_numeric_strings() {
        assert_eq!(num_value(&json!(72)), Some(72));
        assert_eq!(num_value(&json!(72.9)), Some(72));
        assert_eq!(num_value(&json!("72")), Some(72));
        assert_eq!(num_value(&json!("72.5")), Some(72));
        assert_eq!(num_value(&json!("abc")), None);
        assert_eq!(num_value(&json!(null)), None);
    }
    #[test]
    fn todo_key_maps_to_frontend_course_id() {
        // 雨课堂：key 第 3 段是原生 courseId，前端课程 id 为 yt-{courseId}
        assert_eq!(
            course_id_from_todo_key("yt:assignment:40000001:40000002"),
            Some("yt-40000001".to_string())
        );
        assert_eq!(
            course_id_from_todo_key("yt:discussion:40000003:40000004"),
            Some("yt-40000003".to_string())
        );
        // 学习通：cx-{courseId}
        assert_eq!(
            course_id_from_todo_key("cx:work:40000005:40000006"),
            Some("cx-40000005".to_string())
        );
        assert_eq!(
            course_id_from_todo_key("cx:discussion:40000005:40000007"),
            Some("cx-40000005".to_string())
        );
    }

    #[test]
    fn malformed_or_unknown_key_yields_none() {
        assert_eq!(course_id_from_todo_key(""), None);
        assert_eq!(course_id_from_todo_key("yt:assignment"), None);
        assert_eq!(course_id_from_todo_key("yt:assignment::123"), None); // 空 courseId
        assert_eq!(course_id_from_todo_key("xx:assignment:123:456"), None); // 未知平台
    }
}
