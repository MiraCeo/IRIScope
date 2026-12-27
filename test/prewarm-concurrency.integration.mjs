import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { getAppImage } from "../src/app-images.mjs";
import { updateConfig } from "../src/config.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { createMcpHandler, executeTool, startStdioServer } from "../src/mcp-server.mjs";
import { PrewarmSession, getPrewarmDiagnostics, hasForegroundForSha, resetPrewarmDiagnostics } from "../src/prewarm.mjs";
import { IrisVault } from "../src/vault.mjs";
import { injectUnlockFailure } from "./fixtures/prewarm-fixtures.mjs";

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2025-11-25", clientInfo: { name: "test", version: "1" },
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
} };
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
let id = 1;
const rpc = (name, args) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call",
  params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: "A" } } });
const box = (x = 0, w = 1900) => ({ x, y: 1, w, h: 20 });
// Even the smallest pair needs 2104 px across or 2004 px with headers stacked.
// Keep small box() requests packable for exact-sheet joins.
const twoTiles = { x: 0, y: 0, w: 2040, h: 980 }, threeTiles = { ...twoTiles, w: 3600 };
const firstTile = { ...twoTiles, w: 1050 }, secondTile = { ...firstTile, x: 990 };

// Reuse only the input bytes. Every fixture still gets its own file and vault.
function sourcePng({ w, h }) {
  const png = new PNG({ width: w, height: h });
  png.data.fill(140);
  return PNG.sync.write(png, { filterType: 0, deflateLevel: 1 });
}
const smallPng = sourcePng({ w: 2310, h: 24 });
const twoTilePng = sourcePng(twoTiles), threeTilePng = sourcePng(threeTiles);

function barrier() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { release, promise };
}

// Hold the first real worker post, not its response. This makes revocation,
// worker death, stdio backpressure and concurrent edits deterministic.
function gate(t, type = "prewarm") {
  const entered = barrier(), posts = [], post = Worker.prototype.postMessage;
  let held = false;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    posts.push(job);
    if (!held && job.jobType === type) {
      held = true;
      entered.release({ thread: this, job, resume: () => post.call(this, job) });
    } else post.call(this, job);
  });
  return { posts, entered: entered.promise };
}

function fixture(t, maxCrops = 120, bytes = smallPng) {
  let handler;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-join-"));
  t.after(() => {
    try { handler?.closePrewarm(); }
    finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const home = fs.realpathSync.native(tmp);
  const a = path.join(home, "A"), b = path.join(home, "B"), file = path.join(home, "in.png");
  const configPath = path.join(home, "prefs", "config.json");
  const options = { home, configPath, legacyDir: path.join(home, "legacy"), env: {} };
  for (const [key, value] of Object.entries({ AGY_IRIS_PREWARM: "1", AGY_IRIS_MAX_CROPS: String(maxCrops),
    AGY_IRIS_OVERVIEW_MAX_SIDE: "1000", AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: a })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const vault = new IrisVault(a);
  fs.writeFileSync(file, bytes);
  const { sha256, blobPath } = vault.ingestFile(file);
  fs.mkdirSync(path.dirname(configPath));
  fs.writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, vaultDir: a, revision: 1, locale: "auto", hoverDwellMs: 400 }));
  const prewarm = new PrewarmSession(), paneId = randomUUID();
  handler = createMcpHandler({ configOptions: options, prewarm });
  const { handlePayload: run } = handler;
  run(init); run(ready);
  const item = (region = null) => ({ sha256, region });
  const app = async (name, args) => {
    const { result, error } = await run(rpc("app_" + name, args));
    assert.equal(error, undefined);
    const body = result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body));
    return body.data;
  };
  const replace = (items, revision = 1, pane = paneId, vaultEpoch = 1) =>
    app("prewarm", { vaultEpoch, paneId: pane, revision, items });
  const watch = (items, revision = 1, pane = paneId) =>
    app("prewarm", { vaultEpoch: 1, paneId: pane, revision, items, waitForResult: true });
  const files = () => fs.readdirSync(vault.cropsDir).filter(name => name.endsWith(".png"));
  const read = items => consumption.query(vault.physicalKey, "A", items);
  return { a, b, file, options, blobPath, configPath, vault, run, app, sha256, paneId, item, replace, watch, files, read,
    idle: () => prewarm.whenIdle() };
}

test("3.2-2: replacement settles the old waiter immediately; peers and a P0 join reuse one flight", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  const peer = randomUUID(), item = f.item();
  const obsolete = f.watch([item]);
  const held = await entered;
  const next = f.watch([item, item], 2);
  assert.deepEqual(await obsolete, { accepted: true });
  const other = f.watch([item], 1, peer);
  await tick();
  const model = f.run(rpc("overview", { ref: f.sha256 }));
  assert.ok(model instanceof Promise);
  assert.deepEqual(await f.replace([], 2, peer), { accepted: true });
  assert.deepEqual(await other, { accepted: true });
  const decode = t.mock.method(PNG.sync, "read");
  held.resume();
  assert.deepEqual(await next, { accepted: true, revision: 2, states: ["ready", "ready"] });
  assert.equal(JSON.parse((await model).result.content[0].text).cached, true);
  assert.equal(decode.mock.callCount(), 0);
  assert.equal(posts.length, 1);
  assert.deepEqual(f.read([item]).consumed, [null]);
});

for (const name of ["inspect", "overview", "crop"]) {
  test("P0: exact " + name + " joins once across panes, survives revoke and only consumes at delivery", async t => {
    const f = fixture(t), { entered, posts } = gate(t), second = randomUUID();
    const items = [f.item(name === "crop" ? box() : null)];
    const before = f.read(items);
    assert.deepEqual(await f.replace(items), { accepted: true });
    const held = await entered;
    await f.replace(items, 1, second);
    await tick();
    assert.equal(posts.length, 1);
    assert.deepEqual(f.read(items), before);
    assert.equal(fs.existsSync(f.vault.lockPath), false);
    assert.equal(fs.existsSync(f.configPath + ".lock"), false);
    const decode = t.mock.method(PNG.sync, "read");
    const edit = t.mock.method(IrisVault.prototype, "edit");
    const args = name === "inspect" ? { paths: [f.file], project: "one edit" } :
      name === "crop" ? { ref: f.sha256, boxes: [box()] } : { ref: f.sha256 };
    const waiting = f.run(rpc(name, args), { deferBatch: true });
    assert.ok(waiting instanceof Promise);
    assert.equal(fs.existsSync(f.vault.lockPath), false);
    await f.replace([], 2);
    await f.replace([], 2, second);
    assert.equal(f.run({ jsonrpc: "2.0", method: "ping", id: 91 }).id, 91);
    held.resume();
    const batch = await waiting;
    const { result } = batch.finish();
    assert.equal(result.isError, false, result.content[0].text);
    const data = JSON.parse(result.content[0].text);
    if (name === "inspect") {
      assert.equal(data.items[0].overviewCached, true);
      assert.equal(f.vault.loadNoteDoc(f.sha256).seenCount, 2);
      assert.equal(edit.mock.callCount(), 1);
    } else if (name === "overview") assert.equal(data.cached, true);
    else {
      assert.equal(data.crops.length, 1);
      const [sheet] = data.crops;
      assert.equal(sheet.cached, true);
      assert.equal(sheet.packed, true);
      assert.deepEqual(sheet.packedRegions.map(p => p.region), [box(0, 980), box(920, 980)]);
      assert.match(sheet.outputPath, /_pk_v4_[a-f0-9]{16}\.png$/);
      assert.deepEqual(f.files(), [path.basename(sheet.outputPath)]);
    }
    assert.equal(posts.filter(p => p.artifacts).length, 1);
    assert.equal(decode.mock.callCount(), 0, "no foreground decode");
    assert.deepEqual(f.read(items).consumed, [null]);
    batch.confirmDelivery();
    assert.ok(f.read(items).consumed[0] > before.seq);
    for (const file of f.files()) assert.ok(Date.now() - fs.statSync(path.join(f.vault.cropsDir, file)).mtimeMs < 5000);
  });
}

