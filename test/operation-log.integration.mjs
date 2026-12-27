import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { MAX_INLINE_BYTES } from "../src/mcp-server.mjs";
import { droppedEvents, MAX_LOG_BYTES, readOperations, recordOperation } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { fixture, app, read } from "./fixtures/operation-log-fixtures.mjs";

test("H3: 15/19/20-slot inspect receipts log pre-truncation bytes once per input, including repeated SHA", t => {
  const { vault, tmp, file, current, run } = fixture(t);
  const other = path.join(tmp, "other.png");
  fs.writeFileSync(other, PNG.sync.write(new PNG({ width: 17, height: 29 })));
  const { sha256 } = vault.ingestFile(file, { userTitle: "私密\u0001".repeat(40) });
  const second = vault.ingestFile(other);
  const bytes = fs.statSync(file).size, otherBytes = fs.statSync(other).size;
  const missing = path.join(tmp, "缺失".repeat(30) + ".png");
  let omittedBytes = false;
  for (const count of [15, 19, 20]) {
    const failed = count === 19 ? 1 : 0;
    const paths = Array(count - 1 - failed).fill(count === 20 ? file : sha256);
    if (failed) paths.unshift(missing);
    paths.push(second.shortId);
    const expected = (count - 1 - failed) * bytes + otherBytes;
    const delivery = run({ jsonrpc: "2.0", id: count, method: "tools/call", params: {
      name: "iris_inspect", arguments: { paths },
    } }, { deferBatch: true });
    const [event] = delivery.events;
    assert.equal(event.totalBytes, expected);
    assert.deepEqual(event.diagnostics, { source: "mcp" });
    assert.ok(!("data" in event) && !("items" in event));
    const text = delivery.finish().result.content[0].text;
    assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
    const report = JSON.parse(text);
    assert.ok(report.truncated && !("totalBytes" in report));
    assert.deepEqual([report.count, report.failed, report.partial], [count, failed, !!failed]);
    omittedBytes ||= report.items.some(item => item.ok && !("bytes" in item));
    delivery.log();
    const [log] = readOperations(vault).items;
    assert.deepEqual([log.event, log.ok, log.bytes], ["inspect", !failed, expected]);
  }
  assert.ok(omittedBytes, "fixture must exercise a lossy bytes projection");
  const raw = read(current);
  assert.equal(raw.trim().split("\n").length, 3);
  for (const token of [sha256, second.sha256, file, "私密", "缺失", "totalBytes"]) assert.ok(!raw.includes(token));
});

test("P2-05: CLI verify neither creates logs nor repairs or rotates a full torn generation", async t => {
  const { vault, tmp, file, current, previous } = fixture(t);
  vault.ingestFile(file);
  const verify = async () => JSON.parse(await runNode(tmp, [
    fileURLToPath(new URL("../src/cli.mjs", import.meta.url)), "verify", "--vault", vault.root,
  ]));
  assert.equal((await verify()).ok, true);
  assert.equal(fs.existsSync(vault.logsDir), false);
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "x".repeat(MAX_LOG_BYTES - 8) + "\npartial");
  fs.writeFileSync(previous, "old\n");
  const state = () => [current, previous].map(f => [fs.statSync(f).mtimeMs, fs.readFileSync(f)]);
  const before = state();
  const report = await verify();
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some(w => w.startsWith("logs:")));
  assert.deepEqual(state(), before);
});

