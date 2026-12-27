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

/// cmd 批处理辅助脚本：等待应用进程退出 → 重试覆盖当前 exe → 重新启动 → 清理临时文件与自身。
/// 参数依次为：%1=下载的更新包，%2=当前 exe，%3=等待退出的进程 PID。
/// 全程纯 ASCII、不经过 PowerShell（无需 ExecutionPolicy Bypass），降低被杀软拦截的概率。
const HELPER_SCRIPT: &str = r#"@echo off
setlocal
set "SRC=%~1"
set "DST=%~2"
set "PID=%~3"
:waitproc
tasklist /FI "PID eq %PID%" /NH 2>nul | findstr /C:"%PID%" >nul
if errorlevel 1 goto exited
ping 127.0.0.1 -n 2 >nul
goto waitproc
:exited
ping 127.0.0.1 -n 2 >nul
set /a tries=0
:copy_loop
copy /Y "%SRC%" "%DST%" >nul 2>nul
if not errorlevel 1 goto copied
set /a tries+=1
if %tries% GEQ 15 goto cleanup
ping 127.0.0.1 -n 2 >nul
goto copy_loop
:copied
start "" /D "%~dp2" "%DST%"
del /F /Q "%SRC%" >nul 2>nul
:cleanup
del /F /Q "%~f0" >nul 2>nul
"#;

/// 仅允许 https 下载地址（并校验 URL 合法、含 host）
fn is_https_url(url: &str) -> bool {
    reqwest::Url::parse(url)
        .map(|u| u.scheme() == "https" && u.host_str().is_some())
        .unwrap_or(false)
}

/// 校验字节是否为 Windows PE 文件：MZ 头 + e_lfanew 指向 "PE\0\0"。
fn is_valid_pe_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 64 || &bytes[0..2] != b"MZ" {
        return false;
    }
    let pe_off = u32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    let Some(end) = pe_off.checked_add(4) else {
        return false;
    };
    if end > bytes.len() {
        return false;
    }
    &bytes[pe_off..end] == b"PE\0\0"
}

/// 校验磁盘文件是否为 PE（只读必要头部，避免整文件读入内存）。
fn is_valid_pe_file(path: &std::path::Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let Ok(len) = f.metadata().map(|m| m.len()) else {
        return false;
    };
    if len < 64 {
        return false;
    }
    let mut dos = [0u8; 64];
    if f.read_exact(&mut dos).is_err() || &dos[0..2] != b"MZ" {
        return false;
    }
    let pe_off = u32::from_le_bytes([dos[0x3c], dos[0x3d], dos[0x3e], dos[0x3f]]) as u64;
    if pe_off.checked_add(4).map(|e| e > len).unwrap_or(true) {
        return false;
    }
    if f.seek(SeekFrom::Start(pe_off)).is_err() {
        return false;
    }
    let mut sig = [0u8; 4];
    f.read_exact(&mut sig).is_ok() && &sig == b"PE\0\0"
}

/// 解析 SHA-256 期望值：支持 64 位十六进制（可带 sha256: 前缀）或标准/URL-safe base64。
fn parse_sha256_digest(raw: &str) -> Option<[u8; 32]> {
    use base64::Engine as _;
    let s = raw.trim();
    let s = s.strip_prefix("sha256:").unwrap_or(s).trim();
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut out = [0u8; 32];
        for (i, slot) in out.iter_mut().enumerate() {
            let hi = (s.as_bytes()[i * 2] as char).to_digit(16)?;
            let lo = (s.as_bytes()[i * 2 + 1] as char).to_digit(16)?;
            *slot = ((hi << 4) | lo) as u8;
        }
        return Some(out);
    }
    for eng in [
        base64::engine::general_purpose::STANDARD,
        base64::engine::general_purpose::STANDARD_NO_PAD,
        base64::engine::general_purpose::URL_SAFE,
        base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ] {
        if let Ok(bytes) = eng.decode(s) {
            if bytes.len() == 32 {
                let mut out = [0u8; 32];
                out.copy_from_slice(&bytes);
                return Some(out);
            }
        }
    }
    None
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// 纯 Rust SHA-256（不新增第三方依赖），用于下载更新包后的完整性校验。
struct Sha256 {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Self {
        Sha256 {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            self.compress(&block);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        self.compress(&block);
        let mut out = [0u8; 32];
        for (i, word) in self.h.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        let delta = [a, b, c, d, e, f, g, h];
        for i in 0..8 {
            self.h[i] = self.h[i].wrapping_add(delta[i]);
        }
    }
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
}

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
    // 兼容不同发布服务器字段：sha256 / hash（hex 或 base64 均可）
    let sha256 = data
        .get("sha256")
        .or_else(|| data.get("hash"))
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let has_update = !latest.is_empty() && is_newer(&latest, current);
    if has_update && !download_url.is_empty() && !is_https_url(&download_url) {
        return Err("更新服务器返回的下载地址不安全（仅允许 https）".to_string());
    }
    Ok(json!({
        "ok": true,
        "hasUpdate": has_update,
        "currentVersion": current,
        "latestVersion": latest,
        "downloadUrl": download_url,
        "changelog": changelog,
        "forceUpdate": force,
        "sha256": if sha256.is_empty() { Value::Null } else { json!(sha256) },
    }))
}

