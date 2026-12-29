import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { planOverviewLayout } from "../src/imaging.mjs";
import { sleepSync } from "../src/shared.mjs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import { PNG } from "../src/vendor-codecs.mjs";
import { InvalidParamsError, MAX_INLINE_BYTES, TOOLS, executeTool, serializePages } from "../src/mcp-server.mjs";
import { boundedJson, initParams, fixture, session, delayedClock } from "./fixtures/mcp-fixtures.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "src", "mcp-entry.mjs");

test("inspect: 3-state preview policy, verified reuse, SHA deduplication and no second ingest", (t) => {
  const { png, vaultDir, inspect, call } = fixture(t);
  const large = png("large", 2560, 1280); // 2:1, folding does not improve scale enough
  const copy = path.join(path.dirname(large), "copy.png");
  fs.copyFileSync(large, copy);
  const small = png("small", 120, 60);
  const probe = t.mock.method(IrisVault.prototype, "probeLocalFile");
  const decode = t.mock.method(PNG.sync, "read");
  assert.throws(() => inspect([large, large, small, copy], true), InvalidParamsError);
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(fs.existsSync(vaultDir), false);
  const batch = inspect([small, large]);
  assert.ok(batch.every(i => !i.overviewPath));
  assert.equal(inspect([batch[0].sha256])[0].overviewPath, undefined);
  assert.equal(inspect([large], false)[0].overviewPath, undefined);
  assert.equal(decode.mock.callCount(), 0);
  const [first] = inspect([large]);
  assert.equal(probe.mock.callCount(), 4);
  assert.equal(first.seenCount, 3);
  assert.equal(first.isLongStrip, false);
  assert.equal(first.overviewCached, false);
  assert.equal(first.overviewLayout, "single");
  assert.equal(first.pixelExact, false);
  assert.equal(first.maxNoteLevel, "overview");
  assert.equal(first.overviewStrategy, "rational-area-3_4");
  assert.equal(first.overviewSize, "1972x988");
  assert.ok(fs.existsSync(first.overviewPath));
  assert.match(first.recommendation, /overviewPath/);
  assert.equal(inspect([first.shortId])[0].overviewCached, true);
  assert.equal(decode.mock.callCount(), 1);
  call("iris_note", { ref: first.sha256, level: "verified-1:1", content: "text", full: true });
  assert.equal(inspect([first.shortId])[0].overviewPath, undefined);
  const cacheVisits = t.mock.method(IrisVault.prototype, "pruneCrops");
  const forced = inspect([first.sha256, copy, small], true);
  assert.equal(forced.length, 3);
  assert.equal(forced[0].overviewPath, first.overviewPath);
  assert.equal(forced[1].overviewPath, first.overviewPath);
  assert.equal(forced[2].overviewStrategy, "native-1:1");
  // Warm SHA: preflight + touch. Cold SHA: preflight, reserve encoded bytes, then touch.
  assert.deepEqual(cacheVisits.mock.calls.map(c => c.arguments[1].touch), [false, true, false, false, true]);
  assert.ok(cacheVisits.mock.calls[3].arguments[1].pendingBytes > 64);
  assert.equal(decode.mock.callCount(), 2);
  const { note } = call("iris_note", { ref: first.sha256 });
  assert.deepEqual(note.originalNames, ["large.png", "copy.png"]);
  const compact = call("iris_inspect", {
    paths: [first.sha256, first.shortId, small], overview: true, tags: ["长".repeat(9000)],
  });
  assert.equal(compact.truncated, true);
  assert.equal(compact.items.length, 3);
  assert.ok(compact.items.every(item => fs.existsSync(item.overviewPath)));
});

test("forced inspect protects cached and new previews beyond the grace window, then refreshes both", (t) => {
  const { png, inspect } = fixture(t, 2);
  const files = [3100, 3200, 3300].map(w => png(String(w), w, 16));
  const [warm] = inspect([files[0]], true);
  const original = IrisVault.prototype.inspectRecord;
  const old = new Date(Date.now() - 60_000);
  const lockStates = [];
  t.mock.method(IrisVault.prototype, "inspectRecord", function (...args) {
    lockStates.push(this._lockDepth);
    const result = original.apply(this, args);
    // Model an inter-item delay longer than the ordinary 5s protection without sleeping.
    for (const name of fs.readdirSync(this.cropsDir)) fs.utimesSync(path.join(this.cropsDir, name), old, old);
    return result;
  });
  const [first, second, third] = inspect(files, true);
  assert.deepEqual(lockStates, [0, 0, 0]);
  assert.equal(first.overviewPath, warm.overviewPath);
  assert.equal(first.overviewCached, true);
  assert.equal(second.overviewCached, false);
  assert.equal(third.overviewPath, undefined);
  assert.match(third.overviewError, /maxCrops|quota|capacity/i);
  assert.ok(fs.existsSync(third.blobPath) && fs.existsSync(third.notePath));
  for (const item of [first, second]) {
    assert.equal(item.overviewLayout, "fold");
    assert.equal(item.foldAxis, "x");
    assert.equal(item.maxNoteLevel, "overview");
    assert.ok(Date.now() - fs.statSync(item.overviewPath).mtimeMs < 5000);
  }
  const filesInCache = fs.readdirSync(path.dirname(first.overviewPath));
  assert.equal(filesInCache.filter(file => file.endsWith(".png")).length, 2);
  assert.equal(filesInCache.filter(file => file.endsWith(".png.sha256")).length, 2);
});

