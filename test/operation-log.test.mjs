import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { executeAppTool } from "../src/app-router.mjs";
import { beginUpload } from "../src/app-upload.mjs";
import { CLIPBOARD_ERROR_CODES } from "../src/clipboard.mjs";
import {
  droppedEvents, inspectTotalBytes, readOperations, recordOperation, recordResult, resultDiagnostics,
} from "../src/operation-log.mjs";
import { sha256Buffer } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";
import { fixture, app, read } from "./fixtures/operation-log-fixtures.mjs";

test("mixed generations project each optional field independently on write and read", t => {
  const { vault, current, previous, file } = fixture(t);
  vault.ensureLayout();
  const ref = "a83f21cd", sha256 = ref.repeat(8);
  const valid = { ref, source: "mcp", cached: false, strategy: "fold" };
  const bad = { ref: sha256, source: file, cached: "false", strategy: "native-1:1" };
  const base = { event: "overview", recordedAt: new Date().toISOString(), ok: true, durationMs: 0 };
  const expected = [];
  for (const key of Object.keys(bad)) {
    const fields = { ...valid, [key]: bad[key] };
    recordOperation(vault, "overview", fields);
    const kept = { ...valid };
    delete kept[key];
    expected.push(kept);
  }
  for (const invalid of [file, "DEADBEEF", "cafe12345", "deadbee", ["deadbeef"], 12345678]) {
    recordOperation(vault, "overview", { ref: invalid, source: "cli", cached: 0 });
    expected.push({ source: "cli" });
  }
  recordOperation(vault, "prewarm", valid);
  const strip = ({ id, recordedAt, event, ok, durationMs, ...fields }) => fields;
  const lines = read(current).trimEnd().split("\n");
  assert.deepEqual(lines.map(line => strip(JSON.parse(line))), expected);
  assert.ok(lines.every(line => Buffer.byteLength(line) + 1 <= 1024));
  assert.ok(!read(current).includes(sha256));

  fs.writeFileSync(previous, [base, { ...base, ...bad, cached: false, title: file },
    { ...base, ...valid, cached: 1, input: file }, { ...base, ...valid, ref: sha256 },
    { ...base, title: "x".repeat(1024) }].map(row => JSON.stringify(row) + "\n").join(""));
  const { items, invalid } = readOperations(vault);
  assert.equal(invalid, 1); // oversized line only
  assert.equal(new Set(items.map(row => row.id)).size, items.length);
  assert.deepEqual(items.reverse().map(strip), [{}, { cached: false }, { ref, source: "mcp", strategy: "fold" },
    { source: "mcp", cached: false, strategy: "fold" }, ...expected]);
});

test("diagnostics use resolved identities and cache-backed layouts, never raw refs or resize strategies", () => {
  const ref = "deadcafe", shortId = ref + "0001";
  const identity = { sha256: shortId.padEnd(64, "0"), shortId };
  const inspect = { shortId, overviewLayout: "fold", overviewCached: false, overviewStrategy: "rational-area-1:2" };
  assert.deepEqual(resultDiagnostics("inspect", [inspect]), { ref, strategy: "fold", cached: false });
  assert.deepEqual(resultDiagnostics("inspect", { items: [inspect, inspect] }), {});
  assert.deepEqual(resultDiagnostics("inspect", [{ ...inspect, overviewStrategy: "direct-blob" }]), { ref });
  assert.deepEqual(resultDiagnostics("inspect", [{ input: "deadbeef.png", error: "deadbeef", ...identity }]), {});
  assert.deepEqual(resultDiagnostics("note", { ref, input: ref, shortId: "deadbeef.png" }), {});
  assert.deepEqual(resultDiagnostics("overview", { ...identity, layout: "single", strategy: "direct-blob", cached: true }), { ref });
  assert.deepEqual(resultDiagnostics("overview", { ...identity, layout: "single", strategy: "native-1:1", cached: false }),
    { ref, strategy: "single", cached: false });
  for (const [event, strategy, field] of [["overview", "pages", "pages"], ["crop", "crop", "crops"]]) {
    const project = parts => resultDiagnostics(event, { ...identity, layout: strategy, [field]: parts, cached: true });
    assert.deepEqual(project([{ cached: true }, { cached: true }]), { ref, strategy, cached: true });
    assert.deepEqual(project([{ cached: true }, { cached: false }]), { ref, strategy, cached: false });
    for (const parts of [[], undefined, [{ cached: false }, {}], [{ cached: 1 }], [null]]) {
      assert.deepEqual(project(parts), { ref, strategy });
    }
  }
});

