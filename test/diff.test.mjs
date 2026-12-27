import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { parseArgs } from "../src/cli.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { readConversationHistory } from "../src/conversation-history.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import {
  MAX_CONCURRENT_DIFF_BYTES, MAX_DIFF_BOXES, MAX_PATCH_PAIRS, bin, clearDiffMetaCache,
  configureDiffForTest, mergeDiffBoxes, planDiffCanvas, renderDiff,
} from "../src/diff.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { cacheDigest, drawText5x7, validCache } from "../src/imaging.mjs";
import { createMcpHandler, executeTool, serializeSheet, TOOLS } from "../src/mcp-server.mjs";
import { modelJson } from "../src/mcp-serializers.mjs";
import { DIFF_DEFAULT_THRESHOLD, SHEET_GRIDS, generateSheet, prepareSheet, SheetQueries } from "../src/sheet.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

function diffVault(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-diff-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, vault };
}

function diffSession(t, vault) {
  const home = path.dirname(vault.root);
  const tracker = new CropEvidenceTracker();
  const records = t.mock.method(tracker, "record");
  const configOptions = { home, vaultDir: vault.root, configPath: path.join(home, "prefs", "config.json"),
    legacyDir: path.join(home, "legacy"), env: {} };
  const { handlePayload: run, close } = createMcpHandler({ configOptions, evidenceTracker: tracker });
  t.after(close);
  let id = 0;
  run({ jsonrpc: "2.0", id: ++id, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "diff", version: "1" }, capabilities: {},
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });

  const width = 128, height = 64;
  const data = Buffer.alloc(width * height * 4, 255);
  const ingest = name => {
    const file = path.join(home, name + ".png");
    fs.writeFileSync(file, PNG.sync.write({ width, height, data }));
    return vault.ingestFile(file);
  };
  const a = ingest("before");
  // Two disconnected cells whose 16px context patches overlap.
  for (const x of [15, 32]) data[(16 * width + x) * 4] = 0;
  const b = ingest("after");
  data.fill(0);
  const global = ingest("global");
  const refs = [a.sha256, b.sha256], host = "diff-host";
  const stage = (args = {}, conversation = host) => run({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
    name: "iris_sheet", arguments: { grid: "diff", refs, ...args }, _meta: { [conversationField]: conversation },
  } }, { deferBatch: true });
  return { stage, a, b, global, host, refs, tracker, records };
}

test("diff credits only confirmed 1:1 pairs, independently per pinned SHA; never consumes or persists", async t => {
  const { vault } = diffVault(t);
  const { stage, a, b, global, host, refs, tracker, records } = diffSession(t, vault);
  const credits = t.mock.method(consumption, "record");
  const markers = () => consumption.query(vault.physicalKey, host, [a, b, global]).consumed;
  const before = markers();
  for (const [args, fallback] of [
    [{ refs: [a.sha256, a.sha256] }, "IDENTICAL"], [{ threshold: 255 }, "IDENTICAL"],
    [{ refs: [a.sha256, global.sha256] }, "GLOBAL_CHANGE"],
  ]) {
    const batch = await stage(args);
    const { result } = batch.finish();
    assert.equal(result.isError, false, result.content[0].text);
    const sheet = JSON.parse(result.content[0].text).sheets[0];
    assert.equal(sheet.patchFallbackReason, fallback);
    assert.deepEqual(sheet.packedDiffRegions, []);
    await batch.confirmDelivery();
  }
  const anonymous = await stage({}, " ");
  anonymous.finish();
  await anonymous.confirmDelivery();
  const batch = await stage();
  await batch.confirmDelivery(); // Unreviewed.
  const { result } = batch.finish();
  assert.equal(result.isError, false, result.content[0].text);
  const { packedDiffRegions } = JSON.parse(result.content[0].text).sheets[0];
  assert.equal(packedDiffRegions.length, 4);
  assert.equal(records.mock.callCount(), 0); // Reviewed, not delivered yet.
  await batch.confirmDelivery();
  await batch.confirmDelivery();
  assert.deepEqual(records.mock.calls.map(call => call.arguments[0].sha256), refs);
  for (const { arguments: [binding, regions] } of records.mock.calls) {
    assert.equal(binding.conversationId, host);
    assert.deepEqual(regions, [{ x: 0, y: 0, w: 32, h: 33 }, { x: 16, y: 0, w: 33, h: 33 }]);
    assert.equal(tracker.coverage(binding, regions[0]), "covered");
    assert.equal(tracker.coverage(binding, { x: 49, y: 0, w: 1, h: 1 }), "unverified");
    const other = refs.find(sha => sha !== binding.sha256);
    assert.equal(tracker.coverage({ ...binding, sha256: other }, regions[0]), "unverified");
  }

  // Replacing A after output review cannot confer evidence for A, or
  // withhold independently verifiable B.
  const stale = await stage();
  stale.finish();
  fs.utimesSync(a.blobPath, 1, 1);
  await stale.confirmDelivery();
  assert.deepEqual(records.mock.calls.map(call => call.arguments[0].sha256), [...refs, b.sha256]);
  assert.equal(credits.mock.callCount(), 0);
  assert.deepEqual(markers(), before);
  assert.equal(readConversationHistory(vault.root).exists, false);
});

test("a diff manifest that cannot fit becomes a bounded tool error before any evidence credit", async t => {
  const { vault } = diffVault(t);
  const { stage, records } = diffSession(t, vault);
  const lock = IrisVault.prototype.withLock;
  t.mock.method(IrisVault.prototype, "withLock", function(...args) {
    const status = lock.apply(this, args);
    // A required commit field cannot be elided even in the final allowlist.
    if (status && typeof status === "object" && !Object.keys(status).length) status.lockRecovery = "x".repeat(8100);
    return status;
  });
  const batch = await stage();
  const { result } = batch.finish();
  assert.equal(result.isError, true);
  assert.ok(Buffer.byteLength(result.content[0].text) <= 8000);
  assert.equal(JSON.parse(result.content[0].text).error, "Invalid sheet manifest");
  await batch.confirmDelivery();
  assert.equal(records.mock.callCount(), 0);
});

