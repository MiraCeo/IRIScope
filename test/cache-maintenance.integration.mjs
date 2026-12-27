import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { tryThumbLock } from "../src/app-images.mjs";
import { acceptAppRead, executeAppTool } from "../src/app-router.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { bumpGenerationLocked, readGenerations } from "../src/governance.mjs";
import { generateCrops } from "../src/imaging.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { PrewarmSession } from "../src/prewarm.mjs";
import { IrisVault } from "../src/vault.mjs";
import { crop, thumb, empty, generations, fixture } from "./fixtures/cache-maintenance-fixtures.mjs";

test("thumbnail lock mkdir treats Windows sharing violations as contention and release retries them", t => {
  const { vault, thumbs } = fixture(t);
  const lock = path.join(thumbs, ".cache.lock");
  const { mkdirSync, rmdirSync } = fs;
  const codes = ["EBUSY", "EPERM", "EACCES"];
  const busy = t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === lock) throw Object.assign(new Error("busy"), { code: codes.shift() });
    return mkdirSync(dir, ...args);
  });
  for (let i = 0; i < 3; i++) assert.throws(() => tryThumbLock(vault, () => {}), { code: "CACHE_BUSY" });
  busy.mock.restore();
  let attempts = 0;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !attempts++) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rmdirSync(dir, ...args);
  });
  assert.equal(tryThumbLock(vault, () => "done"), "done");
  assert.equal(attempts, 2);
  assert.ok(!fs.existsSync(lock));
});

const secret = "PRIVATE-CACHE-SENTINEL";
const region = { x: 1, y: 1, w: 40, h: 8 };

