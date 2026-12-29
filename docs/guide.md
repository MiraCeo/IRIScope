English · [简体中文](guide.zh-CN.md) · [Back to README](../README.md)

# IRIScope v0.7.3 — User guide, CLI and recovery

[IRIScope](https://github.com/MiraCeo/IRIScope) keeps the original, its sources and your observations together. The host can request a preview or exact region by reference instead of attaching another copy.

## Connect a host

Make Node.js 20+ available on PATH. The repository ships the UI and Node codecs, so Git and Marketplace installs need no `npm ci`, build or `node_modules`.

- **Antigravity:** run `agy plugin install https://github.com/MiraCeo/IRIScope`. Restart and enable **IRIScope**. The menu is **IRIS Vault**.
- **Local Antigravity deployment:** instead of the Git command, run `node scripts/install.mjs` from a checkout for a managed install at `~/.gemini/config/plugins/agy-iris`, or append `--target <dedicated-directory>`. Use a dedicated directory, not a Git checkout.
- **Codex:** use the [local Codex plugin](#codex). Do not also register the old generic stdio server; this would duplicate the tools.
- **CLI:** run `node src/cli.mjs --help` from the checkout. Examples using `agy-iris` assume that command is on PATH.

IRIS Core handles images and storage. The Host Adapter resolves the acting client from initialization, not from tool arguments. Six model tools are always available. MCP Apps on `2025-11-25` or `2026-07-28` adds 15 App-only tools and serves IRIScope UI from `ui://iris/app.html`.

## Codex

Run the commands below from the repository root. The marketplace builder packages the committed bundles without copying `node_modules`. Choose **one** install: the standard build for daily use, or the isolated Windows trial. Both use the same marketplace name, `iriscope-local`.

### Standard install

With the Codex CLI on PATH:

```sh
npm run build:codex
codex plugin marketplace add ./dist/codex
codex plugin add iriscope@iriscope-local
```

The first command builds the marketplace; the other two register it and install the plugin. The standard build does not set `IRIS_VAULT` or `IRIS_CONFIG`. Keep the registered marketplace directory in place.

**Windows: if PowerShell cannot find `codex`**, locate the CLI bundled with the installed Codex app:

```powershell
$pkg = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
if (-not $pkg) { throw 'OpenAI.Codex package not found.' }
$exe = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Bundled CLI not found.' }
& $exe plugin --help
```

In the same PowerShell session, substitute `& $exe` for `codex` in each CLI command, including removal. For example: `& $exe plugin marketplace add ./dist/codex`.

### Isolated Windows trial

Instead of the standard install, run `& .\scripts\try-codex.ps1 -Install` in PowerShell. It tries the bundled CLI first, then PATH. To specify the CLI yourself, append `-CodexPath "C:\path\to\codex.exe"`. Omit `-Install` to build only. Installation stops if `iriscope-local` is already registered.

Each trial creates a separate `dist/lab-…/` directory with `market/`, settings at `settings/config.json` (`IRIS_CONFIG`) and a test vault at `vault/` (`IRIS_VAULT`). The vault override locks the directory picker for this plugin. Keep the entire trial directory while in use. Do not clear `dist/` to upgrade.

### Open IRIS Vault

In a new thread, choose **+ → IRIS Vault** in the side panel to attach images. For the full library, open **IRIScope** from Plugins. Neither requires the model to call an App-only tool.

Drop or paste an image in the panel. Attach it with + or select a region. The text block carries a reference, dimensions or original coordinates. A thumbnail may appear in presentation metadata. Use `iris_overview`, `iris_crop` or `iris_sheet` to see pixels. When inlining is unavailable or over budget, follow the existing JSON file routes.

**After sending or removing an attachment:** Codex can notify IRIS that some or all attachments have left the composer. The panel removes only the matching acknowledged cards, even after a round trip to another conversation. Removing a card does not mark it as read. Without a notification the panel also checks for matching tool receipts, normally every four seconds while visible. A read of one region does not clear the other regions.

**Attached** means the composer accepted the reference. It does not mean the message was sent. If there is neither a host notification nor a matching read, the draft stays in the queue. Check the composer before adding another image. If all remaining cards are obsolete, use **Clear** in the queue; otherwise remove just the obsolete cards. This does not delete the stored originals.

### Rebuild or switch installs

1. After updating the checkout, build the standard marketplace into a **new** directory, for example `npm run build:codex -- --out ./dist/codex-next`. The builder refuses to overwrite a nonempty directory.
2. Note the active vault and settings paths, finish uploads and resolve drafts. Remove the previous plugin and marketplace as described below.
3. Register the new directory with `codex plugin marketplace add ./dist/codex-next`, then run `codex plugin add iriscope@iriscope-local`. Reopen the panel in a new thread; restart Codex if it still shows the previous build. Check **Settings → Vault** before adding images.

### Uninstall

Only run these commands when removing the current install or switching builds. Remove the plugin first, then the marketplace. Keep any vault and settings you want to reuse.

```sh
codex plugin remove iriscope@iriscope-local
codex plugin marketplace remove iriscope-local
```

## Settings and vault path resolution

**Upgrading from v0.7.0–v0.7.2:** keep the same vault and configuration. Neither needs conversion. Opening or verifying the vault does not create a folder file.

**Upgrading from v0.6.5 or earlier:** note the absolute path of the vault you want to keep. The new defaults apply on every OS. Previous paths and environment names are not consulted. A newly empty gallery does not mean your images were deleted.

1. In **Settings → Vault**, preview the existing Vault v1 directory and confirm. Alternatively, set `IRIS_VAULT` in the server environment before launch. A launch override locks the directory setting but does not make the vault contents read-only.
2. To use an existing v1 preferences file, set `IRIS_CONFIG` to its absolute path. To synchronize vault selection, use the same config file in both hosts without a vault override. Explicit CLI `--vault` or tool `vaultDir` wins over `IRIS_VAULT`, then saved `vaultDir`, then the default. Overrides are never saved.
3. Finish uploads, resolve pending receipts and send or clear drafts before switching. Preview an absolute local directory that supports hard links. Confirm creation for a missing directory. Switching reloads the gallery without copying or moving data. Changes affect other hosts using this config. Refresh on `VAULT_CHANGED`, even if you switched back to the previous location.

| Runtime environment (`IRIS_*` only) | Default without other settings |
| --- | --- |
| `IRIS_CONFIG` | `~/.iris/config.json` |
| `IRIS_VAULT` | `~/.iris-vault` |
| `IRIS_OVERVIEW_MAX_SIDE` | 2000 px (256–2000) |
| `IRIS_MAX_CROPS` | 120 |
| `IRIS_MAX_CROP_BYTES` | 268435456 (256 MiB) |
| `IRIS_MAX_THUMBS` | 500 |
| `IRIS_MAX_THUMB_BYTES` | 134217728 (128 MiB) |
| `IRIS_PREWARM` | Enabled; set to `0` to disable |

Restart the server after changing its environment. **Settings → Cache** shows the effective budgets. Overviews, pages, crops and sheets share the crop budget, including checksums. The thumbnail budget is separate.

### `config.json` v1

A saved file has a managed revision. Missing optional settings take their defaults without a rewrite. On conflict, reopen Settings before saving again.

| Field | Values and defaults |
| --- | --- |
| `schemaVersion` | `1` |
| `revision` | Positive integer in a saved file; managed by IRIS to detect concurrent edits. |
| `vaultDir` (optional) | Absolute directory; omitted until selected. |
| `locale` | `"auto"` (default: Chinese for `zh*` hosts, otherwise English), `"zh"`, `"en"`. |
| `hoverDwellMs` | `0` (off), `200`, `400` (default), `800`. |
| `gridSizeGlobal` (optional) | Full-page Grid: `"small"`, `"medium"` (default), `"large"`. |
| `gridSizeAux` (optional) | Side-pane Grid: `"small"`, `"medium"` (Balanced, default), `"auto-4l"` (Clarity first), `"large"`. |
| `showSeconds` (optional) | `true` (default) or `false` for gallery times and generated names. |
| `onboardingDismissed` (optional) | `false` (default) allows the guide to open on an empty vault. `true` disables automatic opening. |

### Sharing and downgrades

**The vault determines which images are shared; the config determines which preferences are shared.** For independent preferences, set a different `IRIS_CONFIG` in each server environment and select the same vault directory in both hosts. Deleting an image record affects every host using that vault, even with separate configs. The external source file is not deleted.

The physical vault stores one immutable original per SHA-256 in `blobs/`. Source and note records live in `notes/`, not in the rebuildable `index.json`. Two hosts can reuse the same image. Aliases, Sent, receipt watermarks and crop evidence distinguish `(client, conversationId)` within the vault.

The optional `conversation-aliases.json` and `conversation-history.json` stay at schema v1. A missing `client` means Antigravity (`agy`). IRIS omits it for Antigravity and writes it for every other host, including history-clear markers. Earlier readers accept Antigravity-only files but can reject mixed-host files. Back up the vault and config **before** sharing with another host; do not use an older writer on mixed files. For v0.6.1 or earlier, also switch `gridSizeAux` away from `"auto-4l"` before downgrading.

## Using IRIS Vault

1. **Browse Folders.** The full page starts at the library root. Conversations start in their host inbox. The side pane opens the current conversation; go up one level to its custom folder or host. Home returns to the current conversation.
2. **Find an image.** Root search includes custom folders, hosts, conversations and Unlinked folders. Within a host, search its remaining images and conversations, including those in its subfolders. A single image can be linked on Antigravity and unlinked on Codex. Projects are filters, searchable metadata and an Overview grouping, not folders. Space-separated terms must all match.
3. **Read Details.** Open a source or observation to visit that host’s conversation without switching your active chat. Use the wheel or double-click to zoom, drag to pan, and Shift-drag for a region. Click an observation badge to inspect its note. Back restores the gallery. Model view previews the route and prompt; it does not send the image.
4. **Attach from the side pane.** Drop, paste or pick images up to 100 MiB each. Add a whole image with **＋** or choose **Queue area**. Reorder up to eight entries. The composer uses host context updates where supported. Changes to navigation alone never change the recipient.

### Organizing conversations

1. **Create.** In **Folders**, clear search and filters. At the root or inside a host inbox, click **New folder** (an icon on narrow screens) or right-click empty space. Use a name of up to 80 characters, unique within that parent ignoring case. Custom folders cannot contain other folders.
2. **Move.** Select 1–64 conversation cards, without including images or folders. Right-click or use **Move to…** in the selection bar. Each conversation has at most one custom folder. For example, moving an Antigravity conversation to **Vault → Work** removes it from that host’s tree. Moving it to **Vault → Antigravity → Work** keeps it in that host’s search and image count. For a selection spanning several hosts, choose a root folder or **Return to original host inbox**.
3. **Drag.** In either view, drag conversations onto an eligible folder. Drop a filed conversation on its original host card or host breadcrumb to return it to that inbox. Ctrl/Cmd+C, V and X do not copy, paste or cut folders or conversations.
4. **Rename or delete.** Click the pencil on the card or breadcrumb, slow-click the title, press F2 or use the card menu. For **Delete folder**, check the name and parent before confirming; **Cancel** has focus. This returns all conversations to their original host inboxes and removes only the folder, never images, notes, aliases or Sent history.

Custom folders appear first. Empty folders and emptied host inboxes remain available without filters. Each folder counts distinct images, so one image linked to several conversations counts just once in that folder. **Overview**, **All images**, client filters, Details and the model tools still use the original sources.

The vault shares its folder layout in `conversation-folders.json` (up to 256 folders and 8,192 assignments, 4 MiB total). Include it in backups. If someone else changes the layout, **Refresh** and review the result before saving again or reselecting conversations. An older server may provide browsing without folder controls.

### Selecting and opening cards

In both views, **click once to select** an image or folder. Selection is immediate and does not fetch details or change the composer. **Double-click, double-tap or press Enter** to open the image or enter the folder. The Details shortcut, file reveal, Quick delete, GIF play and conversation pencil still take one click.

| Action | Mouse or keyboard |
| --- | --- |
| Select several cards | Drag from empty gallery space. Ctrl/Cmd-click toggles a card; Shift-click selects a range in display order. Ctrl/Cmd+Shift-click adds a range. |
| Move or extend | Use the arrow keys to move between cards, or Shift+Arrow to extend. |
| Search | **/** focuses search. **Ctrl+F** or **Cmd+F** also selects the query. |
| Navigate Folders | Alt+← / Alt+→ go back / forward; Alt+↑ goes up. On macOS use `Cmd+[` / `Cmd+]` and `Cmd+↑`. |
| Select the page or clear it | Ctrl/Cmd+A selects all cards on the current page. Click empty space to clear. Right-click empty space for these commands and **Refresh current view**. |
| Space | Full page: toggle selection of the active card. Connected side pane: add missing whole images to the queue, or remove them if all are already queued. |
| Rename or review deletion | F2 renames one image, conversation or custom folder. Delete or `Cmd+Backspace` opens a confirmation for one custom folder or for selected image records. |

Clearing a conversation alias restores the automatic name without changing the ID. Host and Unlinked folders cannot be renamed. In Details, edit the user title, summary, tags or projects. Model updates preserve a nonempty user-written summary.

### Reuse sent items

With two hosts writing to the same vault, IRIS briefly retries a busy history lock. Update both hosts to get this behavior on both sides. If the lock stays busy, affected Sent pointers may remain local to the process until it exits. A missing pointer after a restart does not mean that the original or its notes were deleted.

**Sent** groups up to 64 recent confirmed reads by image. Choose **↺ Add** for the whole image, **↺ Area** for one selection, or **Areas** to choose among several. A restart restores saved pointers, not the queue or delivery evidence. **Clear this chat** affects only the current host and conversation. **Health & Logs → Clear all sent history** affects all hosts in the vault. Neither deletes drafts, originals or notes.

### Background pre-warming

After host confirmation, IRIS may prepare overviews, crops and packs using free cache space only. **Cold ↻** retries one item or its entire group without resending the draft. Warming, browsing and local previews do not count as model reads.

### Vault controls and deletion

**Quick delete** and **Delete record** show the same impact preview. Check all affected sessions and their aliases. Reviewed records, custom titles or multiple conversations or projects may require a second confirmation. Deletion removes the vault copy and its notes **for every host**, not the external source. There is no CLI or model delete command. A new association can invalidate the preview (`DELETE_CONFLICT`); review it again. Refresh on `SNAPSHOT_EXPIRED` after an external rename or deletion. A deleted record returns `IMAGE_NOT_FOUND` in Details.

## Model tools and CLI

| Model-visible tool | Purpose |
| --- | --- |
| `iris_inspect` | Archive local paths (1–20 items) or inspect references. [Check note coverage](#checking-note-coverage) and reuse verified observations before reading pixels. |
| `iris_index` | Find past images by metadata, `[since, until)` time range, or observation text. Continue with `nextCursor` until `null`. After deletion, restart an expired query (`CURSOR_EXPIRED`). |
| `iris_sheet` | [Browse or compare images](#comparing-images) in equal cells, pack whole images at 1:1, or highlight pixel changes between two versions. |
| `iris_overview` | Build a `single` overview with optional 1:1 details, a `fold` navigation canvas or ordered `pages`. |
| `iris_crop` | Read 1:1 native-resolution regions (boxes or grid, max 32 tiles). The [crop receipt](#reading-a-crop-receipt) maps request IDs to unrotated original pixel coordinates. For path imports, `client`, `project` and `conversationId` record the source. |
| `iris_note` | Read a note or batch-append 1–32 observations with evidence level (`overview` / `verified-1:1`) and coordinates. |

For new AI titles, summaries and observations, the agent is asked to use the language you request, or the language of your conversation by default. Switching the interface language does not translate existing notes. For example, you can ask for an English note in a Chinese conversation while keeping identifiers and quoted text unchanged.

The model tools reject unknown arguments (`additionalProperties: false`). Omit unused fields. For example, `iris_index({query:"invoice April"})` searches metadata. Add `includeObservations:true` to search notes too. Each result page fits in 8,000 UTF-8 bytes. The returned `ref` is a vault-unique SHA prefix and may be longer than the viewer’s 12-character short ID.

```sh
node src/cli.mjs inspect ./table.png --project report
node src/cli.mjs index --project report
node src/cli.mjs overview SHA_OR_PREFIX --focus-box 0,0,320,180 --focus-box 320,180,320,180
node src/cli.mjs overview SHA_OR_PREFIX --layout fold --overlap 120
node src/cli.mjs crop SHA_OR_PREFIX --box 0,0,320,180 --box 320,180,320,180
node src/cli.mjs crop SHA_OR_PREFIX --grid 2x2 --no-pack
node src/cli.mjs verify
```

Replace `SHA_OR_PREFIX` with the returned `sha256` or a unique prefix (8–64 hex characters). The 12-character `shortId` may be ambiguous. Only original pixels or pixel-exact derivatives qualify for `verified-1:1`. Supported JPEGs and non-interlaced 8-bit PNG support local pixel operations within decode budgets (≤64 MP, ≤100 MiB); other supported originals can still be archived.

Stop if the overview is legible for the task. For wide images and long strips, `layout:"auto"` weighs canvas fill and scale gain when choosing a single view or 2–6 folded strips. A fold is navigation only, never 1:1 evidence. Request `layout:"pages"` for continuous reading or use `iris_crop` for unclear details. Keep supplied boxes exact; for new boxes, group nearby targets with generous margins. Default `overlap` is 120 source pixels for `overview --layout fold`, 120 output pixels for `overview --layout pages`, and 60 source pixels for `crop`. A crop grid expands on both sides of each internal boundary.

CLI `index`, `note --read` and `verify` are read-only. `iris_index` also takes no lock and writes no logs. For deep searches, follow `nextCursor` even after an empty page. Inspect each batch item’s `ok` and `overviewError`; use the SHA rather than repeating an import if a preview failed.

### Clipboard shortcuts

Copy a bitmap (for example, a screenshot) or 1–20 local image files. Run one of these commands once per selection. Replace `agy-iris` with `node src/cli.mjs` in a checkout.

```sh
agy-iris clip --project report --tag chart
agy-iris clip --format markdown --copy --user-title "April totals"
agy-iris clip --overview --format ref
```

`clip` is CLI-only. It prefers files over a bitmap (up to 100 MiB), accepts no path arguments and never watches the clipboard. UNC and device paths, remote URIs and invalid file URIs count as failures, not skipped entries. For fast shortcuts the default is **no overview** (`--no-overview`). With `--overview`, select at most 3 entries; only supported images get previews. You can also set `--vault`, `--client` and `--conversation-id`. The source is automatic; `--via` is for `inspect` only.

`--copy` writes only on full success (paths for JSON). A changed clipboard on Windows or macOS cancels copy-back. On Linux use `wl-paste`/`wl-copy` or `xclip`. Exit `1` includes partial imports and copy failures: check the report rather than importing again. Displaying a local card does not attest to a model read.

### Overview with 1:1 details

For a large screenshot, try `iris_overview({ref,focusBoxes:[{x:0,y:0,w:320,h:180}]})`. Supply 1–8 boxes in original, unrotated pixels with `layout:"auto"` or `"single"` (CLI: repeat `--focus-box x,y,w,h`). Use `"single"` to prevent automatic folding. Each box must intersect the image.

- **`composite:"overview-focus"`:** Read `outputPath`. Match each numbered detail to `focusRegions[].readId` in request order. Use `dst` to find it on the canvas and `region` for notes. Only checked 1:1 details qualify for `verified-1:1`, never the scaled overview. In a connected conversation, confirmed MCP delivery counts the whole image and each distinct delivered region separately for the queue and Sent.
- **`focusFallback:true`:** A direct original, native overview, automatic fold or insufficient space leaves **all** boxes unpacked. Only the whole image counts as read. For a separate crop on a supported image, pass `unpackedFocusBoxes.map(b => b.region)` as `boxes` to `iris_crop`.

### Comparing images

```js
iris_sheet({project:"report", query:"invoice April"})  // browse by index filters
iris_sheet({cursor:nextCursor, grid:"2x2"})             // next four, with larger cells
iris_sheet({refs:["bfb9471e","74aa1d38"], grid:"pack"}) // compare two saved images
iris_sheet({refs:["bfb9471e","74aa1d38"], grid:"diff", threshold:0}) // exact comparison
```

Use existing SHA references, not paths. Browse defaults to 12 items. Equal cells are previews only; `grid:"pack"` preserves original scale. Only explicit pack reads confirmed in a linked session can consume queue items and add to Sent. `diff` compares ordered before/after images, tolerating a per-channel RGBA delta of 8 by default. Check `sizeMismatch` and `orientationMismatch`. Only the paired 1:1 regions in `packedDiffRegions` can establish coverage, separately for each image.

### Reading a crop receipt

Choose `boxes` or `grid`. Each box or row-major grid cell gets a request ID: if the second splits into `#2.1` and `#2.2`, the next is still `#3`. Match `readId`, not the sheet-local `slot`. Read `outputPath` or `cropsDir/file`, relative to the vault if `relativeToVault:true`. With `pack:false` or `--no-pack`, read separate PNGs.

```json
{
  "packedRegions": [
    {"slot":"#1","readId":"#1","region":{"x":0,"y":0,"w":320,"h":180},"dst":{"x":16,"y":36,"w":320,"h":180}},
    {"slot":"#2","readId":"#2","region":{"x":320,"y":180,"w":320,"h":180},"dst":{"x":360,"y":36,"w":320,"h":180}}
  ]
}
```

Write notes with `region` in original, unrotated coordinates. Use `dst` only to locate a tile on the sheet.

### Checking note coverage

`noteStatus: "verified-1:1"` means at least one such observation exists, not that it covers the whole image. A single-image `iris_inspect` result and `iris_note` read or write receipts report `verifiedScope` for **all** such observations in the note, counting overlaps once:

| `verifiedScope` | Meaning |
| --- | --- |
| `none` | No `verified-1:1` observations. |
| `partial` | Some pixels remain uncovered. `verifiedAreaRatio`, when present, rounds down to four decimal places and can be zero for tiny regions. |
| `full` | The note claims the entire image explicitly (`verifiedScopeSource: "explicit"`) or its regions cover the image (`"union"`). |
| `unknown` | The extent cannot be determined reliably. Do not assume full coverage. |

Batch inspection omits scope for verified items. Check just the relevant SHA with `iris_inspect({paths:[ref]})` or read the note with `iris_note({ref,action:"read"})`. Scope is not a new `noteStatus`: automatic overviews still skip `verified-1:1` images, even for `partial` or `unknown`. For details missing from the note, request `iris_overview({ref})` or `iris_inspect({paths:[ref],overview:true})`, then crop as needed.

Scope measures the note’s claims, **not** pixel delivery. Even `full` can coexist with `cropEvidence: "unverified"`.

For images that cannot be read losslessly in one pass, a new `verified-1:1` observation carries `cropEvidence`: `covered` means the server delivered matching 1:1 crops, `focusRegions`, pixel-exact page cores, exact packed images or paired diff crops for that area in the same server session, host and conversation within 15 minutes. `unverified` means coverage could not be established. Neither proves that a claim is correct, and missing evidence does not block saving.

## Build and testing

For development, run `npm ci` in a full clone. Use `npm run build:codecs` and `npm run build:app` to regenerate the bundles. To verify the shipped bytes **without rewriting them**, run:

```sh
node scripts/build-codecs.mjs --check
node scripts/build-app.mjs --check
```

`src/vendor-codecs.mjs` bundles `jpeg-js@0.4.4` and `pngjs@7.0.0` with their licenses (256 KiB limit). The browser App has a separate 320 KiB release limit and contains no SDK, Zod or other vendor bytes.

Run `npm test`, `npm run test:integration` and `npm run test:upgrade` separately or use `npm run test:all`. Each suite isolates the home, vault and config. The Git runtime test exercises PNG/JPEG tools and the image worker with no ancestor `node_modules`. Four parallel upgrade suites cover 38 manifest releases, 27 vault writers and two pre-manifest cases (121 total). The three most recent baselines are v0.7.0, v0.7.1 and v0.7.2.

### Offline browser tests

Set `IRIS_PLAYWRIGHT` to the local Playwright package directory and `IRIS_CHROMIUM` to the Edge executable. Build first. These tests use isolated mock hosts, not an installed plugin.

```sh
node test/browser/delete-governance.mjs
node test/browser/edge-gallery.mjs
node test/browser/edge-pointer.mjs
node test/browser/edge-ux-check.mjs
```

## Recovery and troubleshooting

- **Version notice or missing Settings:** restart the host to load the matching MCP server. Older servers still serve the gallery, viewer, and uploads; unsupported Settings stay hidden.
- **Settings conflict or invalid config:** reopen Settings after a concurrent edit. Back up malformed or newer-schema config files before repairing them. Reconnect disconnected storage or pick the intended vault in Settings.
- **Uncertain upload status:** click **Check archive status** on the upload row to re-verify the same upload ID without re-uploading or duplicating counts. On `VAULT_BUSY`, wait for other writers to finish. `UPLOAD_RECEIPT_STALE` means the old receipt no longer proves that record exists. It cannot reattach a later import.
- **Verification:** `node src/cli.mjs verify` is read-only. Inspect the JSON on stdout even on exit 1: a missing vault (`VAULT_NOT_FOUND`) or unsafe managed entry (`UNSAFE_VAULT_ENTRY`) produces `ok:false` and `errors`. Configuration and root-path safety failures go to stderr instead.
- **Custom folders:** `FOLDERS_INVALID` in verification warnings means the layout is malformed. The gallery falls back to the host tree without overwriting the file. Stop writers and back up the file before restoring a known good copy. Rebuilding the image index does not restore folder assignments. `FOLDERS_UNREADABLE` or `UNSAFE_VAULT_ENTRY` fails verification. If a write reports `folderCommitted:true` and `dirSyncFailed:true`, the replacement took place; check the result and storage rather than repeating the operation.
- **Sent history:** A missing file is normal. `HISTORY_INVALID` in `warnings` means the file contents are invalid. Verification and ordinary reads do not replace them. Back up the file first; only **Clear all sent history** can reset a malformed regular file, discarding every conversation’s history. `HISTORY_UNREADABLE` or `UNSAFE_VAULT_ENTRY` fails verification instead. Resolve access or file safety issues offline before trying again.
- **History clear failed:** On `CONVERSATION_REQUIRED`, reconnect to the intended conversation. For `HISTORY_WRITE_FAILED` with `committed:true` and `dirSyncFailed:true`, the file was replaced but directory sync failed. Keep the receipt and verify the result instead of repeating the clear.
- **Recovery before retry:** Check `lockReleased:false` first. Stop all processes using the vault and resolve stranded locks offline before `rebuild-index`. Preserve the receipt. Do not retry automatically if `pendingRecovery:true` or `retryable:false`. For `CACHE_BUSY`, `OUTPUT_EXPIRED` or `RENDER_FAILED`, retry rendering only when retryable and `retryBy:"sha256"`: use the returned SHA after any `retryAfterMs`, never the original path.
- **Index drift:** stop all writers and back up the vault. Run `node src/cli.mjs verify`. If originals and notes are intact while `index.json` is missing or stale, run `node src/cli.mjs rebuild-index` and verify again. Never delete `.pending/` manually; remove stale `.vault.lock` offline only after all CLI/MCP processes have stopped.
- **Unexpected hard links:** on `HARDLINK_REPAIR_REQUIRED`, stop all processes using the vault, back it up and inspect the affected paths. Neither verification nor a normal index rebuild repairs links. After confirming the files are trustworthy, run `node src/cli.mjs rebuild-index --repair-links` and then `node src/cli.mjs verify` against the same vault. Link repair cannot recover corrupted bytes; restore a verified copy if content checks fail.
- **Interrupted deletion:** `DELETE_PENDING` blocks normal reads. Stop all writers, back up the vault, resolve stranded locks offline, then run `node src/cli.mjs verify` → `node src/cli.mjs rebuild-index` → `node src/cli.mjs verify`. Verification is read-only. Rebuild preserves an intact pair or finishes cleanup after the original was removed. If `deleteCommitted:true`, **do not repeat the delete**, even with `pendingRecovery:true`. On `DELETE_RECOVERY_REQUIRED`, preserve the scene and reconcile it with a backup; do not discard the index or intent.

### Interrupted deployment

Local installations managed by `scripts/install.mjs` (including upgrades from v0.1.3–v0.7.2) keep `.agy-iris-manifest.json`. Modified or unmanaged files block replacement. Retain the verified migration backup under `.agy-iris-backups` for v0.1.2.

A first install to a missing directory uses one rename, then syncs the parent directory where supported. Replacing an existing directory, even an empty one, uses two renames: old target to `previous`, then `next` to target. This is not an indivisible swap. The parent’s `.agy-iris-deploy-<hash>.tx.json` records the atomic replacement. A Windows in-place fallback is possible only if the first rename fails with `EBUSY` or `EPERM`, the old target is still intact, `previous` is absent and the installer has safely removed its own prepared transaction.

In-place upgrades remove authorized obsolete files, prune empty directories deepest first, then commit the manifest. For v0.1.2 only the backed-up codec trees and a recognized npm lock qualify. Rollback recreates the directory tree before restoring files. Interrupted pruning can be `partial`; an early missing directory or a re-created `node_modules` after commit is a `conflict`.

If stdout reports `published:true` but cleanup or lock release failed, **do not publish again**. Keep the receipt and the remaining files. After a hard exit, first confirm that all installers have stopped. Preserve the evidence, then move any stale deployment lock aside offline. Run the installer with the **same target**. An existing transaction triggers diagnosis only, even when the target is absent. The installer exits with a nonzero status and reports the diagnostic `phase` as JSON on stderr:

| Diagnosis | Offline action |
| --- | --- |
| `unchanged` | The old installation is intact. Verify and set aside the transaction and staging directory before retrying. |
| `partial` | The old directory was moved, or an in-place sync stopped partway. Restore only from the verified `backupPath` and check the result before cleanup. |
| `committed` | The new files match the plan. Finish cleanup only; do not roll back. |
| `conflict` / `invalid` | The files changed unexpectedly or the evidence is insufficient. Preserve everything for manual inspection. |

See the [specification](../SPEC.md) for the storage, protocol and publication contracts.