test("P2-08: stable anchors survive insertion, two real rotations, retries, and reject cross-vault use", async t => {
  const { vault, current, tmp } = fixture(t);
  vault.ensureLayout();
  const add = bytes => recordOperation(vault, "crop", { bytes });
  for (let i = 1; i <= 8; i++) add(i);
  const page = async cursor => (await app("logs", { cursor, limit: 2 })).structuredContent.data;
  const first = (await app("logs", { limit: 2 })).structuredContent.data;
  assert.ok(first.nextCursor.endsWith(":" + first.items[1].id));
  add(9);
  const second = await page(first.nextCursor);
  assert.deepEqual(second.items.map(r => r.bytes), [6, 5]);
  for (const n of [10, 11]) {
    fs.appendFileSync(current, "x".repeat(MAX_LOG_BYTES - fs.statSync(current).size - 1) + "\n");
    add(n);
  }
  const third = await page(second.nextCursor);
  const last = await page(third.nextCursor);
  assert.deepEqual(await page(first.nextCursor), second);
  assert.equal(last.nextCursor, null);
  const rows = [first, second, third, last].flatMap(p => p.items);
  assert.deepEqual(rows.map(r => r.bytes), [8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(new Set(rows.map(r => r.id)).size, 8);
  assert.deepEqual(readOperations(vault).items.map(r => r.bytes), [11, 10]);
  const other = new IrisVault(path.join(tmp, "other"));
  assert.throws(() => readOperations(other, { cursor: first.nextCursor }), { code: "LOG_CURSOR_EXPIRED" });
  await assert.rejects(app("logs", { cursor: first.nextCursor, offset: 1 }), /cursor or offset/);
});

test("log rotation and lock release retry transient errors without losing the event", t => {
  const { vault, lock, current, previous } = fixture(t);
  vault.ensureLayout();
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "x".repeat(MAX_LOG_BYTES - 1) + "\n");
  const before = droppedEvents, { renameSync, rmdirSync } = fs;
  let rotations = 0, releases = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === current && !rotations++) throw Object.assign(new Error("busy"), { code: "EACCES" });
    return renameSync(from, to);
  });
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !releases++) throw Object.assign(new Error("busy"), { code: "EPERM" });
    return rmdirSync(dir, ...args);
  });
  recordOperation(vault, "crop");
  assert.deepEqual([rotations, releases, droppedEvents], [2, 2, before]);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.statSync(previous).size, MAX_LOG_BYTES);
  assert.equal(JSON.parse(read(current)).event, "crop");
});

test("log writer rechecks ownership on every release retry and leaves a replacement lock intact", t => {
  const { vault, lock } = fixture(t);
  vault.ensureLayout();
  const rmdir = fs.rmdirSync;
  let attempts = 0;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !attempts++) {
      fs.renameSync(lock, lock + ".old");
      fs.mkdirSync(lock);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return rmdir(dir, ...args);
  });
  recordOperation(vault, "crop");
  assert.equal(attempts, 1);
  assert.ok(fs.existsSync(lock));
});

test("bounded JSONL rotates both 1 MiB generations and recovers a partial UTF-8 tail before appending", async t => {
  const { vault, current, previous } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "inspect", { bytes: 1 });
  const line = read(current);
  const n = Math.floor(MAX_LOG_BYTES / Buffer.byteLength(line));
  fs.writeFileSync(current, line.repeat(n));
  fs.writeFileSync(previous, line);
  recordOperation(vault, "overview", { bytes: 2, source: "cli", ref: "aaaa1234", cached: false, strategy: "single" });
  assert.equal(read(previous), line.repeat(n));
  assert.equal(JSON.parse(read(current)).event, "overview");
  fs.appendFileSync(current, Buffer.from([123, 34, 228, 184]));
  recordOperation(vault, "crop", { bytes: 3 });
  const page = (await app("logs", { limit: 2 })).structuredContent.data;
  assert.deepEqual(page.items.map(r => r.bytes), [3, 2]);
  assert.equal(page.items[1].cached, false);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.invalid, 0);
  assert.equal(page.total, n + 2);
  const next = await app("logs", { offset: 2, limit: 200 });
  assert.ok(Buffer.byteLength(JSON.stringify(next)) < 256 * 1024);
  assert.equal(next.structuredContent.data.items.length, 200);
  assert.equal(next.structuredContent.data.items[0].bytes, 1);
  assert.equal(readOperations(vault).items.length, 100);
  for (const file of [current, previous]) assert.ok(fs.statSync(file).size <= 1048576);
});