async function heldSheet(t) {
  const f = fixture(t, 120, sourcePng({ w: 160, h: 80 })), { entered, posts } = gate(t);
  fs.writeFileSync(f.file, sourcePng({ w: 128, h: 96 }));
  const { sha256 } = f.vault.ingestFile(f.file);
  const refs = [f.sha256, sha256];
  const waiting = f.watch([f.item(), { sha256, region: null }]);
  const held = await entered;
  assert.equal(held.job.multiSource, true);
  assert.equal(held.job.file, undefined);
  assert.equal(held.job.artifacts[0].kind, "sheet-pack");
  assert.deepEqual(held.job.artifacts[0].placements.map(p => p.sha256), refs);
  const preview = () => getAppImage(f.vault, { sha256: f.sha256, tier: "preview" });
  async function deleteSecond() {
    const target = { sha256, vaultEpoch: 1, paneId: f.paneId };
    const { noteRev, confirmToken } = await f.app("manage", { action: "previewDelete", ...target });
    const { result } = await f.run(rpc("app_manage", {
      action: "confirmDelete", ...target, expectedRev: noteRev, confirmToken,
    }));
    return result.structuredContent;
  }
  return { f, held, posts, refs, waiting, preview, deleteSecond };
}

test("sheet-pack: P0 protects every SHA against deletion and keeps the lane ahead of P1 after pane cancellation",
  { timeout: 10_000 }, async t => {
    const { f, held, posts, refs, waiting, preview, deleteSecond } = await heldSheet(t);
    const model = f.run(rpc("sheet", { refs, grid: "pack" }));
    assert.ok(model instanceof Promise);
    const protectedRefs = () => refs.map(sha => hasForegroundForSha(f.vault.physicalKey, sha));
    assert.deepEqual(protectedRefs(), [true, true]);
    const interactive = preview();
    assert.equal((await deleteSecond()).error.code, "DELETE_BUSY");
    assert.deepEqual((await waiting).states, ["cold", "cold"]);
    assert.deepEqual(protectedRefs(), [true, true]);
    assert.equal(posts.length, 1);
    const decode = t.mock.method(PNG.sync, "read");
    held.resume();
    const { result } = await model;
    assert.equal(result.isError, false, result.content[0].text);
    const { sheets } = JSON.parse(result.content[0].text);
    assert.deepEqual(sheets.map(s => s.cached), [true]);
    assert.deepEqual(sheets[0].packedRegions.map(p => p.sha256), refs);
    assert.deepEqual(protectedRefs(), [false, false]);
    assert.equal(decode.mock.callCount(), 0);
    assert.equal((await interactive).tier, "preview");
    assert.deepEqual(posts.map(p => p.jobType), ["prewarm", "preview"]);
    assert.equal(posts[1].workerGeneration, posts[0].workerGeneration);
    await f.idle();
  });

for (const cause of ["P1 preview", "second member deletion"]) {
  test("sheet-pack: " + cause + " cancels unjoined P3 for the entire group", { timeout: 10_000 }, async t => {
    const { f, held, posts, waiting, preview, deleteSecond } = await heldSheet(t);
    const exit = once(held.thread, "exit");
    if (cause === "P1 preview") {
      assert.equal((await preview()).tier, "preview");
      assert.ok(posts[1].workerGeneration > posts[0].workerGeneration);
    } else {
      assert.equal((await deleteSecond()).data.deleteCommitted, true);
    }
    await exit;
    assert.deepEqual((await waiting).states, ["cold", "cold"]);
    await f.idle();
    assert.deepEqual(f.files(), []);
  });
}

test("one model crop can join queued and running ROIs in reverse order without preempting either", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  const boxes = [box(1, 5), box(11, 7)], peer = randomUUID();
  await f.replace([f.item(boxes[0])]);
  await f.replace([f.item(boxes[1])], 1, peer);
  const held = await entered;
  await tick();
  const decode = t.mock.method(PNG.sync, "read");
  // Join both independent flights, not a third combined sheet.
  const reversed = [...boxes].reverse();
  const request = f.run(rpc("crop", { ref: f.sha256, boxes: reversed, pack: false }));
  assert.ok(request instanceof Promise);
  await f.replace([], 2);
  await f.replace([], 2, peer);
  held.resume();
  const { result } = await request;
  assert.equal(result.isError, false);
  const { crops } = JSON.parse(result.content[0].text);
  assert.deepEqual(crops.map(c => c.region), reversed);
  assert.deepEqual(crops.map(c => c.file), [f.sha256 + "_c_v4_11_1_7x20.png", f.sha256 + "_c_v4_1_1_5x20.png"]);
  assert.equal(decode.mock.callCount(), 0);
  assert.deepEqual(posts.map(p => p.workerGeneration), [held.job.workerGeneration, held.job.workerGeneration]);
});

test("revoking a tiled ROI retains only the independently subscribed second slice", async t => {
  const f = fixture(t, 120, twoTilePng), { entered, posts } = gate(t);
  const second = f.item(secondTile);
  await f.replace([f.item(twoTiles)]);
  await f.replace([second], 1, randomUUID());
  const held = await entered;
  assert.equal(held.job.artifacts.length, 2);
  await tick();
  await f.replace([], 2);
  held.resume();
  await f.idle();
  assert.equal(posts.filter(p => p.artifacts).length, 1);
  assert.deepEqual(f.files(), [f.sha256 + "_c_v4_990_0_1050x980.png"]);
});

