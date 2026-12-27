import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { parseArgs } from "../src/cli.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { readConversationHistory } from "../src/conversation-history.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { clearDiffMetaCache } from "../src/diff.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { cacheDigest, validCache } from "../src/imaging.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { prepareSheet } from "../src/sheet.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { diffVault, fixtures } from "./fixtures/diff-fixtures.mjs";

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
