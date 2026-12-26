// 课业罗盘 · 系统托盘后台：关窗不退出，通知 / 定时同步 / 角标照常工作。
// 窗口收进托盘时直接销毁 WebView 只留微后端省内存；再次打开时重建界面（前端会重新拉取最新 state）。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::sync;
use crate::Ctx;

/// 重建进行中标志：防止短时间内两个 Click 事件（双击 / 鼠标微动开关弹跳）并发 spawn 两个重建线程。
/// Tauri 同 label 检查（prepare_window）与实际注册（attach_window）在时间上分离，
/// 两个并发 build 都能通过检查、各建一个 "main" 窗口（第二个在 manager 里覆盖第一个，
/// 第一个变成无法管理的幽灵窗口）。
static REBUILDING: AtomicBool = AtomicBool::new(false);

/// 打开主窗口：存在则显示并聚焦；已被销毁（后台省内存模式）则在独立线程重建。
/// Windows 上在事件处理函数里同步创建 WebView 会死锁（WebView2 已知问题），
/// 所以重建必须丢到独立线程执行；显示已有窗口则无此限制。
/// 并发调用经 CAS 串行化：同一时刻只允许一个重建线程。
pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        #[cfg(windows)]
        focus_native_foreground(&w);
        return;
    }
    // CAS 抢占重建权：并发调用直接返回（第一个正在重建）
    if REBUILDING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        // 双检：窗口可能已由其它路径（如 single_instance 回调）创建
        if app2.get_webview_window("main").is_some() {
            REBUILDING.store(false, Ordering::SeqCst);
            return;
        }
        let result = WebviewWindowBuilder::new(&app2, "main", WebviewUrl::App("index.html".into()))
            .title("课业罗盘")
            .inner_size(1280.0, 860.0)
            .min_inner_size(900.0, 600.0)
            .resizable(true)
            .center()
            .background_color(Color(0x0f, 0x18, 0x15, 0xff))
            .build();
        REBUILDING.store(false, Ordering::SeqCst);
        match result {
            Ok(w) => {
                // 重建后同样显示并聚焦（点击通知/托盘打开后台微后端时把界面带到前台）
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
                #[cfg(windows)]
                focus_native_foreground(&w);
            }
            Err(e) => eprintln!("failed to rebuild main window: {e}"),
        }
    });
}

/// Windows 前台抢占：从托盘/通知回调线程唤出窗口时，仅靠 Tauri 的 set_focus 可能受
/// 前台锁限制不置顶；这里短暂附加到当前前台线程输入队列再 SetForegroundWindow。
#[cfg(windows)]
fn focus_native_foreground(w: &tauri::WebviewWindow) {
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
        ShowWindow, SW_RESTORE,
    };
    let Ok(hwnd) = w.hwnd() else {
        return;
    };
    let raw = hwnd.0 as *mut core::ffi::c_void;
    unsafe {
        let _ = ShowWindow(raw, SW_RESTORE);
        let fg = GetForegroundWindow();
        let fg_thread = if fg.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg, std::ptr::null_mut())
        };
        let cur_thread = GetCurrentThreadId();
        if fg_thread != 0 && fg_thread != cur_thread {
            let _ = AttachThreadInput(cur_thread, fg_thread, 1);
            let _ = BringWindowToTop(raw);
            let _ = SetForegroundWindow(raw);
            let _ = AttachThreadInput(cur_thread, fg_thread, 0);
        } else {
            let _ = BringWindowToTop(raw);
            let _ = SetForegroundWindow(raw);
        }
    }
}

/// 创建托盘图标与菜单。TrayIcon 必须长期持有（manage 进状态），否则会被回收导致图标消失。
pub fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开 课业罗盘", true, None::<&str>)?;
    let sync_item = MenuItem::with_id(app, "sync", "立即同步", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sync_item, &sep, &quit])?;

    let mut builder = TrayIconBuilder::new()
        .tooltip("课业罗盘 · 后台运行中")
        .menu(&menu)
        // 左键直接打开主窗口，右键才弹菜单
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "sync" => trigger_sync(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(img) = app.default_window_icon().cloned() {
        builder = builder.icon(img);
    }

    let tray = builder.build(app)?;
    // 持有引用防止托盘图标被提前回收（TrayIcon 内部为 Arc，manage 安全）
    app.manage(tray);
    Ok(())
}

/// 托盘「立即同步」：复用后端同步入口（内部有防重入锁），不依赖前端窗口是否打开。
fn trigger_sync(app: &AppHandle) {
    let ctx = match app.try_state::<Ctx>() {
        Some(s) => s.inner().clone(),
        None => return,
    };
    tauri::async_runtime::spawn(async move {
        let _ = sync::sync_platform(&ctx, &["yuketang".to_string(), "chaoxing".to_string()]).await;
    });
}