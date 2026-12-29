# IRIScope v0.7.3 规格说明

[IRIScope](https://github.com/MiraCeo/IRIScope) 将原件归档、视觉读取和宿主交互分开。IRIS 是 Immutable Raw Image Store 的简称。资料库与菜单名为 **IRIS Vault**；安装、配置、命令示例见[使用手册](docs/guide.zh-CN.md)。

## 1. 架构与兼容边界

| 层 | 职责 |
| --- | --- |
| 协议与 CLI | `src/mcp-entry.mjs`、`mcp-server.mjs`、`app-router.mjs`、`cli.mjs` 校验请求，绑定物理库，组织交付与回执。 |
| Host Adapter | `src/host-adapter.mjs` 协商版本、识别宿主、提取会话与界面上下文。IRIScope for Antigravity 使用现有插件入口；Codex 本地插件用 `codex/entry.mjs` 连接同一套服务。 |
| Model Profiles | `src/model-profiles.mjs` 提供独立于宿主的像素预算和布局默认值。 |
| IRIS Core | 原件、笔记、派生图、目录、历史及治理只依赖中立原语，不导入 Host Adapter。`src/vault-schema.mjs` 提供 `normalizeClient`、`validClientId`、`sessionKey`。 |
| IRIScope UI | `app/` 构建为 `assets/app.html`，通过 MCP Apps 协议 `2026-01-26` 与宿主交互，不直接读写资料库。 |

`package.json` 的 `name`、`plugin.json` 的 `name`、命令名与 `SERVER_INFO.name` 均为 `agy-iris`。`bin["agy-iris"]` 指向 `./src/cli.mjs`，插件 `displayName` 为 `IRIScope`。发布版本为 `0.7.3`。`src/shared.mjs` 从相邻包的 `package.json` 读取 `PACKAGE_VERSION`，只接受无前导零的三段十进制版本号。服务器、CLI、App 路由及页面构建均以该包版本为准。相对 v0.7.2，6 个模型工具和 15 个 App 工具的输入定义逐字节不变，资料库和配置仍为 v1。

运行时只需 Node.js 20+。开发依赖中的 `jpeg-js@0.4.4`（BSD-3-Clause）和 `pngjs@^7.0.0`（MIT，锁定 7.0.0）无运行时传递依赖。由 `esbuild@0.28.2` 将两者及许可证打包为 `src/vendor-codecs.mjs`，导出 `jpeg`、`PNG` 和冻结的 `CODEC_VERSIONS`。编译器通过虚拟模块桥接 CommonJS 内置引用；输出仅允许静态导入 `node:assert`、`node:buffer`、`node:stream`、`node:util` 和 `node:zlib`。编解码器不进入浏览器页面。

### 1.1 宿主协商

标准 stdio JSON-RPC，先 `initialize`，再 `notifications/initialized`。支持 `2026-07-28`、`2025-11-25`、`2025-03-26`、`2024-11-05`，未知版本回退 `2025-03-26`。前两个版本拒绝批数组（`-32600`）、允许前台请求加入匹配的预热任务；仅当 `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes` 包含 `text/html;profile=mcp-app` 时再开放 App 工具与 `ui://iris/app.html`。后两个版本保留批处理，只提供六个模型工具。

宿主按以下顺序确定，连接期间固定：

1. `com.google.antigravity/ui` 扩展为普通对象：`agy`，启用 Antigravity 专用入口。
2. 否则 `openai/ui` 或 `com.openai.codex/ui` 为普通对象，或 `clientInfo.name` 含独立单词 Codex（不区分大小写）：`codex`。
3. 其他客户端兼容映射为 `agy`，不推断专用入口。

| 宿主 | 会话字段（`params._meta`） | 界面字段 | 能力 |
| --- | --- | --- | --- |
| Antigravity | `antigravity.google/conversation_id`、`iris/conversation_id` | `antigravity.google/surface`、`iris/surface` | 文件查看、预热；声明专用扩展时提供辅栏与全页入口提示。 |
| Codex | `openai/conversation_id`、`codex/thread_id`、`iris/conversation_id` | `openai/surface`、`codex/surface`、`iris/surface` | 预热；协商 UI 时提供两种入口提示，不发起 Antigravity 文件查看调用。 |

仅扫描本行字段。已提供的会话字段任一无效，或有效 ID 不一致，均返回 `conversationId:null`，分别标记 `malformed`、`conflicting`；不能退回工具参数。界面按字段顺序取首个有效值，`thread` 和 `aux_pane` 表示辅栏，`global` 表示全页，其他值忽略。`displayMode`、`fullscreen` 不决定界面。

**操作身份和来源分开。** 会话操作使用协商的 `hostAdapter.id`。`inspect`、`overview`、`crop` 以及 `note` 的追加与元数据写入可指定来源 `client`，省略时记录宿主；不改变上传、已发历史、消费水印或证据的宿主。非 `sheet` 模型请求仅在宿主完全未提供会话字段时，才能用有效的 `conversationId` 参数补充会话；`sheet` 中该字段只用于筛选。来源客户端不符、会话声明不符或元数据异常时不得认证裁切证据。

### 1.2 Codex 插件入口

预发现例外：Codex 专用入口收到 `codex-mcp-client` 的 2025-11-25 或 2026-07-28 握手且没有 UI 扩展时，在六个模型工具之外列出仅 App 可见的 `iris_app_open` 与 HTML 资源。该连接不能调用其余 App 工具。实际 UI 握手协商成功后再列出全部 15 个 App 工具。显式不支持的 MIME 不触发兼容路径。

在通用服务前增加同进程适配。Codex 专属入口支持 `server/discover`（2026-07-28）与传统单条 `initialize`；拒绝批量输入。注册名 `iriscope@iriscope-local`，MCP 配置键 `iriscope`。App 能力协商后，`iris_app_open` 保留 App-only 可见性，在 `openai/ui.entrypoints` 中声明 thread/global，复用同一个 HTML；界面优先使用显式 surface，全页深链 URL 为补充线索，最后看 updateModelContext 能力。

每次工具调用将 `_meta.threadId` 与上表已有字段联合校验；矛盾的声明不交给 Core。sessionId 不用作线程键。仅新插件明确声明 `capabilities.codexAttachments` 时，Codex 端逐项发送可独立移除的文本引用，标题和可选的最长边 96 px PNG 缩略图置于 `_meta`。不在缩略图中暴露微小选区以外的定位画面。收到 `openai/modelContext` 变更仅移除对应已确认项，不重发、不写消费证据。

确认映射按辅栏实例内的会话草稿保存。每次挂载至多保留 32 个会话草稿，每个草稿记住最近 64 个有效的上下文版本号用于去重，不按版本号排序。宿主通知先捕获原卡片实例，再经 `iris_app_open` 核对会话及切换代数。仅明确的 `null`、空内容数组或已知文本的无重复子集能撤销；缺字段、未知块、旧版本回声和失效实例不作清空。首批在途卡片的撤销要等成功 ACK，失败草稿保留。Codex 辅栏的普通请求至多占四个调用槽中的三个，给身份核验留一个。未收到通知时仍按 §4.4 核对消费，不以失焦、经过时间或 ACK 推断消息发送。

`iris_overview`、`iris_crop`、`iris_sheet` 成功时保留第一项文本回执，在原有路由可读且整组 ≤8 张、原始文件合计 ≤6 MiB 时，追加 PNG/JPEG 图片块并请求 `codex/imageDetail: original`。不承诺宿主不再缩放。无法完整发送时保留文件路由，并标记 `_meta["iris/inline"]` 为 `file-only`。原有交付水印反映工具结果写出，不代表模型理解或用户验收。详情见 [0.7.2 设计](docs/codex-0.7.2.md)。

## 2. 配置与 Vault v1

### 2.1 路径和并发选择

只识别下列八个 `IRIS_*` 运行时变量，所有平台一致，无旧名称回退、旧库探测或自动接管。按显式 `--vault` / `vaultDir` → `IRIS_VAULT` → 配置中的 `vaultDir` → 默认目录选库。临时覆盖不写回；环境覆盖锁定目录设置，其他偏好仍可保存。

| 变量 | 默认值 |
| --- | --- |
| `IRIS_CONFIG` | `~/.iris/config.json` |
| `IRIS_VAULT` | `~/.iris-vault` |
| `IRIS_OVERVIEW_MAX_SIDE` | 2000 px (256–2000) |
| `IRIS_MAX_CROPS` | 120 |
| `IRIS_MAX_CROP_BYTES` | 268435456 (256 MiB) |
| `IRIS_MAX_THUMBS` | 500 |
| `IRIS_MAX_THUMB_BYTES` | 134217728 (128 MiB) |
| `IRIS_PREWARM` | 启用；`0` 关闭 |

`config.json` v1 为不超过 64 KiB 的 UTF-8 平面对象。已保存的 `revision` 必须为正整数；缺失文件视为修订 0，不因读取创建。`vaultDir` 如有须为绝对路径，其他合法偏好及取值见[配置表](docs/guide.zh-CN.md#configjson-v1)。拒绝重复键、未知字段、不安全路径与目录重叠。`CONFIG_INVALID` 指向 `IRIS_CONFIG`，不可用的库另行报告，不静默换库。

配置更新持 `.config.lock`，以 `expectedRevision` 比较后写入。切库使用持久化单调 `vaultEpoch`；跨进程即使先切出再切回，旧绑定仍报 `VAULT_CHANGED`。需要两把锁时始终先配置锁再 `.vault.lock`。活动上传阻止切库（`VAULT_BUSY`）。切库不移动文件。

### 2.2 文件与权威数据

```text
<VAULT_DIR>/
  index.json                      # 全局轻量总索引（schemaVersion: 1，原子落盘）
  conversation-aliases.json       # 可选，本库对话别名与编辑版本
  conversation-folders.json       # 可选，App 自定义文件夹、对话归属与编辑版本
  conversation-history.json       # 可选，按宿主与会话保存的已发图片、选区指针与清空代数
  .iris-generations.json          # 可选，删除与派生缓存代数
  blobs/<aa>/<sha256>.<ext>       # 不可变无损原件（纯 sha256 命名，只读永不修改）
  notes/<aa>/<sha256>.json        # 单图结构化伴生档（schemaVersion: 1，来源/标题/分级读图记录）
  crops/<name>.png                # 派生预览图、1:1 切片与多图拼图（可重建，LRU 淘汰）
  crops/<name>.png.sha256         # 缓存内容与名称的绑定摘要
  thumbs/<sha256>_th_t1_m320.png  # App 独立缩略图，另有 .sha256 伴生文件
  .uploads/<uploadId>/            # session.json 与 payload.part；完成后仅留回执
  logs/iris.jsonl                 # 当前日志；上一代为 iris.1.jsonl
  .pending/<sha256>.json          # 单图提交意图，非操作日志
  .vault.lock/<pid>-<token>/      # 持锁期间存在的独占目录及本次持有者标记
```

`blobs/` 按 SHA-256 去重，`notes/` 保留所有来源与观察。`index.json` 是可重建投影，不能用它反向覆盖笔记。`.iris-generations.json` 分别保存 `deleteGen`、`cropGen`、`thumbGen`，缺失视为零。外部写入打断连续本地提交链时，进程按索引文件版本重新载入完整目录。

#### `index.json` 结构（全局轻量总目录，v1）
仅保留全局检索、筛选与快速统计必需的轻量字段（不塞长篇逐字观察正文）：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-23T12:00:00.000Z",
  "items": {
    "<sha256>": {
      "sha256": "<64-hex>",
      "ext": "png",
      "format": "png",
      "mimeType": "image/png",
      "width": 3312,
      "height": 2985,
      "bytes": 1503555,
      "bitDepth": 8,
      "interlace": 0,
      "exifOrientation": 1,
      "blobRelPath": "blobs/bf/bfb9471e....png",
      "noteRelPath": "notes/bf/bfb9471e....json",
      "noteStatus": "none",
      "userTitle": "",
      "aiTitle": "",
      "summary": "",
      "tags": [],
      "projects": ["demo-metrics"],
      "clients": ["agy"],
      "originalNames": ["quarterly-comparison.png"],
      "fileMtime": "2026-12-21T02:40:00.000Z",
      "firstSeenAt": "2026-12-23T12:00:00.000Z",
      "lastSeenAt": "2026-12-23T12:00:00.000Z",
      "seenCount": 1
    }
  }
}
```

#### `notes/<aa>/<sha256>.json` 结构（单图伴生结构化档，v1）
`noteRev` 是权威 note **原始字节**的 SHA-256，空格和换行也计入；按需计算，不写回。`patchMetadata` 的非空 patch 只允许 `userTitle`（160 码点）、`summary`（240）、`tags`（至多 64 项，每项 48）、`projects`（至多 32 项，每项 80）。去首尾空白，拒绝控制字符、路径式输入或超限值。未传保留，传空字符串或空数组清除；数组整体替换，标签忽略大小写、项目区分大小写，去重保留首项。不得改写来源、观察、AI 标题、原文件名或计数。

人工保存非空摘要时在 note 记录 `summaryOwner:"user"`，清空摘要即移除此字段。其他写入即使携带摘要也不覆盖受保护内容，回执标记 `summaryApplied:false`，不妨碍合法观察追加。`summaryOwner`、`uploadCommits`、逐条 `cropEvidence` 不进入索引。

存放单张图的完整来源溯源与分级读图记录，供模型读取、校验器审计及 IRIS Vault 面板直接按坐标叠加画框：

```json
{
  "schemaVersion": 1,
  "sha256": "<64-hex>",
  "blobRelPath": "blobs/bf/bfb9471e....png",
  "image": {
    "format": "png",
    "mimeType": "image/png",
    "width": 3312,
    "height": 2985,
    "bytes": 1503555,
    "bitDepth": 8,
    "interlace": 0,
    "exifOrientation": 1,
    "fileMtime": "2026-12-21T02:40:00.000Z"
  },
  "firstSeenAt": "2026-12-23T12:00:00.000Z",
  "lastSeenAt": "2026-12-23T12:05:00.000Z",
  "seenCount": 1,
  "userTitle": "",
  "aiTitle": "季度核心指标与版本对比总表",
  "summary": "9列16行季度业务指标对比表。",
  "summaryOwner": "user",
  "tags": ["table"],
  "projects": ["demo-metrics"],
  "clients": ["agy"],
  "originalNames": ["quarterly-comparison.png"],
  "sources": [
    {
      "client": "agy",
      "via": "local-path",
      "conversationId": "00000000-0000-4000-8000-000000000001",
      "path": "/path/to/demo-metrics/quarterly-comparison.png",
      "recordedAt": "2026-12-23T12:00:00.000Z"
    }
  ],
  "observations": [
    {
      "id": "obs_1",
      "recordedAt": "2026-12-23T12:05:00.000Z",
      "level": "verified-1:1",
      "cropEvidence": "covered",
      "region": { "x": 1920, "y": 2000, "w": 1392, "h": 985 },
      "client": "agy",
      "model": "example-model",
      "conversationId": "00000000-0000-4000-8000-000000000001",
      "text": "逐字核实的客观内容..."
    }
  ]
}
```

### 2.3 宿主与会话伴生文件

同一库内用 `sessionKey(client, conversationId) = JSON.stringify([normalizeClient(client), conversationId])` 建键。`client` 缺失即 `agy`；显式存储时须已规范化、非空，不超过 64 个 UTF-8 字节，不含 ASCII 控制符、DEL、孤立代理项或替换字符。ID 不按宿主名规则折叠。以下 `client?` 表示可省略，不是实际键名：

```text
conversation-aliases.json
{schemaVersion:1,revision,entries:[{client?,conversationId,label}]}

conversation-history.json
{schemaVersion:1,revision,clearAllEpoch,
 clearedConversations:[{client?,conversationId,clearEpoch}],
 conversations:[{client?,conversationId,updatedAt,entries:[{sha256,region,consumedAt}]}]}
```

- 两份文件均可缺失，读取不创建。每份至多 4 MiB。按封闭字段集验证普通对象，并核对原始 JSON 的字段总数，拒绝重复属性。每个会话数组内部按复合键去重；同一 ID 的无 `client` 行和显式 `agy` 行冲突，不同宿主同 ID 合法。错误为 `ALIASES_INVALID` 或 `HISTORY_INVALID`。
- 别名最多 8192 项，标签去掉首尾空白后非空，最多 80 个码点、320 字节。空标签请求恢复自动命名。历史使用完整小写 SHA 和 `region`（整图为 `null`，否则为 `{x,y,w,h}`），同图同区域仅保留最新指针，不存消息、标题、路径或图像内容。
- 历史最多 256 个会话，每会话最多 64 项。按时间降序，时间相同的会话依次按客户端与会话 ID 升序，条目按图像及区域键升序。清空标记最多 512 项。淘汰任何清空标记时把它的代数合入 `clearAllEpoch`，防止延迟写入恢复已清内容。
- 锁内读改写，发布前复核文件身份。别名、历史和清空标记统一在 `client === "agy"` 时省略 `client`，其他宿主必须写入。纯 Antigravity 文件可双向兼容相应旧版；严格旧版可能拒绝多宿主文件。别名文件的 `dev:ino:size:mtimeNs:ctimeNs` 变化会触发其他进程重读并使旧浏览快照失效。

#### 自定义文件夹

库根的 `conversation-folders.json` 独立于别名、历史和索引。缺失时为空，修订号 0；读取不创建。它不改变 Vault v1 或配置 v1。

```text
{schemaVersion:1,revision,
 folders:[{id,name,parentClient,createdAt}],
 assignments:[{client,conversationId,folderId}]}
```

- 各层仅接受上述字段。原始 JSON 字段数须为 `4 + 4 × folders.length + 3 × assignments.length`，拒绝重复键。上限为 4 MiB、256 个文件夹、8192 条归属记录。`revision` 是非负安全整数。
- 文件夹 ID 唯一，由 `fld_` 和 12 个随机字节的 16 位 base64url 编码组成；`createdAt` 为规范 UTC ISO 时间。`parentClient` 为 `null`（根目录）或规范宿主 ID，不能指向另一个文件夹。名称去首尾空白后非空、至多 80 个 Unicode 码点和 320 个 UTF-8 字节；拒绝控制字符、双向控制符、换行分隔符、孤立代理项、路径前缀和纯通配符。同一上级目录按 `fold(name)` 判重，可只改大小写。
- 每个 `sessionKey` 最多一条归属记录。此处 `client` **必填**，包括 `agy`；`conversationId` 为非空白字符串。`folderId` 必须存在，且宿主内文件夹只能引用同一宿主的对话。
- 仅读取单链接普通文件；校验物理路径、打开前后设备号和 inode，按大小限量读取并复核指纹。内容无效时 `verify` 给出 `FOLDERS_INVALID` 警告，目录回退至宿主视图，禁止覆盖；不可读或不安全时校验失败（`FOLDERS_UNREADABLE` 或 `UNSAFE_VAULT_ENTRY`）。
- 写入时持库锁，比较修订号，拒绝安全整数溢出，校验完整候选及序列化字节数后复核原文件身份，再持久化原子替换。超限报 `FOLDERS_LIMIT`，不写入。若 `FOLDERS_WRITE_FAILED` 附 `folderCommitted:true,folderRevision,dirSyncFailed:true,retryable:false`，文件已替换而目录同步失败，不重放操作。

### 2.4 提交与恢复

拒绝受管路径中的链接及特殊文件。在物理库根原子创建 `.vault.lock/`，用 PID 与唯一标记核验持有者，不抢锁。先验证同卷暂存原件及图像头，再以不覆盖的硬链接发布，遇同名文件重验 SHA。非空库缺少索引时禁止按空库继续写入。

#### 建档、更新意图与故障恢复

锁内先检查遗留意图，仅自动恢复 create/reindex，确认是否新 SHA，构造并校验最终 note，核验暂存原件后原子写入意图。随后依次发布原件、提交 note、提交索引、清意图、释放锁。已有档案不重复发布原件。`.pending/<sha256>.json` 公共字段为 `schemaVersion:1, kind, sha256, operationId`；`create` 再带最终 `note` 与 `noteDigest = SHA256(UTF8(JSON.stringify(note)))`，`reindex` 不带正文。无 `phase`，不保存待重放操作。

| create 的原件 B / 权威笔记 N / 索引项 I | 恢复行为 |
| --- | --- |
| 000 | 取消未发布的意图 |
| 100 | 验原件与草案，以不可覆盖方式补笔记，再补索引 |
| 110 | 验已有笔记和原件，按已有笔记补索引 |
| 111 | 验证投影一致后进入目录同步步骤，不因文件可见就直接清意图 |
| 其余 | 停止，保留现场 |

文件名 SHA、意图 SHA、草案 SHA 和已发布原件的 SHA 必须一致，草案摘要、schema 及图像头必须有效。`reindex` 仅凭校验通过的 B+N 重投影。不覆盖已有笔记、不重放观察、标题、ID 或 `seenCount`，不自动收养无有效意图的孤立原件。无删除意图且整个索引缺失时须先补齐配对，再全库校验重建。`loadIndexRaw` 不写盘，`loadIndex` 平时无写锁，发现建档或更新意图则拿锁重查；`verify` 仅报告意图，`rebuild-index` 在锁内恢复并审计。 CLI `index` 和 `note --read` 不加锁、不写入，遇未决写入返回 `PENDING_RECOVERY`，不代为恢复。

自动恢复与显式重建都必须在清理第一份意图之前，重新同步全部已发布配对涉及的 blob 分片目录、note 分片目录和索引所在目录。任一目录同步失败时停止并保留意图，下次从实际状态重新核验，不重放操作。目录同步只在平台支持时执行；Windows 上 Node 不提供普通目录文件描述符，文件本身的 `fsync` 不省略。

删除先作只读影响预览。一次性令牌绑定面板、库、记录、原件和笔记修订；`expectedRev` 使用笔记原始字节哈希。另一宿主增加关联会改变修订，旧确认报 `DELETE_CONFLICT`。确认时锁内重验，持久化删除意图，清理该图派生缓存与全部跨图拼图，更新删除代数。只有成功移除库内原件才算不可逆提交；不沿来源路径删除。提交后移除笔记并尽力清理所有宿主的相应历史。旧快照报 `SNAPSHOT_EXPIRED`，详情和图像读取报 `IMAGE_NOT_FOUND`。

普通读取遇删除意图报 `DELETE_PENDING`。只有显式离线 `rebuild-index` 可核对现场后按下表恢复，不能将意图当作待重放的删除命令。

| B/N/I | 锁内核验与处理 |
| --- | --- |
| 111 | 核验意图、原件身份、SHA、图像头、note 原始摘要与投影；保留记录，取消删除意图。 |
| 110 | 核验原件与权威 note，恢复索引投影，取消意图。若仍要删除须重新确认。 |
| 010 | 已提交。核验严格意图、规范路径及匹配的 note 原始摘要后清理残留 note 和意图，不重建记录。 |
| 000 | 已提交。同步相关目录后移除意图。 |
| 011 / 100 / 101 / 001，摘要不符或证据矛盾 | `DELETE_RECOVERY_REQUIRED`，停止并保留现场。 |

重建不删除 blob，不跳过其他 SHA 的核验；无有效意图的孤儿仍使重建失败。保留记录如需旧版字段回填，须在相应意图已安全移除后进行，避免二次中断造成摘要冲突。

CLI `verify`、`index`、`note --read`、MCP `iris_index` 和 App 校验均为只读。遇 `lockReleased:false` 先停止访问、离线处理遗留锁。`noteCommitted:true,indexUpdated:false` 表示须从权威笔记重建，不重放追加。只有显式 `rebuild-index --repair-links` 尝试修复经核验的发布残留硬链接。恢复前后分别校验，操作流程见[恢复手册](docs/guide.zh-CN.md#校验与恢复)。

## 3. 像素处理与证据

### 3.1 独立的模型预算

`MODEL_PROFILES` 及其 `default` 配置均冻结；未知 ID 退回默认值，不根据宿主猜测。`DEFAULT_LOSSLESS_MAX_SIDE` 为 2000，兼容别名 `ANTIGRAVITY_LOSSLESS_MAX_SIDE` 同值。`tokenBudgetHint` 仅作布局参考，不是计费承诺。

```json
{
  "id": "default", "maxSide": 2000, "minSide": 256,
  "maxCropTileSide": 1800, "maxPackCanvasSide": 2000,
  "defaultOverlapFold": 120, "defaultOverlapCrop": 60,
  "tokenBudgetHint": 1120
}
```

仅 `maxSide === undefined` 时读 `IRIS_OVERVIEW_MAX_SIDE`。显式空串或 `NaN` 回退到 profile 的 `maxSide`，不再读环境。有效数值向下取整，限制在 `minSide` 到 `maxSide`。

### 3.2 原件、概览与分片

1. **格式支持与坐标体系（纯 JS，零原生二进制）**：
   * 零依赖严格文件头解析与无损入库：**PNG / JPEG / WebP / GIF / BMP** 全支持（校验容器/块长度、`IHDR`、合法 DIB 类型、段边界与 `EOI`）。
   * 文件打开后先 `fstat`，明确需要解码且超 100 MiB 时立即拒绝。本地文件 ≤4 MiB 时默认一次读入；超过 4 MiB 或强制流式读取时，按 256 KiB 分块计算 SHA-256。入库时同步写入同卷暂存文件，去重或失败时清理；只读查摘要不暂存。读取前后都对同一 fd 调用 `fstatSync(fd,{bigint:true})`，`size/mtimeNs/ctimeNs` 任一变化即拒绝不稳定快照。实际解码前对同一 Buffer 复验 SHA、格式、尺寸和预算。
   * 无标尺且能直返原件的 single 规划为 `directBlob:true`，不解码、不重复入库；返回前分块核验规范路径下的普通原件、SHA、格式、尺寸及元数据。缺失、链接或不符时拒绝返回。规划与渲染按同一尺寸和格式判定 `pixelExact`，直返 BMP/GIF 也只限 `overview`。
   * PNG：仅 8 位非交错。`interlace !== 0` 仅归档，原因 `PNG_INTERLACED`。解码前检查唯一首部 IHDR、颜色/位深、调色板、块边界、连续 IDAT 及完整 IEND，高度 ≤1,000,000、块数 ≤100,000。
   * JPEG：按段长跳过 APP/COM，识别扫描内的 FF00、重启、填充与渐进多扫描，须有合法 SOF、SOS 和主图 EOI。仅支持 8 位 SOF0/1/2、唯一分量 ID、1–4 采样因子、1 或 3 分量（4 分量要求能识别的 Adobe APP14）。SOF0/1 要求每个分量恰好出现一次，可分次扫描；SOF2 最多解码 64 次扫描。合法但不支持的 JPEG（含 65–1024 次扫描的渐进图）仅归档，超过 1024 次扫描或无扫描则拒绝入库。
   * **EXIF Orientation 坐标口径**：解析 JPEG 时仅读取 `0x0112` Orientation 标签（绝不读取 GPS/设备隐私字段）；所有尺寸、标尺与切图坐标统一使用**原始解码像素矩阵坐标系**，当 `exifOrientation !== 1` 时在 `inspect`/`overview` 中显式标注。
   * **解码预算**：`pixelOpsSupported` 要求上述格式准入、≤64,000,000 像素、≤100 MiB。JPEG 另须 `estimatedDecoderBytes ≤ 2³⁰`；精确锁定 `jpeg-js@0.4.4`。设 C 为分量数，Hmax/Vmax 为各轴最大采样因子，X=ceil(W/(8Hmax))，Y=ceil(H/(8Vmax))。基础记账 WH(C+4)；每个分量 (h,v) 加 `256XYhv + 64×ceil(ceil(W/8)h/Hmax)×ceil(ceil(H/8)v/Vmax)`，每张 DQT 加 256，每张 DHT 加 16 和符号数。schema v1 无需升级；PNG 缺 `interlace`、JPEG 缺 `supportedJPEG` 或估算字节时从真实原件惰性探测，不默认放行。
2. **单矩形概览（v4）**：
   * 按模型预算确定输出上限。默认外置标尺占左 52、上 28 px，先扣除得到 `availW/availH`。两轴都能容纳则为 `native-1:1`；无标尺且能容纳时直接返回原件。
   * 令 `fit = min(availW/W, availH/H)`。`integer` 在需要缩小时取 `k = ceil(1/fit)` 做 1/k BOX。`auto` 在两轴向上取整后仍不超框的最简分数中选最大的 `p/q`（0 < p < q ≤ 8）。若该值低于 `0.95 × fit` 或无候选，连续 `area-fit` 填充目标框。
   * 命中比例时返回 `ratio:{p,q}`，内容尺寸按各轴 `ceil(n × p/q)`。p=1 用 `integer-box-1/q`，否则用 `rational-area-p_q`。目标像素 u 覆盖 `[u×q/p, min(n,(u+1)×q/p))`，按实际交集面积和预乘 Alpha 归一，不补透明像素。
   * single、fold 和 pages 均按整数分子计算交长与面积，最后归一舍入；连续 area-fit 独立采用 X 轴 `dstW/W`、Y 轴 `dstH/H`。single 与 fold 共用动态刻度，至少留出 76 px 和双标签宽度，不再设 5000 上限。只标注 `0 ≤ x < n`；整数和有理数按 `floor(x×p/q)` 映射，连续缩放按实际内容尺寸映射。
3. **局部精读（`crop`）**：
   * 所有坐标均为**原图像素坐标**，采用严格半开区间交集计算，**空交集直接报错**（绝不伪造 1×1 边缘像素）。
   * 永远输出 **1:1 原生像素无损 PNG**；单框超 `1800px` 且 `autoTile:true` 时自动拆块。crop 的 `overlap` 始终默认 60 个原图像素，长图建议显式传 120。`grid` 使用 `Math.floor(i * W / cols)` 分界，内部两侧各扩 O，通常共享 2×O；拒绝负重叠或超像素数网格。单次最多 32 片，在拼图前检查；拼图不改变区域坐标和重叠。

`single` 看全图，`fold` 找位置，`pages` 连续阅读，`crop` 回原图精读。`layout:"auto"` 只在 single 和 fold 中选择。原图尺寸记作 W×H，短边 S、长边 L，H ≥ W 时长轴为 y，否则为 x。所有区域均为原图未旋转矩阵的 0-based 半开区间。`dst` 和 `u` 只描述派生图位置，不是笔记坐标。

| 输出 | pixelExact | maxNoteLevel |
| --- | --- | --- |
| single 无标尺直返已校准格式的原件 | true | verified-1:1 |
| 直返未校准的 BMP/GIF | false | overview |
| single 派生图（含合成图整体）、所有 fold、缩放 pages | false | overview |
| 合成图内的 `focusRegions` | true | 仅相应原图区域可记 verified-1:1 |
| 原生 pages（P=Q=1） | true | verified-1:1 |

* T 为钳制后的 `maxSide`，默认 2000。单图与折叠默认有标尺，分页默认无标尺。禁止 fold 关闭标尺、pages 开启标尺；auto 关闭标尺固定走 single。`iris_overview` 仅显式 fold/pages 接受 `overlap`，fold 默认 120 个原图像素，pages 默认 120 个输出像素，须为 0 到 `floor(T/2)` 的安全整数。
* 共用分段：一段覆盖全部；多段时给定长度 B、段数 N、重叠 O，取 `t(i)=floor(i×(B−O)/N)`，第 i 段为 `[t(i), t(i+1)+O)`（i 从 0 开始）。

**折叠。** O 为**原图像素**，必须小于 L。竖图分栏、横图分行，分别以 C、R 加从 1 起的序号标记，方向不变。对 k=2…6 试算，栏间隔 4 px。令 `slot=floor((T−(k−1)×4)/k)`，竖图短/长预算为 `slot−52, T−28`，横图为 `slot−28, T−52`。排除非正预算和空段；k ≥ 5 时扣除标尺后的每段短边预算须 ≥120 px。按最大栏 `S × (ceil((L−O)/k)+O)` 复用矩形缩放内核，各栏共用比例。选实际倍率最大者（平局取更小 k），连续拟合的倍率按渲染长边与最大栏长之比计算。

自动折叠须有标尺、L > T、L ≥ 2 × S。设单图倍率为 s，增益为折叠倍率与 s 的比值。增益 ≥5/4，或单图含标尺面积占 T² 的比例 <55%、s <0.65 且增益 ≥8/7 时折叠。倍率、增益和填充率均用 `BigInt` 交叉相乘比较。显式 `single` 永不折叠，显式 `fold` 只要求几何可行。标尺从本栏原图起点往上取整至刻度倍数，严格小于终点。透明像素不与底色合成。`strips[].src` 是原图 [x,y,w,h]，`dst` 是不含标尺的拼图内容框。

`readingBands` 是**同 T、同 mode、默认输出重叠 120** 的分页读取区投影，不是折叠栏。每项含页号、原图 region、两边是否均 ≤2000 的 `fitsSingleCrop`。当它为 true 且长边为 1801–2000 px，须显式传 `autoTile:false` 才能单片读取。超页数限制时仍返回导航图、`pageCount/pagesPixelExact` 和 `bandsOmitted/bandsOmittedReason`，不展开数组。

**分页。** 不构造虚拟大图。按短边预算确定比例和全局采样偏移，每页保留有重叠的 `readRegion` 与仅计一次的 `coreRegion`。默认重叠为 120 个输出像素。最多 `min(32,maxCrops)` 页，超出时返回 `PAGE_LIMIT_EXCEEDED`，不悄悄改为低精度。

**焦点。** `auto` 或 `single` 可提供 1–8 个 `focusBoxes`。只有全部能以原尺寸放在缩放概览下方或右侧才合成 `overview-focus`；否则返回 `focusFallback:true` 与 `unpackedFocusBoxes`，不把未输出的框算作已读。

### 3.3 拼图与差异

**编号先于排版**。`iris_crop` 返回 `idMode:"request-v1"`。第 i 个 `boxes` 请求框或行优先展开的第 i 个网格单元为一组。裁边后只有一片时 `readId` 为 `#i`；实际自动拆成多片时，组内从左到右、从上到下编号为 `#i.1`、`#i.2` … `#i.k`。i、k 均从 1 开始。即使框重复、跨页、单独输出或排版回退，编号仍对应本次请求，不按出图顺序重排。`slot` 仅表示拼图页内按 y、x、原序号排列的物理槽位，每页从 `#1` 重计；标题印的是 `readId`，不是 `slot`。

展开后至少两片且未关闭拼图时，`src/canvas-pack.mjs` 按以下步骤规划，拼图最大 2000×2000 px。只平移，不旋转、不缩放；原始 RGBA 逐行复制到 `dst`。连同 20 px 外置标题栏无法放入的片强制独立输出，单片页及 `pack:false` 也使用无标题的独立图。可混合两种输出。

1. **基线与上限 K**：先以 4 px 间隔运行二维 MaxRects-BSSF。按含标题的长边、面积降序和原序号升序放置，候选位置依次比较剩余短边、剩余长边、页号、y、x。各输出按所含最小原序号排列。基线的总输出数（含独立图）为 K；另记不同文件数上限，每张拼图计 1，独立图按原图矩形去重。
2. **保序断行 DP**：只在连续区间内排版，行内从左到右，行间从上到下，不能跨越强制独立图。每行高为 20 px 加行内最大片高。按总高度、各行片高极差之和、最大行宽依次最小化，平局保留较早的末行起点。用 `tight` 求最少页数 p；若 p > K，直接用基线布局。
3. **间距与精确 Min-Max 分页 DP**：从宽至紧选择仍能排出 p 页的最宽公共档。多页时先最小化组内分页次数，再最小化非强制单片页数。在这两个优先级下做三遍 DP：第一遍最小化各页内容面积（Σw×h，不计标题和间距）的最大值；第二遍锁定该上限，再最小化单页片数峰值；第三遍锁定两项上限，回溯切点，平局让前页多放。例：13 个各自独立的 600×400 请求框排为 7+6，而非 12+1。
4. **逐页放宽与回退**：切点固定后每张拼图独立选可放下该区间的最宽档，裁到实际内容边界加外边距，不补满画布。若保序方案超过基线的总输出数或不同文件数，整批回退到基线布局。回退可能打乱物理顺序，仍保留全部 `readId`。

| 间距档（px） | 外边距 | 列间隔 | 行间隔 |
| :--- | ---: | ---: | ---: |
| `loose` | 16 | 24 | 32 |
| `regular` | 12 | 16 | 24 |
| `light` | 4 | 8 | 12 |
| `tight` | 0 | 4 | 4 |

**输入**：`grid` 可选 `auto`（默认）、`2x2`、`3x4`、`4x4`、`5x5`、`pack` 或 `diff`。固定网格的默认数量与上限均为格数。`auto` 和 `pack` 默认 12、上限 25；`auto` 按实际非空页选择最小可容纳的网格，12 张对应 `3x4`。超过容量报参数错误，不拆成多次请求。

`iris_sheet` 接受显式 `refs` 或按索引筛选浏览，不能混用。显式引用为本库已有 SHA 或唯一前缀（8–64 位十六进制），保留顺序与重复，不接受路径。等大网格仅导航。`pack` 保持顺序，不能拼入的合格图片可直返已核验原件。不支持像素处理的图片使整批拼排失败。

`diff` 只接受两个有序引用，逐像素计算未预乘 RGBA 的最大通道差，严格大于 `threshold` 时计为变化。阈值为 0–255，默认 8，设为 0 精确比较。尺寸不同仅返回两侧预览与 `sizeMismatch:true`，不生成变化数据。差异热图不是核验证据。仅同一 `diffId` 下两侧原图不同、`region` 一致且各自原尺寸交付的 `packedDiffRegions` 成对计入对应图片的覆盖。

### 3.4 渲染与缓存

所有派生图读取均复查源文件和代数。`crops/` 以文件数及 PNG 加摘要字节数共同计费，`thumbs/` 预算独立。命中须验证普通文件、图像头、尺寸及绑定名称的摘要。最近五秒的结果受保护。预热只用空闲名额，不淘汰已有文件。

1. **锁内预检**：在可能等待预热前绑定原件身份和 `deleteGen`。获取 `.vault.lock`，检查待删除状态、原件和代数，记录 `cropGen`，检查整批容量及命中，不提前刷新保护时间。全命中时在同一次持锁内刷新并返回，不解码。预检解锁失败则停止，不进入下一阶段。
2. **锁外渲染**：释放库锁后校验原件、解码、渲染、编码 PNG 并计算摘要。每轮只解码一次，按缺失路径去重，结果暂存在内存；编码失败不发布本轮任何输出。
3. **锁内复核发布**：再次获取库锁并复核原件、代数及各路径。原件或 `deleteGen` 变化报 `IMAGE_NOT_FOUND`，`cropGen` 变化报 `CACHE_BUSY`，不得用旧结果回填。复用并发写入的有效结果。若此前命中项被淘汰，仅允许一次锁外补渲染并重新复核，再发生则报 `CACHE_BUSY`。预留剩余待写字节后发布，最后刷新保护时间。无竞争时冷批次仅两次短持锁，热批次一次。

### 3.5 笔记与核验

`noteStatus` 仅有三个值：

* `none`：尚未记录任何 `observations`。
* `overview`：基于全景/缩放视图的粗看概览（版式、模块划分、主题），**不得**作为密字或精确数字的唯一依据。
* `verified-1:1`：仅限实际核对过的原件、原生分页、未被宿主再次缩放的 1:1 精切、焦点区域、跨图 1:1 合成图和成对差异裁片。差异热图、等大网格预览、折叠图、概览区域、缩放单图与缩放分页均不得作为 1:1 证据。

* **切片覆盖提示**：仅对不能直接无损读取的图片（`fitsDirect` 为假）新增的 `verified-1:1` 观察，服务端写入 `cropEvidence:"covered"` 或 `"unverified"`；不接受调用方指定。旧观察可缺省，不强制回填。以原图半开矩形并集完整覆盖目标才算 covered；缺失、过期或不可核实仍允许写入，状态为 unverified。该字段表示交付范围，不证明观察内容正确，也不改变 `noteStatus`。
* **有效凭据**：以 MCP 会话、物理库、宿主、会话、SHA、原件身份隔离。仅计成功交付且 `fitsLosslessReadFile:true` 的 `iris_crop` 实际切片（含网格和自动分片）、`pixelExact:true` 分页核心区、1:1 焦点和跨图 1:1 合成图或成对差异裁片。`iris_crop` 独立图计 `region`，拼图将每项 `packedRegions[].region` 逐一登记；不计 `dst`、标题、间隙或多个框的外接矩形。焦点仅按 ≤2000×2000 画布实际交付的 `focusRegions[].region` 去重登记，排除整图矩形。预热、App 查看、缩放区域或失败交付不产生凭据。每个矩形单调计时 15 分钟，同键最多 128 个、全局 4096 个，纯内存。收据的 `cropEvidenceByRow` 按追加顺序排列，不适用项为 null；有任一未核实项时汇总 `cropEvidence` 为 unverified，全部不适用则省略两字段。
* **来源**：按路径导入或按 SHA/前缀 inspect 并指定新会话时记录来源，纯引用的 `path` 为 `null`。同一来源重复访问更新时间并累加 `seenCount`，不以去重后的 sources 长度代替计数。标题和摘要分别保留至多 160、240 个 Unicode 码点。
* **明确不记**：不存 Base64 缩略图、不提取 EXIF GPS/设备隐私字段、不在 `observations` 里混入当前任务主观推断。

#### 核验范围 `verifiedScope`

`src/verified-scope.mjs` 只计算**整份笔记中 `level:"verified-1:1"` 观察所声明的原图范围**，不是本次交付的像素范围，也不证明内容正确。它不依赖 `cropEvidence`；例如整图声明仍可能附 `cropEvidence:"unverified"`。范围仅随结果返回，不写入 note 或 index，不为三态 `noteStatus` 增加第四态。

| `verifiedScope` | 判定与附加字段 |
| :--- | :--- |
| `none` | 没有核验观察，先于图像尺寸校验判定。 |
| `partial` | 合法矩形并集未覆盖全图。`verifiedAreaRatio` 为并集面积占比，向下截断到小数点后四位，范围 0–0.9999。极小区域可显示为 0，差一个像素也不是 `full`。 |
| `full` | `verifiedAreaRatio:1`。存在落盘的 `region:"full"` 时 `verifiedScopeSource:"explicit"` 优先（含可直读图省略区域的默认值）；否则单个整图矩形或矩形并集覆盖全图时为 `"union"`。 |
| `unknown` | 有核验观察但尺寸无效，或不能确定覆盖范围。与 `none` 一样不带占比和来源。 |

图宽、高必须是正安全整数。矩形用原图半开区间 `[x,x+w) × [y,y+h)`；坐标和边界须为图内安全整数，宽高为正。去重后按 x 边界做扫描线，逐条带合并 y 区间，以 `BigInt` 精确乘加并集面积并与整图面积比较，不重复计算重叠，也不以四舍五入的比例判满。有效矩形已覆盖全图时，缺失或非法的其他区域不影响 `full`；否则这类区域使结果为 `unknown`。超过 1024 个不同的有效矩形时不再做多框并集，只认 `"full"` 声明或单个整图矩形（包括后续出现的），其余返回 `unknown`。

## 4. 协议、交付与界面

### 4.1 模型与 CLI

模型请求拒绝未知字段。模型工具的 `content[0].text` 是不超过 8000 个 UTF-8 字节的 JSON，过长时优先保留状态、文件路由、坐标与恢复信息。相对路径按库根解析。工具输出路径不等于已成功理解图片。CLI 与模型共享 IRIS Core，CLI 不持有 MCP 交付证据。

| MCP 工具名 | CLI 子命令 | 职责 |
| :--- | :--- | :--- |
| `iris_inspect` | `inspect <paths...>` | 批量算 SHA-256、无损入库、记录来源（`client`/`via`/`conversationId`），返回元信息与已有笔记状态 |
| *(CLI 专用)* | `clip` | 从系统剪贴板入库，默认不生成概览，可写回文本 |
| `iris_overview` | `overview <ref>` | 选择 auto、single、fold 或 pages，可调整缩放、标尺与重叠；auto / single 可带 `focusBoxes` |
| `iris_crop` | `crop <ref>` | 按原图坐标框数组或 `grid` 进行 1:1 裁切，默认拼图，可用 `--no-pack` 逐片输出 |
| `iris_note` | `note <ref>` | 读取、更新 AI 元信息（`aiTitle`/`summary`/`tags`）或追加分级结构化 `observations` |
| `iris_index` | `index` | 共享索引筛选；MCP 提供极简目录、时间范围、观察正文搜索、游标和独立统计；CLI 保留原完整输出 |
| `iris_sheet` | `sheet [--refs r1,r2,...] [--grid auto] [--threshold n]` | 等大网格预览、跨图 1:1 拼排或两图像素比较（仅 `diff` 接受阈值） |
| *(CLI / App health)* | `verify` | 离线校验所有 `blobs/` 的 SHA-256、所有 `notes/*.json` 契约合法性与 `index.json` 镜像一致性 |
| *(CLI 专用)* | `rebuild-index [--repair-links]` | 从权威 `notes/*.json` 与 `blobs/` 重建 `index.json`（修复索引丢失/中断）；仅显式加选项才修复硬链接 |

- `iris_inspect` 接受 1–20 项。单图、长边超过 2000 且可处理、无核验观察时默认附 auto 概览。批量项按 `i` 查看 `ok` 和 `overviewError`，强制预览最多 3 项。
- `iris_index` 搜索所有空格分隔词，支持元数据、时间、来源与可选观察正文。`iris_sheet` 浏览和索引游标相互独立、一次有效。即使空页也以 `nextCursor:null` 为结束。`CURSOR_EXPIRED` 需重查，`SNAPSHOT_TOO_LARGE` 需缩小范围。
- `iris_note` 读取、更新元信息，或同图一次追加 1–32 条观察。新标题、摘要和观察按用户指定语言生成，未指定则使用当前对话语言；保留逐字引文和标识符。此为模型提示，不按语言校验或自动翻译历史内容。仅人工操作修改 `userTitle`。写入后优先检查 `noteCommitted` 和 `indexUpdated`；不得为补索引而重新追加。
- `clip` 只按需读取位图或 1–20 个本地文件，无监听。默认不生成概览；`--copy` 仅在完全成功后写回，复制失败不撤销归档。
- 遇 `pendingRecovery:true` 或 `retryable:false` 禁止自动重试。渲染失败仅当可重试且 `retryBy:"sha256"` 时，遵守 `retryAfterMs` 用 SHA 重试，不重复提交原始路径。

### 4.2 App 工具

以下 15 个工具均使用 `iris_app_` 前缀，`visibility:["app"]`，不向模型开放。除 `open` 外可用正整数 `vaultEpoch` 绑定选择；`manage`、`prewarm` 必填。成功回传 `content:[]` 和 `structuredContent:{ok:true,data}`。

| 后缀 | 请求与结果 |
| --- | --- |
| `open` | 首个工具，空输入。返回 `version,appProtocol:1,hostClient,surface?,surfaceHints,conversationId,vaultEpoch,settingsRevision,capabilities`。能力含 `settings:true,fileView`。无界面时省略 `surface`，不传 `hostLabel`、库路径。结构化回包预算 512 B 加会话 ID 的编码开销。 |
| `settings` | `get`、`preview`、`update`；按修订号保存。当前库不可用时仍允许修复选库。 |
| `consumption` | `items` 为 0–8 个 `{sha256,region}`；可选 `includeHistory`、`checkRecords`。`_meta` 含会话字段、`iris/client` 及可用时的 `agy-iris/vault`（物理库键的 SHA-256）。 |
| `list` | 文件夹、图片、排序和搜索。`scope:"conversation"` 只认当前宿主与会话；未关联时仍提供根和宿主面包屑。 |
| `detail` | 按完整 SHA 返回 `recordId`、`noteRev`、原件信息、来源、核验会话和分页观察。截断字段不得直接覆盖。 |
| `image` | sha256、tier、可选 offset/maxBytes；按 nextOffset 续取至 eof。每片原始字节 ≤512 KiB，base64 仅一份，响应 ≤768 KiB。thumb 长边 ≤320、preview ≤2000，region 需原图 0-based 的 {x,y,w,h}、不超过 1800×1800。三者无标尺，返回 scale、renderedSize、exifOrientation。original 按原件字节读，≤4 MiB、≤8 MP 的 WebP/BMP/GIF/交错 PNG 可原生预览。仅 `tier:"model"` 可带 `focusBoxes`（1–8 个完全在图内的整数框，与 `region` 互斥），返回 `modelView` 路由信息，只有概览附 PNG 分片。 |
| `ingest_begin` | originalName、bytes、via（app-drop/app-paste/app-picker）、可选 expectedSha256 和 lastModified。后者为 0..4102444799999 的整数毫秒时间戳，首次归档写入 fileMtime，缺失用当前时间。`iris_app_ingest_begin` 的成功 data 为封闭投影：`{uploadId,offset:0,chunkBytes:524288,maxChunkBytes:1048576,minChunkBytes:65536}`，仅可另附下述上传恢复字段。配置解锁失败时保留上传编号与 `lockReleased:false,lockRecovery:"offline-lock-recovery",retryable:false`，不透传内部路径、`lockError` 或异常正文。单文件 ≤100 MiB；每库最多 4 会话、预留 ≤256 MiB。 |
| `ingest_chunk` | uploadId、offset、chunkSha256、base64。原始分片默认 512 KiB，非末片至少 64 KiB，末片至少 1 B，所有分片至多 1 MiB。最多 1600 片，ACK 按 offset 记录 length 和 chunkSha256，session.json 上限 1 MiB。按序写入并返回 nextOffset；重复 ACK 还要求 payload.part 仍覆盖 offset + length，否则报 UPLOAD_TRUNCATED。 |
| `ingest_commit` | 在提交前复核分片、摘要、物理库和 `vaultEpoch`。来源固定为 begin 时的宿主与会话，重试仅核对原上传编号，不重复计数。 |
| `ingest_cancel` | uploadId，仅取消未封存上传。空闲 10 分钟或满 60 分钟过期，完成回执保留 10 分钟。清理跳过活跃提交，仅回收物理安全且确认为空的遗留 UUID 目录；已确认内容被截短时健康检查报警。 |
| `reveal` | 只按完整 SHA 定位规范、单链接原件，用系统文件管理器选择文件或打开父目录，不执行任意路径。 |
| `health` | 默认 summary 汇总索引、缓存占用与 cachePolicy、活动上传、锁、pending 和日志丢弃数；verify 显式互斥审计，不触发恢复或清理。摘要对可选目录的异常给出警告。 |
| `logs` | 首次传 limit（默认 100、最多 200），后续传 cursor=上页 nextCursor；null 表示结束。旧 offset 参数仅供兼容，不与 cursor 混用。 |
| `prewarm` | `paneId,revision,items` 替换面板请求；空数组撤销。可选 `waitForResult`，仅返回状态，不返回图像或路径。 |
| `manage` | 按下列十一个封闭分支操作，不接受跨分支字段或会话覆盖。 |

| action | 其他参数 | 行为 |
| --- | --- | --- |
| `setAlias` | `nodeId,expectedAliasRevision,label` | 使用本库签发的会话节点，锁内复查成员和版本；空标签恢复自动命名，无变化不升版。返回 `nodeId,label,aliasRevision,changed`。冲突为 `ALIAS_CONFLICT`，无效节点为 `INVALID_ALIAS_NODE`。 |
| `patchMetadata` | `sha256,expectedRev,patch` | 按修订号替换指定字段，不计作再次看图。冲突为 `NOTE_CONFLICT`；无变化回 `changed:false,noteRev`。写入沿用 reindex 事务，保留 `noteCommitted,indexUpdated` 等提交事实。 |
| `previewDelete` | `paneId,sha256` | 严格只读，无日志、意图或修复；核验原件与权威 note，生成完整预览及一次性令牌。 |
| `confirmDelete` | `paneId,sha256,expectedRev,confirmToken,forceProtectedCrops?` | 仅有效令牌和匹配的原件、笔记允许进入删除事务。可选布尔字段 `forceProtectedCrops` 仅为兼容旧请求而接受，服务端忽略其值，新 App 不发送。 |
| `clearCache` | `target` 为 `crops`、`thumbs` 或 `both` | 先递增所选类别代数再清理；不触发索引恢复，不动原件和笔记。每类返回 `cleared,bytesCleared,skippedProtected,skippedActive,skippedUnsafe,failed`。部分完成保留各类统计并标记 `partial:true,code:"CACHE_CLEAR_PARTIAL"`。缩略图锁释放失败时，成功或部分完成的回执与失败诊断均保留 `lockReleased:false,lockRecovery:"offline-lock-recovery",retryable:false`；即使已清理部分条目也须先离线恢复锁。 |
| `clearHistory` | `scope` 为 `"current"` 或 `"all"` | 仅清空宿主当前对话或本库全部对话的已发历史；不删除图片、笔记、别名或宿主聊天记录，不清空待发送队列、消费水印或切片凭据。 |
| `listFolders` | 无 | 只读，返回 `folderRevision,folders:[{nodeId,name,parentClient}]`，不含内部 ID。根目录文件夹在前，再按宿主、名称排序；库不存在时返回修订 0 与空数组。 |
| `createFolder` | `parentNodeId,expectedFolderRevision,name` | 上级为 `"root"` 或宿主节点。返回 `nodeId,name`。重名报 `FOLDER_NAME_EXISTS`。 |
| `renameFolder` | `nodeId,expectedFolderRevision,name` | 只改自定义文件夹名称，不改变节点 ID；返回 `nodeId,name`。 |
| `deleteFolder` | `nodeId,expectedFolderRevision` | 移除文件夹及其全部归属记录，返回 `nodeId,releasedConversations`。对话回到原宿主目录，原件、笔记、别名、历史均不变。 |
| `moveConversations` | `nodeIds,targetNodeId,expectedFolderRevision` | 1 至 64 个互异的对话节点；目标为自定义文件夹、同一宿主节点或 `"inbox"`（各回原宿主）。按复合会话键去重，整批校验，跨宿主越界报 `FOLDER_SCOPE_MISMATCH`，返回实际变动数 `movedConversations`。 |

按 `_meta["agy-iris/governance"]` 中的 `aliases,metadata,delete,cacheClear,historyClear,folders` 各项是否为数字 1 独立启用。清空当前会话缺失身份报 `CONVERSATION_REQUIRED`。历史损坏仅允许显式全库清空重置普通文件，不覆盖不可读或不安全条目。

文件夹五项动作在协议中依次追加于 `clearHistory` 之后，全部可用时才公布 `folders:1`。缺少这些处理器不影响只读目录。节点使用本库签发的 24 位不透明令牌，节点无效或类型不符报 `INVALID_FOLDER_NODE`。四项写入成功均返回 `ok:true,action,folderRevision,changed`，另附表中字段。无变化不升版。并发修改报 `FOLDER_CONFLICT` 并返回当前 `folderRevision`，错误不回显名称。移动对话时以选中时的修订号为准；目标列表版本不同也必须提示刷新，不自动采纳新版本。

**上传绑定。** `session.json` 保存 `beginClient` 和 `beginConversationId`，早期文件缺失客户端时按 `agy`。仅前后宿主相同，且非空会话相同时，才可 `attachAllowed:true`。上传状态与确认交付分开；已删除或重导入且缺少原凭证报 `UPLOAD_RECEIPT_STALE`。配置代数变化使待提交的上传失效，不能在切回旧库后复用。

### 4.3 宿主目录与查看器

目录节点为 `root`、`custom`、`client`、`conversation`、`unlinked`。根目录先列跨宿主自定义文件夹，再列宿主。宿主内先列该端自定义文件夹，再列未归档对话、未关联目录。自定义文件夹只列对话。`groupCounts` 分组及显示顺序为 `custom,clients,conversations,unlinked`。仅文件夹树使用对话归属；总览、全部图片、宿主筛选、来源详情与模型工具以原始来源为准。`project` 仍可筛选、全文检索、在总览分组和详情中显示。

- 客户端集合取索引、来源和观察的并集，缺省 `agy`。按复合会话键收集关联、计数和最新时间。某客户端无会话关联时计入该端未关联目录，即使其他客户端已经关联。短 ID 按不同会话 ID 计算。
- 对话移入根目录文件夹即离开其宿主目录，移入宿主内文件夹仍计入该端汇总及检索。每个目录按 SHA 去重；同图若有其他仍属于该宿主目录的对话或未关联来源，仍计入该端。未解析的笔记沿用索引宿主。未移出对话的宿主可直接按索引筛图。会话内观察检索同时匹配宿主和 ID。
- 根搜索可匹配各层自定义文件夹、宿主 ID、显示名、跨宿主会话和未关联目录。没有图片筛选条件时，空文件夹仍可按名称命中。未搜索且无筛选时，即使对话已全部移走，拥有图片或宿主内文件夹的宿主仍显示；全新空库不生成虚构宿主。
- 自定义文件夹返回 `parentClient,name,count,conversationCount,covers` 等字段；会话返回 `inCustomFolder`，归档后还含 `parentFolderNodeId`。辅栏 `CURRENT` 根据归属显示实际路径（最长为「资料库 → 宿主 → 文件夹 → 当前对话」），没有 ID 时保留宿主节点。空文件夹、已移空的宿主不报 `nodeMissing`；删除文件夹后返回上级面包屑。
- 文件夹页、当前对话页及宿主、自定义文件夹、会话的图片页均附 `folderRevision`；损坏时返回 `folderRevision:null,foldersInvalid:true`。这些页面在交付时复核文件身份，跨页变动报 `SNAPSHOT_EXPIRED`。仅变动归属时复用笔记关联，不重新扫描笔记。内存预算包括归属表和节点身份；批量签发令牌时保护当前页及快照中的节点。
- 全页和辅栏均支持选择或拖动整批对话，不截断或拆分混选。可用时在无搜索、无筛选的根或宿主目录创建文件夹；确认删除默认聚焦「取消」。自定义文件夹与对话不占用剪贴板快捷键。设置页不请求健康或日志工具。
- 详情的每条来源、观察使用自身客户端解析别名与节点；未关联来源链接到对应宿主的未关联目录。`verificationConversationIds` 与 `verificationAliases`、删除预览 `conversationIds` 与 `conversationAliases` 都按复合键逐项对齐，即使出现相同字符串 ID。仅与当前宿主及 ID 均匹配时才跳回 `CURRENT`。
- 启动顺序：`ui/initialize` → `ui/notifications/initialized` → `iris_app_open` → `iris_app_settings(get)` → 辅栏按需 `iris_app_consumption` → `iris_app_list`。宿主上下文的有效 `surface` 优先，其次取首次 open 的界面提示，再回退到 `updateModelContext` 能力。只在确认后创建辅栏或健康面板，随后挂载一次查看器和图库。
- 宽或高为零时跳过尺寸决策、画布绘制和指针变换。打开图片、显式适应窗口或重置会请求重新适应；否则恢复有效尺寸时沿用手动倍率与图像空间锚点，重新限制平移范围。框选和观察始终以未旋转原图坐标表示。

### 4.4 交付、消费与隐私

已发历史在交付后按物理库批量写入。首次取锁预算 50 ms；仅在未进入写入回调且收到 `VAULT_BUSY` 时，按 10、20、40、80、100 ms 异步退避，最多再做五次非阻塞取锁。取得锁后重新核对删除代数、清空代数和原件身份。进入回调后不重试，整个过程不重放工具调用、笔记或 stdout 响应。超过预算仍允许进程内历史回退，不承诺所有指针在长期争用下均持久化。

每个进程使用新 epoch 和单调启动序号，按物理库、`client`、`conversationId`、完整 SHA 与区域键隔离。仅成功写出且确认的交付能更新水印，倒序完成保留较大启动序号。已发指针写入失败不撤销交付。前端在宿主确认后采集基线，仅同一服务器 epoch、库、宿主、会话、队列实例和区域的更新序号超过基线时静默移除，不重写输入框。

* 仅在 OutputBatch 复核、stdout 写回调及必要的 drain 全部成功后提交。inspect 逐项计成功 SHA，overview 计整图（`region:null`），合成时另按实际交付的 `focusRegions[].region` 去重计入消费和已发历史（显式整图框仍按矩形计，回退不计选区）；crop 只计用户 boxes 经原图截断取整后的各框，不计自动分片或 grid。失败、过期、需恢复、传输失败、note、index 和所有 App 调用均不记消费。倒序完成只保留较大的 startedSeq。`OutputBatch` 的待复核输出和消费请求都绑定渲染前的 `deleteGen`；交付前复核缓存时及交付确认时再次核对待删除状态与代数。旧代交付不得刷新缓存、补记消费或补记切片证据。
* **`iris_sheet`** 仅在显式指定 `refs` 和 `grid:"pack"` 且宿主对话有效时参与消费；`conversationId` 只作筛选。逐页检查 `pixelExact:true` 且 `fitsLosslessReadFile:true`，按完整 SHA 去重登记整图（`region:null`）及已发历史。合成页取 `packedRegions`，独立项取原件 SHA，纯独立批次也须复核原件。超尺寸或非无损项、筛选浏览（含 `pack`）、等大网格、`diff` 及 CLI 均不计消费或历史。

* **清空与在途交付**：模型调用记录当时的有效清空代数，即 `max(clearAllEpoch, 本宿主会话 clearEpoch)`。清空本对话更新其单独标记，清空全部则更新全局代数并移除单独标记。旧代交付不再追加历史，当前进程还用清空时的启动序号隐藏旧记录；迟到的成功交付仍可计入队列消费。磁盘历史不恢复消费水印、待发草稿或切片凭据。
* **历史查询**：`iris_app_consumption({items:[],includeHistory:true})` 按物理库和宿主会话只读查询。以有效磁盘映射为准，仅合并尚未落盘、原件身份仍有效且未被清空代数排除的内存记录；不从内存恢复已落盘后被清空或淘汰的项。文件内容损坏时回退到当前进程内的有效历史，不覆盖损坏文件。按完整 SHA 和区域键保留最新一项，按 `consumedAt` 降序最多取 64 项，再由前端按图合并。

操作日志只投影 `operation-log.mjs` 允许的事件、计时、结果、受限错误码及适用的诊断字段（如字节数、8 位短引用、来源、缓存命中及策略）。单事件最多 1024 B，两代文件每代上限 1 MiB。不写路径、标题、会话 ID、用户文本、原始异常、剪贴板或图像内容。清空历史与别名事件不记录图片引用。

`folder.create`、`folder.rename`、`folder.delete`、`folder.move` 不记录任何业务字段，包括文件夹名、宿主和会话 ID。`listFolders` 与 `changed:false` 的文件夹操作不记日志。

## 5. 部署与迁移

Antigravity 通过 `agy plugin install https://github.com/MiraCeo/IRIScope` 或插件市场安装时直接使用已提交的界面和编解码包，无需 `npm ci` 或本地构建。MCP 入口仍为 `node ${PLUGIN_ROOT}/src/mcp-entry.mjs`。本地部署和 Codex 打包均不复制 `node_modules`。

本地安装器的目标不可与源码、配置目录、已保存或实际生效的资料库重叠。用 `.agy-iris-deploy-<hash>.lock` 独占部署；同卷 `.agy-iris-staging-` 暂存仅复制运行白名单（含 `vendor-codecs`）、包描述、插件与 MCP 配置、规则、logo 和单文件页面。暂存包移除 `devDependencies`，脚本只保留 `test/mcp/cli`。拒绝任何 `dependencies` 字段或 `node_modules` 文件及目录。测试 CLI、编解码器版本、2×1 JPEG 解码、2×1 PNG 读改写回读和三次独立握手：普通 `2025-03-26`、Antigravity `2025-11-25`、Codex `2026-07-28`。复核资源字节、工具可见性、宿主、文件查看和文件夹治理能力。

`.agy-iris-manifest.json` 沿用 `{schemaVersion:1,plugin:"agy-iris",version:"0.7.3",files}`，相对路径映射至 SHA-256，不含自身。历史清单仍识别 `node_modules/`。可补齐缺失文件；链接、非受管文件、本地修改、清单损坏或目录伪装均阻止替换。仅完整无清单 v0.1.2 允许特殊迁移，永久校验备份保存在 `.agy-iris-backups`。

### 5.1 双重命名事务

先在目标父目录检查 `.agy-iris-deploy-<SHA256(目标键)>.tx.json`。**仅无事务且目标不存在**时，首次安装将 `next` 一次重命名为目标，随后在平台支持时同步目标父目录。已有目录一律按替换处理，包括以实际空树摘要和目录身份记录的空目录。两次重命名各自原子，中间允许目标短暂不存在，不是单次交换。

事务记录 `mode:"atomic"`、`transactionId`、`canonicalTarget`、`phase`、`parentIdentity`、`stagingIdentity`、`oldDirectoryIdentity`、`newDirectoryIdentity`、`oldManifestDigest`、`newManifestDigest`、`oldTreeDigest`、`newTreeDigest`，迁移时另有 `migrationBackupId`。身份为 BigInt 读出的 `dev:ino` 字符串。核实物理目标、父目录及事务 ID 后，只从父目录下的 `.agy-iris-staging-<transactionId>/` 推导 `next`、`previous` 和独立的 `.agy-iris-manifest.json`，不接受任意还原路径。

1. 核验暂存副本、原目标和适用的永久迁移备份，留存独立计划清单。在 `next` 写入清单后**重新遍历整树**计算 `newTreeDigest`，不在旧快照末尾追加清单。目录树摘要包含空目录。
2. 独占、持久写入 `prepared`。此后各次转换都复核锁所有权、事务原始字节和目录身份。
3. 将目标重命名为 `previous`，同步涉及的父目录，再持久写入 `previous-moved`。
4. 复核 `previous` 且目标不存在，将 `next` 重命名为目标，同步父目录，再持久写入 `published`。
5. 按计划清单与新树摘要核验新目标，持久写入 `cleanup`。移除暂存区后才移除事务文件并同步父目录。目录同步在平台支持时执行。

发布前失败时，仅在 `previous` 经核验且目标不存在时回滚；无法安全回滚则保留现场。发布后失败绝不回滚。事务、暂存清理或解锁失败时，CLI 在标准输出保留 JSON 回执，非零退出。查看 `published:true, mode, targetDir, version, cleanupCompleted:false, lockReleased, retryable:false, recovery:"offline-deployment-recovery"` 以及存在的 `backupPath/stagingPath/transactionPath/lockPath` 和错误信息。

### 5.2 Windows 原位回退

仅第一次 `rename(target, previous)` 抛出 `EBUSY` 或 `EPERM`，且旧目标仍完整、`previous` 不存在、本次 `prepared` 事务核验并成功移除，才可回退。写事务失败或移动已生效均不可回退。先核验完整备份再原位同步。只删除旧清单中确认未修改的文件。无清单 v0.1.2 必须先复核永久备份，不论是否有锁文件。只允许删除 `node_modules/jpeg-js/` 和 `node_modules/pngjs/` 下的文件、两棵目录树及其空父目录，另可删除结构、身份和包版本均核验通过的 `node_modules/.package-lock.json`。其他旧独有文件或目录均阻止原位迁移。

先写入清单以外的新文件，删除已授权的过期文件，再从深到浅非递归删除过期空目录。文件摘要和目录集合均符合计划后才提交清单。回滚先从浅到深重建全部已删目录（含原空目录），再逆序恢复变更文件，最后逆序移除正向同步新增的空目录。回滚失败保留备份并报告路径。

原位写入前持久化同名事务文件，记录 `transactionId/canonicalTarget/backupPath/backupDigest/oldManifestDigest/newManifestDigest/phase`。`backupDigest` 覆盖原树文件及空目录；暂存区另留新清单。阶段从 `applying` 到 `committed`，确认发布后清除事务。兼容缺少 `mode` 的旧原位事务，始终独立推导并核验备份位置。

### 5.3 离线诊断

确认所有安装器已退出，保留现场并离线处理残留部署锁。再以同一目标运行安装器，遇遗留事务只诊断、非零退出，不重放。对双重命名，目录身份和内容优先于事务阶段：硬退出可使阶段落后一次重命名。即使重装同一版本、新旧摘要相同，仍以目录身份区分原树与新树。

| 目标 | `previous` | `next` | 诊断与离线处理 |
| --- | --- | --- | --- |
| 原树 | 无 | 新树 | `unchanged`：旧版未变，核对后清理残留再重试。 |
| 无 | 原树 | 新树 | `partial`：仅从核验通过的 `backupPath` 还原旧版，再处理残留。 |
| 新树 | 原树 | 无 | `committed`：已发布，仅清理。 |
| 新树 | 已部分清理或无 | 无 | 仅在可信的 `cleanup` 阶段判为 `committed`，不把残缺备份作为 `backupPath`。 |

其他组合、阶段矛盾、目录被第三方占用、清单不可信或暂存区被改动均报 `conflict` 或 `invalid`，保留现场人工核对。永久迁移备份不随暂存清理。

原位事务同时核对文件和目录。只接受原目录与计划目录的并集；只有清单以外的所有文件都与计划一致时（`filesReadyForPrune`），才允许缺少计划中已废弃的旧目录。此时若清单未提交，删除目录中途硬退出可判为 `partial`。过早缺失旧目录、缺失仍需保留的旧目录，或提交后重建 `node_modules`，均判为 `conflict`。

## 6. 发布验收

- `npm run build:app` 构建单文件，`node scripts/build-app.mjs --check` 逐字节核对。发布上限 320 KiB（327,680 B），CI 要求小于 480 KiB，构建硬上限 512 KiB。MCP Apps SDK、Zod、其他第三方代码均为 0 B，内联变换增量 4 B。翻译键值无竖线或波浪号，两份词典无重复键，`{0}`、`{1}` 占位符对应一致。
- `npm run build:codecs` 生成编解码包，`node scripts/build-codecs.mjs --check` 只读核对字节、SHA-256 和大小归属，上限 256 KiB。独立子进程在自身及所有祖先目录均无 `node_modules`、禁用预热的条件下验证 CLI、MCP、PNG/JPEG 操作与 App 工作线程。
- `npm test`、`npm run test:integration`、`npm run test:upgrade` 分别隔离 HOME、配置与资料库。四个并行升级入口覆盖 38 个清单版本（v0.1.3 至 v0.7.2）、27 个写入版本各自的治理、恢复、回滚，以及 v0.1.2 迁移和回滚，共 121 例。最近三个版本为 v0.7.0、v0.7.1 和 v0.7.2，后者基线为 `11034c3d0b1ba403bfc90051386421265dbae0da`。另有[四套离线 Edge 验收](docs/guide.zh-CN.md#离线浏览器验收)。
- 不启用 IRIS 自有守护进程、HTTP 服务、监听端口、剪贴板监听、CDP、宿主 DOM 补丁、私有存储读取、云同步、浏览器持久化、远程资源或 ffmpeg。无模型或 CLI 删除入口，不重放删除、切库或部署事务。

[更新记录](CHANGELOG.md) · [English guide](docs/guide.md)