for (const stage of ["beforeStart", "nextIndex"]) {
  for (const reason of ["disabled", "capacity"]) {
    test(stage + " abort (" + reason + ") frees the remaining tile before unlock and preserves its new owner",
      { timeout: 10_000 }, async t => {
        const f = fixture(t, 120, twoTilePng), { entered } = gate(t);
        // The remaining tile is either a queued flight or the next tile of the running one.
        const first = f.watch([f.item(stage === "beforeStart" ? firstTile : twoTiles)]);
        const held = await entered;
        Worker.prototype.postMessage.mock.restore();
        const old = stage === "beforeStart" ? f.watch([f.item(secondTile)], 1, randomUUID()) : first;
        await tick();
        const published = barrier(), unlock = barrier();
        const { publishCold, canPrewarm } = IrisVault.prototype;
        let full = false, settled = false;
        old.then(() => { settled = true; });
        t.mock.method(IrisVault.prototype, "canPrewarm", function(options) {
          if (full && options?.requireSlot !== false) return false;
          return canPrewarm.call(this, options);
        });
        t.mock.method(IrisVault.prototype, "publishCold", function(...args) {
          const result = publishCold.apply(this, args);
          // Stop dispatch after the first publish but keep the old flight's finally pending.
          if (reason === "disabled") process.env.AGY_IRIS_PREWARM = "0";
          else full = true;
          published.release(result.published);
          return { ...result, pendingUnlock: unlock.promise, lockPath: this.lockPath };
        }, { times: 1 });
        held.resume();
        let replacement;
        try {
          assert.equal(await published.promise, true);
          process.env.AGY_IRIS_PREWARM = "1";
          full = false;
          const next = gate(t);
          await f.replace([f.item(secondTile)], 1, randomUUID());
          await tick();
          assert.equal(settled, false);
          assert.equal(next.posts.length, 1, "new pane must not subscribe to the aborted flight");
          replacement = await next.entered;
        } finally {
          unlock.release({ released: true });
        }
        assert.deepEqual((await old).states, ["cold"]);
        await first;
        const model = f.run(rpc("crop", { ref: f.sha256, boxes: [secondTile] }));
        replacement.resume();
        assert.ok(model instanceof Promise, "old finally must not remove the replacement's key");
        assert.equal(JSON.parse((await model).result.content[0].text).crops[0].cached, true);
        await f.idle();
      });
  }
}

test("a delivered first tile does not wait for or promote the unfinished remainder", { timeout: 10_000 }, async t => {
  const f = fixture(t, 120, twoTilePng);
  const second = barrier(), post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    if (job.next === 1) second.release(this);
    else post.call(this, job);
  });
  await f.replace([f.item(twoTiles)]);
  const thread = await second.promise;
  const exit = once(thread, "exit");
  const reply = f.run(rpc("crop", { ref: f.sha256, boxes: [firstTile] }));
  assert.equal(JSON.parse(reply.result.content[0].text).crops[0].cached, true);
  await f.replace([], 2);
  await exit;
  assert.deepEqual(f.files(), [f.sha256 + "_c_v4_0_0_1050x980.png"]);
});

test("a model joining only tile one resumes while the worker awaits permission to encode tile two", { timeout: 10_000 }, async t => {
  const f = fixture(t, 120, twoTilePng), first = barrier(), second = barrier(), post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    (job.next ? second : first).release(() => post.call(this, job));
  });
  await f.replace([f.item(twoTiles)]);
  const start = await first.promise;
  let early;
  const joined = f.run(rpc("crop", { ref: f.sha256, boxes: [firstTile] }));
  joined.then(reply => { early = reply; });
  start();
  const next = await second.promise;
  await tick();
  next();
  assert.equal(JSON.parse(early.result.content[0].text).crops[0].cached, true);
  await f.idle();
  assert.equal(f.files().length, 2);
});

test("queued P0 takes the next worker slot ahead of interactive preview, gallery thumb and P3", async t => {
  const f = fixture(t), { entered, posts } = gate(t, "preview");
  const image = tier => getAppImage(f.vault, { sha256: f.sha256, tier });
  const busy = image("preview");
  const held = await entered;
  await f.replace([f.item(box(4, 10)), f.item()]);
  await tick();
  const thumb = image("thumb"), next = image("preview");
  await tick();
  const model = f.run(rpc("overview", { ref: f.sha256 }));
  assert.ok(model instanceof Promise);
  held.resume();
  const { result } = await model;
  assert.equal(JSON.parse(result.content[0].text).cached, true);
  await Promise.all([busy, thumb, next, f.idle()]);
  assert.deepEqual(posts.map(p => p.artifacts?.[0].kind ?? p.jobType), ["preview", "overview", "preview", "thumb", "crop"]);
});

test("other parameters, changed source identity and the synchronous API never join", async t => {
  const f = fixture(t), { entered } = gate(t);
  await f.replace([f.item()]);
  const held = await entered;
  const ref = f.sha256;
  const different = f.run(rpc("overview", { ref, maxSide: 700 }));
  assert.equal(JSON.parse(different.result.content[0].text).cached, false);
  const direct = executeTool("iris_overview", { ref, vaultDir: f.a });
  assert.equal(JSON.parse(direct.text).cached, false);
  fs.utimesSync(f.blobPath, 100, 100);
  const changed = f.run(rpc("overview", { ref }));
  assert.equal(JSON.parse(changed.result.content[0].text).cached, true);
  held.resume();
  await f.idle();
  assert.equal(f.files().length, 2);
});

test("a failed worker releases a P0 path join to foreground without replaying resolveRef or ingestion", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  await f.replace([f.item()]);
  const held = await entered;
  const resolve = t.mock.method(IrisVault.prototype, "resolveRef");
  const edit = t.mock.method(IrisVault.prototype, "edit");
  const call = f.run(rpc("overview", { ref: f.file }));
  assert.ok(call instanceof Promise);
  await held.thread.terminate();
  const { result } = await call;
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content[0].text).cached, false);
  assert.equal(resolve.mock.callCount(), 1);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(f.vault.loadNoteDoc(f.sha256).seenCount, 2);
  assert.equal(posts.length, 1);
  await getAppImage(f.vault, { sha256: f.sha256, tier: "preview" });
  assert.ok(posts.at(-1).workerGeneration > held.job.workerGeneration);
});

test("P1 preempts pure P3, waits for exit and ignores stale replies; queued P2 precedes P3", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  const result = f.watch([f.item(), f.item(box(2, 10)), f.item()]);
  const held = await entered;
  await tick();
  let exited = false;
  held.thread.once("exit", () => { exited = true; });
  const image = tier => getAppImage(f.vault, { sha256: f.sha256, tier });
  const thumb = image("thumb");
  await tick();
  const preview = image("preview");
  assert.equal(posts.length, 1);
  held.thread.emit("message", { ...held.job, index: 0, chunk: new Uint8Array(1) });
  assert.equal((await preview).tier, "preview");
  assert.equal(exited, true);
  await thumb;
  assert.deepEqual(await result, { accepted: true, revision: 1, states: ["cold", "ready", "cold"] });
  await f.idle();
  assert.deepEqual(posts.map(p => p.jobType), ["prewarm", "preview", "thumb", "prewarm"]);
  assert.ok(posts[1].workerGeneration > posts[0].workerGeneration);
  assert.deepEqual(f.files().map(n => n.includes("_c_v4_")), [true]);
});

test("clear removes running and queued intents, ignores stale snapshots, and isolates other panes", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  await f.replace([f.item(), f.item(box())]);
  const held = await entered;
  const exit = once(held.thread, "exit");
  await tick();
  await f.replace([], 3);
  await f.replace([f.item()], 2);
  await exit;
  await f.replace([f.item(box(4, 5))], 1, randomUUID());
  await f.idle();
  assert.equal(posts.length, 2);
  assert.deepEqual(f.files(), [f.sha256 + "_c_v4_4_1_5x20.png"]);
});