test("model and upload events use an allowlist; browsing, thumbnails and caller text are never logged", async t => {
  const { vault, current, model, file } = fixture(t);
  const secret = "secret-私人";
  const { sha256 } = model("inspect", { paths: [file], conversationId: secret }).items[0];
  model("overview", { ref: sha256 });
  model("crop", { ref: sha256, boxes: [{ x: 0, y: 0, w: 5, h: 5 }] });
  model("note", { ref: sha256, aiTitle: secret, summary: secret, content: secret, level: "overview" });
  model("note", { ref: sha256 });
  const { uploadId } = (await app("ingest_begin", { originalName: "private.png", bytes: 10, via: "app-picker" })).structuredContent.data;
  await app("ingest_cancel", { uploadId });
  recordOperation(vault, "reveal", { code: "SECRET", ok: false, sha256, base64: "SECRET", stack: "SECRET",
    uploadId, originalName: "private.png", conversationId: secret, path: file, title: secret.repeat(1000) });
  const log = read(current);
  for (const token of ["secret", "SECRET", "private.png", sha256, uploadId, vault.root, "iVBORw0"]) {
    assert.ok(!log.includes(token));
  }
  const lines = log.trim().split("\n");
  assert.ok(lines.every(row => Buffer.byteLength(row) + 1 <= 1024));
  const rows = lines.map(row => JSON.parse(row));
  const ref = sha256.slice(0, 8);
  assert.deepEqual(rows.map(r => [r.event, r.source, r.ref, r.strategy, r.cached]), [
    ["inspect", "mcp", ref, undefined, undefined],
    ["overview", "mcp", ref, "single", false],
    ["crop", "mcp", ref, "crop", false],
    ["note", "mcp", ref, undefined, undefined],
    ["note", "mcp", ref, undefined, undefined],
    ["ingest.cancel", "app", undefined, undefined, undefined],
    ["reveal", undefined, undefined, undefined, undefined],
  ]);
  assert.equal(rows[0].bytes, fs.statSync(file).size);
  assert.equal(rows.at(-1).code, "FAILED");
  assert.ok(rows.every(r => Number.isInteger(r.durationMs) && r.durationMs >= 0));
  await app("list", { scope: "all" });
  await app("detail", { sha256 });
  await app("consumption", { items: [{ sha256, region: null }] });
  await app("health", { mode: "summary" });
  model("index", {});
  for (let i = 0; i < 2; i++) await app("image", { sha256, tier: "thumb" });
  assert.equal(read(current), log);
  fs.appendFileSync(current, JSON.stringify({ ...rows[0], title: secret, stack: secret }) + "\n");
  assert.ok(!JSON.stringify(await app("logs", {})).includes(secret));
});

test("writer contention, disk failures and hard links cannot replace or block an archive receipt", async t => {
  const { vault, file, current, lock, model, tmp } = fixture(t);
  const { sha256 } = model("inspect", { paths: [file] }).items[0];
  const before = droppedEvents;
  fs.mkdirSync(lock);
  const note = () => model("note", { ref: sha256, content: "safe", level: "overview" });
  assert.equal(note().appended, 1);
  assert.equal(droppedEvents, before + 1);
  assert.ok(fs.existsSync(lock));
  fs.rmdirSync(lock);
  const write = t.mock.method(fs, "appendFileSync", () => { throw new Error("disk failed"); });
  assert.equal(note().appended, 1);
  write.mock.restore();
  assert.equal(droppedEvents, before + 2);
  assert.ok(!fs.existsSync(lock));
  const other = path.join(tmp, "outside");
  fs.linkSync(current, other);
  const body = read(other);
  assert.equal(note().appended, 1);
  assert.equal(read(other), body);
  assert.equal(droppedEvents, before + 3);
  assert.equal(vault.loadNoteDoc(sha256).observations.length, 3);
  assert.equal((await app("health", { mode: "summary" })).structuredContent.data.droppedEvents, droppedEvents);
  assert.ok(vault.verify().ok);
});