test("inspect: a long strip kept as single reuses overviewPath and reserves pages for reading", t => {
  const { png, inspect, call } = fixture(t);
  const [metadata] = inspect([png("narrow", 30, 2100)], false);
  assert.equal(metadata.isLongStrip, true);
  assert.equal(metadata.overviewPath, undefined);
  assert.match(metadata.recommendation, /iris_overview for navigation/);
  assert.match(metadata.recommendation, /Stop if legible for the task/);
  const [item] = inspect([metadata.shortId]);
  assert.equal(item.isLongStrip, true);
  assert.equal(item.overviewLayout, "single");
  assert.ok(fs.existsSync(item.overviewPath));
  assert.match(item.recommendation, /^Read overviewPath/);
  assert.doesNotMatch(item.recommendation, /iris_overview for navigation/);
  assert.match(item.recommendation, /iris_overview\(layout:"pages"\)/);
  const pages = call("iris_overview", { ref: item.shortId, layout: "pages" });
  assert.equal(pages.pixelExact, true);
  assert.equal(pages.count, 2);
});

test("inspect: strip threshold excludes ruler margins; forced decode failures keep the archive", (t) => {
  const { tmp, png, inspect, call } = fixture(t);
  const strip = png("strip", 160, 3200);
  const horizontal = png("wide", 4000, 90);
  for (const [file, axis] of [[strip, "y"], [horizontal, "x"]]) {
    assert.equal(inspect([file], false)[0].overviewPath, undefined);
    const [item] = inspect([file]);
    assert.equal(item.isLongStrip, true);
    assert.equal(item.overviewLayout, "fold");
    assert.equal(item.foldAxis, axis);
    assert.equal(item.strips.length, item.foldCount);
    assert.equal(item.readingBands.length, item.pageCount);
    assert.equal(item.pagesPixelExact, true);
    assert.equal(item.pixelExact, false);
    assert.equal(item.maxNoteLevel, "overview");
    assert.match(item.recommendation, /Stop if legible for the task\. Fold is overview only, never verified-1:1\./);
    assert.match(item.recommendation, /For full reading: iris_overview\(layout:"pages"\) \(1:1\)/);
    assert.ok(fs.existsSync(item.overviewPath));
    assert.ok(!fs.readdirSync(path.dirname(item.overviewPath)).some(name => name.includes("_pg1_")));
    const fold = call("iris_overview", { ref: item.shortId, layout: "fold" });
    assert.equal(fold.outputPath, item.overviewPath);
    assert.deepEqual(fold.strips, item.strips);
    assert.deepEqual(fold.readingBands, item.readingBands);
  }
  // 1/2 BOX yields a short content side of exactly 499 and 500.
  const border = inspect([png("under", 3840, 998), png("at", 3840, 1000), png("direct", 2000, 1)]);
  assert.deepEqual(border.map(i => i.isLongStrip), [true, false, false]);
  const bad = path.join(tmp, "damaged.png");
  fs.writeFileSync(bad, fs.readFileSync(strip).subarray(0, 33)); // valid IHDR, no pixels
  const gif = path.join(tmp, "header.gif");
  fs.writeFileSync(gif, Buffer.from("47494638396100104000000000", "hex"));
  const [broken, unsupported, forced] = inspect([bad, gif, strip], true);
  assert.ok(broken.overviewError);
  assert.ok(fs.existsSync(broken.blobPath));
  assert.equal(call("iris_note", { ref: broken.sha256 }).note.sha256, broken.sha256);
  assert.equal(unsupported.pixelOpsSupported, false);
  assert.doesNotMatch(unsupported.recommendation, /iris_overview|iris_crop/);
  assert.equal(unsupported.overviewPath, undefined);
  assert.equal(unsupported.overviewError, undefined);
  assert.ok(fs.existsSync(forced.overviewPath));
  process.env.IRIS_OVERVIEW_MAX_SIDE = "1024";
  const [threshold, below] = inspect([png("three", 2100, 700), png("below", 2100, 701)]);
  assert.equal(threshold.isLongStrip, true);
  assert.equal(below.isLongStrip, false);
});

