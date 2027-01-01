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

/// 一次 Set-Cookie 处理后的脱敏变化摘要（只记元数据，绝不包含 value）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieChange {
    pub action: &'static str,
    pub name: String,
    pub domain: String,
    pub path: String,
    pub host_only: bool,
    /// 距现在多少秒后过期；None 表示会话级或无过期时间
    pub expires_in_secs: Option<i64>,
}

impl CookieChange {
    pub fn describe(&self) -> String {
        let exp = match self.expires_in_secs {
            Some(s) => format!("expires_in={}s", s),
            None => "session".to_string(),
        };
        format!(
            "{} name={} domain={} path={} host_only={} {}",
            self.action, self.name, self.domain, self.path, self.host_only, exp
        )
    }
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
        // 原子写：避免崩溃时把 cookie 文件写坏导致掉登录
        if let Ok(text) = serde_json::to_string_pretty(&self.cookies) {
            let _ = crate::util::atomic_write(&self.path, text.as_bytes());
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

    /// RFC 6265 path-match：cookie path 为空时按请求 path 的目录部分（默认路径）。
    fn path_matches(cpath: &str, reqpath: &str) -> bool {
        let reqpath = if reqpath.is_empty() { "/" } else { reqpath };
        let cpath = if cpath.is_empty() {
            default_cookie_path(reqpath)
        } else {
            cpath.to_string()
        };
        if reqpath == cpath {
            return true;
        }
        if !reqpath.starts_with(&cpath) {
            return false;
        }
        cpath.ends_with('/') || reqpath.as_bytes().get(cpath.len()) == Some(&b'/')
    }

    /// 选出当前对 url 有效（域名 / 路径 / secure / 未过期）的 cookie
    fn live_cookies_for(&self, url: &str) -> Vec<&StoredCookie> {
        let mut out = Vec::new();
        let u = match reqwest::Url::parse(url) {
            Ok(u) => u,
            Err(_) => return out,
        };
        let host = match u.host_str() {
            Some(h) => h.to_string(),
            None => return out,
        };
        let reqpath = if u.path().is_empty() { "/" } else { u.path() };
        let scheme = u.scheme();
        let now = now_ms();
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
            out.push(c);
        }
        out
    }

