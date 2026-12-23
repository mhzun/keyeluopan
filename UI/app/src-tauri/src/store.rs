// 课业罗盘 · 状态落库（JSON 文件，与扩展 state 同构）+ 忽略/设置/重置/导出
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::util::{asia_date, now_ms};

const SEED_JSON: &str = include_str!("../seed.json");

static STORE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock() -> std::sync::MutexGuard<'static, ()> {
    STORE_LOCK.get_or_init(|| Mutex::new(())).lock().expect("store lock")
}

pub fn seed_state() -> Value {
    serde_json::from_str::<Value>(SEED_JSON).unwrap_or_else(|_| json!({}))
}

fn default_settings() -> Value {
    json!({
        "autoSyncMinutes": 60,
        "notifications": true,
        "deadlineLeadHours": 72,
        "dailyDigest": true,
        "digestTime": "20:00",
        "theme": "dark",
        "autostartShowWindow": true,
    })
}

/// 默认全量 state：以 seed 快照为底，补齐运行期字段，保证前端 model.js 直接可用。
pub fn default_state() -> Value {
    let mut st = seed_state();
    let obj = match st.as_object_mut() {
        Some(o) => o,
        None => return json!({}),
    };
    obj.entry("schemaVersion").or_insert(json!(1));
    obj.entry("seededAt").or_insert(json!(null));
    obj.entry("ignored").or_insert(json!([]));
    obj.entry("knownPending").or_insert(json!([]));
    obj.entry("settings").or_insert_with(default_settings);
    obj.entry("syncStatus").or_insert(json!({
        "running": false, "current": null, "message": "",
        "startedAt": null, "finishedAt": null, "results": null
    }));
    obj.entry("meta").or_insert(json!({ "notifiedDeadlines": {}, "lastDigestDate": "" }));
    // 确保 sources 每平台有 warnings 数组
    if let Some(sources) = obj.get_mut("sources").and_then(|v| v.as_object_mut()) {
        for p in ["yuketang", "chaoxing"] {
            let entry = sources.entry(p.to_string()).or_insert(json!({}));
            if let Some(e) = entry.as_object_mut() {
                e.entry("status").or_insert(json!("seed"));
                e.entry("at").or_insert(json!(null));
                e.entry("message").or_insert(json!("尚未同步"));
                e.entry("warnings").or_insert(json!([]));
            }
        }
    }
    if let Some(platforms) = obj.get_mut("platforms").and_then(|v| v.as_object_mut()) {
        for p in ["yuketang", "chaoxing"] {
            let entry = platforms
                .entry(p.to_string())
                .or_insert(json!({ "platform": p, "account": null, "courses": [] }));
            if let Some(e) = entry.as_object_mut() {
                e.entry("platform").or_insert(json!(p));
                e.entry("courses").or_insert(json!([]));
            }
        }
    }
    st
}

/// 加载：文件存在且可解析则用，否则用默认（seed）并立即落盘。
pub fn load_state(path: &Path) -> Value {
    let _g = lock();
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or_else(|_| {
            let d = default_state();
            let _ = write_json(path, &d);
            d
        }),
        Err(_) => {
            let d = default_state();
            let _ = write_json(path, &d);
            d
        }
    }
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    // 原子写：先写临时文件再替换（Windows 上用 rename 覆盖已存在文件）
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    match fs::rename(&tmp, path) {
        Ok(_) => Ok(()),
        Err(_) => {
            // 回退：直接写
            let _ = fs::remove_file(&tmp);
            fs::write(path, serde_json::to_string_pretty(value).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())
        }
    }
}

pub fn save_state(path: &Path, value: &Value) -> Result<(), String> {
    let _g = lock();
    write_json(path, value)
}

/// 在锁内对 state 做一次读改写，返回新 state
pub fn mutate<F: FnOnce(&mut Value)>(path: &Path, f: F) -> Result<Value, String> {
    let _g = lock();
    let mut st = match fs::read_to_string(path) {
        Ok(t) => serde_json::from_str::<Value>(&t).unwrap_or_else(|_| default_state()),
        Err(_) => default_state(),
    };
    f(&mut st);
    write_json(path, &st)?;
    Ok(st)
}

pub fn ignore_todo(path: &Path, key: &str) -> Result<Value, String> {
    mutate(path, |st| {
        let arr = st
            .as_object_mut()
            .and_then(|o| o.get_mut("ignored"))
            .and_then(|v| v.as_array_mut());
        if let Some(arr) = arr {
            let exists = arr.iter().any(|x| match x {
                Value::String(k) => k == key,
                _ => x.get("key").and_then(|k| k.as_str()) == Some(key),
            });
            if !exists {
                arr.push(json!({ "key": key, "at": now_ms() }));
            }
        } else if let Some(o) = st.as_object_mut() {
            o.insert("ignored".to_string(), json!([{ "key": key, "at": now_ms() }]));
        }
    })
}

pub fn restore_todo(path: &Path, key: &str) -> Result<Value, String> {
    mutate(path, |st| {
        if let Some(arr) = st
            .as_object_mut()
            .and_then(|o| o.get_mut("ignored"))
            .and_then(|v| v.as_array_mut())
        {
            arr.retain(|x| match x {
                Value::String(k) => k != key,
                _ => x.get("key").and_then(|k| k.as_str()) != Some(key),
            });
        }
    })
}

pub fn update_settings(path: &Path, patch: &Map<String, Value>) -> Result<Value, String> {
    mutate(path, |st| {
        if let Some(settings) = st
            .as_object_mut()
            .and_then(|o| o.get_mut("settings"))
            .and_then(|v| v.as_object_mut())
        {
            for (k, v) in patch {
                settings.insert(k.clone(), v.clone());
            }
        }
    })
}

pub fn reset_seed(path: &Path) -> Result<Value, String> {
    mutate(path, |st| {
        let keep_theme = st
            .get("settings")
            .and_then(|s| s.get("theme"))
            .cloned();
        let mut fresh = default_state();
        if let (Some(theme), Some(settings)) = (
            keep_theme,
            fresh.get_mut("settings").and_then(|s| s.as_object_mut()),
        ) {
            settings.insert("theme".to_string(), theme);
        }
        // 保留用户主题
        *st = fresh;
    })
}

fn exports_dir(data_dir: &Path) -> PathBuf {
    let dir = data_dir.join("exports");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn export_json(path: &Path, data_dir: &Path) -> Result<String, String> {
    let st = load_state(path);
    let doc = json!({
        "app": "课业罗盘",
        "version": env!("CARGO_PKG_VERSION"),
        "exportedAt": crate::util::asia_datetime(crate::util::now_ms()),
        "state": st,
    });
    let file = exports_dir(data_dir).join(format!("课业罗盘-数据-{}.json", asia_date(now_ms())));
    fs::write(&file, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(file.to_string_lossy().to_string())
}

pub fn export_csv(path: &Path, data_dir: &Path) -> Result<String, String> {
    let st = load_state(path);
    let rows = crate::model::csv_rows(&st);
    let csv = crate::model::to_csv(&rows);
    let file = exports_dir(data_dir).join(format!("课业罗盘-待办清单-{}.csv", asia_date(now_ms())));
    fs::write(&file, csv).map_err(|e| e.to_string())?;
    Ok(file.to_string_lossy().to_string())
}