test("clip capture errors log only the clipboard code, never helper diagnostics or clipboard contents", t => {
  const { vault, current, file } = fixture(t);
  vault.ensureLayout();
  const expected = [];
  for (const code of [...CLIPBOARD_ERROR_CODES, "CLIPBOARD_PRIVATE"]) {
    const error = Object.assign(new Error("private clipboard text"), {
      details: { code, input: file }, stderr: "private subprocess output",
    });
    recordResult(vault, "clip", performance.now(), null, error, { source: "cli" });
    expected.push({ event: "clip", source: "cli", ok: false, code: code === "CLIPBOARD_PRIVATE" ? "FAILED" : code });
  }
  const fields = ({ id, recordedAt, durationMs, ...rest }) => rest;
  assert.deepEqual(read(current).trim().split("\n").map(line => fields(JSON.parse(line))), expected);
  assert.deepEqual(readOperations(vault).items.reverse().map(fields), expected);
});

test("clip records one resolved ref and optional overview, but sums only committed originals across a batch", t => {
  const { vault, current, file } = fixture(t);
  vault.ensureLayout();
  const ref = "deadcafe", sha256 = ref.repeat(8);
  const image = { sha256, blobPath: file, originalNames: ["private.png"], userTitle: "secret", bytes: 17 };
  const preview = { ...image, overviewLayout: "fold", overviewCached: false, overviewPath: file };
  const invalid = { input: "https://remote/private.png", code: "INVALID_CLIPBOARD_URI", error: "denied", bytes: 99 };
  const log = result => recordResult(vault, "clip", performance.now(), result, null,
    { source: "cli", ...resultDiagnostics("clip", result) });
  log({ items: [image], markdown: "![secret](file:///private.png)" });
  log({ items: [preview] });
  log({ items: [{ ...preview, overviewStrategy: "direct-blob" }] });
  log({ items: [image, { ...image, bytes: 22 }] });
  log({ partial: true, items: [image, invalid, { ...image, noteCommitted: false }, preview] });
  assert.deepEqual(resultDiagnostics("clip", { items: [{ ...invalid, sha256 }] }), {});
  const rows = read(current).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(rows.every(row => row.event === "clip" && row.source === "cli"));
  assert.deepEqual(rows.map(({ id, recordedAt, durationMs, event, source, ...rest }) => rest), [
    { ok: true, ref, bytes: 17 },
    { ok: true, ref, bytes: 17, strategy: "fold", cached: false },
    { ok: true, ref, bytes: 17 },
    { ok: true, bytes: 39 },
    { ok: false, bytes: 34, code: "FAILED" },
  ]);
});

test("clip copy, preview and recovery failures retain committed bytes even if the report still says ok", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  const row = { shortId: "a83f21cd0001", bytes: 31, archiveCommitted: true, noteCommitted: true };
  const log = (extra, item = row) => {
    const result = { ok: true, items: [item], ...extra };
    recordResult(vault, "clip", performance.now(), result, null, { source: "cli", ...resultDiagnostics("clip", result) });
  };
  for (const copyCode of CLIPBOARD_ERROR_CODES) log({ copied: false, copyError: "private failure", copyCode });
  log({ overviewFailed: 1 }, { ...row, code: "OVERVIEW_FAILED", overviewError: "private preview" });
  for (const state of [{ pendingRecovery: true }, { indexUpdated: false }, { lockReleased: false }]) {
    log({}, { ...row, ...state, code: "PENDING_RECOVERY" });
  }
  const codes = [...CLIPBOARD_ERROR_CODES, "OVERVIEW_FAILED", ...Array(3).fill("PENDING_RECOVERY")];
  assert.deepEqual(readOperations(vault).items.reverse().map(({ id, recordedAt, durationMs, ...rest }) => rest),
    codes.map(code => ({ event: "clip", source: "cli", ok: false, code, bytes: 31, ref: "a83f21cd" })));
  assert.doesNotMatch(read(current), /private|copyError|copyCode|a83f21cd0001/);
});