test("fold differentiates scaled pages and page limits; crop keeps user boxes exact", t => {
  const { png, inspect } = fixture(t);
  process.env.IRIS_OVERVIEW_MAX_SIDE = "512";
  const [scaled] = inspect([png("scaled", 530, 3900)]);
  assert.equal(scaled.pagesPixelExact, false);
  assert.match(scaled.recommendation, /never verified-1:1.*\(scaled\)\./);
  process.env.IRIS_MAX_CROPS = "1";
  const [limited] = inspect([scaled.sha256]);
  assert.equal(limited.bandsOmitted, true);
  assert.match(limited.recommendation, /never verified-1:1\. Page limit exceeded\./);
  assert.doesNotMatch(limited.recommendation, /layout:"pages"/);
  assert.match(TOOLS.find(t => t.name === "iris_crop").description,
    /Keep supplied boxes exact; for new boxes, group nearby targets with generous margins/);
});

test("forced inspect preserves all three fold summaries despite metadata pressure", t => {
  const { png, call } = fixture(t);
  const paths = [13, 14, 15].map(width => png(String(width), width, 60280));
  const batch = call("iris_inspect", { paths, overview: true, tags: ["长".repeat(9000)] });
  assert.equal(batch.truncated, true);
  assert.equal(batch.items.length, 3);
  for (const item of batch.items) {
    assert.equal(item.overviewLayout, "fold");
    assert.ok(fs.existsSync(item.overviewPath));
    assert.equal(item.foldAxis, "y");
    assert.ok(item.foldCount >= 2);
    assert.equal(item.pageCount, 32);
    assert.equal(item.pagesPixelExact, true);
    assert.equal(item.pixelExact, false);
    assert.equal(item.maxNoteLevel, "overview");
  }
  const single = call("iris_inspect", { paths: [batch.items[0].shortId] }).items[0];
  assert.equal(single.readingBands.length, 32);
  assert.equal(single.strips.length, single.foldCount);
});

test("pages manifests never lose coordinates or precision when the vault path must be relative", t => {
  const { png, call } = fixture(t);
  const args = { ref: png("pages", 257, 4489), layout: "pages", maxSide: 256 };
  const pages = call("iris_overview", args);
  assert.equal(pages.layout, "pages");
  assert.deepEqual(pages.scale, { p: 256, q: 257 });
  assert.equal(pages.pixelExact, false);
  assert.equal(pages.maxNoteLevel, "overview");
  assert.equal(pages.count, 32);
  assert.equal(pages.pages.length, 32);
  assert.ok(path.isAbsolute(pages.cropsDir));
  for (const page of pages.pages) {
    assert.ok(fs.existsSync(path.join(pages.cropsDir, pages.filePrefix + page.suffix)));
    assert.ok(page.readRegion && page.coreRegion);
  }
  const longRoot = path.join(path.parse(pages.cropsDir).root, "数".repeat(4000));
  const alternate = boundedJson(serializePages({ ...pages, cropsDir: path.join(longRoot, "crops") }, longRoot));
  assert.deepEqual(alternate, { ...pages, cropsDir: "crops", relativeToVault: true });
});

