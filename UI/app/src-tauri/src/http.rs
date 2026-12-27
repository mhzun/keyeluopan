// 课业罗盘 · HTTP 访问层（手动跟随重定向 + 每平台持久 Cookie jar）
use crate::cookie_jar::CookieJar;
use crate::{Ctx, Platform};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Method;
use std::sync::Arc;
use std::time::Duration;

pub struct HttpResponse {
    pub status: u16,
    pub final_url: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
    pub fn json(&self) -> Result<serde_json::Value, String> {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .map_err(|e| format!("返回非 JSON（HTTP {}）：{}", self.status, e))
    }
}

pub fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(40))
        .connect_timeout(Duration::from_secs(20))
        .user_agent(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        )
        .build()
        .expect("构建 HTTP 客户端失败")
}

/// 取某平台（或某个命名空间）的 cookie jar
pub fn jar_of(ctx: &Ctx, platform: Platform) -> Arc<std::sync::Mutex<CookieJar>> {
    let mut map = ctx.jars.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(platform.as_key().to_string())
        .or_insert_with(|| {
            let path = ctx
                .data_dir
                .join(format!("cookies_{}.json", platform.as_key()));
            Arc::new(std::sync::Mutex::new(CookieJar::load(path)))
        })
        .clone()
}

fn make_headers(pairs: &[(String, String)]) -> HeaderMap {
    let mut hm = HeaderMap::new();
    for (k, v) in pairs {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            hm.append(name, val);
        }
    }
    hm
}

fn resolve_url(base: &str, location: &str) -> Option<String> {
    let b = reqwest::Url::parse(base).ok()?;
    b.join(location).ok().map(|u| u.to_string())
}

/// 发起请求并手动跟随重定向（最多 8 跳），全程维护 cookie jar 并落盘。
pub async fn request(
    ctx: &Ctx,
    platform: Platform,
    method: &str,
    url: &str,
    extra_headers: &[(String, String)],
    body: Option<Vec<u8>>,
) -> Result<HttpResponse, String> {
    let jar = jar_of(ctx, platform);
    let mut current_url = url.to_string();
    let mut current_method = method.to_string();
    let mut current_body = body;
    let client = ctx.client.clone();

    for _hop in 0..8 {
        let mut headers = make_headers(extra_headers);
        {
            let guard = jar.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cookie) = guard.header_for(&current_url) {
                if let Ok(v) = HeaderValue::from_str(&cookie) {
                    headers.append(reqwest::header::COOKIE, v);
                }
            }
        }
        let m = Method::from_bytes(current_method.as_bytes()).map_err(|e| e.to_string())?;
        let mut builder = client.request(m, &current_url).headers(headers);
        if let Some(b) = &current_body {
            builder = builder.body(b.clone());
        }
        let resp = builder.send().await.map_err(|e| format!("请求失败：{}", e))?;
        let status = resp.status();
        let resp_url = resp.url().to_string();
        {
            let mut guard = jar.lock().unwrap_or_else(|e| e.into_inner());
            let changes = guard.store_from_response(&resp_url, resp.headers());
            drop(guard);
            // 仅记录雨课堂会话 Cookie 的脱敏变化（名字/域/路径/过期，不含 value）
            if platform == Platform::Yuketang {
                for ch in &changes {
                    if ch.name == "sessionid" {
                        crate::util::append_debug_log(&ctx.data_dir, "cookie", &ch.describe());
                    }
                }
            }
        }
        if status.is_redirection() {
            if let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(next) = resolve_url(&resp_url, loc) {
                    // 303，或 301/302 且原为 POST → 转 GET 丢 body
                    if status.as_u16() == 303
                        || ((status.as_u16() == 301 || status.as_u16() == 302)
                            && current_method.eq_ignore_ascii_case("POST"))
                    {
                        current_method = "GET".to_string();
                        current_body = None;
                    }
                    current_url = next;
                    continue;
                }
            }
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
        return Ok(HttpResponse {
            status: status.as_u16(),
            final_url: resp_url,
            content_type,
            body: bytes,
        });
    }
    Err("重定向次数过多".to_string())
}

pub async fn get_text(
    ctx: &Ctx,
    platform: Platform,
    url: &str,
    headers: &[(String, String)],
) -> Result<HttpResponse, String> {
    request(ctx, platform, "GET", url, headers, None).await
}

pub async fn get_json(
    ctx: &Ctx,
    platform: Platform,
    url: &str,
    headers: &[(String, String)],
) -> Result<serde_json::Value, String> {
    let r = request(ctx, platform, "GET", url, headers, None).await?;
    r.json()
}

pub async fn post_form(
    ctx: &Ctx,
    platform: Platform,
    url: &str,
    headers: &[(String, String)],
    form: &str,
) -> Result<HttpResponse, String> {
    let mut h = headers.to_vec();
    h.push((
        "Content-Type".to_string(),
        "application/x-www-form-urlencoded; charset=UTF-8".to_string(),
    ));
    request(ctx, platform, "POST", url, &h, Some(form.as_bytes().to_vec())).await
}

pub async fn post_json(
    ctx: &Ctx,
    platform: Platform,
    url: &str,
    headers: &[(String, String)],
    json_body: &serde_json::Value,
) -> Result<HttpResponse, String> {
    let mut h = headers.to_vec();
    h.push((
        "Content-Type".to_string(),
        "application/json; charset=UTF-8".to_string(),
    ));
    let body = serde_json::to_vec(json_body).map_err(|e| e.to_string())?;
    request(ctx, platform, "POST", url, &h, Some(body)).await
}
