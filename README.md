English · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="assets/logo.svg" width="56" height="56" alt="" />
</p>

<h1 align="center">IRIScope</h1>

<p align="center">
  <strong>Keep the screenshot. Give your coding agent the exact pixels it needs.</strong><br/>
  A local image library for <strong>Antigravity</strong> and <strong>Codex</strong>, with 1:1 crops, folded overviews and searchable notes.
</p>

<p align="center">
  <code>v0.7.3</code> · <code>Node.js 20+</code> · <code>MIT</code> · <code>No npm install required</code>
</p>

![IRIS Vault showing a red VS Code workspace with a blue outline around the full screenshot, a green outline around the two Python editors and matching observation notes](docs/assets/ui_mmcode_observations.png)

The **blue frame (1)** marks the full MMCode screenshot used for an overview. The **green frame (2)** marks the region the agent read at 1:1. The matching note on the right points to line 39 of `testing_utils.py`, where the timeout is set to **20 seconds**.

[Quick start](#quick-start) · [One vault, two hosts](#one-vault-two-hosts) · [Tools](#six-model-tools) · [Benchmarks](#benchmarks) · [User guide](docs/guide.md)

## Quick start

### Antigravity

With Node.js 20+ on PATH, install directly from Git:

```sh
agy plugin install https://github.com/MiraCeo/IRIScope
```

The Git and Marketplace installs use the shipped UI and codecs. No `npm ci`, build step or `node_modules` is needed. For a **local install** instead, run this from a checkout:

```sh
node scripts/install.mjs
```

Restart Antigravity, enable **IRIScope**, then open **IRIS Vault** in a conversation panel or as a full page. The plugin ID and install directory remain `agy-iris` and `~/.gemini/config/plugins/agy-iris`.

### Codex

From the checkout root, use Node.js 20+, npm and the Codex CLI to package and install the local plugin. This packages the shipped files without installing dependencies:

```sh
npm run build:codex
codex plugin marketplace add ./dist/codex
codex plugin add iriscope@iriscope-local
```

In a new chat, open **IRIS Vault** from the **+** menu in the side panel. For the full library, open **IRIScope** from Plugins. The gallery needs MCP Apps; the six model tools also work without a UI. [Windows testing, rebuilds and removal](docs/guide.md#codex)

### Try the sample log

1. Drag [`nightly-ops.png`](docs/assets/nightly-ops.png) from your checkout into the **IRIS Vault** panel. Double-click its card to open it.
2. Switch to **Model view** and locate `EVT-13` in the [three-column overview](docs/assets/ui_log_model_view.png). Return to **Original** and hold **Shift** while dragging over the event. Choose **1:1 region** to inspect it, or **Queue area** to attach it to your draft.
3. Keep just the region in the composer and ask: **“In EVT-13, which partition was behind, and by how much?”**

In Codex the attachment is a text reference with an optional thumbnail. The agent can use `iris_crop` to read the [original event at 1:1](docs/assets/ui_side_pane_region.png). The answer is **partition 11, 148 seconds**.

The queue follows Codex attachment changes and confirmed IRIS reads. If the composer is empty after sending but a card remains, [check the queue](docs/guide.md#open-iris-vault) before attaching another image.

<details>
<summary>Reproduce the same overview and crop from the CLI</summary>

```sh
node src/cli.mjs inspect ./docs/assets/nightly-ops.png --project demo
node src/cli.mjs overview 5600b5c84b93 --layout fold
node src/cli.mjs crop 5600b5c84b93 --box 21,3610,858,286
```

Open the `outputPath` from each of the last two commands. The overview is **1,964 × 1,682**; the crop is **858 × 286**. The box is `x,y,width,height` in the original image, not the folded view. The example uses a SHA-256 prefix. If it is ambiguous, use the full `sha256` returned by `inspect`.

To archive a clipboard image once and copy its Markdown reference back to the clipboard, run `node src/cli.mjs clip --format markdown --copy`. [CLI guide](docs/guide.md#model-tools-and-cli)

</details>

## One vault, two hosts

Archive a screenshot in Antigravity, then find it by title or observation in Codex. **No second import is needed.** Select the same directory in **Settings → Vault** on both hosts. You can share images and notes without sharing preferences.

![IRIS Vault: the Atlas folder and both host inboxes on the left; six conversations and twelve image cards with dimensions, formats and 1:1 badges on the right](docs/assets/ui_gallery_model_view.png)

*Two IRIS Vault views side by side in an offline test host. On the left is the vault root. On the right, a search in Atlas · Visual QA brings together six Antigravity and Codex conversations and twelve images. The demo uses ScreenSpot-Pro, V\* Bench and the sample log above.*

- **Shared:** IRIS Core preserves the original bytes and deduplicates identical files by SHA-256. Notes, sources and custom folders live in the vault.
- **Per conversation:** aliases, Sent history, read receipts and crop evidence are keyed by host and conversation ID. Sharing a vault does not merge chats.
- **Organize:** create a folder at the vault root, select conversations from either host, then choose **Move to…**. Deleting a folder returns conversations to their host inboxes. Deleting an image record removes it for everyone using that vault, but leaves the external source file alone. [Folder guide](docs/guide.md#organizing-conversations)

<details>
<summary>Vault paths and upgrades from v0.6.5 or earlier</summary>

Since v0.7.0, the defaults are `~/.iris/config.json` and `~/.iris-vault`. IRIScope does not scan or migrate old locations. If the library looks empty after an upgrade, select the existing Vault v1 directory in **Settings → Vault**.

`IRIS_CONFIG` selects a settings file. `IRIS_VAULT` overrides the saved directory and locks the directory picker. Use separate settings files and select the same vault to keep host preferences independent. [Configuration and compatibility](docs/guide.md#settings-and-vault-path-resolution)

</details>

## Six model tools

| Task | Tool | What you get |
| --- | --- | --- |
| Archive or revisit an image | `iris_inspect` | SHA-256 reference, dimensions, file locations and note status |
| Find an earlier screenshot | `iris_index` | Search by title, project, tag or observation text |
| Navigate a large image | `iris_overview` | A single overview, folded strips or ordered pages; `focusBoxes` can include 1:1 details |
| Verify small text or figures | `iris_crop` | Original pixels from one or more boxes, with stable IDs when packed together |
| Compare images | `iris_sheet` | Contact sheets, 1:1 packing or a pixel diff with paired regions |
| Record findings | `iris_note` | Searchable observations and the regions they cover |

In Codex, `iris_overview`, `iris_crop` and `iris_sheet` can return images directly alongside the JSON receipt. File paths remain available when a result is too large to inline. A folded overview helps locate details; verify them against unscaled pixels. `verifiedScope` records a note’s claim, and `cropEvidence` records recent delivery. Neither proves the answer is correct.

## Benchmarks

In a historical Antigravity test on three fixed images, the early IRIS workflow scored **345/345** versus **253/345** for the 2,000 px baseline. It used 165 image views instead of 45, but **50.8% fewer output tokens**.

| Historical input method | Correct | Image views | Output tokens | Vision + output (est.) | Total time |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,024 px paste equivalent | 85/345 (24.6%) | 45 | 513,573 | 563.2k | 3,741 s |
| 2,000 px `read_file` | 253/345 (73.3%) | 45 | 422,423 | 472.0k | 3,017 s |
| **IRIS: overviews, folds and 1:1 crops** | **345/345 (100%)** | 165 | **207,825** | **392.6k** | **1,935 s** |

Output includes reasoning. The combined figure uses estimated vision tokens, not full billing data. Elapsed time is summed across runs: despite the lower total, IRIS was slower than the 2,000 px baseline at **9 of 15 settings**.

The test used Antigravity Desktop 44.9.1 on Windows, `agy-iris` v0.2.5 with cold caches, and 15 settings across four Gemini families. Each method ran the same 23 checks on a spreadsheet, a photograph and a long log at every setting: 45 runs per method, 135 in all. **These numbers do not measure Codex performance.**

In a separate v0.3.1 test with warm caches, IRIS passed all three repetitions at every setting (1,035/1,035 checks on the same images). [Per-setting results and methodology](docs/empirical-calibration.md)

<details>
<summary>Compare the spreadsheet, small print in a photograph, and the folded log</summary>

![4K spreadsheet: a downscaled BibTeX column compared with the original and a 1:1 crop](docs/assets/compare_01_excel_4k_bibtex.png)

![V* Bench: the same small detail at different scales](docs/assets/compare_02_vstar_sign16_tiger.png)

![The same tall log as a single image and as a folded overview](docs/assets/compare_03_f2_fold_canvas.png)

</details>

## How it runs

**IRIScope** stands for *Immutable Raw Image Store for Coordinate-based Observation and Pixel Extraction*. The local store is **IRIS Vault**. IRIScope does not run a separate daemon, listen on a port, sync to the cloud or monitor the clipboard. Requested content goes to the agent through its host.

The Node runtime includes `jpeg-js@0.4.4` and `pngjs@7.0.0` in [a separate codec bundle](src/vendor-codecs.mjs) with both licenses. The **316.71 KiB** HTML interface contains no third-party code or remote assets. With MCP Apps, 15 UI-only tools supplement the six model tools. [Rebuild and verify both bundles](docs/guide.md#build-and-testing).

[Build and test](docs/guide.md#build-and-testing) · [Specification](SPEC.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