test("32-tile grid returns every output and rejects invalid input before ingestion", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-grid-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const ref = path.join(tmp, "grid.png");
    const png = new PNG({ width: 128, height: 64 });
    fs.writeFileSync(ref, PNG.sync.write(png));
    const grid = { cols: 8, rows: 4, overlap: 0 };
    const call = (name, args) => executeTool(name, { vaultDir, ...args });
    for (const args of [{ boxes: [] }, { boxes: [], grid }, { grid: { ...grid, cols: 0 } }]) {
      assert.throws(() => call("iris_crop", { ref, ...args }), InvalidParamsError);
    }
    assert.throws(() => call("iris_inspect", { paths: [ref, 23] }), InvalidParamsError);
    assert.throws(() => call("iris_note", {
      ref, content: "invalid", level: "verified-1:1", full: true, region: { x: 0, y: 0, w: 1, h: 1 },
    }), InvalidParamsError);
    assert.equal(fs.existsSync(path.join(vaultDir, "index.json")), false);

    const result = boundedJson(call("iris_crop", { ref, grid, pack: false }).text);
    assert.equal(result.idMode, "request-v1");
    assert.equal(result.count, 32);
    assert.equal(result.crops.length, 32);
    assert.equal(new Set(result.crops.map((c) => c.file)).size, 32);
    result.crops.forEach(({ file, region, readId }, i) => {
      assert.equal(readId, "#" + (i + 1));
      assert.deepEqual(region, { x: 16 * (i % 8), y: 16 * Math.floor(i / 8), w: 16, h: 16 });
      assert.ok(fs.existsSync(path.join(result.cropsDir, file)));
    });
    const boxes = result.crops.map((c) => ({ ...c.region, label: "长".repeat(5000) }));
    const large = boundedJson(call("iris_crop", { ref: result.sha256, boxes, pack: false }).text);
    assert.equal(large.crops.length, 32);
    assert.equal(large.labelsOmitted, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("32 crops keep all regions and recovery flags under two maximally escaped diagnostics", t => {
  const { vaultDir, png, call } = fixture(t, 32);
  const ref = png("crop-double-fault", 1200, 1100);
  const boxes = Array.from({ length: 32 }, (_, i) => ({ x: 1000 + i, y: 1000, w: 100, h: 100 }));
  const pendingError = "\u0001".repeat(240), lockError = "\u0002".repeat(240);
  t.mock.method(IrisVault.prototype, "removeIntent", () => { throw new Error(pendingError); });
  const rmdir = fs.rmdirSync;
  const lock = new IrisVault(vaultDir).lockPath;
  let releases = 0;
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (dir === lock && ++releases === 3) throw new Error(lockError); // publish release, after ingest and preflight
    rmdir(dir);
  });
  const result = call("iris_crop", { ref, boxes, pack: false });
  unlock.mock.restore();
  assert.equal(releases, 3);
  assert.equal(result.count, 32);
  assert.deepEqual(result.crops.map(c => c.region), boxes);
  assert.equal(new Set(result.crops.map(c => c.file)).size, 32);
  assert.equal(result.relativeToVault, true);
  for (const { file } of result.crops) assert.ok(fs.existsSync(path.join(vaultDir, result.cropsDir, file)));
  assert.equal(result.archiveCommitted, true);
  assert.equal(result.noteCommitted, true);
  assert.equal(result.indexUpdated, true);
  assert.equal(result.pendingRecovery, true);
  assert.equal(result.lockReleased, false);
  assert.equal(result.lockRecovery, "offline-lock-recovery");
  assert.equal(result.retryable, false);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...result, pendingError, lockError })) > MAX_INLINE_BYTES);
});

test("Stdio MCP: real entrypoint, negotiated session, batches, errors, provenance and bounded UTF-8", async (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const imgPath = path.join(tmp, "board.png");
  const png = new PNG({ width: 300, height: 200 });
  png.data.fill(180);
  const data = PNG.sync.write(png);
  fs.writeFileSync(imgPath, data);
  const sha = sha256Buffer(data);
  const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const tool = (id, name, args) => request(id, "tools/call", { name, arguments: args });
  const input = [
    request(1, "initialize", { ...initParams, protocolVersion: "2099-01-01" }),
    request(undefined, "notifications/initialized"),
    [request("b1", "ping"), request("b2", "ping")],
    { jsonrpc: "1.0", id: 3, method: "ping" },
    {},
    request(null, "ping"),
    tool(6, "iris_nonexistent", {}),
    tool(7, "iris_inspect", { paths: [] }),
    tool(8, "iris_inspect", { paths: [imgPath], client: "agy", conversationId: "conv-1", project: "p1" }),
    tool(9, "iris_inspect", { paths: [sha], conversationId: "conv-2" }),
    tool(10, "iris_index", { conversationId: "conv-2" }),
    tool(11, "iris_note", { ref: sha, userTitle: "nope", aiTitle: "ok" }),
    tool(12, "iris_note", {
      ref: sha, level: "verified-1:1", full: true,
      aiTitle: "字".repeat(159) + "🙂末尾",
      content: "季度核心指标分层与核验规则逐字核实文本。".repeat(350),
    }),
    tool(13, "iris_note", { ref: sha, action: "read" }),
    tool(14, "iris_inspect", { paths: Array(20).fill(sha) }),
  ];
  const output = await runNode(tmp, [ENTRY_PATH], input.map(m => JSON.stringify(m)).join("\r\n") + "\n", {
    ...process.env, IRIS_VAULT: path.join(tmp, "vault"),
  });
  // No stray stdout, including replies to notifications. Each line must be one JSON value.
  const replies = output.trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => Array.isArray(r) ? r.map(m => m.id) : r.id),
    [1, ["b1", "b2"], 3, null, null, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(replies[0].result.protocolVersion, "2025-03-26");
  assert.deepEqual(replies[1].map(r => r.result), [{}, {}]);
  assert.deepEqual(replies.slice(2, 7).map(r => r.error.code), [-32600, -32600, -32600, -32602, -32602]);
  const result = id => {
    const { result } = replies.find(r => r.id === id);
    assert.equal(result.isError, false);
    return boundedJson(result.content[0].text);
  };
  assert.equal(result(8).items[0].sha256, sha);
  assert.equal(result(9).items[0].sha256, sha);
  const directory = result(10);
  const date = directory.items[0].date;
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(directory, {
    matched: 1, scanned: 1, items: [{ ref: sha.slice(0, 12), date, title: "board.png" }], nextCursor: null,
  });
  assert.equal(replies.find(r => r.id === 11).error.code, -32602);
  assert.equal(result(12).aiTitle, "字".repeat(159) + "🙂");
  assert.equal(result(13).truncated, true);
  assert.ok(result(13).fullPath);
  assert.equal(result(14).truncated, true);
  assert.equal(result(14).items.length, 20);
  assert.equal(result(14).succeeded, 20);
  assert.equal(result(14).failed, 0);
  assert.ok(result(14).items.every((item, i) => item.i === i && item.ok && item.shortId === sha.slice(0, 12)));
});