function session(t, limits = {}) {
  const ctx = fixture(t);
  const { home, vault, crops, thumbs } = ctx;
  for (const [key, value] of Object.entries({ AGY_IRIS_PREWARM: "1", IRIS_APP_HTML: undefined,
    AGY_IRIS_MAX_CROPS: undefined, AGY_IRIS_MAX_CROP_BYTES: undefined,
    AGY_IRIS_MAX_THUMBS: undefined, AGY_IRIS_MAX_THUMB_BYTES: undefined })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const configPath = path.join(home, "prefs", "config.json");
  const configOptions = { home, vaultDir: vault.root, configPath, env: {}, legacyDir: path.join(home, "legacy"), ...limits };
  const input = path.join(home, secret + ".png");
  fs.writeFileSync(input, PNG.sync.write(new PNG({ width: 2101, height: 20 })));
  const { sha256 } = vault.ingestFile(input, { tags: [secret], conversationId: secret });
  const prewarm = new PrewarmSession(), paneId = randomUUID();
  const { handlePayload: run, close } = createMcpHandler({ configOptions, prewarm });
  t.after(close);
  let id = 1;
  run({ jsonrpc: "2.0", method: "initialize", id, params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "cache", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rpc = (name, args, options) => run({ jsonrpc: "2.0", id: ++id, method: "tools/call",
    params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: secret } } }, options);
  const app = async (name, args) => {
    const { result, error } = await rpc("app_" + name, args);
    assert.equal(error, undefined);
    assert.equal(result.structuredContent.ok, true, JSON.stringify(result.structuredContent));
    return result.structuredContent.data;
  };
  const request = target => ({ action: "clearCache", target, vaultEpoch: 1 });
  const clear = target => app("manage", request(target));
  const watch = (revision, pane = paneId, attempt = 1) => app("prewarm", {
    vaultEpoch: 1, paneId: pane, revision, waitForResult: true, items: [{ sha256, region, attempt }],
  });
  const thumbRead = () => app("image", { sha256, tier: "thumb" });
  const pngs = (dir = crops) => fs.readdirSync(dir).filter(name => name.endsWith(".png"));
  return { ...ctx, sha256, configPath, configOptions, app, rpc, clear, request, watch, thumbRead, pngs,
    thumbFile: path.join(thumbs, sha256 + "_th_t1_m320.png"), idle: () => prewarm.whenIdle() };
}

// Pause a real dispatched job without sleeping, holding no writer locks.
function holdWorker(t, type) {
  const send = Worker.prototype.postMessage;
  return new Promise(resolve => {
    const gate = t.mock.method(Worker.prototype, "postMessage", function(job, ...rest) {
      if (job.jobType !== type) return send.call(this, job, ...rest);
      gate.mock.restore();
      resolve(() => send.call(this, job, ...rest));
    });
  });
}

test("Health, Settings, vault and thumbnail eviction share one effective policy without persisting it", async t => {
  const { vault, app, configPath, thumbRead, thumbFile } = session(t, { maxThumbs: 0 });
  process.env.AGY_IRIS_MAX_CROPS = "7";
  process.env.AGY_IRIS_MAX_THUMBS = "42";
  const policy = { crops: { limit: 7, source: "env" }, thumbs: { limit: 0, source: "explicit" },
    cropBytes: { limit: 268435456, source: "default" },
    thumbBytes: { limit: 134217728, source: "default" } };
  const summary = await app("health", { mode: "summary" });
  assert.deepEqual(summary.cachePolicy, policy);
  assert.equal(summary.cropSlots.limit, 7);
  assert.deepEqual(new IrisVault(vault.root, { maxThumbs: 0 }).cachePolicy, policy);
  assert.equal(vault.cachePolicy.thumbs.limit, 42);
  assert.deepEqual((await app("settings", { action: "get" })).cachePolicy, policy);
  assert.ok((await thumbRead()).eof);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
  assert.equal(fs.existsSync(configPath), false);
  const updated = await app("settings", { action: "update", expectedRevision: 0, locale: "en" });
  assert.deepEqual(updated.cachePolicy, policy);
  assert.doesNotMatch(fs.readFileSync(configPath, "utf8"), /cachePolicy|maxCrop|maxThumb/i);
});

test("summary, logs and verify are zero-write even with an existing cache generation journal", async t => {
  const { clear, app, crops, put } = session(t);
  await clear("both");
  put(crops, crop(3));
  const writes = ["writeFileSync", "appendFileSync", "mkdirSync", "rmdirSync", "unlinkSync", "utimesSync", "renameSync", "rmSync"]
    .map(name => [name, t.mock.method(fs, name)]);
  assert.equal((await app("health", {})).cropSlots.used, 1);
  assert.equal((await app("logs", {})).items[0].event, "cache.clear");
  assert.equal((await app("health", { mode: "verify" })).checkedBlobs, 1);
  for (const [name, method] of writes) {
    assert.equal(method.mock.callCount(), 0, name);
    method.mock.restore();
  }
});

test("clear receipts and cache.clear logs project counters only; override, epoch and busy fences precede mutation", async t => {
  const { rpc, clear, request, crops, thumbs, vault, pair, put } = session(t);
  const file = pair(crops, crop(1));
  pair(thumbs, thumb(3));
  const cap = async () => (await rpc("app_open", {})).result._meta["agy-iris/governance"].cacheClear;
  const error = async args => (await rpc("app_manage", args)).result.structuredContent.error.code;
  assert.equal(await cap(), 1);
  process.env.IRIS_APP_HTML = path.join(vault.root, "external.html");
  assert.equal(await cap(), 0);
  assert.equal(await error(request("both")), "GOVERNANCE_DISABLED");
  delete process.env.IRIS_APP_HTML;
  assert.equal(await error({ ...request("both"), vaultEpoch: 2 }), "VAULT_CHANGED");
  assert.equal((await rpc("app_manage", { ...request("both"), force: true })).error.code, -32602);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
  const verify = t.mock.method(IrisVault.prototype, "verifyReadOnly");
  const stats = { ...empty, cleared: 1, bytesCleared: 7 };
  assert.deepEqual(await clear("both"), { ok: true, action: "clearCache", target: "both", crops: stats, thumbs: stats, partial: false });
  const open = (await rpc("app_open", {})).result;
  assert.equal(open._meta["agy-iris/crop-gen"], 1);
  assert.ok(Buffer.byteLength(JSON.stringify(open.structuredContent)) <= 512 && !JSON.stringify(open).includes("vaultDir"));
  put(crops, secret);
  pair(crops, crop(4));
  const partial = await clear("crops");
  assert.deepEqual(partial, { ok: true, action: "clearCache", target: "crops", partial: true, code: "CACHE_CLEAR_PARTIAL",
    crops: { ...stats, skippedUnsafe: 1 }, thumbs: empty });
  const lock = path.join(thumbs, ".cache.lock");
  fs.mkdirSync(lock);
  assert.equal(await error(request("thumbs")), "CACHE_BUSY");
  assert.equal(verify.mock.callCount(), 0);
  assert.deepEqual(readGenerations(vault.root), generations(2, 1));
  const rows = readOperations(vault).items.map(({ id, durationMs, recordedAt, ...row }) => row);
  assert.deepEqual(rows, [
    { event: "cache.clear", ok: false, source: "app", code: "CACHE_BUSY" },
    { event: "cache.clear", ok: false, source: "app", code: "CACHE_CLEAR_PARTIAL", bytes: 7 },
    { event: "cache.clear", ok: true, source: "app", bytes: 14 },
  ]);
  const log = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  for (const value of [secret, ".png", ".sha256", vault.root, "target", "ref", "stack"]) assert.ok(!log.includes(value));
});

test("App clearCache keeps completed counts, flags a stranded thumbnail lock and skips logging", async t => {
  const { clear, thumbs, pair, vault } = session(t);
  const png = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock"), rmdir = fs.rmdirSync;
  let attempts = 0;
  const fault = t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock) {
      attempts++;
      throw Object.assign(new Error(secret), { code: "EPERM" });
    }
    return rmdir(dir, ...args);
  });
  const result = await clear("thumbs");
  fault.mock.restore();
  assert.ok(attempts > 1 && fs.existsSync(lock));
  assert.ok(!fs.existsSync(png) && !fs.existsSync(vault.lockPath));
  assert.deepEqual(result, {
    ok: true, action: "clearCache", target: "thumbs", partial: true, code: "CACHE_CLEAR_PARTIAL",
    crops: empty, thumbs: { ...empty, cleared: 1, bytesCleared: 7, failed: 1 },
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
  });
  assert.deepEqual(readOperations(vault).items, []);
});

