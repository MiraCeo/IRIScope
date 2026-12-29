[English](README.md) · 简体中文

<p align="center">
  <img src="assets/logo.svg" width="56" height="56" alt="" />
</p>

<h1 align="center">IRIScope</h1>

<p align="center">
  <strong>截图只存一次，让编程智能体按需读取 1:1 原始像素。</strong><br/>
  面向 <strong>Antigravity</strong> 和 <strong>Codex</strong> 的本地图库，支持局部精读、长图折叠和笔记检索。
</p>

<p align="center">
  <code>v0.7.3</code> · <code>Node.js 20+</code> · <code>MIT</code> · <code>运行时无需安装 npm 依赖</code>
</p>

![IRIS Vault 中的红底 VS Code 工作区：蓝框标出整张截图，绿框圈出两个 Python 编辑器，右侧列出对应的观察笔记](docs/assets/ui_mmcode_observations.zh-CN.png)

**蓝框 ①** 标出 MMCode 工作区的整图概览，**绿框 ②** 标出智能体按 1:1 读取的原图区域。右侧第 2 条笔记记录了 `testing_utils.py` 第 39 行的超时设置：**20 秒**。

[快速开始](#快速开始) · [双端共库](#一份原图两个宿主) · [工具](#六个模型工具) · [基准测试](#基准测试) · [使用手册](docs/guide.zh-CN.md)

## 快速开始

### Antigravity

确保可在命令行运行 Node.js 20+，直接从 Git 安装：

```sh
agy plugin install https://github.com/MiraCeo/IRIScope
```

Git 安装和插件市场安装都使用随仓库分发的界面和编解码器，不需要 `npm ci`、本地构建或 `node_modules`。如选择**本地安装**，改在仓库根目录运行：

```sh
node scripts/install.mjs
```

重启 Antigravity，启用 **IRIScope**，从对话辅栏或全页打开 **IRIS Vault**。插件 ID 仍为 `agy-iris`，安装目录仍为 `~/.gemini/config/plugins/agy-iris`。

### Codex

准备 Node.js 20+、npm 和 Codex CLI，在仓库根目录打包并安装本地插件。打包直接使用仓库中的产物，不必安装依赖：

```sh
npm run build:codex
codex plugin marketplace add ./dist/codex
codex plugin add iriscope@iriscope-local
```

新建对话，从辅栏的 **＋** 菜单打开 **IRIS Vault**。要打开全页图库，可从「插件」打开 **IRIScope**。图库需要宿主支持 MCP Apps；没有图形界面时仍可用六个模型工具。[Windows 隔离试用、重复构建与卸载](docs/guide.zh-CN.md#codex)

### 试读示例日志

1. 把仓库里的 [`nightly-ops.png`](docs/assets/nightly-ops.png) 拖入 **IRIS Vault** 辅栏，双击卡片打开详情。
2. 在「模型视角」的[三栏折叠概览](docs/assets/ui_log_model_view.zh-CN.png)中找到 `EVT-13`。切回「原图」，按住 **Shift** 拖动框选。点「1:1 局部」可核对原始像素，点「加入选区」可把选区附到输入框。
3. 输入框里只保留该选区，问：**“EVT-13 里，哪个分区落后了？落后多久？”**

在 Codex 中，附件是一条可以带缩略图的文本引用。模型能用 `iris_crop` 取回[这条日志的 1:1 裁片](docs/assets/ui_side_pane_region.zh-CN.png)，核对答案：**11 号分区，落后 148 秒**。

辅栏根据 Codex 的附件变更通知和 IRIS 的读取回执更新队列。若发送后输入框已空、辅栏仍有卡片，请先[核对队列](docs/guide.zh-CN.md#打开-iris-vault)再添加下一张图。

<details>
<summary>用命令行复现同一张折叠概览和同一个选区</summary>

```sh
node src/cli.mjs inspect ./docs/assets/nightly-ops.png --project demo
node src/cli.mjs overview 5600b5c84b93 --layout fold
node src/cli.mjs crop 5600b5c84b93 --box 21,3610,858,286
```

打开后两条命令返回的 `outputPath`。折叠概览为 **1964 × 1682**，裁片为 **858 × 286**。`--box` 的四个数字依次是原图的左上角坐标和宽高，不是折叠后的坐标。示例使用 SHA-256 前缀；如果库内前缀不唯一，改用 `inspect` 返回的完整 `sha256`。

也可以运行 `node src/cli.mjs clip --format markdown --copy`，从剪贴板读一次图片，成功入库后把 Markdown 引用写回剪贴板。[命令行用法](docs/guide.zh-CN.md#模型工具与命令行)

</details>

## 一份原图，两个宿主

在 Antigravity 里存下截图，换到 Codex 后按标题或观察内容找回，**不需要重新导入**。在两端的「设置 → 资料库」中选择同一个目录即可。可以共享图片和笔记，同时保留各自的偏好设置。

![IRIS Vault：左侧是 Atlas 项目文件夹和两个宿主目录，右侧是六个对话和十二张标有尺寸、格式及 1:1 徽章的图片卡片](docs/assets/ui_gallery_model_view.zh-CN.png)

*图中并排展示了离线测试宿主中的两个 IRIS Vault 视图。左侧是资料库根目录，右侧是「Atlas · 视觉核验」文件夹内的搜索结果：来自 Antigravity 和 Codex 的六个对话，以及十二张图片。演示素材来自 ScreenSpot-Pro、V\* Bench 和上文的示例日志。*

- **共享资料**：IRIS Core 按 SHA-256 去重，内容相同的原件只保存一份。笔记、来源记录和自定义文件夹随资料库共享。
- **区分会话**：对话别名、已发历史、读取回执和裁切证据按宿主与会话 ID 区分。共用图库不会合并聊天记录。
- **整理项目**：在资料库根目录新建文件夹，选中两个宿主的相关对话，点「移动到…」。删除文件夹只会让对话回到各自的宿主目录。删除图片记录会影响所有共库用户，但不删除库外源文件。[整理对话](docs/guide.zh-CN.md#整理对话)

<details>
<summary>资料库路径与旧版升级：为什么升级后图库看起来是空的？</summary>

自 v0.7.0 起，配置和图片的默认位置分别是 `~/.iris/config.json` 与 `~/.iris-vault`。IRIScope 不会自动扫描或迁移旧位置。从 v0.6.5 或更早版本升级后，在「设置 → 资料库」选择原有 Vault v1 的目录即可。

`IRIS_CONFIG` 指定配置文件，`IRIS_VAULT` 覆盖保存的目录并锁定界面中的目录选择。要共库但分别保存偏好，可给两端指定不同的配置文件，再选择同一资料库。[配置与兼容性](docs/guide.zh-CN.md#设置与资料库路径)

</details>

## 六个模型工具

| 任务 | 工具 | 返回内容 |
| --- | --- | --- |
| 文件入库、重新查看引用 | `iris_inspect` | SHA-256 引用、尺寸、文件路径和笔记状态 |
| 找回以前的截图 | `iris_index` | 按标题、项目、标签或观察正文检索的结果 |
| 浏览宽表或长日志 | `iris_overview` | 单图概览、多栏折叠或有序分页；可用 `focusBoxes` 同时查看 1:1 局部 |
| 核对细小文字或数字 | `iris_crop` | 从原图裁出一个或多个选区，合并排版时保留选区编号 |
| 对比多张图片 | `iris_sheet` | 等格缩略图、原尺寸拼图或前后版本的像素差异与成对裁片 |
| 记录观察结果 | `iris_note` | 可检索的观察笔记及其覆盖范围 |

在 Codex 中，`iris_overview`、`iris_crop` 和 `iris_sheet` 可以把图片和 JSON 回执一起交给模型。结果过大时仍可按回执中的路径读取文件。折叠概览适合定位，核实细节应回到未经缩放的原始像素。`verifiedScope` 表示笔记声明的覆盖范围，`cropEvidence` 表示近期交付证据，两者都不能证明模型理解正确。

## 基准测试

在 Antigravity 的历史测试中，早期 IRIS 工作流答对 **345/345** 项，2000 px 单图答对 **253/345** 项。与后者相比，IRIS 的读图张数从 45 增至 165，**输出 Token 减少了 50.8%**。

| 历史读图方式 | 答对项数 | 读图张数 | 输出 Token | 视觉输入＋输出（估算） | 累计耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1024 px 粘贴等效 | 85/345（24.6%） | 45 | 513,573 | 563.2k | 3,741 秒 |
| 2000 px `read_file` | 253/345（73.3%） | 45 | 422,423 | 472.0k | 3,017 秒 |
| **IRIS：概览、折叠与 1:1 裁切** | **345/345（100%）** | 165 | **207,825** | **392.6k** | **1,935 秒** |

输出包含推理，合计值中的视觉输入是估算值，不代表完整账单。耗时为各次运行之和。尽管总耗时更短，IRIS 在 **15 档中有 9 档**比 2000 px 单图慢。

测试使用 Windows 上的 Antigravity Desktop 44.9.1、`agy-iris` v0.2.5 冷库，以及 4 个 Gemini 家族的 15 个推理档位。每档都在同一组表格、照片和长日志上核对相同的 23 项，每种方式运行 45 次，合计 135 次。**这组数据不代表 Codex 的表现。**

另一次 v0.3.1 预热测试在同一批样图上重复三遍，15 档均三遍全对，共 1,035/1,035 项。[逐档数据与测试方法](docs/empirical-calibration.md)

<details>
<summary>展开表格、照片小字和长日志的像素对照</summary>

![4K 表格：对比缩小后的 BibTeX 列、原图和 1:1 裁片](docs/assets/compare_01_excel_4k_bibtex.png)

![V* Bench：同一处照片细节在不同缩放比例下的对照](docs/assets/compare_02_vstar_sign16_tiger.png)

![同一张日志的单图缩放与多栏折叠对照](docs/assets/compare_03_f2_fold_canvas.png)

</details>

## 本地运行

**IRIScope** 全称为 *Immutable Raw Image Store for Coordinate-based Observation and Pixel Extraction*。本地资料库名为 **IRIS Vault**。IRIScope 不单独启动守护进程，不监听端口，不做云同步，也不在后台监视剪贴板。模型取图时，宿主会将所请求的图像内容交给模型。

Node 运行时使用[独立编解码包](src/vendor-codecs.mjs)，内含 `jpeg-js@0.4.4`、`pngjs@7.0.0` 和两份许可证。**316.71 KiB** 的单文件 HTML 界面不含第三方代码或远程资源。支持 MCP Apps 时，除六个模型工具外还提供 15 个界面专用工具。[本地构建与测试](docs/guide.zh-CN.md#本地构建与测试)

[构建与测试](docs/guide.zh-CN.md#本地构建与测试) · [规格说明](SPEC.md) · [更新记录](CHANGELOG.md) · [MIT 许可](LICENSE)