    /// 生成用于请求 url 的 Cookie 头
    pub fn header_for(&self, url: &str) -> Option<String> {
        let parts: Vec<String> = self
            .live_cookies_for(url)
            .iter()
            .map(|c| format!("{}={}", c.name, c.value))
            .collect();
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("; "))
        }
    }

    /// url 对应的请求是否会带上某个未过期 cookie（只回答有无，不暴露 value）
    pub fn has_live_cookie(&self, url: &str, name: &str) -> bool {
        self.live_cookies_for(url).iter().any(|c| c.name == name)
    }

    /// 内部诊断用：读取 url 当前有效 cookie 的 (value, expires) 快照。
    /// 仅用于对比请求前后会话是否被本次响应新下发/轮换；调用方绝不能把 value 写入日志。
    pub fn live_cookie_snapshot(&self, url: &str, name: &str) -> Option<(String, Option<i64>)> {
        self.live_cookies_for(url)
            .into_iter()
            .find(|c| c.name == name)
            .map(|c| (c.value.clone(), c.expires))
    }

    /// 备份指定名字的全部 Cookie（含过期元数据），供失败续期后恢复。
    /// 只保存在内存中，不写日志、不暴露 value。
    pub fn snapshot_named(&self, name: &str) -> Vec<StoredCookie> {
        self.cookies
            .iter()
            .filter(|c| c.name == name)
            .cloned()
            .collect()
    }

    /// 用备份恢复指定名字的 Cookie（替换当前同名项并原子落盘）。
    /// 返回是否确实发生了恢复；备份为空或当前已与备份一致时不做改动。
    pub fn restore_named(&mut self, name: &str, saved: &[StoredCookie]) -> bool {
        if saved.is_empty() {
            return false;
        }
        let before = self.snapshot_named(name);
        let same = before.len() == saved.len()
            && before.iter().zip(saved.iter()).all(|(a, b)| {
                a.value == b.value
                    && a.domain == b.domain
                    && a.path == b.path
                    && a.expires == b.expires
                    && a.host_only == b.host_only
            });
        if same {
            return false;
        }
        self.cookies.retain(|c| c.name != name);
        self.cookies.extend(saved.iter().cloned());
        self.save();
        true
    }

    fn domain_variants_overlap(a: &str, b: &str) -> bool {
        let a = a.trim_start_matches('.').to_ascii_lowercase();
        let b = b.trim_start_matches('.').to_ascii_lowercase();
        a == b || a.ends_with(&format!(".{}", b)) || b.ends_with(&format!(".{}", a))
    }

    /// 从响应的 Set-Cookie 头更新 jar（然后落盘）。
    /// 返回脱敏变化摘要（只含 name/domain/path/host_only/过期秒数，不含 value）。
    pub fn store_from_response(
        &mut self,
        url: &str,
        headers: &reqwest::header::HeaderMap,
    ) -> Vec<CookieChange> {
        let mut changes = Vec::new();
        let u = match reqwest::Url::parse(url) {
            Ok(u) => u,
            Err(_) => return changes,
        };
        let host = match u.host_str() {
            Some(h) => h.to_ascii_lowercase(),
            None => return changes,
        };
        let default_path = default_cookie_path(u.path());
        let now = now_ms();
        for hv in headers.get_all(reqwest::header::SET_COOKIE).iter() {
            let raw = match hv.to_str() {
                Ok(s) => s,
                Err(_) => continue,
            };
            let cookie = match cookie::Cookie::parse(raw.to_string()) {
                Ok(c) => c,
                Err(_) => continue,
            };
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

            let mut delete = false;
            let mut expires: Option<i64> = None;
            if let Some(max_age) = cookie.max_age() {
                let secs = max_age.whole_seconds();
                if secs <= 0 {
                    delete = true;
                } else {
                    expires = Some(now + secs * 1000);
                }
            } else if let Some(exp) = cookie.expires() {
                use cookie::Expiration;
                match exp {
                    Expiration::DateTime(dt) => {
                        let ms = dt.unix_timestamp() * 1000;
                        if ms < now {
                            delete = true;
                        } else {
                            expires = Some(ms);
                        }
                    }
                    Expiration::Session => {
                        expires = None;
                    }
                }
            }

            // 替换同名同路径、域名重叠的旧 cookie。
            // 覆盖 host-only（www.yuketang.cn）↔ Domain 变体（.yuketang.cn）：
            // 服务端轮换 sessionid 时若 Domain 属性变化，旧值不应残留在 jar 里重复发送。
            let mut replaced = false;
            self.cookies.retain(|c| {
                let same = c.name == name
                    && c.path == path
                    && Self::domain_variants_overlap(&c.domain, &domain);
                if same {
                    replaced = true;
                }
                !same
            });

            if delete {
                if replaced {
                    changes.push(CookieChange {
                        action: "delete",
                        name,
                        domain,
                        path,
                        host_only,
                        expires_in_secs: None,
                    });
                }
                continue;
            }

            let expires_in_secs = expires.map(|e| ((e - now) / 1000).max(0));
            changes.push(CookieChange {
                action: if replaced { "rotate" } else { "set" },
                name: name.clone(),
                domain: domain.clone(),
                path: path.clone(),
                host_only,
                expires_in_secs,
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
        // 清理过期
        let now2 = now_ms();
        self.cookies
            .retain(|c| c.expires.map(|e| e >= now2).unwrap_or(true));
        self.save();
        changes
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

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue, SET_COOKIE};

    fn tmp_jar(tag: &str) -> CookieJar {
        let dir = std::env::temp_dir().join(format!("hc_cj_{}_{}", tag, now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        CookieJar::load(dir.join("cookies_test.json"))
    }

    fn set_cookie_headers(lines: &[&str]) -> HeaderMap {
        let mut hm = HeaderMap::new();
        for line in lines {
            hm.append(SET_COOKIE, HeaderValue::from_str(line).unwrap());
        }
        hm
    }

    fn count_name(cookies: &[StoredCookie], name: &str) -> usize {
        cookies.iter().filter(|c| c.name == name).count()
    }

    #[test]
    fn session_rotation_replaces_value_and_extends_expiry() {
        let mut jar = tmp_jar("rotate");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        let c1 = jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-alpha; Path=/; Max-Age=43200; Secure; HttpOnly"]),
        );
        assert_eq!(c1.len(), 1);
        assert_eq!(c1[0].action, "set");
        assert_eq!(c1[0].name, "sessionid");
        assert!(c1[0].expires_in_secs.unwrap() > 43100);
        let first_exp = jar.cookies[0].expires.unwrap();

        let c2 = jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-beta; Path=/; Max-Age=43200; Secure; HttpOnly"]),
        );
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].action, "rotate");
        assert_eq!(count_name(&jar.cookies, "sessionid"), 1);
        assert_eq!(jar.cookies[0].value, "fixture-beta");
        assert!(jar.cookies[0].expires.unwrap() >= first_exp);
        let header = jar.header_for(url).unwrap();
        assert_eq!(header, "sessionid=fixture-beta");
        // 诊断摘要绝不能泄露 cookie 值
        assert!(!c2[0].describe().contains("fixture-beta"));
        assert!(!c1[0].describe().contains("fixture-alpha"));
        assert!(c2[0].describe().contains("name=sessionid"));
        assert!(c2[0].describe().contains("domain=www.yuketang.cn"));
    }

    #[test]
    fn domain_variant_supersedes_host_only_cookie() {
        let mut jar = tmp_jar("domain");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-host; Path=/; Secure; HttpOnly"]),
        );
        let changes = jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-domain; Path=/; Domain=.yuketang.cn; Max-Age=43200"]),
        );
        assert_eq!(changes[0].action, "rotate");
        assert_eq!(count_name(&jar.cookies, "sessionid"), 1);
        let c = &jar.cookies[0];
        assert_eq!(c.domain, "yuketang.cn");
        assert!(!c.host_only);
        assert_eq!(c.value, "fixture-domain");
        assert_eq!(
            jar.header_for(url).unwrap(),
            "sessionid=fixture-domain"
        );
        // 域名变体仍应覆盖主域名与子域名
        assert!(jar.has_live_cookie("https://yuketang.cn/", "sessionid"));
        assert!(jar.has_live_cookie("https://changjiang.yuketang.cn/", "sessionid"));
    }

    #[test]
    fn max_age_zero_deletes_cookie_across_domain_variants() {
        let mut jar = tmp_jar("delete");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-old; Path=/; Domain=.yuketang.cn; Max-Age=43200"]),
        );
        assert!(jar.has_live_cookie(url, "sessionid"));
        let changes = jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=; Path=/; Max-Age=0; Secure; HttpOnly"]),
        );
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].action, "delete");
        assert_eq!(changes[0].name, "sessionid");
        assert_eq!(count_name(&jar.cookies, "sessionid"), 0);
        assert!(!jar.has_live_cookie(url, "sessionid"));
        assert!(jar.header_for(url).is_none());
    }

    #[test]
    fn live_cookie_snapshot_reports_value_and_expiry_for_rotation_checks() {
        let mut jar = tmp_jar("snapshot");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        assert!(jar.live_cookie_snapshot(url, "sessionid").is_none());

        jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-snap; Path=/; Max-Age=1209600; Secure; HttpOnly"]),
        );
        let (value, expires) = jar
            .live_cookie_snapshot(url, "sessionid")
            .expect("live sessionid should be readable internally");
        assert_eq!(value, "fixture-snap");
        let ttl = (expires.expect("expiry should be stored") - now_ms()) / 1000;
        assert!(ttl > 1_209_500 && ttl <= 1_209_600, "14 天 TTL 应被保留，实际 {}s", ttl);

        // 过期 cookie 不算 live 快照
        jar.cookies[0].expires = Some(now_ms() - 1000);
        assert!(jar.live_cookie_snapshot(url, "sessionid").is_none());
    }

    #[test]
    fn restore_named_undoes_failed_renew_deletion() {
        let mut jar = tmp_jar("restore");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=fixture-live; Path=/; Max-Age=1209600; Secure; HttpOnly"]),
        );
        let saved = jar.snapshot_named("sessionid");
        assert_eq!(saved.len(), 1);

        // 失败的 /pc/web_login 会回 Set-Cookie 删除 sessionid
        let changes = jar.store_from_response(
            url,
            &set_cookie_headers(&["sessionid=; Path=/; Max-Age=0; Secure; HttpOnly"]),
        );
        assert_eq!(changes[0].action, "delete");
        assert!(!jar.has_live_cookie(url, "sessionid"));

        assert!(jar.restore_named("sessionid", &saved));
        assert_eq!(count_name(&jar.cookies, "sessionid"), 1);
        assert_eq!(jar.header_for(url).unwrap(), "sessionid=fixture-live");
        // 恢复也必须落盘，重启后登录态还在
        let reloaded = CookieJar::load(jar.path.clone());
        assert_eq!(reloaded.header_for(url).unwrap(), "sessionid=fixture-live");
        // 已一致时不重复写
        assert!(!jar.restore_named("sessionid", &saved));
        // 空备份绝不把现有 cookie 清掉
        assert!(!jar.restore_named("sessionid", &[]));
        assert_eq!(jar.header_for(url).unwrap(), "sessionid=fixture-live");
    }

    #[test]
    fn path_match_follows_rfc6265_prefix_boundary() {
        assert!(CookieJar::path_matches("/", "/anything"));
        assert!(CookieJar::path_matches("/api", "/api"));
        assert!(CookieJar::path_matches("/api", "/api/"));
        assert!(CookieJar::path_matches("/api", "/api/v1"));
        assert!(CookieJar::path_matches("/api/", "/api/v1"));
        assert!(!CookieJar::path_matches("/api", "/apixyz"));
        assert!(!CookieJar::path_matches("/api/", "/api"));
        assert!(!CookieJar::path_matches("/api", "/v1/api"));
        // 空 cookie path 按请求 path 的目录部分（RFC 默认路径）
        assert!(CookieJar::path_matches("", "/dir/page"));
        assert!(CookieJar::path_matches("", "/dir/other"));
        assert!(CookieJar::path_matches("", "/"));
        // 单段路径的 RFC 默认路径是 "/"，因此对 /other 也应命中
        assert!(CookieJar::path_matches("", "/other"));
    }

    #[test]
    fn expired_cookie_is_not_sent() {
        let mut jar = tmp_jar("expired");
        let url = "https://www.yuketang.cn/v2/api/web/userinfo";
        jar.cookies.push(StoredCookie {
            name: "sessionid".to_string(),
            value: "fixture-expired".to_string(),
            domain: "www.yuketang.cn".to_string(),
            path: "/".to_string(),
            secure: true,
            http_only: true,
            expires: Some(now_ms() - 1000),
            host_only: true,
        });
        assert!(!jar.has_live_cookie(url, "sessionid"));
        assert!(jar.header_for(url).is_none());
    }
}