test("60-second lease and 16-intent process cap include queued work across independent sessions", async t => {
  const f = fixture(t), { entered, posts } = gate(t);
  const timers = [], timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 60_000) timers.push(fn);
    return timer(fn, ms, ...args);
  });
  // Same-image ROIs on one pane now share an intent. Use independent panes.
  const replace = async offset => {
    for (let i = 0; i < 8; i++) await f.replace([f.item(box(offset + i, 2))], 1, randomUUID());
  };
  await replace(1);
  const held = await entered;
  const exit = once(held.thread, "exit");
  await replace(20);
  const other = createMcpHandler({ configOptions: f.options });
  t.after(other.closePrewarm);
  other.handlePayload(init); other.handlePayload(ready);
  await other.handlePayload(rpc("app_prewarm", { vaultEpoch: 1, paneId: randomUUID(), revision: 1, items: [f.item()] }));
  await tick();
  assert.equal(timers.length, 16);
  for (const expire of timers) expire();
  await exit;
  await f.idle();
  assert.equal(posts.length, 1);
  assert.deepEqual(f.files(), []);
});

test("maxCrops=1: cold before rename, evictable immediately; cannot evict a real output", async t => {
  const f = fixture(t, 1);
  const rename = fs.renameSync, times = [];
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith(".png")) times.push({
      age: Date.now() - fs.statSync(from).mtimeMs,
      config: fs.existsSync(f.configPath + ".lock"), vault: fs.existsSync(f.vault.lockPath),
    });
    return rename(from, to);
  });
  await f.replace([f.item()]);
  await f.idle();
  assert.ok(times[0].age > 5000 && times[0].config && times[0].vault);
  const { result } = f.run(rpc("crop", { ref: f.sha256, boxes: [box(1, 3)] }));
  assert.equal(result.isError, false, result.content[0].text);
  const { crops: [{ outputPath }] } = JSON.parse(result.content[0].text);
  const mtime = fs.statSync(outputPath).mtimeMs;
  await f.replace([], 2);
  await f.replace([f.item()], 3);
  await f.idle();
  assert.equal(times.length, 2);
  assert.deepEqual(f.files(), [path.basename(outputPath)]);
  assert.equal(fs.statSync(outputPath).mtimeMs, mtime);
});

for (const blocker of ["vault", "config", "upload", "pending", "source", "epoch", "capacity", "verified", "corrupt note"]) {
  test("publish fence rejects late " + blocker + " without waiting, evicting or recovering", async t => {
    const f = fixture(t, 1), { entered } = gate(t);
    await f.replace([f.item()]);
    const held = await entered;
    if (blocker === "vault") fs.mkdirSync(f.vault.lockPath);
    if (blocker === "config") fs.mkdirSync(f.configPath + ".lock");
    if (blocker === "pending") fs.writeFileSync(path.join(f.vault.pendingDir, f.sha256 + ".json"), "{");
    if (blocker === "source") fs.utimesSync(f.blobPath, 10, 10);
    if (blocker === "verified") f.vault.appendNote(f.sha256, { level: "verified-1:1", full: true, content: "checked" });
    if (blocker === "corrupt note") fs.writeFileSync(f.vault.absPath(f.vault.noteRelPath(f.sha256)), "{");
    if (blocker === "upload") await f.app("ingest_begin", { originalName: "next.png", bytes: 123, via: "app-picker" });
    if (blocker === "epoch") {
      updateConfig({ expectedRevision: 1, vaultDir: f.b, createIfMissing: true }, f.options);
      updateConfig({ expectedRevision: 2, vaultDir: f.a }, f.options);
    }
    if (blocker === "capacity") f.run(rpc("crop", { ref: f.sha256, boxes: [box(1, 4)] }));
    const before = f.files();
    const sleep = t.mock.method(Atomics, "wait");
    held.resume();
    await f.idle();
    assert.equal(sleep.mock.callCount(), 0);
    assert.deepEqual(f.files(), before);
    if (blocker === "pending") assert.equal(f.vault.pendingFiles().length, 1);
  });
}

test("Settings retires old pure jobs immediately; stale A→B→A requests cannot revive them", async t => {
  const f = fixture(t), { entered } = gate(t);
  const waiting = f.watch([f.item()]);
  const held = await entered;
  const exit = once(held.thread, "exit");
  const change = (vaultDir, expectedRevision) => f.app("settings", {
    action: "update", vaultDir, expectedRevision, createIfMissing: true, vaultEpoch: expectedRevision,
  });
  assert.equal((await change(f.b, 1)).vaultEpoch, 2);
  assert.deepEqual(await waiting, { accepted: true });
  assert.equal((await change(f.a, 2)).vaultEpoch, 3);
  await exit;
  const { result } = await f.run(rpc("app_prewarm", {
    paneId: f.paneId, revision: 2, vaultEpoch: 1, items: [f.item()],
  }));
  assert.equal(result.structuredContent.error.code, "VAULT_CHANGED");
  assert.deepEqual(f.files(), []);
  await f.replace([f.item()], 3, f.paneId, 3);
  await f.idle();
  assert.equal(f.files().length, 1);
});

test("a joined read keeps its accepted root after Settings changes defaults", async t => {
  const f = fixture(t), { entered } = gate(t);
  await f.replace([f.item()]);
  const held = await entered;
  const call = f.run(rpc("overview", { ref: f.sha256 }));
  assert.ok(call instanceof Promise);
  await f.app("settings", { action: "update", vaultDir: f.b, expectedRevision: 1, createIfMissing: true });
  held.resume();
  const { outputPath, cached } = JSON.parse((await call).result.content[0].text);
  assert.equal(path.dirname(outputPath), f.vault.cropsDir);
  assert.equal(cached, false, "retired speculative publish refused; foreground resumed at A");
  assert.deepEqual(fs.readdirSync(f.b), []);
});

function stdio(f, write, waitForResult = false) {
  const input = new PassThrough(), output = new EventEmitter();
  output.write = (line, cb) => write(JSON.parse(line), cb);
  const finished = startStdioServer({ input, output, vaultDir: f.a });
  const send = msg => input.write(JSON.stringify(msg) + "\n");
  send(init); send(ready);
  const request = (items, revision) => {
    const msg = rpc("app_prewarm", { vaultEpoch: 1, paneId: f.paneId, revision, items, ...(waitForResult && { waitForResult }) });
    send(msg);
    return msg;
  };
  const initial = request([f.item()], 1);
  return { input, output, finished, send, request, initial };
}

test("3.2-2: cancelling a stdio result waiter suppresses only the response, not the subscription", async t => {
  const f = fixture(t), { entered } = gate(t), ping = barrier(), replies = [];
  const server = stdio(f, (reply, cb) => {
    replies.push(reply.id);
    if (reply.id === "alive") ping.release();
    queueMicrotask(cb);
    return true;
  }, true);
  const held = await entered;
  server.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: server.initial.id } });
  server.send({ jsonrpc: "2.0", id: "alive", method: "ping" });
  await ping.promise;
  held.resume();
  await f.idle();
  await tick();
  server.input.end();
  await server.finished;
  assert.deepEqual(replies, [1, "alive"]);
  assert.equal(f.files().length, 1);
});

