[English](README.md) · 简体中文

# IRIScope v0.7.0

[IRIScope](https://github.com/MiraCeo/IRIScope) 把原图保存在本机，让模型按需读取原始像素。截一张大表，入库一次，以后可以按标题或观察内容找回，再按原图坐标核对某一格，不必把整张图压缩成聊天附件。

IRIS 是 **Immutable Raw Image Store**（不可变原始图像资料库）的简称。**IRIS Core** 按 SHA-256 去重保存原件，**Host Adapter** 识别不同宿主的会话与能力，**IRIScope UI** 在宿主中显示为 **IRIS Vault**。

## 快速开始

需要 Node.js 20+ 和 npm：

```sh
git clone https://github.com/MiraCeo/IRIScope
cd IRIScope
npm ci
npm run build:app
node src/cli.mjs inspect ./table.png --project report
```

- **IRIScope for Antigravity**：运行 `node scripts/install.mjs`，重启宿主并启用 **IRIScope**，从辅栏或全页打开 **IRIS Vault**。插件目录仍为 `~/.gemini/config/plugins/agy-iris`。
- **IRIScope for Codex**：本版提供宿主适配层，不含独立的 Codex 插件安装器。将 `node` 和 `src/mcp-entry.mjs` 的绝对路径注册为 stdio MCP 服务。图库需要宿主支持 MCP Apps；不支持时仍可用六个模型工具。
- **命令行**：运行 `node src/cli.mjs --help`。已安装的命令名、包名、Antigravity 插件 ID 和 MCP 服务名仍为 `agy-iris`。

**从旧版升级**：配置文件和资料库分别默认位于 `~/.iris/config.json` 和 `~/.iris-vault`。只识别 `IRIS_*` 环境变量，不扫描旧位置，也不自动迁移。要继续使用原有 Vault v1，在「设置 → 资料库」中选择其绝对路径，或设置 `IRIS_VAULT`。可用 `IRIS_CONFIG` 指向已有的 v1 配置。与旧版共享文件前请先看[升级与配置](docs/guide.zh-CN.md#设置与资料库路径)。

## 同一张图，两个宿主

「文件夹」始终按 **资料库 → 宿主端 → 会话**（Library → Host → Session）展开，即使只有一个宿主也保留这一层。辅栏默认打开当前对话，点「↑」即可查看同宿主的其他会话。项目仍支持筛选、搜索和总览分组。

Antigravity 与 Codex 可共用同一资料库和配置。同一截图只存一份，来源分别记录。别名、已发历史、读取回执与裁切证据按 `(client, conversationId)` 隔离，不会因两端会话 ID 相同而串用。**删除记录会影响共用该资料库的所有宿主和会话**，不删除库外源文件。

## 按任务选择精度

| 任务 | 模型工具 |
| --- | --- |
| 文件入库、重新查看引用 | `iris_inspect` |
| 搜索标题、项目、标签或观察内容 | `iris_index` |
| 浏览宽表或长日志 | `iris_overview`，支持 `single`、`fold`、`pages` |
| 核对文字、符号或数字 | `iris_crop`，使用原图像素坐标 |
| 多图浏览、原尺寸拼图、前后差异 | `iris_sheet`，支持 `auto`、`pack`、`diff` |
| 读写观察笔记 | `iris_note` |

![将长日志折叠成多栏以便阅读](docs/assets/compare_03_f2_fold_canvas.png)

折叠概览只用于定位。核实细节应回到原图或未经缩放的选区。`verifiedScope` 表示笔记声明的覆盖范围，`cropEvidence` 表示近期交付证据，两者都不能保证模型理解正确。详见[阅读指南](docs/guide.zh-CN.md#模型工具与命令行)和[历史对照实验](docs/empirical-calibration.md)。

## 本地运行

- 生产依赖只有 `jpeg-js@0.4.4` 与 `pngjs@^7.0.0`。不启动常驻守护进程、不监听端口、不做云同步。`agy-iris clip` 仅按需读一次剪贴板。
- 支持 MCP Apps 时，在六个模型工具之外增加 15 个 App 专用工具。单文件页面不含第三方代码或外部资源。
- 在完整克隆中分别运行 `npm test`、`npm run test:integration` 和 `npm run test:upgrade`。[Edge 离线验收](docs/guide.zh-CN.md#离线浏览器验收)单独运行。

[使用与恢复手册](docs/guide.zh-CN.md) · [规格说明](SPEC.md) · [更新记录](CHANGELOG.md) · [MIT](LICENSE)