test("inspect: every slot survives 1..20 items, long metadata, partial and total failure", t => {
  const { vaultDir, png, inspect, call, tmp } = fixture(t);
  const [image] = inspect([png("ok", 12, 15)]);
  call("iris_note", { ref: image.sha256, tags: ["🙂".repeat(3000)] });
  const missing = path.join(tmp, "not-an-image.png");
  for (let n = 1; n <= 20; n++) {
    const paths = [...Array(n - 1).fill(image.sha256), missing];
    const reply = executeTool("iris_inspect", { vaultDir, paths });
    const result = boundedJson(reply.text);
    assert.equal(reply.isError, n === 1);
    assert.equal(result.count, n);
    assert.equal(result.succeeded, n - 1);
    assert.equal(result.failed, 1);
    assert.equal(result.overviewFailed, 0);
    assert.equal(result.partial, n > 1);
    assert.equal(result.truncated, n > 1);
    assert.equal(result.items.length, n);
    assert.ok(result.items.every((item, i) => item.i === i && item.ok === (i < n - 1)));
    assert.ok(result.items.slice(0, -1).every(item => item.shortId === image.shortId));
    assert.ok(result.items.at(-1).code);
    assert.ok(result.items.at(-1).error);
  }
  const paths = Array(20).fill(path.join(tmp, "图".repeat(350)));
  const failed = executeTool("iris_inspect", { vaultDir, paths });
  assert.equal(failed.isError, true);
  const all = boundedJson(failed.text);
  assert.equal(all.failed, 20);
  assert.equal(all.items.length, 20);
  assert.ok(all.items.every((item, i) => item.i === i && !item.ok && item.code && item.error));
});

test("H3: 15/19/20 plain SHA slots keep every routing decision and actionable path without fake previews", t => {
  const { vaultDir, png, tmp, inspect, call } = fixture(t);
  const gif = path.join(tmp, "unsupported.gif");
  fs.writeFileSync(gif, Buffer.from("47494638396100104000000000", "hex"));
  const [verified, direct, unsupported] = inspect([png("note", 11, 12), png("direct", 13, 14), gif]);
  call("iris_note", { ref: verified.sha256, level: "verified-1:1", content: "verified",
    tags: ["图🙂\u0001".repeat(900)] });
  const single = call("iris_inspect", { paths: [verified.sha256] });
  assert.equal(single.truncated, true);
  assert.equal(single.items[0].verifiedScope, "full");
  assert.equal(single.items[0].verifiedScopeSource, "explicit");
  assert.equal(single.items[0].verifiedAreaRatio, 1);
  const originals = [{ ...verified, noteStatus: "verified-1:1" }, direct, unsupported];
  for (const count of [15, 19, 20]) {
    const rows = Array.from({ length: count }, (_, i) => originals[i % 3]);
    rows[count - 1] = unsupported; // both routing flags are false in the final slot
    const report = call("iris_inspect", { paths: rows.map(row => row.sha256) });
    assert.deepEqual([report.truncated, report.count, report.succeeded, report.failed], [true, count, count, 0]);
    assert.equal(report.items.length, count);
    for (const [i, item] of report.items.entries()) {
      const original = rows[i];
      assert.deepEqual([item.i, item.ok, item.shortId, item.deduplicated], [i, true, original.shortId, true]);
      assert.equal(item.verifiedScope, original.noteStatus === "verified-1:1" ? undefined : "none");
      for (const key of ["sha256", "noteStatus", "fitsLosslessReadFile", "pixelOpsSupported"]) {
        assert.equal(item[key], original[key], key + " at " + i);
      }
      for (const key of ["pixelExact", "pagesPixelExact", "maxNoteLevel", "overviewLayout", "overviewPath"]) {
        assert.ok(!(key in item), key);
      }
      for (const key of ["blobPath", "notePath"]) {
        if (item[key] || (key === "notePath" ? original.noteStatus === "verified-1:1" : original.fitsLosslessReadFile)) {
          assert.equal(report.relativeToVault ? path.join(vaultDir, item[key]) : item[key], original[key]);
        }
      }
    }
    assert.equal(report.items.at(-1).fitsLosslessReadFile, false);
    assert.equal(report.items.at(-1).pixelOpsSupported, false);
  }
});

