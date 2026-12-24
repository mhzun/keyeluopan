// 课业罗盘 · Windows 通知身份（AppUserModelID）
// 设置进程 AUMID 并在 HKCU 注册显示名：系统 Toast 会显示「课业罗盘」，
// 而不是继承启动者（PowerShell / explorer / 开机自启宿主）的身份。
#![allow(dead_code)]

pub const APP_USER_MODEL_ID: &str = "cn.cyhomework.homeworkcompass";
pub const APP_DISPLAY_NAME: &str = "课业罗盘";

/// 进程启动最早期调用（在创建任何窗口 / 发送通知之前）。
pub fn init() {
    #[cfg(windows)]
    {
        let id_wide: Vec<u16> = APP_USER_MODEL_ID
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // 先显式设置进程 AUMID（任务栏分组 / Toast 归属都以它为准）
        unsafe {
            windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(id_wide.as_ptr());
        }
        // 再注册 HKCU\Software\Classes\AppUserModelId\<AUMID> 的 DisplayName：
        // 未注册时 Windows 会把通知来源显示成启动者（常见为 PowerShell）。
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok((key, _)) = hkcu.create_subkey(format!(
            r"Software\Classes\AppUserModelId\{}",
            APP_USER_MODEL_ID
        )) {
            let _ = key.set_value("DisplayName", &APP_DISPLAY_NAME);
        }
    }
}
