<h1 align="center">课业罗盘</h1>

<p align="center"><strong>Homework Compass</strong></p>

<p align="center">面向同时使用雨课堂与超星学习通的学生，把作业、考核、讨论和课程进度集中到一个看板。</p>

<p align="center">
  <a href="#选择使用方式">选择使用方式</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#完成判定与统计口径">判定口径</a> ·
  <a href="#隐私与数据安全">隐私与安全</a> ·
  <a href="#开发与验证">开发与验证</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg" alt="许可证：GPL-3.0"></a>
  <a href="./extension/manifest.json"><img src="https://img.shields.io/badge/Browser%20Extension-Manifest%20V3-4285f4.svg" alt="浏览器扩展：Manifest V3"></a>
  <a href="./UI/app/README.md"><img src="https://img.shields.io/badge/Desktop-Tauri%202%20%7C%20v0.4.0-ff9f43.svg" alt="桌面端：Tauri 2，版本 0.4.0"></a>
</p>

> 课业罗盘是一个非官方的个人学习规划工具。它只读取你本人在两大平台中的课程数据，不代替平台提交作业，也不执行课程内写操作。

## 界面预览

<p align="center">
  <img src="./docs/images/overview.png" width="900" alt="课业罗盘总览看板：官方完成率、待办统计、平台对照与课程进度">
</p>

<p align="center"><sub>总览看板：先看完成率和待办数量，再进入课程或平台明细。</sub></p>

<p align="center">
  <img src="./docs/images/todo.png" width="900" alt="课业罗盘待办清单：官方待办、课堂活动、公告提醒和已忽略任务">
</p>

<p align="center"><sub>待办清单：支持按类别、平台和关键词筛选，并可将确实无法补交的项目移入「已忽略」。</sub></p>

## 选择使用方式

仓库提供浏览器扩展和桌面应用两种形态。两者使用相同的状态结构与完成判定规则，登录和运行方式各有侧重。

| 形态 | 适合场景 | 登录方式 | 首次成功标志 |
| :--- | :--- | :--- | :--- |
| [浏览器扩展](./extension/README.md) | 想快速体验，不想配置构建环境；已经在 Chrome / Edge 中登录平台 | 复用浏览器中已登录的会话 | 加载后可先看到脱敏演示数据；登录两平台并同步后出现真实课程 |
| [桌面应用](./UI/app/README.md) | 需要独立窗口、应用内扫码登录、托盘运行、定时同步和桌面通知 | 在 App 内分别扫描两平台二维码 | 在「设置 → 账号与平台连接」完成扫码，点击同步后出现课程和待办 |

