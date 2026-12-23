// 课业罗盘 · 系统托盘后台：关窗不退出，通知 / 定时同步 / 角标照常工作。
// 窗口收进托盘时直接销毁 WebView 只留微后端省内存；再次打开时重建界面（前端会重新拉取最新 state）。

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::sync;
use crate::Ctx;

/// 打开主窗口：存在则显示并聚焦；已被销毁（后台省内存模式）则在独立线程重建。
/// Windows 上在事件处理函数里同步创建 WebView 会死锁（WebView2 已知问题），
/// 所以重建必须丢到独立线程执行；显示已有窗口则无此限制。
pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        if let Err(e) = WebviewWindowBuilder::new(&app2, "main", WebviewUrl::App("index.html".into()))
            .title("课业罗盘")
            .inner_size(1280.0, 860.0)
            .min_inner_size(900.0, 600.0)
            .resizable(true)
            .center()
            .background_color(Color(0x0f, 0x18, 0x15, 0xff))
            .build()
        {
            eprintln!("failed to rebuild main window: {e}");
        }
    });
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