test("H3: inspect bytes count resolved originals, not failed slots or preview bytes; invalid totals stay absent", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  const row = { sha256: "a".repeat(64), bytes: 13 };
  assert.equal(inspectTotalBytes([row, row, { ...row, archiveCommitted: true, overviewError: "no preview" },
    { error: "missing", bytes: 101 }, { ...row, noteCommitted: false }]), 39);
  assert.equal(inspectTotalBytes([{ error: "missing" }]), 0);
  assert.equal(inspectTotalBytes([{ ...row, bytes: Number.MAX_SAFE_INTEGER }]), Number.MAX_SAFE_INTEGER);
  for (const bytes of [undefined, -1, 0.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(inspectTotalBytes([row, { ...row, bytes }]), undefined);
  }
  // An explicitly unknown pre-truncation total must not fall back to a
  // plausible but incomplete sum of the remaining receipt fields.
  const compact = { truncated: true, items: [{ bytes: 13 }] };
  for (const totalBytes of [undefined, 0, 26]) {
    recordResult(vault, "inspect", performance.now(), compact, null, { source: "mcp", totalBytes });
  }
  recordResult(vault, "inspect", performance.now(), { items: [row, row] }, null, { source: "cli" });
  const logs = read(current).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(logs.map(entry => entry.bytes), [undefined, 0, 26, 26]);
  assert.ok(logs.every(entry => !("totalBytes" in entry) && !("items" in entry)));
});

test("H3: a failed overview keeps archived bytes; completely unresolved input logs zero", t => {
  const { vault, file, tmp, model, run } = fixture(t);
  fs.writeFileSync(file, fs.readFileSync(file).subarray(0, 33)); // Valid IHDR without pixels.
  const report = model("inspect", { paths: [file], overview: true });
  assert.ok(report.items[0].archiveCommitted && report.items[0].overviewError);
  const missing = run({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
    name: "iris_inspect", arguments: { paths: [path.join(tmp, "missing.png")] },
  } });
  assert.equal(missing.result.isError, true);
  const [unresolved, preview] = readOperations(vault).items;
  assert.equal(unresolved.bytes, 0);
  assert.equal(preview.bytes, fs.statSync(file).size);
  assert.equal(preview.ok, false);
  assert.ok(!("cached" in preview));
});

test("H3: overflow cannot become a partial sum when inspect drops per-row bytes", t => {
  const { vault, file, run } = fixture(t);
  const image = vault.ingestFile(file);
  const rows = Array.from({ length: 20 }, () => ({ ...image }));
  rows.at(-1).bytes = Number.MAX_SAFE_INTEGER;
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const reply = run({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
    name: "iris_inspect", arguments: { paths: rows.map(row => row.sha256) },
  } });
  const report = JSON.parse(reply.result.content[0].text);
  assert.ok(report.truncated && report.items.some(row => row.bytes === undefined));
  const [log] = readOperations(vault).items;
  assert.equal(log.ok, true);
  assert.ok(!("bytes" in log));
});