test("clearing crops cancels unjoined speculation; a retained attempt remains cold without retry", async t => {
  const { watch, clear, idle, pngs } = session(t);
  const held = holdWorker(t, "prewarm");
  const pending = watch(1);
  await held;
  assert.equal((await clear("crops")).partial, false);
  assert.deepEqual((await pending).states, ["cold"]);
  await idle();
  assert.deepEqual((await watch(2)).states, ["cold"]);
  assert.deepEqual(pngs(), []);
  assert.deepEqual((await watch(3, undefined, 2)).states, ["ready"]);
});

test("joined P0 survives clear and renders fresh without letting the stale speculative PNG publish", async t => {
  const { clear, watch, rpc, sha256, vault, pngs, idle } = session(t);
  const held = holdWorker(t, "prewarm");
  const pending = watch(1);
  const resume = await held;
  const model = rpc("crop", { ref: sha256, boxes: [region] });
  assert.ok(model instanceof Promise);
  const receipt = await clear("crops");
  assert.equal(receipt.partial, true);
  assert.deepEqual(receipt.crops, { ...empty, skippedActive: 1 });
  assert.equal(fs.existsSync(vault.lockPath), false);
  assert.deepEqual((await pending).states, ["cold"]);
  const publish = t.mock.method(IrisVault.prototype, "publishCold");
  resume();
  const { result } = await model;
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content[0].text).crops[0].cached, false);
  await idle();
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(pngs().length, 1);
  assert.deepEqual((await watch(2)).states, ["cold"]);
});

