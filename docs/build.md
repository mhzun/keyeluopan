# 构建与发布指南

本文说明课业罗盘两种形态的构建、测试与发布。功能与使用介绍见根 [README](../README.md)、[extension/README.md](../extension/README.md) 与 [UI/app/README.md](../UI/app/README.md)。

## 环境要求

| 组件 | 版本 | 用途 |
| --- | --- | --- |
| Node.js | ≥ 18 | 前端构建、`tools/` 脚本 |
| Rust（stable） | ≥ 1.77 | 桌面端后端 |
| MSVC 生成工具 | 「使用 C++ 的桌面开发」 | Windows 上 Rust 链接 |
| WebView2 Runtime | Windows 10/11 自带 | 桌面端渲染 |

> 浏览器扩展**无需任何构建环境**，在 Chrome / Edge 里以「加载已解压的扩展程序」方式安装即可。

## 浏览器扩展

扩展为纯原生 HTML / CSS / JS，**无构建步骤**：

1. 打开 `edge://extensions`（或 `chrome://extensions`），开启 **开发人员模式**。
2. **加载已解压的扩展程序** → 选择 `extension/` 目录。
3. 语法与逻辑自检：

```powershell
foreach ($f in @('background.js','lib/model.js','adapters/yuketang.js','adapters/chaoxing.js','dashboard/dashboard.js','popup/popup.js','data/seed.js')) { node --check "extension/$f" }
node tools/selfcheck-model.mjs
```

## 桌面应用

```powershell
cd UI/app
npm install              # 安装前端依赖
npm run tauri dev        # 开发运行（热更新，前端 devUrl 127.0.0.1:1420）
npm run tauri build      # 生产构建
```

构建产物位于 `UI/app/src-tauri/target/release/bundle/nsis/`：

- `课业罗盘_<版本>_x64-setup.exe`（NSIS 安装程序，约 2.5 MB，LZMA 压缩）

裸 exe 位于 `UI/app/src-tauri/target/release/homework-compass-app.exe`（约 8 MB），重命名后可直接分发（自建更新服务器分发的即是裸 exe）。

> **中文产品名与 MSI**：productName 为中文时，WiX 打 MSI 会因数据库代码页（1252）不含中文字符串而失败（`LGHT0311`）。Windows 安装包请用 `npm run tauri build -- --bundles nsis` 只打 NSIS（NSIS 为 Unicode 原生，不受影响）。

Rust 测试：

```powershell
cd UI/app/src-tauri
cargo test --features custom-protocol
```

> `custom-protocol` 让 Tauri 用自定义协议加载前端资源（生产环境更稳定）；构建与测试都应带上该 feature。`[profile.release]` 采用 `opt-level = "z"` + fat LTO + `codegen-units = 1`，全量编译约 2–4 分钟，属正常。

## 演示快照与脱敏（维护者）

仓库附带一份脱敏后的虚构演示快照（`extension/data/seed.js`）。其生成与复核流程需要本地真实数据（相关文件已被 `.gitignore` 排除，不会入库）：

```powershell
# 1. 从真实数据生成初始快照（产出含真实数据，仅本地保存）
node tools/build-seed.mjs
# 把产出复制为「原始备份」，供第 3 步复核（含真实数据，勿提交）
Copy-Item extension\data\seed.js $env:TEMP\seed-real-backup.js -Force

# 2. 脱敏（把虚构快照写回 extension\data\seed.js）
node tools\sanitize-seed.mjs

# 3. 独立复核脱敏结果（0 残留 = 通过）
node tools\verify-seed.mjs
```

说明：

- `tools/sanitize-extra.json`（可选）是补充敏感词表（真实人名 / 片段），含真实数据，**必须 gitignore**。
- `verify-seed.mjs` 运行时从备份派生敏感词（人名 / 课程 / 学校 / 短 ID / hex token / 签名），脚本本身不含任何真实数据，可安全公开。
- **提交仓库或对外分发前，务必运行 `node tools/verify-seed.mjs` 并确认「验证通过：0 处残留」。**

## 发布桌面应用

1. 三处版本号保持一致：`UI/app/package.json`、`UI/app/src-tauri/tauri.conf.json`、`UI/app/src-tauri/Cargo.toml`。
2. `npm run tauri build -- --bundles nsis` 产出 NSIS 安装包（中文产品名下 MSI 打包会失败，见上文）。
3. 打 tag 并推送：`git tag v<版本>` → `git push && git push --tags`。
4. 将安装包上传到 GitHub Release（及 / 或自建更新服务器）。

> 桌面端内置更新检查指向 `https://software.mhzun.top/api/check?id=keyeluopan`（仅发送应用标识）。若自建分发，请让该接口返回 `{ code: 0, data: { version, download_url, force_update, ... } }`；客户端按「严格大于当前版本」判断是否有更新，`force_update = true` 时弹窗不可忽略。

## 沙箱 / 安全软件兼容性

桌面端基于 Tauri + WebView2，**无法在 360 隔离沙箱等第三方沙箱中正常运行**。详见 [沙箱运行说明](./沙箱运行说明.md)。