test("3.2-2: two process-wide waiters leave stdio open for overflow ACKs, open, revoke, settings and model reads",
  { timeout: 10_000 }, async t => {
    const f = fixture(t), { entered } = gate(t), received = barrier(), replies = new Map();
    const first = f.watch([f.item()], 1, randomUUID());
    const held = await entered;
    const overflow = Array.from({ length: 9 }, () => rpc("app_prewarm", {
      vaultEpoch: 1, paneId: randomUUID(), revision: 1, items: [f.item()], waitForResult: true,
    }));
    const open = rpc("app_open", {}), settings = rpc("app_settings", { action: "get" });
    const inspect = rpc("inspect", { paths: [f.sha256], overview: false });
    const revoke = rpc("app_prewarm", { ...overflow[0].params.arguments, items: [], revision: 2 });
    const requests = [...overflow, open, revoke, settings, inspect];
    const server = stdio(f, (reply, cb) => {
      replies.set(reply.id, reply.result);
      if (requests.every(msg => replies.has(msg.id))) received.release();
      queueMicrotask(cb);
      return true;
    }, true);
    for (const request of requests) server.send(request);
    await received.promise;
    assert.equal(replies.has(server.initial.id), false);
    for (const msg of [...overflow, revoke]) {
      assert.deepEqual(replies.get(msg.id).structuredContent.data, { accepted: true });
    }
    for (const msg of [open, settings]) assert.equal(replies.get(msg.id).structuredContent.ok, true);
    assert.equal(JSON.parse(replies.get(inspect.id).content[0].text).succeeded, 1);
    server.input.end();
    await server.finished;
    assert.deepEqual(replies.get(server.initial.id).structuredContent.data, { accepted: true });
    held.resume();
    assert.deepEqual(await first, { accepted: true, revision: 1, states: ["ready"] });
  });

test("P1-02: cross-process A→B→A switch drops old-epoch terminal states before returning", async t => {
  const f = fixture(t), { entered } = gate(t);
  const secondPath = path.join(path.dirname(f.file), "second.png");
  fs.writeFileSync(secondPath, PNG.sync.write(new PNG({ width: 2002, height: 9 })));
  const second = f.vault.ingestFile(secondPath);
  await f.run(rpc("overview", { ref: f.sha256 }));
  const waiting = f.watch([f.item(), { sha256: second.sha256, region: null }], 1);
  const held = await entered;
  updateConfig({ expectedRevision: 1, vaultDir: f.b, createIfMissing: true }, f.options);
  updateConfig({ expectedRevision: 2, vaultDir: f.a }, f.options);
  held.resume();
  assert.deepEqual(await waiting, { accepted: true });
  const { result } = await f.run(rpc("app_prewarm", {
    paneId: f.paneId, revision: 2, vaultEpoch: 1, items: [f.item()],
  }));
  assert.equal(result.structuredContent.error.code, "VAULT_CHANGED");
});

test("P1-03: notifications/cancelled still unblocks an 8th terminal waiter when all 8 stdio pending slots are full",
  { timeout: 10_000 }, async t => {
    const f = fixture(t), { entered } = gate(t), ping = barrier(), replies = [];
    const server = stdio(f, (reply, cb) => {
      replies.push(reply);
      if (reply.id === "alive") ping.release();
      queueMicrotask(cb);
      return true;
    }, true);
    const held = await entered;
    const joins = Array.from({ length: 6 }, () => rpc("overview", { ref: f.sha256 }));
    for (const msg of joins) server.send(msg);
    const eighth = rpc("app_prewarm", {
      vaultEpoch: 1, paneId: randomUUID(), revision: 1, items: [f.item()], waitForResult: true,
    });
    server.send(eighth);
    server.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: eighth.id } });
    server.send({ jsonrpc: "2.0", id: "alive", method: "ping" });
    await ping.promise;
    assert.equal(replies.some(r => r.id === eighth.id), false);
    held.resume();
    await f.idle();
    await tick();
    server.input.end();
    await server.finished;
    assert.equal(replies.some(r => r.id === eighth.id), false);
    assert.equal(replies.some(r => r.id === "alive"), true);
  });

for (const close of ["EOF", "stdout"]) {
  test(close + " aborts P3 without waiting for a worker response", async t => {
    const f = fixture(t), { entered } = gate(t);
    const server = stdio(f, (_, cb) => { queueMicrotask(cb); return true; }, true);
    const held = await entered;
    const exit = once(held.thread, "exit");
    if (close === "EOF") {
      server.input.end();
      await server.finished;
    } else {
      server.output.emit("close");
      await assert.rejects(server.finished, /output closed/);
    }
    await exit;
    assert.deepEqual(f.files(), []);
  });
}

test("real stdio: P0 survives revoke + EOF, delivery waits for stdout callback AND drain", async t => {
  const f = fixture(t), { entered } = gate(t);
  const written = barrier(), accepted = barrier();
  let overview;
  const server = stdio(f, (reply, cb) => {
    if (reply.result?.structuredContent?.data?.accepted && overview) accepted.release();
    if (reply.id === overview?.id) {
      written.release({ cb, result: reply.result });
      return false;
    }
    queueMicrotask(cb);
    return true;
  });
  const held = await entered;
  const before = f.read([f.item()]);
  overview = rpc("overview", { ref: f.sha256 });
  server.send(overview);
  server.request([], 2);
  await accepted.promise;
  server.input.end();
  held.resume();
  const { cb, result } = await written.promise;
  assert.equal(JSON.parse(result.content[0].text).cached, true);
  cb();
  await tick();
  assert.deepEqual(f.read([f.item()]).consumed, [null]);
  server.output.emit("drain");
  await server.finished;
  assert.ok(f.read([f.item()]).consumed[0] > before.seq);
});

for (const lockTarget of ["vault", "config"]) {
  test("P1-01: 7 transient unlock EBUSY failures on " + lockTarget + " lock recover asynchronously without stranding Settings", async t => {
    resetPrewarmDiagnostics();
    const f = fixture(t);
    delete process.env.AGY_IRIS_VAULT;
    const target = lockTarget === "vault" ? f.vault.lockPath : f.configPath + ".lock";
    const injected = injectUnlockFailure(t, target, 7);
    const result = await f.watch([f.item()]);
    assert.deepEqual(result, { accepted: true, revision: 1, states: ["ready"] });
    assert.equal(fs.existsSync(f.vault.lockPath) || fs.existsSync(f.options.configPath + ".lock"), false);
    await f.idle();
    injected.restore();
    assert.equal(injected.remaining, 0);
    assert.equal(fs.existsSync(f.vault.lockPath), false);
    assert.equal(fs.existsSync(f.options.configPath + ".lock"), false);
    assert.deepEqual(getPrewarmDiagnostics(), []);
    const switched = await f.app("settings", { action: "update", vaultDir: f.b, expectedRevision: 1, createIfMissing: true });
    assert.equal(switched.reloadRequired, true);
  });
}

test("P1-01: permanent prewarm unlock failure retains diagnostic instead of swallowing", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  const realRmdir = fs.rmdirSync;
  const mock = t.mock.method(fs, "rmdirSync", (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(f.vault.lockPath)) {
      throw Object.assign(new Error("EPERM permanent"), { code: "EPERM" });
    }
    return realRmdir(p, ...rest);
  });
  try {
    await f.replace([f.item()]);
    await f.idle();
    const diags = getPrewarmDiagnostics();
    assert.ok(diags.length >= 1);
    assert.equal(diags[0].lockReleased, false);
    assert.equal(diags[0].lockRecovery, "offline-lock-recovery");
  } finally {
    mock.mock.restore();
    fs.rmSync(f.vault.lockPath, { recursive: true, force: true });
  }
});