test("MCP batch carries final refresh lock failure through bounded 32-page results", t => {
  const { vaultDir, png } = fixture(t, 32);
  const { run, body, request } = session(vaultDir);
  const ref = png("32pages", 257, 4489);
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths) {
    return {
      ...refresh.call(this, paths), lockReleased: false, lockRecovery: "offline-lock-recovery",
      lockError: "故障".repeat(120), retryable: false,
    };
  });
  const [reply] = run([request("iris_overview", { ref, layout: "pages", maxSide: 256 })]);
  const data = body(reply);
  assert.equal(data.pages.length, 32);
  assert.equal(data.lockReleased, false);
  assert.equal(data.lockRecovery, "offline-lock-recovery");
  assert.equal(data.retryable, false);
  assert.equal(data.archiveCommitted, true);
  assert.equal(data.indexUpdated, true);
});

test("32 pages survive pending cleanup and final unlock errors without hiding a committed sibling note", t => {
  const { vaultDir, tmp } = fixture(t, 32);
  const { run, body, request } = session(vaultDir);
  const vault = new IrisVault(vaultDir);
  // Five-digit source coordinates and a real EXIF warning put even the
  // relative manifest over budget with the two maximal diagnostics.
  const ref = path.join(tmp, "pages-double-fault.jpg");
  const width = 100, height = 34000;
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  fs.writeFileSync(ref, jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4), exifBuffer }).data);
  const options = { layout: "pages", maxSide: 1200 };
  const plan = planOverviewLayout([width, height], options);
  const diagnostic = "🧭".repeat(240);
  assert.equal(Buffer.byteLength(diagnostic), 960);
  const unlink = fs.unlinkSync, rmdir = fs.rmdirSync;
  let injected = false, delivering = false;
  const pending = t.mock.method(fs, "unlinkSync", file => {
    if (!injected && path.dirname(String(file)) === vault.pendingDir) {
      injected = true;
      throw new Error(diagnostic);
    }
    unlink(file);
  });
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (...args) {
    delivering = true;
    return refresh.apply(this, args);
  });
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (delivering && dir === vault.lockPath) throw new Error(diagnostic);
    rmdir(dir);
  });
  const replies = run([
    request("iris_overview", { ref, ...options }),
    request("iris_note", { ref, level: "overview", content: "must retain receipt" }),
  ]);
  pending.mock.restore();
  unlock.mock.restore();
  assert.equal(replies.length, 2);
  const [pages, receipt] = replies.map(body);
  assert.equal(pages.count, 32);
  assert.equal(pages.truncated, true);
  assert.deepEqual(pages.pages, plan.pages.map(page => ({ ...page, cached: false })));
  assert.ok(pages.filePrefix.startsWith(pages.sha256));
  assert.equal(pages.relativeToVault, true);
  assert.equal(pages.pixelExact, plan.pixelExact);
  assert.equal(pages.maxNoteLevel, plan.maxNoteLevel);
  assert.equal(pages.pendingRecovery, true);
  assert.equal(pages.lockReleased, false);
  assert.equal(pages.lockRecovery, "offline-lock-recovery");
  assert.equal(pages.retryable, false);
  assert.equal(pages.archiveCommitted, true);
  assert.equal(pages.indexUpdated, true);
  assert.equal(receipt.sha256, pages.sha256);
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.indexUpdated, true);
  assert.equal(receipt.firstId, "obs_1");
  assert.equal(vault.loadNoteDoc(receipt.sha256).observations.length, 1);
  const extra = boundedJson(serializePages({
    ...pages, pendingError: diagnostic, lockError: diagnostic, indexError: diagnostic,
    recovery: "rebuild-index", indexUpdated: false,
  }, vaultDir));
  assert.deepEqual(extra.pages, pages.pages);
  assert.equal(extra.recovery, "rebuild-index");
  assert.equal(extra.indexUpdated, false);
  assert.equal(extra.lockRecovery, pages.lockRecovery);
});