桌面端目前以 **Windows 开发与打包** 为主。代码保留了 Tauri 2 的移动端入口，Android 导出步骤见[桌面端说明](./UI/app/README.md#9-android-导出-apk-步骤配置已就绪)。

## 核心功能

- **双平台聚合**：集中查看雨课堂与学习通的作业、考核、讨论、章节和任务点进度。
- **官方待办**：按照统一规则整理作业、考核和需要本人参与的教师讨论，按截止时间排序。
- **完成率统计**：总览展示两平台官方任务的完成数量、待处理数量和完成率。
- **课堂与公告提醒**：雨课堂未签到活动和公告正文中的行动要求单独列出，方便补查上下文。
- **扫码登录与会话保留**：桌面端支持两平台二维码登录，并在本机保存登录态；扩展复用浏览器现有登录态。
- **定时同步与通知**：桌面端默认每 60 分钟同步一次，可调整为 30 分钟、1 小时、2 小时、4 小时或仅手动同步；支持新增待办、临近截止和每日小结提醒。
- **导出与迁移**：导出全部数据 JSON、待办 CSV；扩展导出的 JSON 可按[桌面端迁移说明](./UI/app/README.md#7-导入扩展导出的-json)导入桌面端。
- **主题与外观**：支持浅色、深色和跟随系统主题；桌面端支持本地自定义背景图。

## 数据范围

| 数据类型 | 雨课堂 | 超星学习通 |
| :--- | :--- | :--- |
| 作业 / 考核 | 学习内容中的作业、考核、练习与考试类节点 | 作业列表与提交状态 |
| 讨论 | 话题、评论，以及递归读取的回复 | 教师话题、本人回复，以及同学话题 |
| 课程进度 | 学习内容、课堂活动、任务点和课程统计 | 章节、任务点、考试和课堂任务 |
| 公告 | 公告正文、附件和已读状态 | 当前没有接入公告数据源 |

## 快速开始

### 方案一：加载浏览器扩展

浏览器扩展是原生 HTML / CSS / JavaScript 项目，**无需安装依赖，也无需构建**。支持 Chrome / Edge Manifest V3，最低 Chrome 版本为 111。

1. 打开浏览器扩展管理页：
   - Edge：`edge://extensions`
   - Chrome：`chrome://extensions`
2. 开启右上角的 **开发人员模式**。
3. 点击 **加载已解压的扩展程序**，选择仓库中的 `extension/` 目录。
4. 安装后打开扩展弹窗或「选项」页面。首次安装会载入一份脱敏的虚构演示数据，便于先检查界面。
5. 在浏览器中登录[雨课堂](https://www.yuketang.cn)和[学习通](https://i.chaoxing.com)，回到扩展并点击 **立即同步**。

**成功标志：** 看板中的平台状态变为已同步，并出现当前账号的课程、作业或讨论数据。

详细功能、权限和限制见[`extension/README.md`](./extension/README.md)。

### 方案二：运行桌面应用

#### 环境要求

| 组件 | 要求 |
| :--- | :--- |
| 操作系统 | Windows 10 / 11；系统需要可用的 WebView2 Runtime |
| Node.js | 18 或更高版本 |
| Rust | stable，1.77 或更高版本 |
| MSVC | Visual Studio「使用 C++ 的桌面开发」工作负载 |

在仓库根目录执行：

```powershell
cd UI/app
npm install
npm run tauri dev
```

桌面端首次启动使用空数据，这是有意保留的行为。打开「设置 → 账号与平台连接」，分别为雨课堂和学习通扫码登录，再点击「同步数据」。

**成功标志：** 总览中显示已同步的平台状态、课程数量和官方待办；点击「我的课程」可以打开课程详情。

#### 构建 Windows 安装包

```powershell
cd UI/app
npm run tauri build -- --bundles nsis
```

安装包输出到 `UI/app/src-tauri/target/release/bundle/nsis/`。中文产品名在 WiX / MSI 打包时可能触发代码页错误，Windows 发布建议使用 NSIS 目标。完整构建与发布说明见[`docs/build.md`](./docs/build.md)。

## 完成判定与统计口径

「官方完成率」只统计读者需要完成或参与的项目，课堂活动和公告提醒单独展示。

| 平台 | 项目 | 完成判定 |
| :--- | :--- | :--- |
| 雨课堂 | 作业 / 考核 | 采用平台完成状态；已提交待批阅也视为已完成当前提交动作 |
| 雨课堂 | 讨论 | 话题下存在本人评论，包含嵌套回复 |
| 雨课堂 | 课堂活动 | 按是否签到判断；只作为课堂提醒，不计入官方完成率 |
| 雨课堂 | 公告 | 按平台的已读用户列表判断；正文包含「上传、提交、截止」等行动词时进入公告提醒 |
| 学习通 | 作业 | 列表显示「待批阅」「已提交」或「已完成」时视为已提交 |
| 学习通 | 讨论 | 仅教师话题计入；通过 `getMyReplyList` 判断本人是否回复，同学话题只作浏览 |
| 学习通 | 章节 / 任务点 | 根据章节完成标记和任务点计数展示进度 |

**官方任务** = 雨课堂作业与考核 + 雨课堂讨论 + 学习通作业 + 学习通教师话题。

### 忽略待办

待办行中的「忽略」适合已经过截止时间、确实无法补交的项目。忽略后，该项目会进入「已忽略」列表，并从官方待办数量和完成率分母中移除；之后可以随时点击「恢复」。

### 截止时间说明

雨课堂部分内容没有单独设置截止时间，平台会返回课程结束时间作为默认值。课业罗盘会隐藏这类默认时间，避免把它误认为教师设置的真实截止时间。已经过截止但仍未完成的项目会继续保留在官方待办中。

## 隐私与数据安全

课业罗盘没有用于存储课业数据的项目自建云服务。同步时，扩展或桌面端会直接访问雨课堂、学习通的页面和接口，聚合结果保存在本机。

| 场景 | 本地存储 / 网络行为 |
| :--- | :--- |
| 浏览器扩展 | 课程、待办、设置和同步状态写入 `chrome.storage.local`；只在雨课堂与学习通页面上下文中进行只读采集 |
| 桌面应用 | 状态写入 `%APPDATA%\cn.cyhomework.homeworkcompass\`；Cookie 和数据文件保留在本机，Windows 下雨课堂续期凭据使用 DPAPI 加密保存 |
| 账号信息 | 不读取或保存平台登录密码；扩展复用浏览器会话，桌面端使用应用内扫码建立并保留登录态 |
| 更新检查 | 桌面端会请求 `https://software.mhzun.top/api/check?id=keyeluopan`，请求参数仅包含固定应用标识，不携带版本号、账号或课业数据 |
| 对平台的操作 | 采集过程只读，不代替用户提交作业、发评论或修改课程内容 |

请妥善保管本机的浏览器配置、App 数据目录和导出文件。使用本项目时，请遵守学校和雨课堂、学习通的使用规定，避免高频同步。

## 已知限制

- 雨课堂与学习通的页面结构和接口可能随平台更新变化；单门课程读取失败时，界面会保留警告并尽量保留已有数据。
- 学习通当前只同步「我学的课」，公告数据源暂未接入。
- 雨课堂考核的提交页包含动态会话参数，待办按钮会打开课程页并提示进入对应作业；学习通作业支持跳转到提交详情页。
- 浏览器扩展需要保持浏览器中的平台登录态；登录失效时请重新登录平台后再同步。
- 桌面端依赖 WebView2。严格的第三方隔离沙箱可能拦截 WebView2 子进程和用户数据目录，导致窗口黑屏或自动关闭，处理方式见[`沙箱 / 安全软件兼容性说明`](./docs/沙箱运行说明.md)。

## 项目结构

```text
课业罗盘/
├── extension/                浏览器扩展（Chrome / Edge MV3，零构建）
│   ├── background.js         Service Worker：同步、通知、角标和定时任务
│   ├── adapters/             雨课堂与学习通采集适配器
│   ├── lib/model.js          待办构建、统计与完成判定
│   ├── dashboard/            看板页面
│   ├── popup/                工具栏弹窗
│   └── data/seed.js          脱敏后的虚构演示快照
├── UI/app/                   桌面应用（Tauri 2 + React 19 + Rust）
│   ├── src/                  看板前端与 liquid-glass 组件
│   └── src-tauri/            登录、同步、状态、提醒、导出和更新后端
├── tools/                    演示快照、图标和模型自检脚本
├── docs/                     构建、发布与兼容性说明
├── CHANGELOG.md              更新日志
├── LICENSE                   GPL-3.0 许可证
└── README.md
```

## 开发与验证

### 浏览器扩展

```powershell
# 逐个检查扩展脚本语法
foreach ($f in @('background.js','lib/model.js','adapters/yuketang.js','adapters/chaoxing.js','dashboard/dashboard.js','popup/popup.js','data/seed.js')) { node --check "extension/$f" }

# 检查待办、忽略、统计和边界规则
node tools/selfcheck-model.mjs
```

### 桌面应用

```powershell
# 前端构建
cd UI/app
npm install
npm run build

# Rust 单元测试
cd src-tauri
cargo test --features custom-protocol
```

### 演示快照脱敏

维护者可以用本地采集数据重新生成演示快照。真实数据文件被 `.gitignore` 排除，生成、脱敏和验证时都不要把原始文件提交到仓库。

> [!WARNING]
> `tools/build-seed.mjs` 的输入和生成结果可能包含真实姓名、学校、课程、平台 ID 或登录相关字段。对外分发前必须完成脱敏验证。

```powershell
# 1. 生成原始快照（仅保存在本机）
node tools/build-seed.mjs
Copy-Item extension\data\seed.js $env:TEMP\seed-real-backup.js -Force

# 2. 脱敏并写回仓库演示快照
node tools/sanitize-seed.mjs

# 3. 独立复核，确认输出为 0 处残留
node tools/verify-seed.mjs
```

## 常见问题

<details>
<summary>桌面端启动后为什么没有课程？</summary>

桌面端的 `UI/app/src-tauri/seed.json` 是空占位快照。请在「设置 → 账号与平台连接」完成扫码登录，再点击同步；这是桌面端与扩展演示模式的区别。

</details>

<details>
<summary>浏览器里运行前端预览时可以同步吗？</summary>

`cd UI/app && npm run dev` 用于预览界面。真实登录、后台同步、系统通知和内置更新依赖 Tauri 桌面运行时，需要使用 `npm run tauri dev` 启动 App。

</details>

<details>
<summary>同步失败后已有数据会消失吗？</summary>

同步结果会区分成功、部分成功和失败。发生真正的采集失败时，应用会尽量保留已有课程数据，并在总览和设置页显示警告；平台登录失效时，请重新扫码或登录后再试。

</details>

<details>
<summary>如何在扩展和桌面端之间迁移数据？</summary>

先在扩展设置页导出「全部数据」，再按照[`UI/app/README.md` 的导入说明](./UI/app/README.md#7-导入扩展导出的-json)执行导入。该流程面向开发者或高级用户，导入前建议保留一份原始 JSON 备份。

</details>

## 参与贡献

欢迎提交 Issue 和 Pull Request。为了让问题便于复现，请在提交时写明：

- 使用的形态、版本和操作系统；
- 涉及的平台、操作步骤、预期结果与实际结果；
- 同步提示或错误日志中的关键内容。

提交前请完成：

- [ ] 扩展脚本通过 `node --check`；
- [ ] `node tools/selfcheck-model.mjs` 执行通过；
- [ ] Rust 后端通过 `cargo test --features custom-protocol`；
- [ ] 没有提交姓名、学号、学校、课程、平台 ID、Cookie、二维码或令牌；
- [ ] 修改演示快照后已运行 `node tools/verify-seed.mjs`。

平台适配器依赖页面结构和接口行为。涉及采集规则的改动，请同时补充对应的错误处理、测试或复现说明。

## 许可证

本项目采用 [GNU General Public License v3.0](./LICENSE) 开源，作者为 [Mohuanzun](https://github.com/mhzun)。

桌面端的 `liquid-glass` 组件源自 [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass)，该组件采用 MIT License；相关源文件保留了原始署名与许可证信息。

更多变更记录见[`CHANGELOG.md`](./CHANGELOG.md)。
