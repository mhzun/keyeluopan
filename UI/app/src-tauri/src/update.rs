// 课业罗盘 · 检查更新与内置下载安装
// check：调用发布服务器接口比较版本号；
// download_update：流式下载更新包到临时目录，期间通过 update-progress 事件推送进度；
// apply_update：写入「等应用退出 → 覆盖自身 exe → 重新启动」的辅助脚本并拉起，随后退出应用。
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Emitter;

const UPDATE_API: &str = "https://software.mhzun.top/api/check?id=keyeluopan";

/// PowerShell 辅助脚本：等待应用进程退出 → 用下载好的文件覆盖当前 exe → 重新启动 → 清理临时文件。
/// 全程纯 ASCII（Windows PowerShell 5.1 对无 BOM 脚本按 ANSI 读取，避免编码问题）。
const HELPER_SCRIPT: &str = r#"param([int]$ProcId, [string]$Source, [string]$Target)
$ErrorActionPreference = 'SilentlyContinue'
while (Get-Process -Id $ProcId -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 400 }
Start-Sleep -Milliseconds 600
$ok = $true
try {
  Copy-Item -LiteralPath $Source -Destination $Target -Force -ErrorAction Stop
} catch {
  $ok = $false
}
if (Test-Path -LiteralPath $Target) {
  if ($Target.ToLower().EndsWith('.exe')) {
    Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target)
  }
}
if ($ok) {
  Remove-Item -LiteralPath $Source -Force -ErrorAction SilentlyContinue
}
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
"#;

/// 把 "0.2.10" 这类版本号解析成数字段（非数字部分忽略）。
fn parse_segments(v: &str) -> Vec<u64> {
    v.split('.')
        .map(|p| {
            p.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
                .unwrap_or(0)
        })
        .collect()
}

/// latest 是否比 current 新（逐段数值比较，段数不足的按 0 补）。
pub fn is_newer(latest: &str, current: &str) -> bool {
    let l = parse_segments(latest);
    let c = parse_segments(current);
    let n = l.len().max(c.len());
    for i in 0..n {
        let lv = l.get(i).copied().unwrap_or(0);
        let cv = c.get(i).copied().unwrap_or(0);
        if lv != cv {
            return lv > cv;
        }
    }
    false
}

pub async fn check(current: &str) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("HomeworkCompass")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(UPDATE_API)
        .send()
        .await
        .map_err(|e| format!("无法连接更新服务器：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("更新服务器返回 HTTP {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|e| format!("更新响应解析失败：{}", e))?;
    let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    if code != 0 {
        return Err("更新服务器返回错误".to_string());
    }
    let data = v.get("data").cloned().unwrap_or(Value::Null);
    let latest = data
        .get("version")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let download_url = data
        .get("download_url")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let changelog = data.get("changelog").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let force = data.get("force_update").and_then(|x| x.as_bool()).unwrap_or(false);
    let has_update = !latest.is_empty() && is_newer(&latest, current);
    Ok(json!({
        "ok": true,
        "hasUpdate": has_update,
        "currentVersion": current,
        "latestVersion": latest,
        "downloadUrl": download_url,
        "changelog": changelog,
        "forceUpdate": force,
    }))
}

/// 流式下载更新包到临时文件，期间通过 `update-progress` 事件推送
/// { phase: "download", received, total, percent }（percent = -1 表示大小未知）。
pub async fn download_update(app: &tauri::AppHandle, url: &str) -> Result<Value, String> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("下载地址无效".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .user_agent("HomeworkCompass")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(u)
        .send()
        .await
        .map_err(|e| format!("无法连接下载服务器：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("keyeluopan-update-{}.exe", std::process::id()));
    let mut file = fs::File::create(&tmp).map_err(|e| format!("无法创建下载文件：{}", e))?;
    use std::io::Write as _;
    let mut received: u64 = 0;
    let mut last_pct: i64 = -1;
    let mut last_emit: u64 = 0;
    let mut stream = resp;
    while let Some(chunk) = stream.chunk().await.map_err(|e| format!("下载中断：{}", e))? {
        file.write_all(&chunk).map_err(|e| format!("写入下载文件失败：{}", e))?;
        received += chunk.len() as u64;
        if total > 0 {
            let pct = ((received as f64 / total as f64) * 100.0).floor() as i64;
            if pct != last_pct {
                last_pct = pct;
                let _ = app.emit(
                    "update-progress",
                    json!({ "phase": "download", "received": received, "total": total, "percent": pct }),
                );
            }
        } else if received - last_emit >= 262_144 {
            last_emit = received;
            let _ = app.emit(
                "update-progress",
                json!({ "phase": "download", "received": received, "total": 0, "percent": -1 }),
            );
        }
    }
    drop(file);
    if received == 0 {
        let _ = fs::remove_file(&tmp);
        return Err("下载内容为空".to_string());
    }
    // 校验 PE 头（MZ），避免把错误页面 / HTML 当成更新包装上
    let mut head = [0u8; 2];
    {
        use std::io::Read as _;
        let mut f = fs::File::open(&tmp).map_err(|e| e.to_string())?;
        let _ = f.read_exact(&mut head);
    }
    if head != *b"MZ" {
        let _ = fs::remove_file(&tmp);
        return Err("下载的文件不是有效的 Windows 程序，已取消安装".to_string());
    }
    let _ = app.emit(
        "update-progress",
        json!({ "phase": "download", "received": received, "total": total, "percent": 100 }),
    );
    Ok(json!({
        "ok": true,
        "path": tmp.to_string_lossy(),
        "size": received,
    }))
}

/// 拉起「替换并重启」辅助脚本。Windows 专用；其它平台返回错误。
#[cfg(target_os = "windows")]
pub fn apply_update(path: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let src = PathBuf::from(path);
    if !src.exists() {
        return Err("更新文件不存在，请重新下载".to_string());
    }
    let target = std::env::current_exe().map_err(|e| format!("无法定位当前程序：{}", e))?;
    let pid = std::process::id();
    let script_path = src.with_extension("ps1");
    fs::write(&script_path, HELPER_SCRIPT).map_err(|e| format!("无法写入更新脚本：{}", e))?;
    std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            script_path.to_str().ok_or("更新脚本路径无效")?,
            &pid.to_string(),
            src.to_str().ok_or("更新文件路径无效")?,
            target.to_str().ok_or("程序路径无效")?,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("无法启动更新程序：{}", e))?;
    Ok(())
}

/// 非 Windows 平台暂无内置更新。
#[cfg(not(target_os = "windows"))]
pub fn apply_update(_path: &str) -> Result<(), String> {
    Err("当前平台暂不支持内置更新".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare() {
        assert!(is_newer("0.2.2", "0.2.1"));
        assert!(is_newer("0.3.0", "0.2.9"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("0.2.10", "0.2.9"));
        assert!(!is_newer("0.2.1", "0.2.1"));
        assert!(!is_newer("0.2.1", "0.2.2"));
        assert!(!is_newer("", "0.2.1"));
    }
}