test("32 deferred audits survive a prewarm overflow and both queues flush only to their own vault", t => {
  const { vault, tmp, current } = fixture(t);
  vault.ensureLayout();
  const other = new IrisVault(path.join(tmp, "other"));
  other.ensureLayout();
  const before = droppedEvents;
  const warm = bytes => recordOperation(vault, "crop", { defer: true, source: "prewarm", bytes, cached: false, strategy: "crop" });
  warm(999);
  for (let i = 0; i < 32; i++) {
    recordResult(vault, "verify", performance.now(), { bytes: i }, null, i ? { source: "app", defer: true } : true);
    warm(i);
  }
  assert.equal(droppedEvents, before + 1);
  recordOperation(other, "inspect");
  assert.deepEqual(readOperations(other).items.map(r => r.event), ["inspect"]);
  assert.equal(fs.existsSync(vault.logsDir), false);
  recordOperation(new IrisVault(vault.root), "note");
  recordOperation(vault, "inspect");
  const rows = read(current).trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 66);
  for (let i = 0; i < 32; i++) {
    const [audit, crop] = rows.slice(i * 2, i * 2 + 2);
    assert.deepEqual([audit.event, audit.bytes, audit.source], ["verify", i, i ? "app" : undefined]);
    assert.deepEqual([crop.event, crop.bytes, crop.source, crop.cached], ["crop", i, "prewarm", false]);
  }
  assert.deepEqual(rows.slice(-2).map(row => row.event), ["note", "inspect"]);
});

test("P2-06: both undefined lstat and ENOENT after enumeration are benign for staging temporaries only", t => {
  const { vault, file } = fixture(t);
  const { blobPath, notePath } = vault.ingestFile(file);
  const dirs = [path.dirname(blobPath), path.dirname(notePath), vault.pendingDir];
  const gone = new Set(), errors = new Set();
  for (const dir of dirs) {
    gone.add(path.join(dir, ".gone.tmp"));
    errors.add(path.join(dir, ".throw.tmp"));
  }
  for (const f of [...gone, ...errors]) fs.writeFileSync(f, "x");
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (name, ...args) => {
    if (gone.delete(name)) fs.unlinkSync(name);
    if (errors.delete(name)) {
      fs.unlinkSync(name);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return stat(name, ...args);
  });
  const report = vault.verify();
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.deepEqual(report.temporaryFiles, []);
  assert.equal(gone.size + errors.size, 0);
  fs.unlinkSync(notePath);
  assert.equal(vault.verify().ok, false);
});

test("P2-07: a later failure under the same lock cannot turn completed recovery into a failed event", t => {
  const { vault, file } = fixture(t);
  const interrupt = t.mock.method(vault, "saveIndex", () => { throw new Error("interrupted"); });
  vault.ingestFile(file);
  interrupt.mock.restore();
  assert.throws(() => vault.withLock(() => {
    vault.loadIndex();
    assert.equal(vault.pendingFiles().length, 0);
    throw Object.assign(new Error("following business failed"), { code: "ENOSPC" });
  }), /following business/);
  const [event] = readOperations(vault).items;
  assert.equal(event.event, "recover");
  assert.equal(event.source, undefined);
  assert.equal(event.ok, true);
  assert.equal(event.code, undefined);
  assert.equal(vault.verify().ok, true);
});

test("log cursors refresh a monotonic ten-minute idle TTL and expire exactly at the deadline", t => {
  const { vault } = fixture(t);
  vault.ensureLayout();
  for (let bytes = 1; bytes <= 3; bytes++) recordOperation(vault, "crop", { bytes });
  let time = 0;
  const page = cursor => readOperations(vault, { cursor, limit: 1, now: () => time });
  const first = page();
  time = 599_999;
  const second = page(first.nextCursor);
  assert.equal(second.items[0].bytes, 2);
  time = 600_000;
  assert.equal(page(second.nextCursor).items[0].bytes, 1);
  time += 600_000;
  assert.throws(() => page(first.nextCursor), { code: "LOG_CURSOR_EXPIRED" });
});