/// 流式下载更新包到临时文件，期间通过 `update-progress` 事件推送
/// { phase: "download", received, total, percent }（percent = -1 表示大小未知）。
pub async fn download_update(
    app: &tauri::AppHandle,
    url: &str,
    sha256: Option<&str>,
) -> Result<Value, String> {
    let u = url.trim();
    if !is_https_url(u) {
        return Err("下载地址无效：仅允许 https 链接".to_string());
    }
    // 期望摘要格式不合法时直接报错，避免白下载一轮
    let expected_hash = match sha256.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            parse_sha256_digest(raw).ok_or_else(|| "更新包 SHA-256 校验值格式无效".to_string())?,
        ),
        None => None,
    };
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
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_pct: i64 = -1;
    let mut last_emit: u64 = 0;
    let mut stream = resp;
    while let Some(chunk) = stream.chunk().await.map_err(|e| format!("下载中断：{}", e))? {
        file.write_all(&chunk).map_err(|e| format!("写入下载文件失败：{}", e))?;
        hasher.update(&chunk);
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
    if let Some(expected) = expected_hash {
        let actual = hasher.finalize();
        if actual != expected {
            let _ = fs::remove_file(&tmp);
            return Err("更新包校验失败：SHA-256 不匹配，已删除下载文件".to_string());
        }
    }
    // 校验 PE 头（MZ + PE\0\0），避免把错误页面 / HTML 当成更新包装上
    if !is_valid_pe_file(&tmp) {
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
    if !is_valid_pe_file(&src) {
        return Err("更新文件校验失败：不是有效的 Windows 程序".to_string());
    }
    let target = std::env::current_exe().map_err(|e| format!("无法定位当前程序：{}", e))?;
    let pid = std::process::id();
    let script_path = src.with_extension("cmd");
    let script_s = script_path.to_str().ok_or("更新脚本路径无效")?;
    let src_s = src.to_str().ok_or("更新文件路径无效")?;
    let target_s = target.to_str().ok_or("程序路径无效")?;
    if [script_s, src_s, target_s]
        .iter()
        .any(|s| s.contains('"') || s.contains('\r') || s.contains('\n'))
    {
        return Err("更新路径包含非法字符".to_string());
    }
    fs::write(&script_path, HELPER_SCRIPT).map_err(|e| format!("无法写入更新脚本：{}", e))?;
    // cmd /C ""script" "pid" "src" "dst""：整条命令交给 cmd 解析，参数路径各自带引号
    let cmdline = format!(
        "/C \"\"{}\" \"{}\" \"{}\" \"{}\"\"",
        script_s, pid, src_s, target_s
    );
    std::process::Command::new("cmd")
        .raw_arg(cmdline)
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

    #[test]
    fn sha256_matches_standard_vectors() {
        let hex = |d: [u8; 32]| -> String {
            d.iter().map(|b| format!("{:02x}", b)).collect()
        };
        assert_eq!(
            hex(sha256_bytes(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(sha256_bytes(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 跨多个 64 字节分块 + 流式 update
        let data = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
        assert_eq!(
            hex(sha256_bytes(data)),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        let mut h = Sha256::new();
        for chunk in data.chunks(7) {
            h.update(chunk);
        }
        assert_eq!(h.finalize(), sha256_bytes(data));
    }

    #[test]
    fn sha256_digest_accepts_hex_and_base64() {
        let expected = sha256_bytes(b"fixture-update-payload");
        let hex: String = expected.iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(parse_sha256_digest(&hex), Some(expected));
        assert_eq!(parse_sha256_digest(&hex.to_uppercase()), Some(expected));
        assert_eq!(parse_sha256_digest(&format!("sha256:{}", hex)), Some(expected));
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(expected);
        assert_eq!(parse_sha256_digest(&b64), Some(expected));
        let b64_nopad = base64::engine::general_purpose::STANDARD_NO_PAD.encode(expected);
        assert_eq!(parse_sha256_digest(&b64_nopad), Some(expected));
        assert!(parse_sha256_digest("not-a-digest").is_none());
        assert!(parse_sha256_digest("abcd").is_none());
    }

    #[test]
    fn pe_and_https_validation() {
        let mut pe = vec![0u8; 128];
        pe[0] = b'M';
        pe[1] = b'Z';
        pe[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        pe[64..68].copy_from_slice(b"PE\0\0");
        assert!(is_valid_pe_bytes(&pe));
        let mut bad = pe.clone();
        bad[64] = b'X';
        assert!(!is_valid_pe_bytes(&bad));
        assert!(!is_valid_pe_bytes(b"MZ"));
        assert!(!is_valid_pe_bytes(b"<html>not an exe</html>"));
        let mut out_of_range = pe.clone();
        out_of_range[0x3c..0x40].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(!is_valid_pe_bytes(&out_of_range));

        assert!(is_https_url("https://example.invalid/app.exe"));
        assert!(!is_https_url("http://example.invalid/app.exe"));
        assert!(!is_https_url("ftp://example.invalid/app.exe"));
        assert!(!is_https_url("not a url"));
        assert!(HELPER_SCRIPT.is_ascii(), "批处理脚本必须为纯 ASCII");
        assert!(!HELPER_SCRIPT.to_ascii_lowercase().contains("powershell"));
    }
}