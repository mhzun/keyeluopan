# 课业罗盘 · App（Tauri 2 + React 19 + Tailwind v4）

雨课堂 + 超星学习通 的作业 / 讨论 / 公告 / 章节进度看板，桌面与移动端同构。
数据与登录态**只保存在本机**，不上传任何第三方服务器；只读取你自己的账号。

> UI 已完成（React 19 + Tailwind v4 + liquid-glass）。本仓库的 Rust 后端（`src-tauri`）负责：
> 状态落库、持久化 Cookie 登录态、扫码登录、同步引擎、提醒与导出。

---

## 1. 功能一览

- **五视图看板**：总览 / 待办清单 / 我的课程 / 讨论与公告 / 设置。
- **应用内扫码登录**：学习通（passport2 扫码）+ 雨课堂（app-web 扫码），二维码由后端真实生成。
- **登录态自持**：Cookie 持久化落盘到 App 数据目录，重启电脑不掉登录；后台每 30 分钟保活雨课堂会话，失效时用登录凭据免扫码续期。
- **同步引擎**：主通道加载平台接口 / 页面上下文采集，规范化后落库，结构与你此前浏览器扩展导出的 JSON 完全同构。
- **待办口径**：官方任务 = 雨课堂作业考核 + 雨课堂讨论 + 学习通作业 + 学习通教师话题；课堂活动与公告仅做提醒；忽略项不计入待办与完成率分母。
- **提醒**：截止提醒（`deadlineLeadHours`，按 key 去重）、每日小结（`digestTime`）、新增待办通知；角标 = 官方待办数。
- **自动同步**：默认 60 分钟，可在设置里改为 30 / 60 / 120 / 240 分钟或仅手动；同一时刻只跑一个同步（并发保护）。
- **导出**：全部数据 JSON、待办 CSV（含 BOM，Excel 直接打开不乱码）。

---

## 2. 目录结构

```
UI/app
├─ src/                 前端（React 19，五视图 + liquid-glass 设计系统）
│  ├─ lib/app-context.tsx   IPC 调用与全局状态（get_state / sync_platform / update_settings …）
│  ├─ lib/model.js          完成判定与统计口径（与扩展同源，纯逻辑）
│  └─ ui/LoginDialog.tsx    扫码登录弹窗（调用真实 login_* 命令并轮询）
├─ src-tauri/           后端（Rust）
│  ├─ src/lib.rs            入口、Ctx、IPC 命令注册（支持 Android 移动入口）
│  ├─ src/main.rs           桌面入口（Windows 隐藏控制台）
│  ├─ src/store.rs          state 落库 / 忽略 / 设置 / 重置 / 导出
│  ├─ src/cookie_jar.rs     持久化 Cookie jar（落盘到 app data）
│  ├─ src/http.rs           HTTP 访问层（手动跟随重定向 + 逐请求维护 Cookie）
│  ├─ src/login.rs          两平台扫码登录流程
│  ├─ src/sync.rs           同步引擎（采集 + 规范化到 seed 同构）
│  ├─ src/model.rs          官方待办 / 忽略 / 角标 / 新增检测 / CSV 行
│  ├─ src/remind.rs         截止提醒 / 每日小结 / 自动同步调度
│  ├─ src/util.rs           时间与时区工具
│  └─ seed.json             空占位快照（首启为空数据，需扫码登录同步后才有课程）
└─ README.md
```

---

## 3. 环境要求（Windows 优先）

| 组件 | 版本 / 说明 |
| --- | --- |
| Node.js | ≥ 18（本项目用 26 亦可） |
| Rust | ≥ 1.77（stable，含 `cargo`） |
| WebView2 | Windows 10/11 自带（Edge），无需单独安装 |
| MSVC 生成工具 | 安装 "Desktop development with C++"（`reqwest`/`tauri` 编译需要 `cl`，`cc` 会自动探测） |
| CMake / NASM | **不需要**（TLS 使用 `native-tls`/Windows schannel，不使用 aws-lc） |

安装依赖：

```powershell
cd UI/app
npm install
```

---

## 4. 开发运行

```powershell
cd UI/app
npm run tauri dev
```

- 前端开发服务器 `http://127.0.0.1:1420`（见 `vite.config.ts`，与 `tauri.conf.json` 的 `devUrl` 一致）。
- 首次启动会在 App 数据目录写入 `state.json`（初始为**空数据**，`seed.json` 只是空占位）。五视图框架立即可用，但课程/待办为空——需到「设置 → 扫码登录」登录平台并同步后才会填入真实数据。
- 前端在浏览器里单独 `npm run dev` 也能预览（数据回退到内置快照；扫码登录需在桌面 App 内进行）。

---

## 5. 打包（Windows）

```powershell
cd UI/app
npm run tauri build
```

产物：`src-tauri/target/release/bundle/`（文件名中的版本号跟随 `tauri.conf.json`）
- `msi/课业罗盘_<版本>_x64_en-US.msi`
- `nsis/课业罗盘_<版本>_x64-setup.exe`

> 图标：`src-tauri/icons/icon.png`（并由其导出 `icon.ico` 供 Windows 资源使用）。

---

## 6. 数据与登录态位置

