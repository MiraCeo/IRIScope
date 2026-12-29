[English](guide.md) · 简体中文 · [返回 README](../README.zh-CN.md)

# IRIScope v0.7.3 — 使用、CLI 与恢复手册

[IRIScope](https://github.com/MiraCeo/IRIScope) 在本机保存原图、来源和观察笔记。宿主可通过引用请求概览或原尺寸选区，不必反复上传原件。

## 接入宿主

确保命令行可运行 Node.js 20+。仓库已包含界面和 Node 编解码包，Git 和插件市场安装均无需 `npm ci`、本地构建或 `node_modules`。

- **Antigravity**：运行 `agy plugin install https://github.com/MiraCeo/IRIScope`。重启后启用 **IRIScope**，菜单入口为 **IRIS Vault**。
- **Antigravity 本地部署**：如不使用 Git 安装，改在仓库根目录运行 `node scripts/install.mjs`，受管安装目录为 `~/.gemini/config/plugins/agy-iris`。可加 `--target <专用目录>`，不要把 Git 工作目录当作部署目标。
- **Codex**：使用 [Codex 本地插件](#codex)。旧版手动注册的通用 stdio 服务不是插件入口，避免同时启用两套工具。
- **命令行**：在仓库中运行 `node src/cli.mjs --help`。下文使用 `agy-iris` 的例子假定该命令已在 PATH 上。

IRIS Core 处理图片与存储，Host Adapter 从初始化信息识别宿主，工具参数不能切换操作身份。模型始终可见六个工具。协商 `2025-11-25` 或 `2026-07-28` 且支持 MCP Apps 时，增加 15 个 App 专用工具，宿主从 `ui://iris/app.html` 加载 IRIScope UI。

## Codex

在仓库根目录操作。市场打包脚本直接使用仓库中的产物，不复制 `node_modules`。日常使用选普通安装，Windows 首次验收可选隔离试用。两种方式共用市场名 `iriscope-local`，**只选一种**。

### 普通安装

如果能在命令行直接运行 `codex`，依次执行：

```sh
npm run build:codex
codex plugin marketplace add ./dist/codex
codex plugin add iriscope@iriscope-local
```

第一条命令构建本地市场，后两条注册市场并安装插件。普通构建不指定 `IRIS_VAULT` 和 `IRIS_CONFIG`。注册后请保留市场目录。

**Windows：如果 PowerShell 找不到 `codex`**，可定位桌面应用随附的 CLI：

```powershell
$pkg = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
if (-not $pkg) { throw 'OpenAI.Codex package not found.' }
$exe = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Bundled CLI not found.' }
& $exe plugin --help
```

在同一 PowerShell 窗口中，将每条 CLI 命令开头的 `codex` 换成 `& $exe`，卸载时也一样。例如 `& $exe plugin marketplace add ./dist/codex`。

### Windows 隔离试用

不执行普通安装，改在 PowerShell 运行 `& .\scripts\try-codex.ps1 -Install`。脚本优先查找桌面应用随附的 CLI，再查 PATH。也可追加 `-CodexPath "C:\path\to\codex.exe"` 指定绝对路径。省略 `-Install` 只构建。若 `iriscope-local` 已注册，脚本会停止安装。

每次试用都在独立的 `dist/lab-…/` 下构建 `market/`，并为该插件指定 `settings/config.json`（`IRIS_CONFIG`）和测试库 `vault/`（`IRIS_VAULT`）。后者锁定界面中的目录选择。使用期间请保留整个试用目录，不要为升级清空 `dist/`。

### 打开 IRIS Vault

新建对话，从辅栏「＋」菜单打开 **IRIS Vault** 以投递图片。要浏览全页图库，从「插件」打开 **IRIScope**。两种入口都不需要模型调用 App 管理工具。

在辅栏拖入或粘贴图像，点「＋」或框选区域，检查输入框的引用与缩略图。缩略图位于附件元数据，正文只含引用、原图尺寸或选区。模型可用 `iris_overview`、`iris_crop`、`iris_sheet` 直接读取；超限或无法内联时使用原有 JSON 路径。

**发送或移除附件后**，若 Codex 通知部分或全部附件已离开输入框，辅栏会移除对应的已确认卡片，切到其他会话再回来也一样。撤销附件不算已读。即使没有收到通知，辅栏可见时通常也会每四秒核对一次工具读取回执。读过一个选区不会清掉其他选区。

**「已添加到输入框」只表示输入框接收了引用，不代表消息已发送。** 若既没有宿主通知，也没有对应的读取回执，队列会保留草稿。添加下一张图前请先核对输入框。剩余卡片都不再需要时，点待发送队列的「清空」；如果还有新草稿，只移除旧卡即可。这些操作不会删除原图。

### 重新构建或切换安装

1. 更新仓库后选择**新目录**构建普通版市场，例如 `npm run build:codex -- --out ./dist/codex-next`。构建脚本不会覆盖非空目录。
2. 记下当前资料库和配置路径，完成上传并处理草稿。按下方卸载步骤移除原插件和市场。
3. 用 `codex plugin marketplace add ./dist/codex-next` 注册新目录，再执行 `codex plugin add iriscope@iriscope-local`。新建对话并重开面板；若仍显示旧版本，重启 Codex。添加图片前先核对「设置 → 资料库」中的目录。

### 卸载

仅在移除插件或切换安装时执行。先卸载插件，再移除市场。保留仍需使用的资料库和配置。

```sh
codex plugin remove iriscope@iriscope-local
codex plugin marketplace remove iriscope-local
```

## 设置与资料库路径

**从 v0.7.0–v0.7.2 升级**：沿用原有资料库和配置，无需转换。打开或校验资料库时不会创建文件夹记录文件。

**从 v0.6.5 或更早版本升级**：先记下要继续使用的资料库绝对路径。所有平台都使用新默认值，不再检查旧路径或读取旧环境变量。升级后看到空图库，不等于原图被删除。

1. 打开「设置 → 资料库」，输入已有 Vault v1 的绝对路径，预览后确认。也可在服务启动前设置 `IRIS_VAULT`。启动参数或环境变量只锁定目录设置，不会把资料库内容变成只读。
2. 用 `IRIS_CONFIG` 指向已有 v1 配置的绝对路径。要让两端同步切库，使用同一份配置，不设置资料库覆盖。选库顺序是显式 `--vault` 或工具 `vaultDir` → `IRIS_VAULT` → 保存的 `vaultDir` → 默认目录。临时覆盖不会写入配置。
3. 切库前完成上传、核对未决回执并发送或清空草稿。预览支持硬链接的本地目录，缺失时确认创建。切换只重新加载图库，不搬移或复制图片。其他共用此配置的宿主收到 `VAULT_CHANGED` 后需刷新，即使期间已切回原库。

| 运行时环境变量（仅 `IRIS_*`） | 未另行指定时的默认值 |
| --- | --- |
| `IRIS_CONFIG` | `~/.iris/config.json` |
| `IRIS_VAULT` | `~/.iris-vault` |
| `IRIS_OVERVIEW_MAX_SIDE` | 2000 px (256–2000) |
| `IRIS_MAX_CROPS` | 120 |
| `IRIS_MAX_CROP_BYTES` | 268435456 (256 MiB) |
| `IRIS_MAX_THUMBS` | 500 |
| `IRIS_MAX_THUMB_BYTES` | 134217728 (128 MiB) |
| `IRIS_PREWARM` | 启用；设为 `0` 关闭 |

更改环境变量后重启服务。「设置 → 缓存」显示实际生效的上限。概览、分页、切片、拼图共用切片预算，字节数包含校验文件；缩略图预算独立。

### `config.json` v1

配置修订号由程序维护。缺失的可选偏好按默认值使用，不会在读取时自动补写。若遇并发修改冲突，重新打开设置后再保存。

| 字段 | 取值与默认值 |
| --- | --- |
| `schemaVersion` | `1` |
| `revision` | 已保存文件中为正整数，由 IRIS 维护，用于检测并发修改。 |
| `vaultDir`（可选） | 绝对路径，选择前可省略。 |
| `locale` | `"auto"`（默认，跟随宿主）、`"zh"`、`"en"`。 |
| `hoverDwellMs` | `0`（关闭）、`200`、`400`（默认）、`800` 毫秒。 |
| `gridSizeGlobal`（可选） | 全页网格：`"small"`、`"medium"`（默认）、`"large"`。 |
| `gridSizeAux`（可选） | 辅栏网格：`"small"`、`"medium"`（均衡，默认）、`"auto-4l"`（清晰优先）、`"large"`。 |
| `showSeconds`（可选） | `true`（默认）或 `false`，控制图库时间和自动占位名是否显示秒。 |
| `onboardingDismissed`（可选） | `false`（默认）允许空库自动弹出引导，`true` 关闭自动弹出。 |

### 共享与降级

**共用资料库决定哪些图片共享，共用配置决定哪些偏好同步。** 若要共库但各自保留偏好，请在两端服务环境中分别指定不同的 `IRIS_CONFIG`，然后选择同一资料库目录。即使配置不同，删除图片记录也会影响所有使用该库的宿主，不会删除库外源文件。

`blobs/` 按 SHA-256 保存不可变原件，`notes/` 是来源和笔记的权威记录，`index.json` 是可重建索引。共用一个库时，两个宿主可以复用同一原图，别名、已发历史、读取水印和裁切证据则按 `(client, conversationId)` 隔离。

可选的 `conversation-aliases.json` 和 `conversation-history.json` 仍用 v1。缺少 `client` 的行按 Antigravity（`agy`）读取。写入时，仅 Antigravity 省略该字段，其他宿主都带上它，历史清空标记也一样。旧版可读纯 Antigravity 文件，可能拒绝多宿主混合文件。跨宿主共用前先备份配置和资料库，不用旧版改写混合文件。若要降至 v0.6.1 或更早，先将 `gridSizeAux` 从 `"auto-4l"` 改回其他档位。

## 使用 IRIS Vault

1. **浏览文件夹**：全页从资料库根目录开始，对话默认位于所属宿主目录下。辅栏打开当前对话，点「↑」进入上一级自定义文件夹或宿主目录，点主页按钮回到当前对话。
2. **找图**：根目录搜索可命中自定义文件夹、宿主、对话和未关联目录。在宿主内搜索会查找仍在该宿主目录及其子文件夹中的图片与对话。同一图片可以在 Antigravity 已关联、在 Codex 未关联。项目仍是筛选项、可搜索元数据及总览分组，不是文件夹。空格分开的词须全部命中。
3. **查看详情**：从来源或观察打开对应宿主下的会话，不会切换当前聊天。滚轮或双击缩放、拖动平移、按住 Shift 拖动框选。点观察编号查看笔记，返回时恢复图库位置。「模型视角」预览读取方式与提示文本，不发送图片。
4. **从辅栏投递**：拖放、粘贴或选择单张不超过 100 MiB 的图片。点「＋」加入整图，或框选局部加入队列。可拖动排序，最多八项。宿主支持上下文更新时可向输入框附加引用；浏览其他目录不会改变投递目标。

### 整理对话

1. **新建**：在「文件夹」中清空搜索和筛选条件，进入资料库根目录或宿主目录。点「新建文件夹」（窄屏仅显示图标），或右键点空白处。名称最长 80 个字符，同一目录下不能重名，不区分大小写。自定义文件夹内不能再建文件夹。
2. **移动**：选中 1 至 64 个对话，不混选图片或文件夹。右键或在选择栏点「移动到…」。每个对话最多归入一个自定义文件夹。例如，把 Antigravity 对话移到「资料库 → 工作」后，它不再出现在该宿主目录下；移到「资料库 → Antigravity → 工作」后，仍计入该宿主的图片数和搜索结果。选中多个宿主的对话时，只能移入根目录文件夹或选择「移回原宿主目录」。
3. **拖放**：全页和辅栏都能将对话拖到可接收的文件夹上。把已归档对话拖到原宿主卡片或路径栏中的原宿主名称上，即可移回原宿主目录。Ctrl/Cmd+C、V、X 不用于复制、粘贴或剪切文件夹和对话。
4. **重命名或删除**：点卡片或路径栏中的铅笔、慢单击标题、按 F2 或用右键菜单重命名。选择「删除文件夹」后核对名称和上级目录，默认焦点为「取消」。确认后只删除文件夹，对话回到各自的宿主目录，图片、笔记、别名和已发历史均保留。

自定义文件夹排在前面。没有搜索和筛选条件时，空文件夹和已移空的宿主目录都会保留。每个文件夹按图片去重计数，同一张图在其中关联多个对话也只计一次。「总览」「全部图片」、宿主筛选、详情和模型工具仍以原始来源为准。

同一资料库共用一份 `conversation-folders.json`，最多保存 256 个文件夹、8,192 条对话归属记录，合计不超过 4 MiB。备份时请包含该文件。其他人同时更改文件夹时，点「刷新」核对后重新保存或重新选择对话。旧版服务可能只支持浏览，没有整理入口。

### 选择与打开卡片

辅栏和全页都用**单击选中**图片或文件夹，立即高亮，不读取详情，也不改变输入框。**双击、触屏连点两次或按 Enter**，打开图片详情或进入文件夹。「查看详情」「打开原图位置」「快捷删除」、GIF 播放按钮和对话重命名铅笔仍是单击执行。

| 操作 | 鼠标与键盘 |
| --- | --- |
| 多选 | 从图库空白处拖动框选。按住 Ctrl/Cmd 点选可增减卡片；按住 Shift 点选可按显示顺序连续选择；按住 Ctrl/Cmd+Shift 点选可追加一段。 |
| 移动与扩选 | 用方向键在卡片之间移动，Shift+方向键扩选。 |
| 搜索 | **/** 聚焦搜索；**Ctrl+F** 或 **Cmd+F** 还会选中已有搜索词。 |
| 文件夹导航 | Alt+← / Alt+→ 在目录历史中后退或前进，Alt+↑ 到上一级。macOS 也可用 `Cmd+[` / `Cmd+]` 和 `Cmd+↑`。 |
| 全选或取消 | Ctrl/Cmd+A 全选当前页的卡片。点空白处取消选择。右键点空白处还可「刷新当前视图」。 |
| 空格 | 全页切换当前卡片的选中状态。辅栏关联对话后，补入尚未排队的整图；如果都在队列中，就移出这些整图。 |
| 重命名与删除复核 | F2 重命名单张图片、单个对话或自定义文件夹；Delete 或 `Cmd+Backspace` 打开单个自定义文件夹或所选图片记录的删除确认界面。 |

清空对话别名可恢复自动命名，不改动 ID。宿主与未关联目录不可重命名。详情可编辑用户标题、摘要、标签和项目。模型更新不覆盖非空的用户摘要。

### 本对话已发

两个宿主共库写入时，IRIS 遇到历史记录锁忙会短暂重试。两端都升级后，双方写入才都具备这项保护。持续争用时，个别已发指针可能只在当前进程内可见。重启后少一条历史记录不代表原图或笔记已被删除。

最多按图片归组显示 64 条近期确认的读取。可重新加入整图或恢复单个原框，多选区可在详情中挑选。重启仅恢复已保存的引用，不恢复队列与投递证据。「清空本对话」只影响当前宿主的当前会话；全页「健康与日志 → 清空全部已发历史」会影响库内所有宿主。二者都不删除草稿、原图或笔记。

### 后台预热

宿主确认后可用空闲空间预生成概览、裁片或拼图。「冷回退 ↻」重试单项或整组，不重发草稿。预热、浏览与本地预览都不计为模型读取。

### 资料库管理与删除

「快捷删除」和「删除记录」打开同一份影响预览。检查所有关联会话及别名。已核验、有观察、自定义标题、跨会话或跨项目的记录可能要再次确认。删除影响**库内所有宿主**，不改动库外源文件。模型和 CLI 都没有删除命令。其他宿主添加关联可能导致 `DELETE_CONFLICT`，须重新预览。遇到 `SNAPSHOT_EXPIRED` 时刷新列表；已删除图片的详情返回 `IMAGE_NOT_FOUND`。

## 模型工具与命令行

工具参数声明 `additionalProperties: false`，未知字段会被拒绝；不用的可选参数直接省略。

| 工具 | 用途 |
| --- | --- |
| `iris_inspect` | 按路径归档或检查已有引用。复用已核实的笔记前，先[查看笔记覆盖范围](#查看笔记覆盖范围)。 |
| `iris_index` | 按元数据、时间或观察正文查图。 |
| `iris_sheet` | [多图浏览与比较](#多图浏览与比较)：等大网格预览、整图 1:1 拼排，或对照两版图片的像素差异。 |
| `iris_overview` | 生成单图概览（可附 1:1 焦点）、折叠导航或有序分页。 |
| `iris_crop` | 按未旋转的原件像素坐标精切一个或多个区域，按[切片回执](#如何读切片回执)中的请求编号找到原框。按路径入库时，可用 `client`、`project`、`conversationId` 标记来源。 |
| `iris_note` | 读取笔记或追加带证据等级和坐标的观察。 |

新生成的 AI 标题、摘要和观察默认跟随当前对话语言，也可明确要求“这张图用英文写笔记”。标识符和逐字引文保留原文。切换界面语言不会翻译已有笔记。

模型文本结果不超过 8000 个 UTF-8 字节。批量检查时逐项看 `ok` 和 `overviewError`。已提交但渲染失败时按 SHA 重试，不重复提交路径。`iris_index` 查询不加锁、不写日志。深度搜索即使一页为空，也要沿 `nextCursor` 继续至结束。

```powershell
# 1. 入库并记录来源（可用 --vault 或 IRIS_VAULT 临时覆盖）
$image = "./table.png"
$item = (node src/cli.mjs inspect $image --client cli --project my-proj --tag table | ConvertFrom-Json).items[0]
$ref = $item.sha256  # 也可使用库内唯一的 SHA 前缀（8–64 位十六进制）；12 位短 ID 不保证唯一

# 2. inspect 已返回 overviewPath 时直接读图。按需选择以下一种方式
node src/cli.mjs overview $ref --focus-box 0,0,320,180 --focus-box 320,180,320,180
node src/cli.mjs overview $ref --layout single --mode integer
node src/cli.mjs overview $ref --layout fold --overlap 120
node src/cli.mjs overview $ref --layout pages --overlap 120

# 3. 按原图像素坐标 1:1 无损切图（支持多框批量与 --grid 2x2）
node src/cli.mjs crop $ref --box 1920,2000,1392,985
node src/cli.mjs crop $ref --box 0,0,320,180 --box 320,180,320,180
node src/cli.mjs crop $ref --grid 2x2 --no-pack

# 4. 写入经过 1:1 核实的结构化伴生记录
node src/cli.mjs note $ref --client cli --level verified-1:1 --region 1920,2000,1392,985 --ai-title "季度核心指标对比表" --summary "九列十六行业务对比表，按模块列出基线值、目标值、达成率、异常备注和统计周期。" --text "逐字核实内容..."

# 5. 按来源端/项目/标签/状态检索全局 index.json
node src/cli.mjs index --client cli --project my-proj
node src/cli.mjs sheet --project my-proj --query "发票 四月" --grid 3x4
node src/cli.mjs sheet --refs "bfb9471e,74aa1d38" --grid pack  # 换成本库已有引用
node src/cli.mjs sheet --refs "bfb9471e,74aa1d38" --grid diff --threshold 0

# 6. 离线校验所有 blobs 的 SHA-256 与所有 notes/*.json 契约
node src/cli.mjs verify
```

`verify`、`index` 和 `note --read` 只读。支持的 JPEG 和非交错 8 位 PNG 在解码预算内（≤64 MP，≤100 MiB）可进行像素处理；部分其他格式只能归档。

### 剪贴板快捷键

复制一张位图（如截图）或 1–20 个本地图片文件，按需运行下列一条命令。在仓库中把 `agy-iris` 换成 `node src/cli.mjs`。

```sh
agy-iris clip --project report --tag chart
agy-iris clip --format markdown --copy --user-title "四月汇总"
agy-iris clip --overview --format ref
```

`clip` 仅限 CLI，无需常驻监听，不接受路径参数。优先读取文件，其次读取位图（上限 100 MiB）。UNC 路径、设备路径、远程 URI 和非法文件 URI 均计为失败，不会静默跳过。为加快响应，**默认不生成概览**（`--no-overview`）。加 `--overview` 时最多选 3 项，只为支持的图片渲染。还可指定 `--vault`、`--client` 和 `--conversation-id`。入库方式自动记录，`--via` 仅限 `inspect`。

`--format json` 默认输出完整报告，也可选 `ref`、`path`、`markdown`。`--copy` 仅全部成功时写回文本（JSON 模式复制路径）。Windows 和 macOS 在剪贴板变更后取消写回，Linux 使用 `wl-paste`/`wl-copy` 或 `xclip`。退出码 `1` 可表示部分成功或复制失败，先查回执，不要重新导入。展示本地卡片不代表模型重新读图。

默认 `layout:"auto"` 根据画布填充率和缩放倍率增益，选择单图或 2–6 段折叠导航图，不自动分页。所有裁切框和笔记坐标都以**未按 EXIF 旋转的原图左上角为 (0,0)**。折叠图的标尺与 `strips[].src` 是原图坐标，`dst` 只是拼图上的内容位置。可按 `readingBands` 选择原图区域。

### 概览与原尺寸焦点

例如查看大截图时，可用 `iris_overview({ref,focusBoxes:[{x:0,y:0,w:320,h:180}]})`。在 `layout:"auto"` 或 `"single"` 下传 1–8 个原图框（CLI 重复传 `--focus-box x,y,w,h`），每个框都须与原图相交。要避免自动折叠，指定 `"single"`。

* **`composite:"overview-focus"`**：读取 `outputPath`，按请求顺序用 `focusRegions[].readId` 对照编号，按 `dst` 在画布上定位，按 `region` 写笔记。只有实际核对过的 1:1 选区能记为 `verified-1:1`，缩放概览不能。对话已关联且 MCP 确认交付时，队列与已发历史分别计入整图和每个不同的已交付选区。
* **`focusFallback:true`**：直返原件、原尺寸概览、自动折叠或空间不足时，所有选区都不拼入，只计整图已读。若支持像素处理，可将 `unpackedFocusBoxes.map(b => b.region)` 作为 `boxes` 传给 `iris_crop` 另读。

### 多图浏览与比较

记得截图长什么样，但不知道文件名时，用 `iris_sheet` 浏览已入库的图片。与 `iris_crop` 切分同一张原图不同，`iris_sheet` 把**多张原图**排在一起。

```js
iris_sheet({project:"report", query:"发票 四月"})        // 按索引条件找图
iris_sheet({cursor:nextCursor, grid:"2x2"})              // 续页，放大网格，最多 4 张
iris_sheet({refs:["bfb9471e","74aa1d38"], grid:"pack"}) // 按原尺寸比较两张已入库图片
iris_sheet({refs:["bfb9471e","74aa1d38"], grid:"diff", threshold:0}) // 精确比较
```

使用已入库的 SHA 引用而非路径。浏览默认 12 项。等大网格只作导航，`grid:"pack"` 保留原尺寸。只有带显式引用且确认交付的整图拼排才会消费队列并写入已发历史。`diff` 按前后顺序比较 RGBA，每通道默认容差 8。先检查 `sizeMismatch` 和 `orientationMismatch`；只有 `packedDiffRegions` 中每张原图对应的 1:1 配对裁片可作证据。

### 如何读切片回执

`iris_crop` 的 `boxes` 和 `grid` 二选一。默认 `pack: true`（CLI 可显式传 `--pack`），裁边和自动分片后只要有至少两片就尝试二维拼图。每张拼图不超过 2000 × 2000 px，原图像素按 1:1 复制，不旋转。无法与其他切片合放的区域保留为独立 PNG。要逐片输出，传 `pack: false`（CLI 用 `--no-pack`），不影响自动分片。

回执顶层的 `idMode: "request-v1"` 表示 `readId` 按本次请求的框或网格单元从 1 开始编号。网格按行编号。如果第 2 个框自动拆片，各片也按行编号为 `#2.1`、`#2.2` 等，下一个框仍是 `#3`。独立 PNG 的回执也有 `readId`，包括 `pack: false` 时。

以上面的双框命令为例，`count: 1` 表示一张输出图，`regionCount: 2` 表示两个原图区域。读 `crops[0].outputPath`；若 MCP 返回紧凑回执，就拼接 `cropsDir` 和每项的 `file`，`relativeToVault: true` 时从资料库根目录解析。拼图项带 `packed: true`、`pixelExact: true` 以及如下映射：

```json
{
  "packedRegions": [
    {"slot":"#1","readId":"#1","region":{"x":0,"y":0,"w":320,"h":180},"dst":{"x":16,"y":36,"w":320,"h":180}},
    {"slot":"#2","readId":"#2","region":{"x":320,"y":180,"w":320,"h":180},"dst":{"x":360,"y":36,"w":320,"h":180}}
  ]
}
```

按图上印出的编号查 **`readId`**，不要查 `slot`。后者只表示拼图上的物理位置，每页都从 `#1` 重新编号。空间足够时，编号按 2 倍大小显示。极窄切片印不下编号时，用 `dst` 定位拼图内的像素区（不含编号栏）。紧凑回执可能省略 `label`、`dst`，但优先保留这类窄片的 `dst`。仍无法辨认时，单独请求该区域。

**写笔记用未旋转原图的 `region`**，不用 `dst`。独立 PNG 的切片项直接提供 `region`。

### 查看笔记覆盖范围

`noteStatus: "verified-1:1"` 只说明至少有一条该等级的观察，并不表示核实了整张图。单图 `iris_inspect` 结果和 `iris_note` 读写回执中的 `verifiedScope` 按整份笔记的**全部** 1:1 观察计算，重叠区域只算一次：

| `verifiedScope` | 含义 |
| --- | --- |
| `none` | 没有 `verified-1:1` 观察。 |
| `partial` | 仍有像素未覆盖。若返回 `verifiedAreaRatio`，比例向下截到小数点后四位，极小区域可能显示 0。 |
| `full` | 笔记明确记录了整图（`verifiedScopeSource: "explicit"`），或各区域的并集覆盖整图（`"union"`）。 |
| `unknown` | 无法可靠确定范围，不能当作整图已核实。 |

批量检查中，已核实条目省略范围。可用 `iris_inspect({paths:[ref]})` 单查目标 SHA，或用 `iris_note({ref,action:"read"})` 读笔记。范围不是新的 `noteStatus`：即使只有 `partial` 或范围为 `unknown`，自动概览仍跳过 `verified-1:1` 的图片。要看笔记未涉及的部分，主动调用 `iris_overview({ref})` 或 `iris_inspect({paths:[ref],overview:true})`，再按需切片。

范围只反映笔记记录的区域，**不证明像素已交付**。即使是 `full`，也可能同时返回 `cropEvidence: "unverified"`。

拼图按实际交付的每个原图区域分别计算覆盖，不把区域之间的空白算作证据。无法一次无损直读的图片，新增 `verified-1:1` 观察带 `cropEvidence`。`covered` 表示当前连接、同一宿主和会话近 15 分钟内已交付的 1:1 切片、`focusRegions`、原生分页核心区、按 1:1 拼排的整图或成对差异裁片完整覆盖了目标；`unverified` 表示无法确认覆盖。该提示不证明内容正确，也不阻止保存。

## 本地构建与测试

开发时在完整克隆中运行 `npm ci`。用 `npm run build:codecs` 和 `npm run build:app` 重新生成产物。如只需逐字节核对仓库中的产物，运行以下命令，**不会改写文件**：

```sh
node scripts/build-codecs.mjs --check
node scripts/build-app.mjs --check
```

`src/vendor-codecs.mjs` 包含 `jpeg-js@0.4.4`、`pngjs@7.0.0` 和两份许可证，上限 256 KiB。浏览器界面单独打包，发布上限 320 KiB，SDK、Zod 和其他第三方代码均为零字节。

分别运行 `npm test`、`npm run test:integration`、`npm run test:upgrade`，或运行 `npm run test:all`。每组测试独立隔离主目录、资料库和配置。Git 运行时测试在所有祖先目录均无 `node_modules` 的环境中验证 PNG/JPEG 工具和图像工作线程。四组升级测试并行覆盖 38 个清单版本、27 个资料库写入版本及两个清单前案例，共 121 例。最近三个基线为 v0.7.0、v0.7.1 和 v0.7.2。

### 离线浏览器验收

将 `IRIS_PLAYWRIGHT` 设为本地 Playwright 包目录，`IRIS_CHROMIUM` 设为 Edge 可执行文件。先构建再运行。测试使用隔离的模拟宿主，不依赖已安装的插件。

```sh
node test/browser/delete-governance.mjs
node test/browser/edge-gallery.mjs
node test/browser/edge-pointer.mjs
node test/browser/edge-ux-check.mjs
```

## 校验与恢复

* **出现版本提示或看不到设置**：重启宿主加载匹配的 MCP 服务。旧服务仍可提供图库、查看器和上传；不支持设置时隐藏入口。
* **配置冲突或损坏**：并发修改后重新打开设置；损坏或更高版本配置须先备份再修复。目录不可用时重新连接存储设备，或在设置中选择正确资料库。
* **意外硬链接**：遇 `HARDLINK_REPAIR_REQUIRED`，停止所有访问进程、备份资料库并核对涉及的路径。普通校验和索引重建不自动修复硬链接。确认文件可信后，显式执行 `node src/cli.mjs rebuild-index --repair-links`，再对同一库运行 `node src/cli.mjs verify`。修复链接不能还原损坏内容，内容校验失败须从可信备份恢复。

`notes/` 是权威记录，`index.json` 是检索投影。先停止其他写入并备份资料库；以下命令对同一个库运行：

```powershell
node src/cli.mjs verify
# 索引缺失或漂移、旧笔记需迁移或存在 DELETE_PENDING 时，先备份并核对现场：
node src/cli.mjs rebuild-index
node src/cli.mjs verify
```

* CLI `verify` 只读，不创建目录或写日志。即使退出码为 1，也要检查标准输出的 JSON：资料库不存在（`VAULT_NOT_FOUND`）或受管条目不安全（`UNSAFE_VAULT_ENTRY`）时，报告包含 `ok:false` 和 `errors`。配置或根路径安全检查失败则从标准错误读取诊断。`temporaryFiles` 列出 `blobs/`、`notes/`、`.pending/` 内仍存在的隐藏 `.tmp` 路径和字节数，只警示、不删除。恢复在平台支持时重新同步相关原件分片、笔记分片与索引目录；同步失败保留提交意图。
* **自定义文件夹**：校验警告 `FOLDERS_INVALID` 表示文件内容无效，图库退回按宿主浏览，不覆盖原文件。停止写入并备份文件后，再从可信副本恢复。重建图片索引不能恢复对话归属。`FOLDERS_UNREADABLE` 或 `UNSAFE_VAULT_ENTRY` 会导致校验失败。若写入回执同时含 `folderCommitted:true` 和 `dirSyncFailed:true`，表示已替换文件但目录同步失败，应核对结果与磁盘状态，不要重做。
* **已发历史**：缺少 `conversation-history.json` 属正常情况。`warnings` 中的 `HISTORY_INVALID` 表示文件内容无效，校验和普通读取都不会覆盖它。先备份文件；只有「清空全部已发历史」能重置内容损坏的普通文件，这会丢弃本库所有对话的已发历史。`HISTORY_UNREADABLE` 或 `UNSAFE_VAULT_ENTRY` 则会导致校验失败，应先离线排查访问权限或文件安全问题。
* **清理历史失败**：遇到 `CONVERSATION_REQUIRED` 时，先重新关联目标对话。若 `HISTORY_WRITE_FAILED` 同时带有 `committed:true` 和 `dirSyncFailed:true`，表示已替换文件但目录同步失败，保留回执并核对结果，不要重复清理。
* 看到「回执待核对」时，点上传项上的**「核对入库状态」**。它用原上传编号再次核对提交，不重传文件、不重复计次。遇到 `VAULT_BUSY` 等待其他写入结束后再点；若期间切换对话或清空队列，核对成功也不会自动添加到输入框。 `UPLOAD_RECEIPT_STALE` 表示旧回执已无法证明本次入库的记录仍存在，不会重新挂载同图的新记录。
* 日志「加载更多」沿用首次读取的快照，新增和轮转不改变已加载的顺序；提示过期时点击刷新获取新快照。
* `lockReleased:false` 或 `lockRecovery:"offline-lock-recovery"` 优先按离线流程处理锁，**保留回执，不重提原请求**。同时有 `recovery:"rebuild-index"` 时，处理锁后再重建。即使此次请求因参数错误失败，同一批的后续同库操作也会立即报告离线恢复要求。
* `blobPublished:true, noteCommitted:false, pendingRecovery:true` 表示原件已发布，需用有效建档草案补齐。`noteCommitted:true` 而索引失败或清理未完成时，只从权威记录恢复。切勿手动删除 `.pending/` 或重复追加；`retryable:false` 不是普通可重试错误。
* 删除中断后，`DELETE_PENDING` 会阻止普通读取。按上述流程离线重建：原件和笔记完整则保留，已删原件则核对后清理残留。即使 `pendingRecovery:true`，只要 `deleteCommitted:true` 就**不要再次删除**。遇 `DELETE_RECOVERY_REQUIRED`，保留现场并对照备份排查，不能丢弃意图或索引。
* 重建分块校验每份原件的 SHA、头部、路径及配对关系。核对通过才会补齐旧 note 缺失的方向、位深、统计并替换索引。没有可信提交意图的孤儿原件、缺失笔记、摘要不符或头部冲突会中止重建。先从备份找回配对文件，不要通过删除原件或创建空笔记消除错误。没有删除意图且旧索引本身无法解析时，先离线留存并核对旧索引副本，再按缺失索引恢复。
* 遇到锁等待超时，先等待长任务结束。程序不会抢占活锁。只有确认所有访问该库的 CLI 和 MCP 进程已停止，才能离线移走崩溃残留的 `.vault.lock` 目录，再执行校验。

### 部署中断

由 `scripts/install.mjs` 管理的本地安装（含自 v0.1.3–v0.7.2 的升级）沿用 `.agy-iris-manifest.json`，有本地修改或未受管文件时停止替换。v0.1.2 的迁移备份位于 `.agy-iris-backups`，请保留。

* **常规替换**：首次安装到不存在的目标只需一次重命名，然后在平台支持时同步父目录。已有目录（包括空目录）则先把旧目录移到暂存区的 `previous`，再把 `next` 移到目标。这是两次重命名，并非一次目录交换。发布前出错时，只有旧目录核验通过且目标为空缺才尝试回滚。发布后不再回滚。
* **Windows 占用回退**：仅当第一次移开旧目录报 `EBUSY` / `EPERM`、原目录仍完整且未移动、`previous` 不存在，并已安全移除本次准备阶段的事务文件时，才可先完整备份，再原位同步。删除经授权的旧文件后，从深到浅移除过期空目录，最后提交清单。无清单的 v0.1.2 只允许清理经备份核验的两个编解码器目录树和可识别的 npm 锁文件。回滚先重建旧目录，再恢复文件。清理目录时中断可判为 `partial`；过早缺目录或提交后重新出现 `node_modules` 则为 `conflict`。回滚失败时保留备份并报告路径。原位同步不具备原子可见性，更新期间不要读取插件文件。

**部署中断时**，先区分发布与清理。若 CLI 非零退出但标准输出 JSON 为 `published:true`，说明已发布；按 `cleanupCompleted`、`lockReleased` 和返回路径离线处理，不要再次发布。`backupPath` 指向保留的备份，`stagingPath` 本身不保证含完整备份。

双重命名和原位写入前都会在目标父目录保存 `.agy-iris-deploy-<物理目标哈希>.tx.json`。硬中断后先确认所有安装进程已停止，保留现场并离线移走残留的部署锁，再以同一目标运行安装器。检测到事务时，即使目标目录消失，也只诊断，不当作首次安装。双重命名会核对目录身份和内容摘要，不能只看最后记录的步骤。从标准错误 JSON 查看诊断 `phase` 和已核验的 `backupPath`（如有）：

| `phase` | 处理方法 |
| --- | --- |
| `unchanged` | 目标未变。核对后离线移走残留事务和暂存目录，再重试。 |
| `partial` | 旧目录已移走但新目录未发布，或原位同步未完成。先离线用核验通过的备份还原，核对后再处理残留事务。 |
| `committed` | 清单和文件已提交。仅完成清理，不重复发布。 |
| `conflict` / `invalid` | 检出额外变更或证据不足。保留现场，人工核对，不自动覆盖。 |

存储、协议和发布契约见[规格说明](../SPEC.md)。