test("diff evidence fails closed on broken pairs, expired files, recovery and delete generation changes", async t => {
  const { vault } = diffVault(t);
  const { stage, records } = diffSession(t, vault);
  const pending = batch => batch.pending.get(vault.physicalKey)[0];
  for (const corrupt of [
    sheet => { sheet.fitsLosslessReadFile = false; },
    sheet => { sheet.after.sha256 = sheet.before.sha256; },
    (_, rows) => rows.pop(),
    (_, rows) => rows.push(rows[0]),
    (_, rows) => { rows[0].sha256 = rows[1].sha256; },
    (_, rows) => { rows[0].dst.w++; },
    (_, rows) => { rows[0].region = { ...rows[0].region, x: 1 }; },
    (_, rows) => { rows[0].side = "overview"; },
  ]) {
    const batch = await stage();
    assert.equal(batch.finish().result.isError, false);
    const [sheet] = pending(batch).data.sheets;
    corrupt(sheet, sheet.packedDiffRegions);
    await batch.confirmDelivery();
    assert.equal(records.mock.callCount(), 0, String(corrupt));
  }
  const expired = await stage();
  fs.unlinkSync(pending(expired).paths[0]);
  const { result } = expired.finish();
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, "OUTPUT_EXPIRED");
  await expired.confirmDelivery();
  const recovery = await stage();
  recovery.finish();
  pending(recovery).data.lockReleased = false;
  await recovery.confirmDelivery();
  const stale = await stage();
  stale.finish();
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  await stale.confirmDelivery();
  assert.equal(records.mock.callCount(), 0);

  // Simulate two independently packed IDs with exactly the same padded
  // rectangle. The original region should appear only once per SHA.
  const repeated = await stage();
  assert.equal(repeated.finish().result.isError, false);
  const rows = pending(repeated).data.sheets[0].packedDiffRegions;
  for (const entry of rows) {
    entry.region = { ...rows[0].region };
    entry.dst = { ...entry.dst, w: entry.region.w, h: entry.region.h };
  }
  await repeated.confirmDelivery();
  assert.deepEqual(records.mock.calls.map(call => call.arguments[1]), [[rows[0].region], [rows[0].region]]);
  assert.equal(readConversationHistory(vault.root).exists, false);
});

function sampleManifest() {
  const item = ch => ({ ref: ch.repeat(64), sha256: ch.repeat(64), title: "检测图像🙂", size: "20000x3200",
    date: "2026-12-27", noteStatus: "verified-1:1" });
  return { mode: "refs", grid: "diff", count: 2, sheets: [{
    before: item("a"), after: item("b"), threshold: 8, size: "2000x2000", fitsLosslessReadFile: true,
    outputPath: path.join("crops", "sheet_sh1_0123456789abcdef.png"),
    diffBoxes: [], packedDiffRegions: [], totalDiffRegions: 0,
  }] };
}