test("P1-02: settling last joined model tile demotes remaining ROI tiles back to P3 and lets P1 preview preempt", async t => {
  const f = fixture(t, 120, threeTilePng);
  const { entered, posts } = gate(t);
  await f.replace([f.item(threeTiles)]);
  const held = await entered;
  assert.equal(held.job.artifacts.length, 3);
  const firstTile = held.job.artifacts[0].box;
  const modelCall = f.run(rpc("crop", { ref: f.sha256, boxes: [firstTile] }));
  assert.ok(modelCall instanceof Promise);
  // Revoke pane while tile 0 is still P0, AND queue P1 preview before resuming tile 0:
  // once tile 0 settles, joined drains to 0, priority demotes to P3, remaining tiles abort immediately,
  // and P1 preview runs without encoding tile 1 or tile 2.
  const decode = t.mock.method(PNG.sync, "read");
  await f.replace([], 2);
  const previewPromise = f.app("image", { sha256: f.sha256, tier: "preview", vaultEpoch: 1 });
  held.resume();
  const res = JSON.parse((await modelCall).result.content[0].text);
  assert.equal(res.cached ?? res.crops?.[0]?.cached, true);
  assert.equal(decode.mock.callCount(), 0, "tile 0 served from prewarm");
  const preview = await previewPromise;
  assert.ok(preview.base64.length > 0);
  await f.idle();
  const prewarmNexts = posts.filter(p => p.jobType === "prewarm" && p.next !== undefined);
  assert.equal(prewarmNexts.length, 0, `no remaining tiles may encode after P0 settles: ${JSON.stringify(prewarmNexts)}`);
});

test("P2-01: failed foreground read never warms cold prewarm cache into 5s protection", async t => {
  const f = fixture(t, 1);
  const otherFile = path.join(path.dirname(f.file), "other.png");
  const png = new PNG({ width: 2400, height: 20 });
  png.data.fill(90);
  fs.writeFileSync(otherFile, PNG.sync.write(png));
  const otherSha = f.vault.ingestFile(otherFile).sha256;
  await f.replace([f.item()]);
  await f.idle();
  const [coldName] = f.files();
  const coldPath = path.join(f.vault.cropsDir, coldName);
  const coldAgeBefore = Date.now() - fs.statSync(coldPath).mtimeMs;
  assert.ok(coldAgeBefore >= 30_000);
  const realReadFile = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (typeof p === "string" && p.endsWith(".sha256")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return realReadFile(p, ...rest);
  });
  const failed = await f.run(rpc("overview", { ref: f.sha256 }));
  mock.mock.restore();
  assert.equal(failed.result.isError, true);
  assert.ok(Date.now() - fs.statSync(coldPath).mtimeMs >= 30_000, "cold mtime must stay cold on failed read");
  const okB = await f.run(rpc("overview", { ref: otherSha }));
  assert.notEqual(okB.result.isError, true);
});

for (const failOn of [".sha256", ".png"]) {
  test("P2-02: cache publish rename EPERM on " + failOn + " leaves zero orphan slot-counting PNGs", async t => {
    const f = fixture(t, 1);
    const realRename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to.endsWith(failOn)) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realRename(from, to);
    });
    await f.replace([f.item()]);
    await f.idle();
    mock.mock.restore();
    assert.deepEqual(f.files(), []);
    assert.equal(f.vault.canPrewarm(), true);
  });
}

test("cross-pane ingest_begin immediately preempts running pure-prewarm on the same vault", { timeout: 10_000 }, async t => {
  const f = fixture(t, 120, twoTilePng);
  const { entered, posts } = gate(t);
  const paneB = randomUUID();
  const peer = createMcpHandler({ configOptions: f.options });
  t.after(peer.close);
  peer.handlePayload(init); peer.handlePayload(ready);
  const items = [f.item(twoTiles)];
  const waitingA = f.watch(items);
  const held = await entered;
  assert.equal(held.job.artifacts.length, 2);
  const exit = once(held.thread, "exit");
  // ingest_begin has no paneId: send it from B's own initialized MCP
  // session, with B subscribed to A's flight through that same session.
  const waitingB = peer.handlePayload(rpc("app_prewarm", {
    vaultEpoch: 1, paneId: paneB, revision: 1, items, waitForResult: true,
  }));
  await tick();
  const began = await peer.handlePayload(rpc("app_ingest_begin", {
    originalName: "new.png", bytes: 128, via: "app-drop", vaultEpoch: 1,
  }));
  assert.equal(began.result.structuredContent.ok, true);
  assert.ok(began.result.structuredContent.data.uploadId);
  assert.deepEqual(await waitingA, { accepted: true });
  assert.deepEqual((await waitingB).result.structuredContent.data, { accepted: true });
  await exit;
  await f.idle();
  assert.deepEqual(f.files(), []);
  assert.equal(posts.filter(p => p.jobType === "prewarm" && p.next !== undefined).length, 0);
});

