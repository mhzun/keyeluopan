// spike：验证「WebView 自登录 + groupweb 同域取讨论」可行性。
// 触发：数据目录放 spike.flag 后重启 app。会弹出一个可见窗口显示学习通登录二维码，
// 用学习通 App 扫码确认后，spike 自动跳 groupweb 同域取讨论列表并把结果写 spike.log / spike-status.txt。
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "cx-spike";
const LOGIN_URL: &str = "https://passport2.chaoxing.com/login?refer=https%3A%2F%2Fwww.chaoxing.com%2F";
// 示例 ID 均为占位符（虚构 ID 段 / 全 1、全 2 十六进制）；spike 实际取数需替换为
// 你自己课程的真实 ID，应在运行时获取而非硬编码进源码。
const GROUPWEB_URL: &str = "https://groupweb.chaoxing.com/course/topic/topicList?courseId=40000685&classId=40001096&cpi=40002190&ut=s&pageHeader=2&bbsid=11111111111111111111111111111111&enc=22222222222222222222222222222222";

fn log(data_dir: &PathBuf, msg: &str) {
    use std::io::Write;
    let path = data_dir.join("spike.log");
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", crate::util::now_ms(), msg);
    }
}

fn write_status(data_dir: &PathBuf, text: &str) {
    let _ = fs::write(data_dir.join("spike-status.txt"), text);
}

// 轮询登录状态：把结果写进 document.title（Rust 读 title 取结果，绕开外部页 IPC 限制）
const SCRIPT_POLL: &str = r#"(function(){try{var uuid=(document.getElementById('uuid')||{}).value||'';var enc=(document.getElementById('enc')||{}).value||'';if(!uuid){if(/chaoxing\.com/i.test(location.href)&&!/passport2/i.test(location.href)){document.title='SPIKE status={"s":true,"t":0,"n":"already-logged-in"}';return;}document.title='SPIKE status={"s":false,"t":0,"n":"no-uuid"}';return;}var body=new URLSearchParams({enc:enc,uuid:uuid,doubleFactorLogin:'0',forbidotherlogin:'0'});fetch('/getauthstatus/v2',{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()}).then(function(r){return r.json();}).then(function(j){var d=(j&&j.data)||j||{};document.title='SPIKE status='+JSON.stringify({s:!!d.status,t:d.type||0,n:d.nickname||''});}).catch(function(e){document.title='SPIKE err='+e;});}catch(e){document.title='SPIKE err='+e;}})()"#;

// groupweb 同域取讨论：把条数写进 document.title
const SCRIPT_DISCUSS: &str = r#"(function(){fetch('/course/topic/11111111111111111111111111111111/getTopicList?folder_uuid=&page=1&pageSize=50&kw=&courseId=40000685&isSetTop=&selectedStartTime=&selectedEndTime=&selectedType=0&learnSilverStartTime=&learnSilverEndTime=&lastAuxValue=',{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest'},body:'tags=classId40001096&courseId=40000685'}).then(function(r){return r.json();}).then(function(j){var n=((j&&j.datas)||[]).length;document.title='SPIKE discuss='+JSON.stringify({st:j&&j.status,msg:j&&j.msg,n:n});}).catch(function(e){document.title='SPIKE derr='+e;});})()"#;

pub async fn run_spike(app: AppHandle, data_dir: PathBuf) {
    // 一次性触发：进来就先删标记，避免每次启动都弹登录窗
    let _ = fs::remove_file(data_dir.join("spike.flag"));
    log(&data_dir, "spike start");
    write_status(&data_dir, "running: open login window, please scan with chaoxing app");
    // 延迟并重试创建：避免与主窗口抢 WebView2 初始化（ERROR_INVALID_STATE 0x8007139F）
    let mut win = None;
    for attempt in 1..=4 {
        tokio::time::sleep(Duration::from_secs(6)).await;
        let existing = app.get_webview_window(LABEL);
        if let Some(w) = existing {
            win = Some(w);
            break;
        }
        match WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(LOGIN_URL.parse().unwrap()))
            .title("课业罗盘 · 学习通扫码登录")
            .inner_size(400.0, 660.0)
            .resizable(false)
            .center()
            .build()
        {
            Ok(w) => {
                win = Some(w);
                break;
            }
            Err(e) => {
                log(&data_dir, &format!("webview create err (attempt {attempt}): {e}"));
            }
        }
    }
    let win = match win {
        Some(w) => w,
        None => {
            write_status(&data_dir, "err: webview create failed");
            return;
        }
    };
    let _ = win.set_focus();

    // 轮询登录状态（最多 3 分钟）；title 通道：页面把结果写进 document.title
    let mut confirmed = false;
    let mut prev_title = String::new();
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let _ = win.eval(SCRIPT_POLL);
        tokio::time::sleep(Duration::from_secs(1)).await;
        if let Ok(t) = win.title() {
            if t != prev_title {
                prev_title = t.clone();
                log(&data_dir, &format!("title: {t}"));
            }
            if t.contains("\"s\":true") {
                confirmed = true;
                break;
            }
        }
    }
    if !confirmed {
        log(&data_dir, "login not confirmed within timeout");
        write_status(&data_dir, "timeout: login not confirmed");
        let _ = win.close();
        return;
    }
    log(&data_dir, "login confirmed");

    // 跳 groupweb 同域取讨论
    write_status(&data_dir, "running: navigate groupweb");
    if let Err(e) = win.navigate(GROUPWEB_URL.parse().unwrap()) {
        log(&data_dir, &format!("navigate err: {e}"));
    }
    tokio::time::sleep(Duration::from_secs(6)).await;
    let mut discuss = String::new();
    for _ in 0..10 {
        let _ = win.eval(SCRIPT_DISCUSS);
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Ok(t) = win.title() {
            if t.contains("SPIKE discuss=") || t.contains("SPIKE derr=") {
                discuss = t;
                break;
            }
        }
    }
    log(&data_dir, &format!("discuss result: {discuss}"));
    let _ = fs::write(data_dir.join("spike-discuss.txt"), &discuss);
    write_status(&data_dir, &format!("done: {discuss}"));
    let _ = fs::remove_file(data_dir.join("spike.flag"));
    let _ = win.close();
}