test("physical-order multi-vault delivery holds A against another process while B is slow and refreshes both last", t => {
  const { tmp, png } = fixture(t);
  const a = new IrisVault(path.join(tmp, "a"));
  const b = new IrisVault(path.join(tmp, "b"));
  const ref = png("parallel", 64, 37);
  const { run, request, body } = session(a.root);
  const refresh = IrisVault.prototype.refreshOutputs;
  const order = [];
  const delay = delayedClock(t);
  let competitor, completed;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths, opts) {
    order.push(this.physicalKey);
    if (this.physicalKey === b.physicalKey) {
      // Simulate an earlier output outside the grace window. A real peer
      // would evict it to make room if the first lock had been released.
      delay();
      for (const name of fs.readdirSync(a.cropsDir)) fs.utimesSync(path.join(a.cropsDir, name), 0, 0);
      const code = `
        import { IrisVault } from "./src/vault.mjs";
        import path from "node:path";
        const v = new IrisVault(process.argv[1], { maxCrops: 1, lockTimeoutMs: 40 });
        try { v.pruneCrops(new Set([path.join(v.cropsDir, "other.png")])); process.exitCode = 2; }
        catch (err) { if (!/Timed out/.test(err.message)) throw err; }
      `;
      competitor = spawnSync(process.execPath, ["--input-type=module", "-e", code, a.root], {
        cwd: REPO_ROOT, stdio: "inherit", timeout: 10_000, windowsHide: true,
      });
    }
    const review = refresh.call(this, paths, opts);
    completed = Date.now();
    return review;
  });
  const replies = run([b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  assert.deepEqual(order, [a.physicalKey, b.physicalKey]);
  assert.ifError(competitor.error);
  assert.equal(competitor.status, 0);
  const times = replies.map(reply => Math.round(fs.statSync(body(reply).outputPath).mtimeMs));
  assert.equal(times[0], times[1]);
  assert.ok(times[0] >= completed);
  assert.ok(!fs.existsSync(a.lockPath) && !fs.existsSync(b.lockPath));
});

test("F1-02: delayed successful releases let a peer evict B before A unlocks; never deliver stale paths", t => {
  const { tmp, png } = fixture(t);
  const [a, b] = ["a", "b"].map(name => new IrisVault(path.join(tmp, name)));
  const { run, request, body } = session(a.root);
  const ref = png("slow-release", 41, 32);
  const released = [];
  const rmdir = fs.rmdirSync;
  let delivering = false, peer, file;
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths, opts) {
    if (this.physicalKey === b.physicalKey) {
      [file] = paths;
      delivering = true;
    }
    return refresh.call(this, paths, opts);
  });
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (!delivering || (dir !== b.lockPath && dir !== a.lockPath)) return rmdir(dir);
    if (dir === b.lockPath) {
      rmdir(dir);
      released.push(dir);
      sleepSync(2550);
      return;
    }
    sleepSync(2550);
    // The other process uses the real filesystem clock and LRU. Neither
    // the mtime nor the file itself is modified by this test process.
    const code = `
      import { IrisVault } from "./src/vault.mjs";
      import path from "node:path";
      const v = new IrisVault(process.argv[1], { maxCrops: 1, lockTimeoutMs: 100 });
      if (v.pruneCrops(new Set([path.join(v.cropsDir, "new.png")])) !== 1) process.exitCode = 2;
    `;
    peer = spawnSync(process.execPath, ["--input-type=module", "-e", code, b.root], {
      cwd: REPO_ROOT, stdio: "inherit", timeout: 5000, windowsHide: true,
    });
    rmdir(dir);
    released.push(dir);
  });
  const replies = run([b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  unlock.mock.restore();
  assert.deepEqual(released, [b.lockPath, a.lockPath]);
  assert.ifError(peer.error);
  assert.equal(peer.status, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + ".sha256"), false);
  for (const reply of replies) {
    const result = body(reply);
    assert.equal(result.code, "OUTPUT_EXPIRED");
    assert.equal(reply.result.isError, true);
    assert.equal(result.archiveCommitted, true);
    assert.equal(result.noteCommitted, true);
    assert.equal(result.indexUpdated, true);
    assert.equal(result.retryBy, "sha256");
    assert.equal(result.outputPath, undefined);
  }
});