for (const replacement of [false, true]) {
  test("unlock retries transient lstat and readdir failures " +
    (replacement ? "without deleting a replacement owner's lock" : "until the original lock is removed"), async t => {
    resetPrewarmDiagnostics();
    const f = fixture(t);
    const lock = f.vault.lockPath;
    const injected = injectUnlockFailure(t, lock, 7);
    const lstat = fs.lstatSync, readdir = fs.readdirSync;
    const owner = "owner-" + randomUUID();
    let lstatFail = 2, readdirFail = 2;
    t.mock.method(fs, "lstatSync", (p, ...rest) => {
      if (injected.remaining === 0 && lstatFail && p === lock) {
        lstatFail--;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return lstat(p, ...rest);
    });
    t.mock.method(fs, "readdirSync", (p, ...rest) => {
      if (injected.remaining === 0 && readdirFail && p === lock) {
        if (--readdirFail === 0 && replacement) {
          // Retain the old directory so the new owner's inode cannot be reused.
          fs.renameSync(lock, lock + ".retired");
          fs.mkdirSync(path.join(lock, owner), { recursive: true });
        }
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return readdir(p, ...rest);
    });
    await f.replace([f.item()]);
    await f.idle();
    injected.restore();
    assert.equal(injected.remaining, 0);
    assert.equal(lstatFail, 0);
    assert.equal(readdirFail, 0);
    if (replacement) {
      assert.deepEqual(fs.readdirSync(lock), [owner]);
      assert.ok(fs.statSync(path.join(lock, owner)).isDirectory());
    } else assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(getPrewarmDiagnostics(), []);
  });
}

test("stdio EOF drains pending async unlock before completing", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  const { entered } = gate(t);
  const unlocking = barrier();
  const injected = injectUnlockFailure(t, f.vault.lockPath, 7, unlocking);
  const published = barrier();
  const realRename = fs.renameSync;
  const mRen = t.mock.method(fs, "renameSync", (from, to) => {
    const res = realRename(from, to);
    if (to.endsWith(".png")) published.release();
    return res;
  });
  const server = stdio(f, (_, cb) => { queueMicrotask(cb); return true; });
  const held = await entered;
  held.resume();
  await Promise.all([published.promise, unlocking.promise]);
  assert.equal(fs.existsSync(f.vault.lockPath), true);
  server.input.end();
  await server.finished;
  injected.restore();
  mRen.mock.restore();
  assert.equal(injected.remaining, 0);
  assert.equal(fs.existsSync(f.vault.lockPath), false);
  assert.deepEqual(getPrewarmDiagnostics(), []);
});

test("R2-P2-04: 3-tile ROI skips unwanted middle tile and jumps straight to the model-joined final tile", async t => {
  const f = fixture(t, 120, threeTilePng);
  const { entered, posts } = gate(t);
  await f.replace([f.item(threeTiles)]);
  const held = await entered;
  assert.equal(held.job.artifacts.length, 3);
  const lastTile = held.job.artifacts[2].box;
  const modelCall = f.run(rpc("crop", { ref: f.sha256, boxes: [lastTile] }));
  assert.ok(modelCall instanceof Promise);
  await f.replace([], 2);
  held.resume();
  const res = JSON.parse((await modelCall).result.content[0].text);
  assert.equal(res.cached ?? res.crops?.[0]?.cached, true);
  await f.idle();
  const nextIndices = posts.filter(p => p.jobType === "prewarm" && p.next !== undefined).map(p => p.next);
  assert.deepEqual(nextIndices, [2]);
});

test("R2-P2-06: vault async unlock recovery does not mask permanent config lock EIO diagnostic", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  const realRmdir = fs.rmdirSync;
  let vaultFail = 7;
  const mock = t.mock.method(fs, "rmdirSync", (p, ...rest) => {
    if (vaultFail > 0 && path.resolve(String(p)) === path.resolve(f.vault.lockPath)) {
      vaultFail--;
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    if (path.resolve(String(p)) === path.resolve(f.options.configPath + ".lock")) {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    return realRmdir(p, ...rest);
  });
  try {
    await f.replace([f.item()]);
    await f.idle();
    assert.equal(vaultFail, 0);
    assert.equal(fs.existsSync(f.vault.lockPath), false);
    const diags = getPrewarmDiagnostics();
    assert.ok(diags.some(d => d.code === "EIO" && d.lockPath.endsWith("config.json.lock")));
  } finally {
    mock.mock.restore();
    fs.rmSync(f.options.configPath + ".lock", { recursive: true, force: true });
  }
});

test("R3-P1-02: single transient EBUSY on initial lock identity lstat or pre-release owner check recovers cleanly", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  delete process.env.AGY_IRIS_VAULT;
  const realLstat = fs.lstatSync;
  let injected = false;
  const mock = t.mock.method(fs, "lstatSync", (p, opts) => {
    if (!injected && opts?.bigint && typeof p === "string" && path.resolve(String(p)) === path.resolve(f.vault.lockPath)) {
      injected = true;
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realLstat(p, opts);
  });
  await f.replace([f.item()]);
  await f.idle();
  mock.mock.restore();
  assert.equal(injected, true);
  assert.equal(fs.existsSync(f.vault.lockPath), false);
  assert.deepEqual(getPrewarmDiagnostics(), []);
  const switched = await f.app("settings", { action: "update", vaultDir: f.b, expectedRevision: 1, createIfMissing: true });
  assert.equal(switched.reloadRequired, true);
});

test("R3-P2-01: extra file inside same-inode lock dir reports ENOTEMPTY diagnostic instead of verifiedGone", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  const realRmdir = fs.rmdirSync;
  let remaining = 7, contaminated = false;
  const mock = t.mock.method(fs, "rmdirSync", (p, ...rest) => {
    if (remaining > 0 && path.resolve(String(p)) === path.resolve(f.vault.lockPath)) {
      remaining--;
      if (!contaminated && remaining === 0) {
        contaminated = true;
        fs.writeFileSync(path.join(f.vault.lockPath, "stranger.txt"), "keep");
      }
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRmdir(p, ...rest);
  });
  t.after(() => {
    mock.mock.restore();
    fs.rmSync(f.vault.lockPath, { recursive: true, force: true });
  });
  await f.replace([f.item()]);
  await f.idle();
  assert.equal(fs.existsSync(path.join(f.vault.lockPath, "stranger.txt")), true);
  const diags = getPrewarmDiagnostics();
  assert.ok(diags.some(d => d.code === "ENOTEMPTY" && d.lockReleased === false));
});

test("R4-P2-04: disappearing owner subdir during async retry still verifies and removes parent vault lock", async t => {
  resetPrewarmDiagnostics();
  const f = fixture(t);
  const realRmdir = fs.rmdirSync;
  let remaining = 7, droppedOwner = false;
  const mock = t.mock.method(fs, "rmdirSync", (p, ...rest) => {
    if (remaining > 0 && path.dirname(path.resolve(String(p))) === path.resolve(f.vault.lockPath)) {
      remaining--;
      if (!droppedOwner && remaining === 0) {
        droppedOwner = true;
        realRmdir(p);
      }
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realRmdir(p, ...rest);
  });
  await f.replace([f.item()]);
  await f.idle();
  mock.mock.restore();
  assert.equal(droppedOwner, true);
  assert.equal(fs.existsSync(f.vault.lockPath), false);
  assert.deepEqual(getPrewarmDiagnostics(), []);
});

// One independent worker, session, filesystem and retry hook per case. Each
// resume() resolves inside the outstanding unlock, not merely after dispatch.
const unlockScenarios = [
  ["R2-P1-01: P0 joined model waits for async unlock before entering foreground lock (no 10s Atomics.wait deadlock)", async (t, f, hold) => {
    const resume = await hold();
    const modelCall = f.run(rpc("overview", { ref: f.sha256 }));
    assert.ok(modelCall instanceof Promise);
    const started = performance.now();
    await resume();
    const reply = await modelCall;
    const elapsed = performance.now() - started;
    assert.equal(reply.result.isError, false, reply.result.content[0].text);
    assert.equal(JSON.parse(reply.result.content[0].text).cached, true);
    assert.ok(elapsed < 3000, `expected fast async unlock + cache hit, took ${elapsed}ms`);
  }],
  ["R3-P1-01: two independent flights and Settings share the async unlock barrier (zero 10s starvation)", async (t, f, hold) => {
    delete process.env.AGY_IRIS_VAULT;
    const boxes = [box(1, 5), box(11, 7)];
    const resume = await hold(boxes[0]);
    await f.replace([f.item(boxes[1])], 1, randomUUID());
    await tick();
    const modelA = f.run(rpc("crop", { ref: f.sha256, boxes: [boxes[0]] }));
    const modelB = f.run(rpc("crop", { ref: f.sha256, boxes: [boxes[1]] }));
    assert.ok(modelA instanceof Promise && modelB instanceof Promise);
    const started = performance.now();
    await resume();
    const settings = f.app("settings", { action: "update", expectedRevision: 1, locale: "en", vaultEpoch: 1 });
    // The lock is outstanding: a Settings update must not commit synchronously.
    assert.equal(JSON.parse(fs.readFileSync(f.configPath)).revision, 1);
    const [resA, resB, updated] = await Promise.all([modelA, modelB, settings]);
    assert.equal(resA.result.isError, false, resA.result.content[0].text);
    assert.equal(resB.result.isError, false, resB.result.content[0].text);
    assert.equal(updated.revision, 2);
    assert.equal(updated.locale, "en");
    assert.equal(updated.reloadRequired, false);
    assert.ok(performance.now() - started < 3000);
  }],
  ["R3-P2-03: calling whenIdle() early still waits for async unlock spawned during pane revocation", async (t, f, hold) => {
    const resume = await hold();
    let settled = false;
    const earlyIdle = f.idle().then(() => { settled = true; });
    await resume();
    assert.deepEqual(await f.replace([], 2, f.paneId), { accepted: true });
    assert.equal(fs.existsSync(f.vault.lockPath), true);
    assert.equal(settled, false);
    await earlyIdle;
  }],
  ["R4-P1-02: unrelated Vault A async unlock never delays Session B default inspect into a switched Vault C", async (t, f, hold) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-peer-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const home2 = fs.realpathSync.native(tmp);
    const vB = path.join(home2, "B"), vC = path.join(home2, "C");
    fs.mkdirSync(vB); fs.mkdirSync(vC);
    const cfg2 = path.join(home2, "prefs", "config.json");
    fs.mkdirSync(path.dirname(cfg2));
    fs.writeFileSync(cfg2, JSON.stringify({ schemaVersion: 1, vaultDir: vB, revision: 1, locale: "auto", hoverDwellMs: 400 }));
    const opts2 = { home: home2, configPath: cfg2, legacyDir: path.join(home2, "legacy"), env: {} };
    const h2 = createMcpHandler({ configOptions: opts2 });
    t.after(h2.close);
    h2.handlePayload(init); h2.handlePayload(ready);
    const resume = await hold();
    await resume();
    // Vault A is now in async unlock retry; Session B has no unlock barrier and must inspect synchronously into B!
    const resp = h2.handlePayload(rpc("inspect", { paths: [f.file], overview: false }));
    // Switch before the next turn: an incorrect global barrier could redirect
    // the in-flight request to C when the unrelated async unlock finishes.
    assert.equal(fs.existsSync(f.vault.lockPath), true);
    const switched = updateConfig({ expectedRevision: 1, vaultDir: vC }, opts2);
    assert.equal(switched.reloadRequired, true);
    assert.equal(JSON.parse(fs.readFileSync(cfg2, "utf8")).vaultDir, vC);
    assert.equal(resp instanceof Promise, false, "Session B must not wait on unrelated Vault A unlock");
    assert.equal(resp.result.isError, false);
    await f.idle();
    assert.equal(Object.keys(new IrisVault(vB).loadIndexRaw().items).length, 1);
    assert.equal(Object.keys(new IrisVault(vC).loadIndexRaw().items).length, 0);
  }],
  ["R5-P1-01: configured default vault binds read-only during config.json.lock async unlock and never redirects to a switched vault", async (t, f, hold) => {
    delete process.env.AGY_IRIS_VAULT;
    const freshFile = path.join(path.dirname(f.file), "r5-p1-01.png");
    const png = new PNG({ width: 120, height: 80 });
    png.data.fill(77);
    fs.writeFileSync(freshFile, PNG.sync.write(png));
    const resume = await hold(null, f.configPath + ".lock");
    await resume();
    // Queue a real switch first. An inspect accepted while the config lock
    // is still held must bind A synchronously, not drift into B after release.
    const switching = f.app("settings", { action: "update", vaultDir: f.b, expectedRevision: 1, createIfMissing: true });
    assert.equal(JSON.parse(fs.readFileSync(f.configPath)).vaultDir, f.a);
    const resp = f.run(rpc("inspect", { paths: [freshFile], overview: false }));
    assert.equal(resp instanceof Promise, false);
    assert.equal(resp.result.isError, false);
    const switched = await switching;
    assert.equal(switched.reloadRequired, true);
    assert.equal(switched.vaultEpoch, 2);
    assert.equal(switched.vaultDir, f.b);
    assert.equal(JSON.parse(fs.readFileSync(f.configPath)).vaultDir, f.b);
    await f.idle();
    const old = new IrisVault(f.a).loadIndexRaw().items;
    assert.equal(Object.keys(old).length, 2);
    assert.ok(old[createHash("sha256").update(fs.readFileSync(freshFile)).digest("hex")]);
    assert.deepEqual(Object.keys(new IrisVault(f.b).loadIndexRaw().items), []);
  }],
  ["R5-P2-02: duplicate iris_index one-time cursor during vault async unlock returns CURSOR_EXPIRED on second call", async (t, f, hold) => {
    const f2 = path.join(path.dirname(f.file), "r5-p2-02.png");
    const png = new PNG({ width: 100, height: 100 });
    png.data.fill(55);
    fs.writeFileSync(f2, PNG.sync.write(png));
    f.vault.ingestFile(f2);
    const firstPage = f.run(rpc("index", { limit: 1 }));
    assert.equal(firstPage.result.isError, false, firstPage.result.content[0].text);
    const cursor = JSON.parse(firstPage.result.content[0].text).nextCursor;
    assert.ok(cursor);
    const resume = await hold();
    await resume();
    // Neither a fresh query nor a frozen continuation needs the writer's
    // pending unlock. A deferred continuation would race cursor consumption.
    const fresh = f.run(rpc("index", { stats: true }));
    const r1 = f.run(rpc("index", { cursor }));
    const r2 = f.run(rpc("index", { cursor }));
    await f.idle();
    for (const reply of [fresh, r1, r2]) assert.equal(reply instanceof Promise, false);
    assert.equal(fresh.result.isError, false, fresh.result.content[0].text);
    assert.equal(r1.result.isError, false);
    assert.equal(r2.result.isError, true);
    assert.match(r2.result.content[0].text, /CURSOR_EXPIRED/);
  }],
  ["R6-P1-02: ingest_begin omitting optional vaultEpoch during vault unlock is rejected with VAULT_CHANGED if vault switches", async (t, f, hold) => {
    delete process.env.AGY_IRIS_VAULT;
    const resume = await hold();
    await resume();
    // Submit ingest_begin WITHOUT vaultEpoch while Vault A's lock is asynchronously unlocking,
    // then switch default vault to B before the barrier clears.
    const beginPromise = f.run(rpc("app_ingest_begin", { originalName: "late.png", bytes: 128, via: "app-drop" }));
    const switched = updateConfig({ expectedRevision: 1, vaultDir: f.b, createIfMissing: true }, f.options);
    assert.equal(switched.reloadRequired, true);
    await f.idle();
    const began = await beginPromise;
    assert.equal(began.result.structuredContent.ok, false);
    assert.equal(began.result.structuredContent.error.code, "VAULT_CHANGED");
    assert.equal(fs.existsSync(path.join(f.a, ".uploads")), false);
    assert.equal(fs.existsSync(path.join(f.b, ".uploads")), false);
  }],
];

for (const [name, exercise] of unlockScenarios) {
  test(name, { timeout: 15_000 }, async t => {
    resetPrewarmDiagnostics();
    const f = fixture(t);
    let injected, target;
    async function hold(region = null, lockPath = f.vault.lockPath) {
      const { entered } = gate(t);
      await f.replace([f.item(region)]);
      const held = await entered;
      return async () => {
        const unlocking = barrier();
        target = lockPath;
        injected = injectUnlockFailure(t, target, 7, unlocking);
        held.resume();
        await unlocking.promise;
        assert.equal(fs.existsSync(target), true);
      };
    }
    try {
      await exercise(t, f, hold);
      assert.equal(injected.remaining, 0);
      assert.equal(fs.existsSync(target), false);
      await f.idle();
      assert.deepEqual(getPrewarmDiagnostics(), []);
    } finally {
      injected?.restore();
    }
  });
}
