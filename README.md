English · [简体中文](README.zh-CN.md)

# IRIScope v0.7.1

[IRIScope](https://github.com/MiraCeo/IRIScope) keeps the original image on your computer and gives a model the exact pixels it needs. Archive a screenshot once, find it again by title or observation, and read a small region at 1:1 without shrinking the entire screen to fit a chat attachment.

IRIS stands for **Immutable Raw Image Store**. **IRIS Core** stores original bytes once by SHA-256. Each **Host Adapter** maps the host’s conversation and capabilities to that shared store. **IRIScope UI** presents the library as **IRIS Vault**.

## Start with a checkout

Use Node.js 20+ and npm:

```sh
git clone https://github.com/MiraCeo/IRIScope
cd IRIScope
npm ci
npm run build:app
node src/cli.mjs inspect ./table.png --project report
```

- **IRIScope for Antigravity:** run `node scripts/install.mjs`, restart the host and enable **IRIScope**. Open **IRIS Vault** in the side pane or full page. The plugin directory remains `~/.gemini/config/plugins/agy-iris`.
- **IRIScope for Codex:** this release provides the adapter, not a separate plugin installer. Register `node` with the absolute path to `src/mcp-entry.mjs` as a stdio MCP server. The gallery requires MCP Apps support; the six model tools work without it.
- **CLI:** run `node src/cli.mjs --help`. The installed command, package, Antigravity plugin ID and MCP server name remain `agy-iris`.

**Upgrading?** v0.7.1 uses the same Vault v1 and settings as v0.7.0. From v0.6.5 or earlier, note the new defaults: `~/.iris/config.json` and `~/.iris-vault`. Only `IRIS_*` variables are recognized. No old location is scanned or migrated. To reuse an existing Vault v1, choose its absolute path in **Settings → Vault** or set `IRIS_VAULT`. To reuse a v1 preferences file, set `IRIS_CONFIG`. See [upgrade and configuration](docs/guide.md#settings-and-vault-path-resolution) before sharing files with an earlier release.

## One image, two hosts

In **Folders**, conversations start in their host inbox. Want to keep related Antigravity and Codex conversations together? Choose **New folder** at the library root, then select the conversations and choose **Move to…**. Create a folder inside a host instead to keep it exclusive to that host.

Each conversation can be in only one custom folder. **Deleting a folder returns its conversations to their host inboxes without deleting any images.** [Organizing conversations](docs/guide.md#organizing-conversations) changes only the folder tree, not image origins, Overview, search filters or model access.

Antigravity and Codex can share one physical vault and config. The same screenshot occupies one blob, with both sources recorded. Aliases, Sent history, receipts and crop evidence use `(client, conversationId)`, so matching IDs on different hosts stay separate. **Deleting an image removes the vault record for everyone**, not the external file.

## Read at the right scale

| Task | Model tool |
| --- | --- |
| Archive local files or reopen a reference | `iris_inspect` |
| Search titles, projects, tags or observations | `iris_index` |
| Navigate a wide table or tall log | `iris_overview` with `single`, `fold` or `pages` |
| Check exact text, symbols or figures | `iris_crop` with original pixel coordinates |
| Browse a contact sheet, pack originals or compare revisions | `iris_sheet` with `auto`, `pack` or `diff` |
| Read or append observations | `iris_note` |

![A tall log folded into readable columns](docs/assets/compare_03_f2_fold_canvas.png)

A folded overview is for navigation. Use original pixels or unscaled regions to verify details. `verifiedScope` describes what a note claims; `cropEvidence` tracks recent delivery, not comprehension. See the [reading guide](docs/guide.md#model-tools-and-cli) and [historical comparison measurements](docs/empirical-calibration.md).

## Local by design

- Only `jpeg-js@0.4.4` and `pngjs@^7.0.0` run in production. No daemon, listening port, cloud sync or clipboard watcher. `agy-iris clip` reads once on request.
- With MCP Apps, 15 App-only tools supplement the six model tools. The single-file UI contains no vendor code or external assets.
- Run `npm test`, `npm run test:integration` and `npm run test:upgrade` from a full clone. [Offline Edge checks](docs/guide.md#offline-browser-tests) run separately.

[Guide and recovery](docs/guide.md) · [Specification](SPEC.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)