App 数据目录（Windows）：`%APPDATA%\cn.cyhomework.homeworkcompass\`（Tauri `app_data_dir()`），包含：
- `state.json`：课程 / 待办 / 忽略 / 已知基线 / 设置 / 同步状态 / meta。
- `cookies_yuketang.json`、`cookies_chaoxing.json`：两平台持久化 Cookie（登录态重启不丢）。
- `exports/`：导出 JSON / CSV 的落盘位置（导出成功后 toast 会显示完整路径）。

---

## 7. 导入「扩展导出的 JSON」

浏览器扩展设置页有「导出全部数据」，得到形如 `{ app, version, exportedAt, state }` 的 JSON。迁移到 App：

1. 打开 App（确保已初始化一次，生成 `state.json`）。
2. 方式 A（推荐，命令行/开发者工具）：调用后端命令 `import_state`，参数 `data` 传导出的整个 JSON（或其中的 `state` 对象）：
   ```js
   // 在 WebView 开发者控制台执行（Tauri 已注入 __TAURI_INTERNALS__）
   const mod = await import('@tauri-apps/api/core');
   const doc = await (await fetch('file:///C:/path/to/课业罗盘-数据.json')).json();
   await mod.invoke('import_state', { data: doc });
   location.reload();
   ```
3. 方式 B（手动）：用导出 JSON 中的 `state` 对象直接覆盖
   `%APPDATA%\cn.cyhomework.homeworkcompass\state.json`，重启 App。
4. 导入后数据即与扩展口径一致；随后可在设置里点「同步数据」拉取最新。

---

## 8. 后端 IPC 命令表

| 命令 | 入参 | 返回 |
| --- | --- | --- |
| `get_state` | — | 全量 state（首启为空 courses，登录同步后填充） |
| `update_settings` | `{ patch }` | 合并落库后的新 state |
| `sync_platform` | `{ platforms: ["yuketang","chaoxing"] }` | `{ ok, results: { <platform>: { ok, courses:<数量>, warnings, ... } } }` |
| `ignore_todo` / `restore_todo` | `{ key }` | 更新 `ignored` 后的新 state |
| `login_start` | `{ platform }` | `{ ok, session: { state, qrImage, message, nickname } }` |
| `login_status` | `{ platform }` | `{ ok, session, state }`（轮询） |
| `login_refresh` | `{ platform }` | `{ ok, session }` |
| `login_stop` | `{ platform }` | `{ ok }` |
| `export_json` / `export_csv` | — | `{ ok, path }` |
| `reset_seed` | — | 恢复初始快照后的新 state（保留主题） |
| `import_state` | `{ data }` | 导入后的新 state |
| `check_reminders` | — | `{ ok, badge }` |

登录 `session.state` 取值：`starting | waiting | scanned | confirmed | expired | error`；前端在 `confirmed` 后自动关闭弹窗并调用 `sync_platform` 同步对应平台。

---

## 9. Android 导出 APK 步骤（配置已就绪）

后端已按 Tauri 2 移动端结构准备：`src-tauri/src/lib.rs` 暴露 `run()` 且带 `#[cfg_attr(mobile, tauri::mobile_entry_point)]`，`Cargo.toml` 的 `[lib] crate-type = ["staticlib","cdylib","rlib"]`。安装 Android 工具链后即可出包：

1. **安装 Android Studio**，在 SDK Manager 安装：Android SDK Platform、Android SDK Build-Tools、NDK、Platform-Tools、Command-line Tools。
2. **配置环境变量**（PowerShell，示例路径按实际修改）：
   ```powershell
   setx ANDROID_HOME "$env:LOCALAPPDATA\Android\Sdk"
   setx NDK_HOME "$env:LOCALAPPDATA\Android\Sdk\ndk\26.1.10909125"
   setx JAVA_HOME "C:\Program Files\Android\Android Studio\jbr"
   ```
3. **安装 Rust Android 目标**：
   ```powershell
   rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
   ```
4. **初始化 Android 工程**（在 `UI/app` 下）：
   ```powershell
   npm run tauri android init
   ```
   会生成 `src-tauri/gen/android`。可在 `src-tauri/tauri.conf.json` 的 `bundle.android` / `identifier` 调整包名（当前 `cn.cyhomework.homeworkcompass`）。
5. **真机/模拟器运行与出包**：
   ```powershell
   # 开发调试
   npm run tauri android dev
   # 生成 APK / AAB
   npm run tauri android build -- --apk
   # 产物：src-tauri/gen/android/app/build/outputs/apk/...
   ```
6. 首次 Android 构建较慢（NDK 编译）。若仅桌面开发，可跳过本节。

---

## 10. 常见问题

- **点击同步提示「同步完成 · 0 门课程」**：通常是未登录或登录态失效。请到「设置 → 账号与平台连接 → 重新扫码」，登录成功后会自动同步。
- **学习通二维码取不到 uuid**：多为页面结构变化或已在别处登录。重试或改用手机 App 扫码登录；也可先在系统浏览器登录后回到 App 再试。
- **端口被占用**：`vite` 使用固定 1420（`strictPort`），请关闭占用进程后重试。
- **通知不弹**：检查系统「通知与操作」里是否允许本应用；应用内「设置 → 桌面通知」需开启。
- **数据在哪、如何备份**：见第 6 节；「设置 → 导出全部数据」可一键备份 JSON。

---

## 11. 口径与免责声明

- 完成判定与统计口径与浏览器扩展完全一致（见 `src/lib/model.js` 与设计文档 §7）。
- 本工具仅供个人学习规划参考，只读采集你本人账号的数据，请遵守学校与平台的使用规定，不要高频同步。