test("P2-08: identical legacy lines have independent anchors and stale snapshots never silently restart", async t => {
  const { vault, current } = fixture(t);
  vault.directory(vault.logsDir, true);
  const old = { event: "note", recordedAt: new Date().toISOString(), durationMs: 0, ok: true };
  fs.writeFileSync(current, (JSON.stringify(old) + "\n").repeat(4));
  const { items, nextCursor } = readOperations(vault, { limit: 2 });
  const more = readOperations(vault, { cursor: nextCursor });
  assert.equal(new Set([...items, ...more.items].map(r => r.id)).size, 4);
  for (let i = 0; i < 5; i++) readOperations(vault, { limit: 1 });
  assert.equal((await app("logs", { cursor: nextCursor })).structuredContent.error.code, "LOG_CURSOR_EXPIRED");
});

test("log readers detect rotation across adjacent 64-bit inode numbers", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "crop");
  const lstat = fs.lstatSync;
  let ino = 2n ** 55n;
  t.mock.method(fs, "lstatSync", (file, options) => {
    const stat = lstat(file, options);
    if (file === current) stat.ino = options?.bigint ? ino++ : Number(ino);
    return stat;
  });
  assert.throws(() => readOperations(vault), { code: "LOG_BUSY" });
});

test("direct log page limits are clamped to 1..200 for both initial reads and cursor continuation", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "crop");
  fs.writeFileSync(current, read(current).repeat(202));
  const first = readOperations(vault, { limit: 0 });
  const second = readOperations(vault, { limit: -1, cursor: first.nextCursor });
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0].id, second.items[0].id);
  assert.equal(readOperations(vault, { limit: 999 }).items.length, 200);
});

test("App commit and reveal take the short ref from successful receipts, not failed caller digests", async t => {
  const { vault, file, current } = fixture(t);
  const bytes = fs.readFileSync(file), sha256 = sha256Buffer(bytes), ref = sha256.slice(0, 8);
  const { uploadId } = (await app("ingest_begin", {
    originalName: "private.png", bytes: bytes.length, via: "app-picker",
  })).structuredContent.data;
  await app("ingest_chunk", { uploadId, offset: 0, chunkSha256: sha256, base64: bytes.toString("base64") });
  const unknown = "deadbeef".repeat(8);
  assert.equal((await app("ingest_commit", { uploadId, expectedSha256: unknown })).isError, true);
  assert.equal((await app("ingest_commit", { uploadId })).structuredContent.data.sha256, sha256);
  const reveal = sha256 => executeAppTool("iris_app_reveal", { sha256 }, { launcher: {
    spawn() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    },
  } });
  assert.equal((await reveal(sha256)).structuredContent.data.revealed, true);
  assert.equal((await reveal(unknown)).isError, true);
  const rows = readOperations(vault).items.reverse();
  assert.deepEqual(rows.map(r => [r.event, r.source, r.ok, r.ref]), [
    ["ingest.commit", "app", false, undefined], ["ingest.commit", "app", true, ref],
    ["reveal", "app", true, ref], ["reveal", "app", false, undefined],
  ]);
  assert.ok(rows.every(r => !("strategy" in r) && !("cached" in r)));
  for (const value of [sha256, "deadbeef", uploadId, "private.png", vault.root]) assert.ok(!read(current).includes(value));
});

test("summary is non-mutating, pending and lock diagnostics stay separate; recovery logs only after vault release", async t => {
  const { vault, file, lock, current } = fixture(t);
  const inspect = t.mock.method(vault, "saveIndex", () => { throw new Error("interrupt"); });
  const item = vault.ingestFile(file);
  inspect.mock.restore();
  const intent = vault.pendingFiles()[0];
  const before = read(intent);
  fs.mkdirSync(lock, { recursive: true });
  const summary = (await app("health", { mode: "summary" })).structuredContent.data;
  assert.equal(summary.pending, 1);
  for (const key of ["PENDING", "LOG_LOCK", "INDEX_UNAVAILABLE"]) assert.ok(summary.warnings.includes(key));
  assert.ok(!fs.existsSync(vault.indexPath));
  assert.equal(read(intent), before);
  fs.rmdirSync(lock);
  const mkdir = fs.mkdirSync;
  const states = [];
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === lock) states.push(fs.existsSync(vault.lockPath));
    return mkdir(dir, ...args);
  });
  assert.equal(vault.loadIndex().items[item.sha256].seenCount, 1);
  assert.deepEqual(states, [false]);
  assert.equal(JSON.parse(read(current)).event, "recover");
  const health = (await app("health", { mode: "summary" })).structuredContent.data;
  assert.equal(health.totalItems, 1);
  assert.equal(health.totalBlobBytes, fs.statSync(file).size);
  assert.deepEqual(health.byNoteStatus, { none: 1, overview: 0, "verified-1:1": 0 });
  assert.equal(health.pending, 0);
});

