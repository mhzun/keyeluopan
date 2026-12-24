// 课业罗盘 · 通用工具（时间、时区、格式化），不依赖 chrono。
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

/// 往 app data 目录的 sync-debug.log 追加一行诊断日志（调用方保证内容已脱敏）。
pub fn append_debug_log(data_dir: &std::path::Path, tag: &str, msg: &str) {
    let path = data_dir.join("sync-debug.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "[{}] {}: {}", now_ms(), tag, msg.replace('\n', " "));
    }
}

pub const ASIA_OFFSET_MS: i64 = 8 * 3600 * 1000; // Asia/Shanghai 固定 UTC+8

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 把一个 UTC 毫秒时间戳转换到 Asia/Shanghai，返回 (year, month, day, hour, minute, second, weekday0)
pub fn asia_parts(ms: i64) -> (i64, u32, u32, u32, u32, u32, u32) {
    let local = ms + ASIA_OFFSET_MS;
    let days = local.div_euclid(86_400_000);
    let rem = local.rem_euclid(86_400_000);
    let hour = (rem / 3_600_000) as u32;
    let minute = ((rem % 3_600_000) / 60_000) as u32;
    let second = ((rem % 60_000) / 1000) as u32;
    let (y, m, d) = civil_from_days(days);
    // 1970-01-01 是周四，weekday0：0=周日
    let weekday = ((days.rem_euclid(7) + 4) % 7) as u32;
    (y, m, d, hour, minute, second, weekday)
}

/// Howard Hinnant 的 civil_from_days 算法
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0,399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0,365]
    let mp = (5 * doy + 2) / 153; // [0,11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1,31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1,12]
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

pub fn asia_hour_min(ms: i64) -> (u32, u32) {
    let p = asia_parts(ms);
    (p.3, p.4)
}

pub fn asia_date(ms: i64) -> String {
    let p = asia_parts(ms);
    format!("{:04}-{:02}-{:02}", p.0, p.1, p.2)
}

pub fn asia_datetime(ms: i64) -> String {
    let p = asia_parts(ms);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        p.0, p.1, p.2, p.3, p.4, p.5
    )
}

pub fn asia_md_hm(ms: i64) -> String {
    let p = asia_parts(ms);
    format!("{:02}-{:02} {:02}:{:02}", p.1, p.2, p.3, p.4)
}
