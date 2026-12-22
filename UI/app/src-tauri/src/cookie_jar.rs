// 课业罗盘 · 持久化 Cookie jar
// 自行管理 Cookie（不依赖 reqwest 内置 cookie），保证登录态落盘到 app data 目录、重启不丢。
use crate::util::now_ms;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    #[serde(default)]
    pub http_only: bool,
    /// 过期时间（毫秒，UTC）。None 表示会话级（但为了「重启不丢」，我们仍持久化保存）。
    #[serde(default)]
    pub expires: Option<i64>,
    /// true 表示 host-only（仅精确 host 匹配）
    #[serde(default)]
    pub host_only: bool,
}

pub struct CookieJar {
    pub path: PathBuf,
    pub cookies: Vec<StoredCookie>,
}

impl CookieJar {
    pub fn load(path: PathBuf) -> Self {
        let cookies = fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str::<Vec<StoredCookie>>(&t).ok())
            .unwrap_or_default();
        CookieJar { path, cookies }
    }

    pub fn save(&self) {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(&self.cookies) {
            let _ = fs::write(&self.path, text);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.cookies.is_empty()
    }

    fn host_matches(&self, c: &StoredCookie, host: &str) -> bool {
        let host = host.to_ascii_lowercase();
        let domain = c.domain.to_ascii_lowercase();
        if c.host_only {
            host == domain
        } else {
            host == domain || host.ends_with(&format!(".{}", domain))
        }
    }

    fn path_matches(cpath: &str, reqpath: &str) -> bool {
        if cpath == "/" || cpath.is_empty() {
            return true;
        }
        reqpath == cpath
            || (reqpath.starts_with(cpath) && reqpath.as_bytes().get(cpath.len()) == Some(&b'/'))
            || reqpath.starts_with(cpath)
    }

    /// 生成用于请求 url 的 Cookie 头
    pub fn header_for(&self, url: &str) -> Option<String> {
        let u = reqwest::Url::parse(url).ok()?;
        let host = u.host_str()?.to_string();
        let reqpath = if u.path().is_empty() { "/" } else { u.path() };
        let scheme = u.scheme();
        let now = now_ms();
        let mut parts = Vec::new();
        for c in &self.cookies {
            if !self.host_matches(c, &host) {
                continue;
            }
            if !Self::path_matches(&c.path, reqpath) {
                continue;
            }
            if c.secure && scheme != "https" {
                continue;
            }
            if let Some(exp) = c.expires {
                if exp < now {
                    continue;
                }
            }
            parts.push(format!("{}={}", c.name, c.value));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("; "))
        }
    }

    /// 从响应的 Set-Cookie 头更新 jar（然后落盘）
    pub fn store_from_response(&mut self, url: &str, headers: &reqwest::header::HeaderMap) {
        let u = match reqwest::Url::parse(url) {
            Ok(u) => u,
            Err(_) => return,
        };
        let host = match u.host_str() {
            Some(h) => h.to_ascii_lowercase(),
            None => return,
        };
        let default_path = default_cookie_path(u.path());
        let now = now_ms();
        for hv in headers.get_all(reqwest::header::SET_COOKIE).iter() {
            let raw = match hv.to_str() {
                Ok(s) => s,
                Err(_) => continue,
            };
            if let Ok(cookie) = cookie::Cookie::parse(raw.to_string()) {
                let name = cookie.name().to_string();
                if name.is_empty() {
                    continue;
                }
                let value = cookie.value().to_string();
                let (domain, host_only) = match cookie.domain() {
                    Some(d) => (d.trim_start_matches('.').to_ascii_lowercase(), false),
                    None => (host.clone(), true),
                };
                let path = cookie
                    .path()
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| default_path.clone());
                let secure = cookie.secure().unwrap_or(false);
                let http_only = cookie.http_only().unwrap_or(false);
                let mut expires: Option<i64> = None;
                if let Some(max_age) = cookie.max_age() {
                    let secs = max_age.whole_seconds();
                    if secs <= 0 {
                        // 删除该 cookie
                        self.cookies.retain(|c| {
                            !(c.name == name
                                && c.domain.eq_ignore_ascii_case(&domain)
                                && c.path == path)
                        });
                        continue;
                    }
                    expires = Some(now + secs * 1000);
                } else if let Some(exp) = cookie.expires() {
                    use cookie::Expiration;
                    match exp {
                        Expiration::DateTime(dt) => {
                            expires = Some(dt.unix_timestamp() * 1000);
                        }
                        Expiration::Session => {
                            expires = None;
                        }
                    }
                }
                // 替换同名同域同路径
                self.cookies.retain(|c| {
                    !(c.name == name
                        && c.domain.eq_ignore_ascii_case(&domain)
                        && c.path == path)
                });
                self.cookies.push(StoredCookie {
                    name,
                    value,
                    domain,
                    path,
                    secure,
                    http_only,
                    expires,
                    host_only,
                });
            }
        }
        // 清理过期
        let now2 = now_ms();
        self.cookies
            .retain(|c| c.expires.map(|e| e >= now2).unwrap_or(true));
        self.save();
    }

    /// 清空（退出登录）
    pub fn clear(&mut self) {
        self.cookies.clear();
        self.save();
    }
}

fn default_cookie_path(path: &str) -> String {
    if path.is_empty() || !path.starts_with('/') {
        return "/".to_string();
    }
    match path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(idx) => path[..idx].to_string(),
    }
}