function freezeDeep(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

test("diff serialization counts 7999/8000/8001 UTF-8 bytes after escaping without mutating source rows", () => {
  for (const bytes of [7999, 8000, 8001]) {
    const result = sampleManifest();
    const { before } = result.sheets[0];
    before.title += '🙂标记"\n'.repeat(400);
    before.title += "z".repeat(bytes - Buffer.byteLength(modelJson(result)));
    const raw = modelJson(result);
    assert.equal(Buffer.byteLength(raw), bytes);
    const text = serializeSheet(freezeDeep(result));
    assert.ok(Buffer.byteLength(text) <= 8000);
    assert.equal(modelJson(result), raw);
    if (bytes <= 8000) assert.equal(text, raw);
    else {
      const out = JSON.parse(text);
      assert.equal(out.titlesOmitted, true);
      assert.equal(out.sheets[0].before.title, undefined);
      assert.equal(out.sheets[0].after.title, undefined);
      assert.equal(out.sheets[0].outputPath, result.sheets[0].outputPath);
    }
  }
});

test("diff serialization protects 16 packed slots, referenced boxes, narrow destinations and commit facts", () => {
  const result = sampleManifest(), [sheet] = result.sheets;
  sheet.outputPath = path.join("深".repeat(4000), sheet.outputPath);
  sheet.orientationNote = "Compare unrotated pixels";
  sheet.totalDiffRegions = 25;
  for (let i = 1; i <= 16; i++) {
    const id = "#D" + i;
    const region = { x: 10000 + i * 100, y: 1000, w: i % 4 === 0 ? 120 : 17, h: 33 };
    sheet.diffBoxes.push({ id, region, changedPixels: 101, areaRatio: 0.000061 });
    if (i % 2) continue;
    for (const [side, suffix] of [["before", "-A"], ["after", "-B"]]) {
      const { ref, sha256, title, date, noteStatus } = sheet[side];
      const dst = { x: i * 100, y: side === "before" ? 450 : 600, w: region.w, h: region.h };
      sheet.packedDiffRegions.push({ diffId: id, slot: id + suffix, side, ref, sha256, title, date, noteStatus, region, dst });
    }
  }
  const original = modelJson(result);
  const encoded = extra => {
    const text = serializeSheet(freezeDeep({ ...result, lockReleased: false, retryable: false, extra: "x".repeat(extra) }));
    assert.ok(Buffer.byteLength(text) <= 8000);
    const out = JSON.parse(text), [row] = out.sheets;
    assert.equal(out.cropsDir, "crops");
    assert.equal(out.relativeToVault, true);
    assert.equal(row.file, path.basename(sheet.outputPath));
    assert.equal(row.outputPath, undefined);
    assert.equal(row.totalDiffRegions, 25);
    assert.equal(out.lockReleased, false);
    assert.equal(out.retryable, false);
    assert.equal(row.packedDiffRegions.length, 16);
    for (const [i, entry] of row.packedDiffRegions.entries()) {
      assert.ok(row.diffBoxes.some(box => box.id === entry.diffId));
      assert.deepEqual(entry.region, sheet.packedDiffRegions[i].region);
    }
    assert.equal(modelJson(result), original);
    return out;
  };
  const normal = encoded(2500);
  assert.equal(normal.detailsOmitted, true);
  assert.equal(normal.sheets[0].orientationNote, undefined);
  for (const entry of normal.sheets[0].packedDiffRegions) {
    assert.equal(entry.title, undefined);
    assert.equal(entry.date, undefined);
    assert.equal(entry.noteStatus, undefined);
    assert.equal(!!entry.dst, entry.region.w === 17);
  }
  const trimmed = encoded(4350);
  assert.equal(trimmed.diffBoxesOmitted, true);
  assert.equal(trimmed.truncated, undefined);
  assert.ok(trimmed.sheets[0].diffBoxes.length < 16);
  const compact = encoded(9000);
  assert.equal(compact.truncated, true);
  assert.equal(compact.sheets[0].before.sha256, undefined);
  assert.equal(compact.sheets[0].after.ref, sheet.after.ref);
  assert.equal(compact.sheets[0].diffBoxes.length, 8);
  assert.ok(compact.sheets[0].packedDiffRegions.every(entry => !entry.dst && !entry.sha256 && !entry.ref && !entry.title && !entry.date && !entry.noteStatus));
  const escaped = sampleManifest(), [escSheet] = escaped.sheets;
  escSheet.before.title = "\x01".repeat(48);
  escSheet.after.title = "\x02".repeat(48);
  for (let i = 1; i <= 8; i++) {
    const id = "#D" + i, region = { x: i * 100, y: 100, w: 60, h: 40 };
    escSheet.diffBoxes.push({ id, region, changedPixels: 20, areaRatio: 0.0001 });
    for (const [side, suffix] of [["before", "-A"], ["after", "-B"]]) {
      const { ref, sha256, title, date, noteStatus } = escSheet[side];
      escSheet.packedDiffRegions.push({ diffId: id, slot: id + suffix, side, ref, sha256, title, date, noteStatus, region, dst: { x: i * 80, y: 400, w: 60, h: 40 } });
    }
  }
  const escText = serializeSheet(freezeDeep(escaped));
  assert.ok(Buffer.byteLength(escText, "utf8") <= 8000);
  const escOut = JSON.parse(escText);
  assert.equal(escOut.titlesOmitted, true);
  assert.ok(escOut.sheets[0].packedDiffRegions.every(entry => entry.title === undefined));
  const impossible = { ...result, sheets: [{ ...sheet, bad: "x".repeat(8100) }] };
  assert.throws(() => serializeSheet(freezeDeep(impossible)), /Invalid sheet manifest/);
});

function source(width, height, sha = "a") {
  return { width, height, sha256: sha.repeat(64), data: Buffer.alloc(width * height * 4), exifOrientation: 1 };
}

function changed(a, points) {
  const b = { ...a, sha256: "b".repeat(64), data: Buffer.from(a.data) };
  for (const [x, y, value = 255, channel = 0] of points) b.data[(y * a.width + x) * 4 + channel] = value;
  return b;
}

function render(a, b, threshold = 8) {
  const { png, diffMeta, width, height } = renderDiff(a, b, threshold, item => item);
  const canvas = PNG.sync.read(png);
  assert.deepEqual([width, height], [canvas.width, canvas.height]);
  assert.ok(width > 0 && height > 0 && width <= 2000 && height <= 2000);
  return { canvas, layout: planDiffCanvas(a, b, diffMeta), ...diffMeta };
}

function rgba(image, x, y) {
  const i = (image.width * y + x) * 4;
  return [...image.data.subarray(i, i + 4)];
}

function fixtures(t, w = 64, h = 24, points = [[5, 7]]) {
  const { vault, dir } = diffVault(t);
  const ingest = (src, name) => {
    const file = path.join(dir, name + ".png");
    fs.writeFileSync(file, PNG.sync.write(src));
    return vault.ingestFile(file);
  };
  const original = source(w, h);
  const a = ingest(original, "A"), b = ingest(changed(original, points), "B");
  const args = { grid: "diff", refs: [a.sha256, b.sha256] };
  const run = (opts = {}) => generateSheet(vault, { ...args, ...opts }).sheets[0];
  return { vault, dir, a, b, args, run };
}

test("diff input is closed before leases: reject holes, non-hex, falsy extras, filters, cursors and bad thresholds", () => {
  const q = new SheetQueries(), refs = ["abcdef00", "DEADBEEF"], grid = "diff";
  const base = { grid, refs };
  const schema = TOOLS.find(tool => tool.name === "iris_sheet").inputSchema.properties;
  assert.deepEqual(schema.grid.enum, [...SHEET_GRIDS]);
  assert.equal(SHEET_GRIDS.at(-1), grid);
  assert.deepEqual([schema.threshold.type, schema.threshold.minimum, schema.threshold.maximum], ["integer", 0, 255]);
  assert.equal(schema.refs.description, "Existing SHA-256 or unique hex prefixes only. Excludes filters, limit and cursor.");
  assert.equal(schema.grid.description, "Defaults to auto. Explicit grids reset the default limit.");
  assert.equal(schema.cursor.description, "Resume this tool's nextCursor even after an empty page; only grid, limit and vaultDir may change.");
  assert.equal(schema.limit.description, "At most grid capacity; auto and pack default to 12.");
  for (const value of [undefined, null, [], [refs[0]], [...refs, refs[0]], new Array(2), [, refs[1]], [refs[0], ,],
    [refs[0], 12345678], ["1234567", refs[1]], ["a".repeat(65), refs[1]], ["nothex00", refs[1]]]) {
    assert.throws(() => q.prepare({ grid, refs: value }), InvalidParamsError);
  }
  for (const key of ["limit", "cursor", "query", "includeObservations", "tag", "client", "sortBy", "since",
    "until", "project", "conversationId", "noteStatus", "other", "", Symbol("extra")]) {
    for (const value of [false, "", 0, null, undefined]) {
      assert.throws(() => q.prepare({ ...base, [key]: value }), InvalidParamsError);
    }
  }
  for (const opts of [
    ...[-1, 256, 0.1, NaN, Infinity, "0", false, null].map(threshold => ({ ...base, threshold })),
    { threshold: 0 }, { grid: "pack", refs, threshold: 0 }, { grid, threshold: 0 },
    { grid, cursor: "absent" }, { cursor: "absent", threshold: 0 },
    { ...base, limit: 2 }, { ...base, cursor: "absent" },
  ]) {
    assert.throws(() => q.prepare(opts), InvalidParamsError);
    assert.throws(() => executeTool("iris_sheet", opts), InvalidParamsError);
  }
  assert.equal(DIFF_DEFAULT_THRESHOLD, 8);
  assert.deepEqual(q.prepare({ ...base, vaultDir: "tmp", toolSummary: "" }), { ...base, mode: "refs", threshold: 8 });
  const duplicate = [refs[1], refs[1]];
  for (const threshold of [0, 255]) {
    const page = q.prepare({ grid, refs: duplicate, threshold });
    assert.deepEqual(page, { mode: "refs", grid, refs: duplicate, threshold });
    assert.notEqual(page.refs, duplicate);
  }
});

test("diff must not acquire or invalidate a real browse cursor on validation failure", t => {
  const { vault, args } = fixtures(t);
  const queries = new SheetQueries();
  const { nextCursor: cursor } = generateSheet(vault, { limit: 1, grid: "5x5" }, { queries });
  assert.ok(cursor);
  for (const opts of [{ ...args, cursor }, { grid: "diff", cursor }, { cursor, threshold: 0 }]) {
    assert.throws(() => queries.prepare(opts), InvalidParamsError);
  }
  assert.equal(generateSheet(vault, { cursor }, { queries }).count, 1);
});

test("CLI mirrors the diff allowlist, integer bounds, duplicate ordering and zero threshold end to end", async t => {
  const { dir, vault, args } = fixtures(t, 16, 16, [[0, 0, 2]]);
  const refs = "--refs=" + args.refs.join(",");
  const parse = (...flags) => parseArgs(["sheet", ...flags]).flags;
  for (const flags of [
    ["--grid=diff"], ["--grid=diff", "--refs=12345678"], ["--grid=diff", "--refs=12345678,garbage!"],
    ["--grid=diff", refs + ",12345678"], [refs, "--threshold=0"], ["--grid=pack", refs, "--threshold=1"],
    ["--threshold=255"], ["--grid=diff", "--threshold=8"],
    ...["--limit=2", "--query=test", "--include-observations", "--cursor=x", "--tag=x", "--threshold=-1",
      "--threshold=256", "--threshold=1.2", "--threshold=NaN"].map(flag => ["--grid=diff", refs, flag]),
  ]) assert.throws(() => parse(...flags));
  assert.deepEqual(parse("--grid=diff", "--refs=DEADBEEF,DEADBEEF", "--threshold=255"),
    { grid: "diff", refs: ["DEADBEEF", "DEADBEEF"], threshold: 255 });
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const result = JSON.parse(await runNode(dir, [cli, "sheet", "--vault", vault.root, "--grid", "diff", refs, "--threshold", "0"],
    undefined, { ...process.env, HOME: dir, USERPROFILE: dir, AGY_IRIS_CONFIG: path.join(dir, "config.json"), AGY_IRIS_VAULT: vault.root }));
  assert.deepEqual([result.grid, result.count, result.sheets[0].threshold, result.sheets[0].changedPixels], ["diff", 2, 0, 1]);
});

test("same SHA decodes once, warm reuse skips decode, raw-equal distinct SHA compares both", t => {
  const { a, run } = fixtures(t);
  const decoder = t.mock.method(PNG.sync, "read");
  const refs = [a.sha256.slice(0, 8).toUpperCase(), a.sha256];
  const first = run({ refs });
  assert.equal(decoder.mock.callCount(), 1);
  assert.equal(first.before.sha256, first.after.sha256);
  assert.equal(first.patchFallbackReason, "IDENTICAL");
  assert.deepEqual([first.sizeMismatch, first.identical, first.changedPixels, first.totalPixels, first.changedRatio,
    first.maxDelta, first.totalDiffRegions, first.diffBoxes, first.packedDiffRegions], [false, true, 0, 64 * 24, 0, 0, 0, [], []]);
  assert.deepEqual(run({ refs }), { ...first, cached: true });
  assert.equal(decoder.mock.callCount(), 1);
  const before = source(10, 20), after = source(10, 20, "b");
  const seen = [];
  const { diffMeta } = renderDiff(before, after, 0, item => { seen.push(item.sha256); return item; });
  assert.deepEqual(seen, [before.sha256, after.sha256]);
  assert.equal(diffMeta.identical, true);
  assert.equal(diffMeta.maxDelta, 0);
});

test("straight RGBA sees alpha-only and hidden RGB, tolerates delta == threshold but reports exact maxDelta", () => {
  const a = source(16, 16);
  const b = changed(a, [[0, 1, 8, 3], [2, 2, 1, 2], [3, 3, 4, 1], [4, 4, 2, 0]]);
  const exact = render(a, b, 0);
  assert.deepEqual([exact.maxDelta, exact.changedPixels, exact.identical, exact.changedRatio], [8, 4, false, 0.015625]);
  const tolerant = render(a, b);
  assert.deepEqual([tolerant.maxDelta, tolerant.changedPixels, tolerant.identical], [8, 0, true]);
  const alpha = render(a, b, 7);
  assert.deepEqual(alpha.diffBoxes, [{ id: "#D1", changedPixels: 1, areaRatio: 0.003906, region: { x: 0, y: 1, w: 1, h: 1 } }]);
  assert.equal(alpha.packedMeta.length, 2);
  for (const { side, region, dst } of alpha.packedMeta) {
    assert.deepEqual(region, { x: 0, y: 0, w: 16, h: 16 });
    assert.deepEqual([dst.w, dst.h], [region.w, region.h]);
    for (let y = 0; y < dst.h; y++) for (let x = 0; x < dst.w; x++) {
      assert.deepEqual(rgba(alpha.canvas, dst.x + x, dst.y + y), rgba(side === "before" ? a : b, x, y));
    }
  }
});

test("global fallback uses exact >35%, not the rounded six-decimal ratio", () => {
  const a = source(20, 1);
  const diff = n => render(a, changed(a, Array.from({ length: n }, (_, x) => [x, 0])));
  assert.equal(diff(7).packedMeta.length, 2);
  const over = diff(8);
  assert.deepEqual([over.patchFallbackReason, over.packedMeta, over.unpackedDiffBoxes], ["GLOBAL_CHANGE", [], undefined]);
  const big = { width: 10000, height: 1000 };
  const layout = changedPixels => planDiffCanvas(big, big, {
    changedPixels, totalPixels: 10_000_000, diffBoxes: [{ id: "#D1", region: { x: 0, y: 0, w: 1, h: 1 } }],
  });
  assert.equal(layout(3_500_000).patches.length, 2);
  assert.equal(layout(3_500_001).patchFallbackReason, "GLOBAL_CHANGE");
});

test("mismatch uses one decode workspace at a time, retains A's paint, and returns null stats", () => {
  const a = source(3, 2), b = source(2, 3, "b");
  // The decoder reuses (and overwrites) one workspace on every call.
  const data = Buffer.alloc(24), seen = [];
  const restore = configureDiffForTest(16 * 1024 * 1024 + 24);
  let result;
  try {
    result = renderDiff(a, b, 8, item => {
      seen.push(item.sha256);
      data.fill(item === a ? 21 : 102);
      return { ...item, data };
    });
  } finally { restore(); }
  assert.deepEqual(seen, [a.sha256, b.sha256]);
  const { diffMeta: stats, png } = result;
  assert.deepEqual(stats, { identical: null, sizeMismatch: true, changedPixels: null, totalPixels: null, changedRatio: null,
    maxDelta: null, totalDiffRegions: 0, diffBoxes: [], packedMeta: [], patchFallbackReason: "SIZE_MISMATCH" });
  const canvas = PNG.sync.read(png);
  const { panels } = planDiffCanvas(a, b, stats);
  assert.equal(panels.length, 2);
  for (const [i, { dst }] of panels.entries()) assert.deepEqual(rgba(canvas, dst.x, dst.y), Array(4).fill(i ? 102 : 21));
});

test("orientation is descriptive only, including missing vs 1 and identical raw pixels", () => {
  const a = source(4, 3), b = source(4, 3, "b");
  for (const [oa, ob, mismatch, note] of [
    [undefined, 1, true, true], [6, 1, true, true], [6, 6, false, true], [1, 1, false, false], [undefined, undefined, false, false],
  ]) {
    const result = render({ ...a, exifOrientation: oa }, { ...b, exifOrientation: ob });
    assert.equal(result.identical, true);
    assert.equal(result.orientationMismatch, mismatch ? true : undefined);
    assert.equal(Boolean(result.orientationNote), note);
    if (note) assert.match(result.orientationNote, /unrotated/);
  }
});

test("JPEGs differing only in EXIF orientation retain raw dimensions and exact equality in the vault", t => {
  const { dir, vault } = diffVault(t);
  const base = jpeg.encode(source(19, 9)).data;
  const refs = [1, 6].map(orientation => {
    const file = path.join(dir, orientation + ".jpg");
    // APP1 Exif, little-endian TIFF IFD0 containing one SHORT Orientation.
    const app1 = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000000000000000000", "hex");
    app1.writeUInt16LE(orientation, 28);
    fs.writeFileSync(file, Buffer.concat([base.subarray(0, 2), app1, base.subarray(2)]));
    return vault.ingestFile(file).sha256;
  });
  const run = () => generateSheet(vault, { grid: "diff", refs }).sheets[0];
  const sheet = run();
  assert.deepEqual([sheet.before.size, sheet.after.size, sheet.orientationMismatch, sheet.identical, sheet.maxDelta],
    ["19x9", "19x9", true, true, 0]);
  assert.match(sheet.orientationNote, /A: 1, B: 6/);
  assert.deepEqual(run(), { ...sheet, cached: true });
});

test("tile BFS connects diagonals but not row-wrap neighbors; cap follows deterministic priority sort", () => {
  const a = source(80, 64);
  const result = render(a, changed(a, [[79, 0], [0, 16], [16, 32], [79, 63]]));
  assert.deepEqual(result.diffBoxes.map(r => [r.id, r.changedPixels, r.region]), [
    ["#D1", 2, { x: 0, y: 16, w: 17, h: 17 }],
    ["#D2", 1, { x: 79, y: 0, w: 1, h: 1 }],
    ["#D3", 1, { x: 79, y: 63, w: 1, h: 1 }],
  ]);
  const wide = source(640, 8);
  const capped = render(wide, changed(wide, [...Array.from({ length: 20 }, (_, n) => [32 * n, 0]), [609, 0]]));
  assert.equal(capped.totalDiffRegions, 20);
  assert.equal(capped.diffBoxes.length, MAX_DIFF_BOXES);
  assert.equal(capped.diffBoxes[0].region.x, 608);
  assert.equal(capped.diffBoxes[15].id, "#D16");
  assert.equal(capped.diffBoxes[15].region.x, 448);
  assert.equal(capped.packedMeta.length, 2 * MAX_PATCH_PAIRS);
  assert.equal(capped.unpackedDiffBoxes.length, 8);
  assert.ok(capped.unpackedDiffBoxes.every(r => r.reason === "PAIR_LIMIT"));
});

test("fixed-point sweep revisits an earlier survivor after L-shaped union; shared edges never merge", () => {
  const box = (x0, y0, x1, y1, changedPixels = 1) => ({ x0, y0, x1, y1, changedPixels });
  const edgeX = box(6, 0, 8, 8), edgeY = box(0, 5, 6, 9);
  const input = [box(0, 0, 2, 2), box(1, 3, 5, 5), box(4, 1, 6, 4), edgeX, edgeY];
  for (const boxes of [input, input.slice().reverse()]) {
    assert.deepEqual(mergeDiffBoxes(boxes), [box(0, 0, 6, 5, 3), edgeX, edgeY]);
  }
});

test("tiny and thin images tight-wrap readable 5x7 headers, unscaled patches and bounded overviews", () => {
  for (const [w, h] of [[1, 1], [16, 16], [1, 2000], [20000, 50]]) {
    const a = source(w, h);
    const same = render(a, a);
    const diff = render(a, changed(a, [[w - 1, h - 1]]));
    assert.equal(same.layout.panels.length, 2);
    assert.equal(diff.layout.panels.length, 3);
    for (const { layout, canvas } of [same, diff]) {
      const boxes = [...layout.panels, ...layout.patches];
      assert.equal(canvas.width, Math.max(...boxes.map(p => p.x + p.panelW)) + 8);
      assert.equal(canvas.height, Math.max(...boxes.map(p => p.dst.y + p.dst.h)) + 8);
      for (const p of boxes) {
        assert.match(p.label, /^[0-9A-Z#.,x -]+$/);
        assert.ok(p.label.length * 6 - 1 + 8 <= p.panelW);
        assert.equal(p.dst.x, p.x + Math.floor((p.panelW - p.dst.w) / 2));
        const bar = Buffer.alloc(p.panelW * 20 * 4, Buffer.from([31, 41, 55, 255]));
        drawText5x7(bar, p.panelW, 20, 4, 6, p.label, 255, 255, 255);
        for (let y = 0; y < 20; y++) {
          const off = ((p.y + y) * canvas.width + p.x) * 4;
          assert.deepEqual(canvas.data.subarray(off, off + p.panelW * 4), bar.subarray(y * p.panelW * 4, (y + 1) * p.panelW * 4));
        }
      }
    }
    if (w === 1 && h === 1) assert.equal(diff.patchFallbackReason, "GLOBAL_CHANGE");
    else {
      assert.equal(diff.packedMeta.length, 2);
      for (const { region, dst } of diff.packedMeta) {
        assert.deepEqual([dst.w, dst.h, region.x + dst.w, region.y + dst.h], [region.w, region.h, w, h]);
      }
    }
    const panel = diff.layout.panels[2].dst;
    assert.deepEqual(rgba(diff.canvas, panel.x + panel.w - 1, panel.y + panel.h - 1), [225, 29, 72, 255]);
  }
});

test("overview-only geometry maximizes minimum effective scale and retains tie order", () => {
  for (const [width, height, cols] of [[20, 20, 2], [1900, 1900, 2], [100, 3000, 3], [3000, 100, 1]]) {
    const a = { width, height };
    const layout = planDiffCanvas(a, a, { changedPixels: 1, totalPixels: 1, diffBoxes: [] });
    assert.equal(layout.panels.filter(p => p.y === 8).length, cols);
    assert.ok(layout.width <= 2000 && layout.height <= 2000);
    assert.equal(layout.patchFallbackReason, "GLOBAL_CHANGE");
    assert.equal(layout.unpackedDiffBoxes, undefined);
  }
  const a = { width: 4000, height: 100 };
  const stacked = planDiffCanvas(a, { width: 1, height: 1 }, { sizeMismatch: true });
  assert.equal(stacked.panels[0].x, stacked.panels[1].x);
  assert.ok(stacked.panels[0].y < stacked.panels[1].y);
});

function shelves(widths) {
  const a = { width: 4000, height: 500 };
  const diffBoxes = widths.map((w, i) => ({ id: "#D" + (i + 1), region: { x: 0, y: 0, w: w - 16, h: 1 } }));
  return planDiffCanvas(a, a, { changedPixels: 100, totalPixels: 2_000_000, diffBoxes });
}

test("shelves try horizontal/vertical current row then horizontal/vertical new row, retaining exact destinations", () => {
  const { panels, patches } = shelves([500, 600, 500, 1300]);
  const y = 8 + 20 + panels[0].dst.h + 12;
  assert.deepEqual(patches.map(p => [p.x, p.y]), [
    [8, y], [512, y], [1020, y], [1020, y + 41],
    [8, y + 86], [512, y + 86], [8, y + 131], [8, y + 172],
  ]);
  for (const { region, dst } of patches) assert.deepEqual([dst.w, dst.h], [region.w, region.h]);
});

test("a failed trial does not move the shelf; later boxes still pack up to eight pairs", () => {
  const layout = shelves([500, 2100, ...Array(9).fill(100)]);
  assert.equal(layout.patches.length, 16);
  assert.equal(layout.patches[2].diffId, "#D3");
  assert.equal(layout.patches[2].x, 1020);
  assert.deepEqual(layout.unpackedDiffBoxes, [
    { id: "#D2", reason: "INSUFFICIENT_SPACE" }, { id: "#D10", reason: "PAIR_LIMIT" }, { id: "#D11", reason: "PAIR_LIMIT" },
  ]);
  const failed = shelves([1985, 3000]);
  assert.deepEqual([failed.patchFallbackReason, failed.patches, failed.unpackedDiffBoxes], ["INSUFFICIENT_SPACE", [], undefined]);
});

test("inverse bins hit the exact crimson sample; outlines are exterior only and do not cover adjacent changes", () => {
  const a = source(1001, 128);
  const { dst } = planDiffCanvas(a, a, { changedPixels: 1, totalPixels: 128128,
    diffBoxes: [{ id: "#D1", region: { x: 20, y: 20, w: 1, h: 1 } }] }).panels[2];
  const different = (src, out) => {
    for (let x = 20; x < src - 10; x++) if (bin(x, src, out) !== Math.floor(x * out / src)) return x;
    assert.fail("expected a nontrivial inverse bin");
  };
  const sx = different(a.width, dst.w), sy = different(a.height, dst.h);
  const { canvas } = render(a, changed(a, [[sx, sy]]));
  const x = dst.x + bin(sx, a.width, dst.w), y = dst.y + bin(sy, a.height, dst.h);
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    assert.deepEqual(rgba(canvas, x + i, y + j), i || j ? [37, 99, 235, 255] : [225, 29, 72, 255]);
  }
  assert.deepEqual(rgba(canvas, x + 3, y), [250, 250, 250, 255]);
  for (let o = 0; o < dst.w; o++) {
    for (let i = Math.floor(o * a.width / dst.w); i < Math.floor((o + 1) * a.width / dst.w); i++) {
      assert.equal(bin(i, a.width, dst.w), o);
    }
  }
  const thin = source(20000, 1);
  const adjacent = render(thin, changed(thin, [[78, 0], [158, 0]]));
  const d = adjacent.layout.panels[2].dst;
  assert.equal(adjacent.diffBoxes.length, 2);
  for (const sx of [78, 158]) assert.deepEqual(rgba(adjacent.canvas, d.x + bin(sx, thin.width, d.w), d.y), [225, 29, 72, 255]);
});

test("warm reuse needs both the LRU digest and verified bytes; cold restart skips a redundant write", t => {
  const { vault, run, args, a } = fixtures(t);
  const { read, write } = PNG.sync;
  const decoder = t.mock.method(PNG.sync, "read", (...args) => {
    assert.equal(vault._lockDepth, 0);
    return read(...args);
  });
  const encoder = t.mock.method(PNG.sync, "write", (...args) => {
    assert.equal(vault._lockDepth, 0);
    return write(...args);
  });
  const cold = run();
  const file = cold.outputPath, sidecar = file + ".sha256", png = fs.readFileSync(file);
  assert.match(path.basename(file), /^sheet_sh1_[a-f0-9]{16}\.png$/);
  assert.equal(cold.cached, false);
  const rename = t.mock.method(fs, "renameSync");
  const warm = run();
  assert.deepEqual(warm, { ...cold, cached: true });
  warm.diffBoxes[0].region.x = 999;
  warm.packedDiffRegions[0].region.x = 999;
  assert.deepEqual(run(), { ...cold, cached: true }, "no caller-owned rectangle in the metadata LRU");
  assert.deepEqual([decoder.mock.callCount(), encoder.mock.callCount()], [2, 1]);
  clearDiffMetaCache();
  assert.deepEqual(run(), cold);
  assert.deepEqual([decoder.mock.callCount(), encoder.mock.callCount()], [4, 2]);
  assert.equal(rename.mock.calls.some(call => [file, sidecar].includes(call.arguments[1])), false);
  assert.deepEqual(fs.readFileSync(file), png);
  // A self-consistent but unrelated PNG with matching dimensions is not a hit.
  const unrelated = read(png);
  unrelated.data.fill(7);
  const wrong = write(unrelated);
  fs.writeFileSync(file, wrong);
  fs.writeFileSync(sidecar, cacheDigest(file, wrong));
  assert.ok(validCache(vault, file, unrelated.width, unrelated.height));
  assert.deepEqual(run(), cold);
  assert.deepEqual(fs.readFileSync(file), png);
  fs.writeFileSync(sidecar, "0".repeat(64));
  assert.equal(run().cached, false);
  fs.writeFileSync(file, wrong);
  assert.equal(run().cached, false);
  assert.equal(run().cached, true);
  assert.deepEqual(fs.readFileSync(file), png);

  const reversed = run({ refs: [...args.refs].reverse() });
  assert.equal(reversed.cached, false);
  assert.notEqual(reversed.outputPath, file);
  assert.equal(reversed.before.sha256, cold.after.sha256);
  assert.equal(reversed.after.sha256, cold.before.sha256);
  assert.notEqual(run({ threshold: 0 }).outputPath, file);
  vault.updateMeta(a.sha256, { userTitle: "修改后的标题", allowOverwriteUserTitle: true });
  const fresh = run();
  assert.equal(fresh.cached, true);
  assert.equal(fresh.before.title, "修改后的标题");
  assert.equal(fresh.packedDiffRegions[0].title, fresh.before.title);
  assert.equal(fresh.outputPath, file);
});

test("metadata LRU retains 64 verified entries, refreshes hits and evicts only the oldest", t => {
  const { run, vault } = fixtures(t, 2, 2, [[0, 0]]);
  clearDiffMetaCache();
  vault.maxCrops = 80;
  for (let threshold = 0; threshold < 64; threshold++) assert.equal(run({ threshold }).cached, false);
  assert.equal(run({ threshold: 0 }).cached, true);
  assert.equal(run({ threshold: 64 }).cached, false);
  assert.equal(run({ threshold: 0 }).cached, true);
  assert.equal(run({ threshold: 1 }).cached, false);
  assert.equal(run({ threshold: 1 }).cached, true);
});

for (const [field, code] of [["deleteGen", "IMAGE_NOT_FOUND"], ["cropGen", "CACHE_BUSY"], ["source", "IMAGE_NOT_FOUND"]]) {
  test("diff rejects changes between locks and on a prepared warm delivery: " + field, t => {
    const { a, args, run, vault } = fixtures(t);
    const change = n => {
      if (field === "source") fs.utimesSync(a.blobPath, n, n);
      else vault.withLock(() => bumpGenerationLocked(vault.root, field));
    };
    const cold = prepareSheet(vault, args);
    change(10);
    assert.throws(() => cold.render(), { code });
    assert.equal(fs.readdirSync(vault.cropsDir).length, 0);
    assert.equal(run().cached, false);
    assert.equal(run().cached, true);
    const warm = prepareSheet(vault, args);
    change(11);
    assert.throws(() => warm.render(), { code });
    assert.equal(run().cached, false);
    assert.equal(run().cached, true);
  });
}

test("diff fails closed on unsupported, corrupt, missing and unprobeable legacy sources", t => {
  const { a, b, dir, vault, run } = fixtures(t);
  const webp = path.join(dir, "unsupported.webp");
  fs.writeFileSync(webp, Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex"));
  const other = vault.ingestFile(webp);
  assert.throws(() => run({ refs: [a.sha256, other.sha256] }),
    { code: "RENDER_FAILED", details: { code: "RENDER_FAILED", reason: "UNSUPPORTED_FORMAT" } });
  assert.equal(run().cached, false);
  const original = fs.readFileSync(b.blobPath);
  fs.writeFileSync(b.blobPath, Buffer.alloc(original.length));
  assert.throws(run, { code: "RENDER_FAILED" });
  const index = vault.loadIndexRaw();
  delete index.items[b.sha256].interlace;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  assert.throws(run, { code: "RENDER_FAILED" });
  fs.writeFileSync(b.blobPath, original);
  assert.equal(run().cached, false);
  fs.unlinkSync(a.blobPath);
  assert.throws(run, { code: "RENDER_FAILED" });
});

test("memory admission precedes decoding; nested reservations and malformed decodes always release", t => {
  const { vault, args, run } = fixtures(t, 2, 2, [[0, 0]]);
  assert.equal(MAX_CONCURRENT_DIFF_BYTES, 560 * 1024 * 1024);
  const limited = { code: "RENDER_FAILED", details: { code: "RENDER_FAILED", reason: "DIFF_MEMORY_LIMIT", retryable: true } };
  const reserve = 20 * 1024 * 1024 + 32;
  const decoder = t.mock.method(PNG.sync, "read");
  const restore = configureDiffForTest(reserve - 1);
  try {
    assert.throws(run, limited);
    assert.throws(() => executeTool("iris_sheet", { ...args, vaultDir: vault.root }), limited);
    assert.equal(decoder.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  } finally { restore(); }
  t.after(configureDiffForTest(reserve));
  const a = source(2, 2), b = source(2, 2, "b");
  for (const bad of [{ width: 0 }, { height: 3.5 }, { width: Number.MAX_SAFE_INTEGER }, { width: 32_000_001 }]) {
    assert.throws(() => renderDiff({ ...a, ...bad }, b, 8, assert.fail), { code: "RENDER_FAILED" });
  }
  for (const bad of [{ ...a, height: 3 }, { ...a, width: 1 }, { ...a, data: Buffer.alloc(15) }, null]) {
    assert.throws(() => renderDiff(a, b, 8, () => bad), { code: "RENDER_FAILED" });
  }
  assert.throws(() => renderDiff(a, b, 8, () => { throw new Error("decoder stopped"); }), /decoder stopped/);
  renderDiff(a, b, 8, item => {
    assert.throws(() => renderDiff(a, a, 8, assert.fail), limited);
    return item;
  });
  assert.equal(run().cached, false);
  assert.equal(run().cached, true);
});

test("interval sweep agrees with an exhaustive fixed-point reference through repeated bins and bridges", () => {
  function exhaustive(input) {
    const rows = structuredClone(input);
    outer: for (;;) {
      for (let i = 0; i < rows.length; i++) {
        const a = rows[i];
        for (let j = i + 1; j < rows.length; j++) {
          const b = rows[j];
          if (a.x0 >= b.x1 || b.x0 >= a.x1 || a.y0 >= b.y1 || b.y0 >= a.y1) continue;
          a.changedPixels += b.changedPixels;
          for (const axis of ["x", "y"]) {
            a[axis + 0] = Math.min(a[axis + 0], b[axis + 0]);
            a[axis + 1] = Math.max(a[axis + 1], b[axis + 1]);
          }
          rows.splice(j, 1);
          continue outer;
        }
      }
      return rows;
    }
  }
  let seed = 173;
  const sample = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  const order = (a, b) => a.x0 - b.x0 || a.y0 - b.y0;
  for (let pass = 0; pass < 100; pass++) {
    const boxes = Array.from({ length: 35 }, () => {
      const x0 = sample(23), y0 = sample(25);
      return { x0, y0, x1: x0 + 1 + sample(6), y1: y0 + 1 + sample(6), changedPixels: 1 };
    });
    assert.deepEqual(mergeDiffBoxes(boxes).sort(order), exhaustive(boxes).sort(order));
  }
});