test("verify is exclusive and read-only: malformed logs, expired uploads and corrupt thumbs warn, not CAS failures", async t => {
  const { vault, file, current } = fixture(t);
  const { sha256, blobPath } = vault.ingestFile(file);
  const { uploadId } = beginUpload(vault, { bytes: 25, originalName: "x", via: "app-paste" });
  const session = path.join(vault.uploadsDir, uploadId, "session.json");
  fs.writeFileSync(session, JSON.stringify({ ...JSON.parse(read(session)), updatedAt: 0 }));
  const thumb = path.join(vault.directory(vault.thumbsDir, true), sha256 + "_th_t1_m320.png");
  fs.writeFileSync(thumb, "invalid");
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "bad\nhalf");
  const files = [current, session, thumb, blobPath, vault.indexPath, vault.absPath(vault.noteRelPath(sha256))];
  const snapshot = () => files.map(f => [fs.statSync(f).mtimeMs, fs.readFileSync(f)]);
  const before = snapshot();
  const first = app("health", { mode: "verify" });
  const second = await app("health", { mode: "verify" });
  assert.equal(second.structuredContent.error.code, "VERIFY_BUSY");
  const report = (await first).structuredContent.data;
  assert.equal(report.ok, true);
  assert.equal(report.checkedBlobs, 1);
  assert.equal(report.checkedNotes, 1);
  assert.deepEqual(report.errors, []);
  for (const key of ["logs", "thumbs", ".uploads"]) assert.ok(report.warnings.some(w => w.startsWith(key)));
  assert.deepEqual(snapshot(), before);
  recordOperation(vault, "inspect");
  assert.deepEqual(readOperations(vault).items.map(i => [i.event, i.source]),
    [["inspect", undefined], ["verify", "app"], ["verify", "app"]]);
  fs.writeFileSync(blobPath, "corrupt");
  assert.equal(vault.verify().ok, false);
});

test("linked optional directories are not followed, and cannot turn a good CAS into a bad one", async t => {
  const { vault, file, tmp, model } = fixture(t);
  const { sha256 } = vault.ingestFile(file);
  const outside = path.join(tmp, "untouched");
  fs.mkdirSync(outside);
  for (const dir of [vault.logsDir, vault.thumbsDir, vault.uploadsDir]) fs.symlinkSync(outside, dir, "junction");
  assert.equal(model("note", { ref: sha256, level: "overview", content: "still available" }).appended, 1);
  const result = vault.verify();
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 3);
  assert.equal((await app("logs", {})).isError, true);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("H1: operation log allowlist preserves HARDLINK_REPAIR_REQUIRED without downgrading to FAILED", t => {
  const { vault } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "verify", { ok: false, code: "HARDLINK_REPAIR_REQUIRED", source: "app" });
  recordOperation(vault, "rebuild-index", { ok: false, code: "HARDLINK_REPAIR_REQUIRED", source: "cli" });
  const rows = readOperations(vault).items;
  assert.deepEqual(rows.map(r => [r.event, r.ok, r.code, r.source]), [
    ["rebuild-index", false, "HARDLINK_REPAIR_REQUIRED", "cli"],
    ["verify", false, "HARDLINK_REPAIR_REQUIRED", "app"],
  ]);
});
