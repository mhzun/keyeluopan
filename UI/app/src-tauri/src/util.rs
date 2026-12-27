// 课业罗盘 · 通用工具（时间、时区、格式化），不依赖 chrono。
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// 原子写文件：同目录写临时文件 → fsync → 原子替换目标文件（Windows 上 rename 覆盖已存在文件）。
/// 任一步失败都清理临时文件并保留原文件不变，避免崩溃时写坏 cookie / state。
pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{}", e))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| "无效文件路径".to_string())?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::SeqCst);
    let mut tmp_name = file_name.to_os_string();
    tmp_name.push(format!(".{}.{}.tmp", std::process::id(), seq));
    let tmp = dir.join(tmp_name);

    let write_res = (|| -> Result<(), String> {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| format!("创建临时文件失败：{}", e))?;
        f.write_all(data)
            .map_err(|e| format!("写入临时文件失败：{}", e))?;
        f.sync_all().map_err(|e| format!("同步临时文件失败：{}", e))?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }

    // 替换目标文件；Windows 上偶发被杀毒/索引短暂占用时重试几次
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..5u64 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(format!(
        "替换文件失败：{}",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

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

/// Howard Hinnant 的 days_from_civil 算法（civil_from_days 的逆运算）
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

/// 把 Asia/Shanghai 的本地日期时间（年-月-日 时:分）换算成 UTC 毫秒时间戳
pub fn asia_datetime_to_ms(year: i64, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
    let days = days_from_civil(year, month as i64, day as i64);
    days * 86_400_000 + (hour as i64 * 3600 + minute as i64 * 60) * 1000 - ASIA_OFFSET_MS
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asia_datetime_roundtrip() {
        assert_eq!(asia_datetime_to_ms(1970, 1, 1, 8, 0), 0);
        let ms = asia_datetime_to_ms(2026, 12, 19, 10, 30);
        assert_eq!(asia_datetime(ms), "2026-12-19 10:30:00");
    }

    #[test]
    fn atomic_write_replaces_existing_and_leaves_no_tmp() {
        let dir = std::env::temp_dir().join(format!("hc_atomic_{}", now_ms()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("state.json");
        atomic_write(&p, b"old").unwrap();
        atomic_write(&p, b"new-content").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new-content");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留临时文件");
        let _ = fs::remove_dir_all(&dir);
    }
}