test("F1-03: B and C share one short delivery wait while a real writer waits for A", async t => {
  const { tmp, png } = fixture(t);
  const [a, b, c] = ["a", "b", "c"].map(name => new IrisVault(path.join(tmp, name)));
  const { run, request, body } = session(a.root);
  const ref = png("contended", 54, 12);
  const sha = sha256Buffer(fs.readFileSync(ref));
  const refresh = IrisVault.refreshOutputGroups;
  const mkdir = fs.mkdirSync;
  const writerPath = fileURLToPath(new URL("./fixtures/contending-writer.mjs", import.meta.url));
  const writer = runNode(tmp, [writerPath, a.root, sha, tmp]);
  const readyDeadline = performance.now() + 5000;
  while (!fs.existsSync(path.join(tmp, "ready"))) {
    assert.ok(performance.now() < readyDeadline, "writer did not reach the ready barrier");
    await delay(5);
  }
  let delivery = false, started, elapsed, contentionObserved = false;
  const attempts = new Map([[b.lockPath, 0], [c.lockPath, 0]]);
  t.mock.method(IrisVault, "refreshOutputGroups", groups => {
    // All three renders succeeded; B/C become busy only at delivery.
    mkdir(b.lockPath);
    mkdir(c.lockPath);
    delivery = true;
    started = performance.now();
    refresh(groups);
    elapsed = performance.now() - started;
    delivery = false;
  });
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (delivery && attempts.has(dir)) {
      attempts.set(dir, attempts.get(dir) + 1);
      if (dir === b.lockPath && attempts.get(dir) === 1) {
        // A is held until the peer's first mkdir really fails with EEXIST.
        fs.writeFileSync(path.join(tmp, "go"), "");
        const deadline = performance.now() + 5000;
        while (!fs.existsSync(path.join(tmp, "contended"))) {
          if (performance.now() >= deadline) throw new Error("Writer never contended for A");
          sleepSync(5);
        }
        contentionObserved = fs.existsSync(a.lockPath);
      }
    }
    return mkdir(dir, ...args);
  });
  const replies = run([c, b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  const { contended, receipt } = JSON.parse(await writer);
  assert.ok(contentionObserved);
  assert.ok(contended && receipt.noteCommitted && receipt.indexUpdated);
  assert.equal(receipt.firstId, "obs_1");
  assert.ok(elapsed < 2000, `Shared delivery wait took ${elapsed} ms`);
  assert.ok(attempts.get(b.lockPath) > 1);
  assert.equal(attempts.get(c.lockPath), 1); // expired budget: non-blocking attempt only
  assert.ok(!fs.existsSync(a.lockPath) && fs.existsSync(b.lockPath) && fs.existsSync(c.lockPath));
  for (const reply of replies.slice(0, 2)) {
    const result = body(reply);
    assert.equal(reply.result.isError, true);
    assert.equal(result.code, "OUTPUT_EXPIRED");
    assert.equal(result.archiveCommitted, true);
    assert.equal(result.noteCommitted, true);
    assert.notEqual(result.retryable, true);
    assert.equal(result.outputPath, undefined);
  }
  assert.ok(fs.existsSync(body(replies[2]).outputPath));
});

test("H6: delivery VAULT_BUSY timeout never leaks retryable:true into committed receipts or healthy direct-blob rows", t => {
  const { tmp, png } = fixture(t);
  const vault = new IrisVault(path.join(tmp, "v1"));
  const big = png("big-derived", 2400, 1200);
  const small = png("small-direct", 320, 240);
  const { run, request, body } = session(vault.root);
  const origInspect = IrisVault.prototype.inspect;
  t.mock.method(IrisVault.prototype, "inspect", function (paths, opts, join) {
    const rows = origInspect.call(this, paths, opts, join);
    if (Array.isArray(rows) && rows.length === 2) {
      rows[1].overviewPath = rows[1].blobPath;
      rows[1].overviewStrategy = "direct-blob";
    }
    return rows;
  });
  const refresh = IrisVault.refreshOutputGroups;
  t.mock.method(IrisVault, "refreshOutputGroups", groups => {
    for (const group of groups.values()) fs.mkdirSync(group.vault.lockPath);
    try { return refresh(groups); }
    finally {
      for (const group of groups.values()) fs.rmSync(group.vault.lockPath, { recursive: true, force: true });
    }
  });
  const reply = run([request("iris_inspect", { paths: [big, small], overview: true })])[0];
  const res = body(reply);
  assert.equal(res.items.length, 2);
  const [derived, direct] = res.items;
  assert.equal(derived.code, "OUTPUT_EXPIRED");
  assert.equal(derived.archiveCommitted, true);
  assert.notEqual(derived.retryable, true);
  assert.equal(derived.retryBy, "sha256");
  assert.equal(derived.overviewPath, undefined);
  assert.equal(direct.ok, true);
  assert.equal(direct.code, undefined);
  assert.equal(direct.retryable, undefined);
  assert.ok(direct.overviewPath && fs.existsSync(direct.overviewPath));

  // Verify pendingRecovery:true + retryable:false is preserved under delivery lock timeout.
  const vault2 = new IrisVault(path.join(tmp, "v2"));
  const pendingBig = png("pending-derived", 2400, 1200);
  t.mock.method(IrisVault.prototype, "removeIntent", () => {
    throw Object.assign(new Error("remove failed"), { code: "EACCES" });
  });
  const pendingReply = run([request("iris_overview", { ref: pendingBig, vaultDir: vault2.root })])[0];
  const pendingBody = body(pendingReply);
  assert.equal(pendingBody.code, "OUTPUT_EXPIRED");
  assert.equal(pendingBody.archiveCommitted, true);
  assert.equal(pendingBody.pendingRecovery, true);
  assert.equal(pendingBody.retryable, false);
  assert.equal(pendingBody.retryBy, undefined);
});
