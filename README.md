# 课业罗盘 · KeyeLuoPan

> 聚合 **雨课堂** 与 **超星学习通** 的作业、讨论、公告与任务点进度，自动算出「今天还有哪些没做完、哪些快截止」。课业数据只保存在你自己的设备上。

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)
![Extension: MV3](https://img.shields.io/badge/extension-Chrome%2FEdge%20MV3-4285f4)
![Desktop: Tauri 2](https://img.shields.io/badge/desktop-Tauri%202%20%C2%B7%20React%2019-ffa726)
![Data: local only](https://img.shields.io/badge/data-local%20only-success)

---

## 简介

**课业罗盘** 是一个开源的课业聚合工具，把 **雨课堂** 与 **超星学习通** 两大课堂平台的作业 / 考核、讨论、公告、章节与任务点进度汇总到一屏，并按统一口径计算官方待办与完成率，适合个人学习规划使用。

提供两种等价形态，共享同一套完成判定逻辑与数据结构：

| 形态 | 技术栈 | 特点 |
| --- | --- | --- |
| **浏览器扩展** | 原生 HTML / CSS / JS · Manifest V3 · 零构建 | 复用浏览器已登录会话，轻量、免安装环境 |
| **桌面应用** | Tauri 2（Rust）+ React 19 + Tailwind v4 | 独立窗口、应用内扫码登录、定时同步与桌面提醒；已备好 Android 导出配置 |

> 两种形态可互相导入 / 导出同一份 JSON 数据，完成判定口径完全一致（见下方「完成判定口径」与各子目录 README）。

## 界面预览

![课业罗盘 · 总览看板：双平台完成率、官方待办统计与优先处理](docs/images/overview.png)

![课业罗盘 · 待办清单：官方待办 / 课堂活动 / 公告提醒 / 已忽略](docs/images/todo.png)

## 核心功能

- **双平台聚合**：雨课堂 + 学习通的作业 / 考核、讨论、公告、章节与任务点，一屏看清。
- **官方待办与完成率**：只统计「还能做」的任务；已过截止、补不回来的可「忽略」并从完成率分母剔除，随时可恢复。
- **扫码登录**：任一平台登录失效时自动弹出官方二维码（学习通 / 微信或雨课堂 App），扫码确认后自动继续同步。
- **定时同步 + 提醒**：默认每 60 分钟自动同步；新增待办、临近截止、每日小结发桌面通知，工具栏图标显示待办角标。
- **讨论完成判定**：雨课堂以「我在话题下评论过」为准；学习通以「我已回复教师话题」为准（`getMyReplyList`），同学话题不计入官方待办。
- **导出**：一键导出全部数据 JSON、待办 CSV（含 BOM，Excel 直接打开不乱码）。
- **主题与界面**：浅色 / 深色 / 跟随系统；桌面端采用 liquid-glass 设计系统。
- **应用内更新**：桌面端内置更新检查与「下载 → 安装 → 重启」流程（见「隐私与数据安全」）。

## 完成判定口径

| 类型 | 判定方式 |
| --- | --- |
| 雨课堂 作业 / 考核 | 平台完成状态（未开始 / 待批阅 / 已提交 / 已完成） |
| 雨课堂 讨论 | 我是否在该话题下发过评论（含递归读取回复） |
| 雨课堂 课堂活动 | 是否签到（**不计入**官方完成率） |
| 雨课堂 公告 | 平台「已读用户列表」是否包含我 |
| 学习通 作业 | 作业列表状态（待批阅 / 已完成 / 未提交） |
| 学习通 讨论 | 教师话题看 `getMyReplyList` 是否已回复；**同学话题不计入**官方待办 |
| 学习通 章节 / 任务点 | 章节完成标记与任务点计数 |

**官方任务** = 雨课堂作业考核 + 雨课堂讨论 + 学习通作业 + 学习通教师讨论；课堂活动与公告仅单独提醒，不计入分母。

## 隐私与数据安全

- **数据只保存在本机**：扩展写入 `chrome.storage.local`，桌面端写入本地 App 数据目录；课业数据不上传任何第三方服务器。
- **不接触账号密码**：复用浏览器 / 应用里已建立的登录态（Cookie）；扫码登录由平台官方页面完成。
- **只读采集**：只在已登录的平台页面内做只读接口调用与 DOM 解析，不执行任何写操作。
- **唯一的外部网络请求**：桌面端的更新检查 `GET https://software.mhzun.top/api/check?id=keyeluopan`，仅发送应用标识，**不携带版本号、账号或任何个人数据**。

## 快速开始

### 浏览器扩展（Chrome / Edge）

1. 打开 `edge://extensions`（或 `chrome://extensions`），开启右上角 **开发人员模式**。
2. 点击 **加载已解压的扩展程序**，选择本仓库的 `extension/` 目录。
3. 首次安装会自动写入一份 **虚构演示数据快照**（已脱敏，不含任何真实姓名 / 学校 / 课程 / 平台 ID），装完即可看到完整界面；点「同步数据」后换成平台真实数据。
4. 保持浏览器里雨课堂与学习通处于登录状态，扩展即可复用会话取数。

详见 [extension/README.md](./extension/README.md)。

### 桌面应用

```powershell
cd UI/app
npm install
npm run tauri dev     # 开发运行（热更新）
npm run tauri build   # 打包安装包（MSI / NSIS）
```

首启为 **空数据**——到「设置 → 扫码登录」登录平台并同步后，才会填入真实课程与待办。

详见 [UI/app/README.md](./UI/app/README.md) 与 [docs/build.md](./docs/build.md)。

## 项目结构

```
keyeluopan/
├── extension/                浏览器扩展（Chrome / Edge MV3，零构建）
│   ├── manifest.json         MV3 清单
│   ├── background.js         Service Worker：同步编排 / 通知 / 角标 / 定时任务
│   ├── lib/                  model.js（判定口径）/ login.js（扫码登录）/ hidden.js
│   ├── adapters/             yuketang.js / chaoxing.js（页面内采集）
│   ├── data/seed.js          脱敏后的虚构演示快照
│   ├── dashboard/            看板 SPA（总览 / 待办 / 课程 / 讨论 / 设置）
│   ├── popup/                工具栏弹窗
│   └── icons/
├── UI/app/                   桌面应用（Tauri 2 + React 19 + Tailwind v4）
│   ├── src/                  前端（React 五视图 + liquid-glass）
│   ├── src-tauri/            后端（Rust：状态 / 登录 / 同步 / 提醒 / 更新）
│   └── seed.json             空占位快照
├── tools/                    构建 / 脱敏 / 自检脚本（见下）
├── docs/                     构建指南与沙箱兼容性说明
├── LICENSE                   GPL-3.0
└── README.md
```

## 演示数据与脱敏

仓库附带一份 **虚构演示快照**（`extension/data/seed.js`），让安装者装完即可看到完整界面。它由 `tools/` 下的脚本生成并脱敏：

| 脚本 | 用途 |
| --- | --- |
| `build-seed.mjs` | 从本地真实数据 `homework-data.json` 生成初始快照（**产出含真实数据，仅本地**） |
| `sanitize-seed.mjs` | 程序化脱敏：把姓名 / 课程 / 学校 / ID / 不透明 token 替换为虚构值 |
| `verify-seed.mjs` | 独立复核脱敏结果（运行时从备份派生敏感词，脚本本身不含真实数据） |
| `make-icons.mjs` | 生成扩展与 App 图标 |
| `selfcheck-model.mjs` | 模型层逻辑自检（忽略 / 统计 / 文案 / 边界） |

> ⚠️ `build-seed.mjs` 的输入 `homework-data.json` 与补充词表 `tools/sanitize-extra.json` 均含真实数据，已通过 `.gitignore` 排除、绝不入库。仓库内的演示快照已经 `verify-seed.mjs` 复核（独立 6–12 位数字串、hex token、签名均 0 残留）。

## 开发

```powershell
# 扩展语法检查
foreach ($f in @('background.js','lib/model.js','adapters/yuketang.js','adapters/chaoxing.js','dashboard/dashboard.js','popup/popup.js','data/seed.js')) { node --check "extension/$f" }

# 模型层逻辑自检
node tools/selfcheck-model.mjs

# 桌面端 Rust 测试
cd UI/app/src-tauri ; cargo test --features custom-protocol
```

## 贡献

欢迎 Issue 与 PR。提交前请确保：

- 扩展通过 `node --check` 语法检查与 `node tools/selfcheck-model.mjs`；
- Rust 后端通过 `cargo test`；
- **不要提交任何真实个人数据**（姓名 / 学号 / 学校 / 课程 / 平台 ID）；若改动了演示快照，务必运行 `node tools/verify-seed.mjs` 确认 0 残留。

## 开源许可

本项目基于 **GNU General Public License v3.0** 开源，详见 [LICENSE](./LICENSE)。作者：**Mohuanzun**（GitHub：[@mhzun](https://github.com/mhzun)）。

第三方署名：桌面端 liquid-glass 组件库源自 [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass)（MIT License），相关源文件中已保留署名。