test("cross-process cropGen change fences late prewarm and downgrades ready peers even if a protected pair survived", async t => {
  const { vault, watch, idle, pngs, clear } = session(t);
  const held = holdWorker(t, "prewarm"), pending = watch(1);
  const resume = await held;
  vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen"));
  resume();
  assert.deepEqual((await pending).states, ["cold"]);
  await idle();
  assert.deepEqual(pngs(), []);
  const peer = randomUUID();
  assert.deepEqual((await watch(1, peer)).states, ["ready"]);
  const file = path.join(vault.cropsDir, pngs()[0]);
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(file, future, future);
  assert.deepEqual((await watch(2, peer)).states, ["ready"]);
  assert.equal((await clear("thumbs")).partial, false);
  assert.deepEqual((await watch(3, peer)).states, ["ready"]);
  assert.equal((await clear("crops")).crops.skippedProtected, 1);
  assert.deepEqual((await watch(4, peer)).states, ["cold"]);
  assert.ok(fs.existsSync(file));
});

test("late thumbnail bytes can finish the read but cannot repopulate the cleared generation", async t => {
  const { thumbRead, clear, thumbFile, vault } = session(t);
  const held = holdWorker(t, "thumb");
  const pending = thumbRead();
  const resume = await held;
  assert.ok(!fs.existsSync(path.join(vault.thumbsDir, ".cache.lock")));
  assert.equal((await clear("thumbs")).partial, false);
  assert.deepEqual(readGenerations(vault.root), generations(0, 1));
  resume();
  const result = await pending;
  assert.ok(result.eof && result.base64);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
  assert.deepEqual(await thumbRead(), result);
  assert.ok(fs.existsSync(thumbFile) && fs.existsSync(thumbFile + ".sha256"));
});

test("thumbnail requests still waiting in the stdio queue keep their pre-clear generation", async t => {
  const { configOptions, sha256, clear, thumbFile } = session(t);
  const args = { sha256, tier: "thumb", vaultEpoch: 1 };
  const binding = acceptAppRead("iris_app_image", args, configOptions);
  assert.equal(binding.thumbGen, 0);
  await clear("both");
  const frame = await executeAppTool("iris_app_image", args, { configOptions, binding });
  assert.equal(frame.structuredContent.data.eof, true);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
});

test("foreground generation is rechecked between encoding and publishing either half of a crop", t => {
  const { vault, sha256 } = session(t);
  const item = vault.loadIndexRaw().items[sha256];
  const encode = PNG.sync.write;
  t.mock.method(PNG.sync, "write", (...args) => {
    const png = encode(...args);
    vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen"));
    return png;
  });
  assert.throws(() => generateCrops(vault, item, { boxes: [region] }), e => e.details?.code === "CACHE_BUSY");
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("explicit clear never revokes consumption watermarks or delivered soft crop evidence", async t => {
  const { clear, rpc, vault, sha256 } = session(t);
  const batch = await rpc("crop", { ref: sha256, boxes: [region] }, { deferBatch: true });
  const frame = batch.finish();
  batch.confirmDelivery();
  batch.log();
  const file = JSON.parse(frame.result.content[0].text).crops[0].outputPath;
  for (const name of [file, file + ".sha256"]) fs.utimesSync(name, 10, 10);
  const read = () => consumption.query(vault.physicalKey, secret, [{ sha256, region }]);
  const before = read();
  assert.ok(before.consumed[0] > 0);
  assert.equal((await clear("both")).crops.cleared, 1);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(read(), before);
  const { result } = await rpc("note", { ref: sha256, level: "verified-1:1", region, content: "covered" });
  assert.equal(JSON.parse(result.content[0].text).cropEvidence, "covered");
});
