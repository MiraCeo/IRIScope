import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { consumption } from "../src/consumption.mjs";
import { getHistoryConversation, readConversationHistory } from "../src/conversation-history.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { startStdioServer } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { sourceFileIdentity } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import {
  rect, thread, verified, overview, init, ready, tool, line, crop, note, body, fixture,
} from "./fixtures/crop-evidence-fixtures.mjs";

test("fitsDirect, not dimensions alone, determines applicable verified rows; overview and small PNG stay byte-compatible", async t => {
  const { ingest, png, vault, session } = fixture(t);
  const { run, write } = session();
  const bmp = Buffer.alloc(58);
  bmp.write("BM"); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const small = png(2000, 2).sha256;
  const summary = body(await run(tool("note", { ref: small, observations: [overview, verified()] })));
  assert.equal("cropEvidence" in summary || "cropEvidenceByRow" in summary, false);
  assert.ok(vault.loadNoteDoc(small).observations.every(row => !("cropEvidence" in row)));
  for (const { sha256: ref } of [png(2001, 2), ingest(bmp, "bmp"), ingest(gif, "gif")]) {
    const general = body(await run(tool("note", { ref, ...overview })));
    assert.equal("cropEvidence" in general || "cropEvidenceByRow" in general, false);
    const receipt = await write(ref);
    assert.equal(receipt.cropEvidence, "unverified");
    assert.deepEqual(receipt.cropEvidenceByRow, ["unverified"]);
    const [first, second] = vault.loadNoteDoc(ref).observations;
    assert.ok(!Object.hasOwn(first, "cropEvidence"));
    assert.equal(second.cropEvidence, "unverified");
  }
  assert.equal(vault.verify().ok, true);
});

test("without host metadata only matching client provenance can attest delivered 1:1 evidence", async t => {
  const { session, vault, dir } = fixture(t);
  const { deliver, run } = session(new CropEvidenceTracker());
  const file = path.join(dir, "source.png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 2100, height: 12 })));
  const source = { client: "local-mcp", project: "project-a", conversationId: thread };
  const region = rect(11, 0, 300, 12);
  const request = crop(file, [region], source);
  delete request.params._meta;
  const { sha256 } = await deliver(request);
  const doc = vault.loadNoteDoc(sha256);
  assert.equal(doc.sources[0].client, source.client);
  assert.equal(doc.sources[0].conversationId, thread);
  assert.deepEqual(doc.projects, [source.project]);
  const untrusted = note(sha256, region, { conversationId: thread });
  delete untrusted.params._meta;
  assert.equal(body(await run(untrusted)).cropEvidence, "unverified");
  const matched = crop(sha256, [region], { client: "agy", conversationId: thread });
  delete matched.params._meta;
  await deliver(matched);
  for (const [conversationId, expected] of [[thread, "covered"], ["other", "unverified"]]) {
    const append = note(sha256, region, { conversationId });
    delete append.params._meta;
    assert.equal(body(await run(append)).cropEvidence, expected);
  }
});

test("only reviewed and confirmed deliveries count; multiple deliveries stitch and matching cached tiles count again", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage, write, run, deliver } = session(tracker);
  const left = rect(0, 0, 1000, 12), right = rect(999, 0, 1002, 12);
  body(await run(crop(ref, [left])));
  assert.equal(record.mock.callCount(), 0);
  const delivery = await stage(crop(ref, [left]));
  assert.equal(body(delivery.finish()).crops[0].cached, true);
  assert.equal((await write(ref, left)).cropEvidence, "unverified");
  assert.equal(record.mock.callCount(), 0);
  delivery.confirmDelivery();
  delivery.confirmDelivery();
  assert.equal(record.mock.callCount(), 1);
  assert.equal((await write(ref, left)).cropEvidence, "covered");
  assert.equal((await write(ref)).cropEvidence, "unverified");
  await deliver(crop(ref, [right]));
  assert.equal((await write(ref)).cropEvidence, "covered");
  const whole = consumption.query(vault.physicalKey, thread, [{ sha256: ref, region: null }]);
  assert.deepEqual(whole.consumed, [null]);
  tracker.invalidateForSha(vault.physicalKey, ref);
  assert.equal((await write(ref, left)).cropEvidence, "unverified");
  assert.equal((await deliver(crop(ref, [left]))).crops[0].cached, true);
  assert.equal((await write(ref, left)).cropEvidence, "covered");
});

test("grid and autoTile use delivered regions, while an oversize autoTile:false output proves no pixels", async t => {
  const { png, vault, session } = fixture(t);
  const { sha256: ref } = png(2100, 16);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { write, deliver } = session(tracker);
  const full = rect(0, 0, 2100, 16);
  const oversized = await deliver(crop(ref, [full], { autoTile: false }));
  assert.equal(oversized.crops[0].fitsLosslessReadFile, false);
  assert.equal(record.mock.callCount(), 0);
  assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
  const valid = rect(0, 0, 2000, 16);
  await deliver(crop(ref, [full, valid], { autoTile: false }));
  assert.deepEqual(record.mock.calls.at(-1).arguments[1], [valid]);
  assert.equal((await write(ref, valid)).cropEvidence, "covered");
  assert.equal((await write(ref)).cropEvidence, "unverified");
  async function checkSheet(request, count) {
    tracker.clear();
    const data = await deliver(request);
    assert.equal(data.crops.length, 1);
    const [sheet] = data.crops;
    assert.equal(sheet.packed, true);
    assert.equal(sheet.pixelExact, true);
    const regions = sheet.packedRegions.map(r => r.region);
    assert.equal(regions.length, count);
    assert.deepEqual(record.mock.calls.at(-1).arguments[1], regions);
    assert.equal((await write(ref)).cropEvidence, "covered");
    return regions;
  }
  await checkSheet(crop(ref, [full]), 2);
  const grid = await checkSheet(tool("crop", { ref, grid: { cols: 4, rows: 2, overlap: 0 } }), 8);
  const items = grid.map(region => ({ sha256: ref, region }));
  assert.ok(consumption.query(vault.physicalKey, thread, items).consumed.every(value => value === null));
});

function checkOverviewReads(vault, ref, expected) {
  const regions = entries => entries.filter(item => item.sha256 === ref).map(item => item.region);
  const items = expected.map(region => ({ sha256: ref, region }));
  const { consumed } = consumption.query(vault.physicalKey, thread, items);
  assert.ok(consumed.every(n => n !== null && n === consumed[0]));
  assert.deepEqual(regions(consumption.history(vault.physicalKey, thread)), expected);
  const persisted = getHistoryConversation(readConversationHistory(vault.root), thread);
  assert.deepEqual(regions(persisted.entries), expected);
}

test("confirmed overview focus credits only delivered 1:1 regions; history also credits the overview", async t => {
  const { session, png, vault } = fixture(t);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage, write } = session(tracker);
  const { sha256: ref } = png(2300, 160);
  const a = rect(0, 0, 12, 8), b = rect(30, 1, 13, 10);
  const focusBoxes = [{ ...rect(-2.5, 0, 14, 8), label: "长".repeat(4000) }, b, a];
  const batch = await stage(tool("overview", { ref, layout: "single", maxSide: 512, focusBoxes }));
  const data = body(batch.finish());
  assert.equal(data.composite, "overview-focus");
  assert.equal(data.labelsOmitted, true);
  assert.deepEqual(data.focusRegions.map(r => r.region), [a, b, a]);
  assert.equal(record.mock.callCount(), 0);
  assert.deepEqual(consumption.history(vault.physicalKey, thread), []);
  assert.equal((await write(ref, a)).cropEvidence, "unverified");
  await batch.confirmDelivery();
  await batch.confirmDelivery();
  assert.equal(record.mock.callCount(), 1);
  assert.deepEqual(record.mock.calls[0].arguments[1], [a, b]);
  assert.equal((await write(ref, a)).cropEvidence, "covered");
  assert.equal((await write(ref, b)).cropEvidence, "covered");
  assert.equal((await write(ref, rect(15))).cropEvidence, "unverified");
  assert.equal((await write(ref)).cropEvidence, "unverified");
  assert.equal((await write(ref, a, {}, "other")).cropEvidence, "unverified");
  checkOverviewReads(vault, ref, [null, a, b]);
});

test("overview focus fallback credits only the full read, never ROI consumption or evidence", async t => {
  const { session, png, vault } = fixture(t);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage } = session(tracker);
  for (const [reason, width, options, box] of [
    ["DIRECT_ORIGINAL", 64, { ruler: false }, rect(2)],
    ["NATIVE_OVERVIEW", 64, {}, rect(2)],
    ["FOLD_LAYOUT", 2300, {}, rect(2)],
    ["INSUFFICIENT_SPACE", 2300, { layout: "single" }, rect(0, 0, 2000, 10)],
  ]) {
    const { sha256: ref } = png(width, 160);
    const batch = await stage(tool("overview", { ref, maxSide: 512, ...options, focusBoxes: [box] }));
    const data = body(batch.finish());
    assert.equal(data.focusFallbackReason, reason);
    assert.deepEqual(data.unpackedFocusBoxes, [{ readId: "#1", region: box }]);
    await batch.confirmDelivery();
    checkOverviewReads(vault, ref, [null]);
    assert.equal(record.mock.callCount(), 0);
  }
});

test("explicit full-size focus remains a rectangle distinct from the overview read, not full evidence", async t => {
  const { session, png, vault } = fixture(t);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage } = session(tracker);
  // The ruler forces scaling, but the narrow original and header fit in the right band.
  const { sha256: ref } = png(64, 232), full = rect(0, 0, 64, 232);
  const batch = await stage(tool("overview", { ref, maxSide: 256, layout: "single", focusBoxes: [full] }));
  assert.equal(body(batch.finish()).composite, "overview-focus");
  await batch.confirmDelivery();
  checkOverviewReads(vault, ref, [null, full]);
  assert.equal(record.mock.callCount(), 0);
});

test("only pixelExact pages count, with original horizontal and vertical coreRegion ownership, not u or readRegion", async t => {
  const { session, png } = fixture(t);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { deliver, write } = session(tracker);
  for (const axis of ["x", "y"]) {
    const { sha256: ref } = axis === "x" ? png(2281, 23) : png(23, 2281);
    for (const layout of ["fold", "single"]) {
      const out = await deliver(tool("overview", { ref, layout, maxSide: 512, ruler: true }));
      assert.equal(out.layout, layout);
      assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
    }
    const out = await deliver(tool("overview", { ref, layout: "pages", maxSide: 512, overlap: 100 }));
    assert.equal(out.pixelExact, true);
    assert.equal(out.axis, axis);
    assert.notEqual(out.pages[1].u, out.pages[1].coreRegion[axis]);
    assert.deepEqual(record.mock.calls.at(-1).arguments[1], out.pages.map(p => p.coreRegion));
    assert.equal((await write(ref)).cropEvidence, "covered");
  }
  const { sha256: ref } = png(280, 2001);
  const pages = await deliver(tool("overview", { ref, layout: "pages", maxSide: 256 }));
  assert.equal(pages.pixelExact, false);
  assert.equal(record.mock.callCount(), 2);
  assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
});

test("App region reads, speculative prewarm and inspect are not deliveries; their cached model crop is", async t => {
  const { png, session } = fixture(t);
  const { sha256: ref } = png(2080, 36);
  const region = rect(1, 1, 10, 12);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { app, deliver, write } = session(tracker);
  const status = await app("prewarm", { vaultEpoch: 1, paneId: randomUUID(), revision: 1, waitForResult: true,
    items: [{ sha256: ref, region }] });
  assert.deepEqual(status.states, ["ready"]);
  await app("detail", { sha256: ref });
  await app("image", { sha256: ref, tier: "region", region });
  await deliver(tool("inspect", { paths: [ref], overview: true }));
  assert.equal(record.mock.callCount(), 0);
  assert.equal((await write(ref, region)).cropEvidence, "unverified");
  assert.equal((await deliver(crop(ref, [region]))).crops[0].cached, true);
  assert.equal((await write(ref, region)).cropEvidence, "covered");
});

test("legacy RPC batch: crop cannot attest a note in its own response, only the next confirmed call", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { stage, write } = session(undefined, "2025-03-26");
  const region = rect(8, 1, 20, 5);
  const batch = await stage([crop(ref, [region]), note(ref, region)]);
  const [rendered, appended] = batch.finish();
  assert.equal(body(rendered).count, 1);
  assert.equal(body(appended).cropEvidence, "unverified");
  batch.confirmDelivery();
  assert.equal((await write(ref, region)).cropEvidence, "covered");
  assert.deepEqual(vault.loadNoteDoc(ref).observations.map(o => o.cropEvidence), ["unverified", "covered"]);
});

test("stdio requires both callback and drain before a later note can use a crop", async t => {
  const { png, vault } = fixture(t);
  const { sha256: ref } = png();
  for (const callbackFirst of [true, false]) {
    const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
    const input = new PassThrough(), output = new EventEmitter(), replies = [];
    const region = rect(10, 1, 10, 8);
    const request = crop(ref, [region]);
    let complete;
    output.write = (text, callback) => {
      const reply = JSON.parse(text);
      replies.push(reply);
      if (reply.id === request.id) {
        complete = callback;
        output.emit("blocked");
        return false;
      }
      queueMicrotask(callback);
      return true;
    };
    const done = startStdioServer({ input, output, vaultDir: vault.root, evidenceTracker: tracker });
    const blocked = once(output, "blocked");
    input.write([init(), ready, request].map(line).join(""));
    await blocked;
    if (callbackFirst) complete(); else output.emit("drain");
    input.write(line(note(ref, region)));
    await tick();
    assert.equal(record.mock.callCount(), 0);
    assert.equal(vault.loadNoteDoc(ref).observations.at(-1).cropEvidence, "unverified");
    if (callbackFirst) output.emit("drain"); else complete();
    await tick();
    assert.equal(record.mock.callCount(), 1);
    input.end(line(note(ref, region)));
    await done;
    assert.deepEqual(replies.slice(2).map(reply => body(reply).cropEvidence), ["unverified", "covered"]);
  }
});

test("write, drain and pipe failures log transport failure but never record evidence", async t => {
  const { png, vault } = fixture(t);
  const { sha256: ref } = png();
  for (const fail of ["callback", "drain", "close"]) {
    const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
    const output = new EventEmitter();
    output.write = (text, done) => {
      if (JSON.parse(text).id === 1) { queueMicrotask(done); return true; }
      queueMicrotask(() => {
        if (fail === "callback") done(new Error("write failed"));
        else if (fail === "close") output.emit("close");
        else { done(); output.emit("error", new Error("drain failed")); }
      });
      return fail === "callback";
    };
    const input = Readable.from([[init(), ready, crop(ref, [rect(1)])].map(line).join("")]);
    await assert.rejects(startStdioServer({ input, output, vaultDir: vault.root, evidenceTracker: tracker }), /failed|closed/);
    assert.equal(record.mock.callCount(), 0);
    assert.equal(readOperations(vault).items[0].code, "TRANSPORT_FAILED");
  }
});

test("expired outputs, failed unlocks and replaced or unverifiable sources cannot supply evidence", async t => {
  const { png, session } = fixture(t);
  const { sha256: ref, blobPath } = png();
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage, deliver, write } = session(tracker);
  const request = crop(ref, [rect(1)]);
  for (const expired of [true, false]) {
    const mock = t.mock.method(IrisVault.prototype, "refreshOutputs", paths => expired ? { expired: new Set(paths) }
      : { expired: new Set(), lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false });
    const batch = await stage(request);
    const result = batch.finish().result;
    const data = JSON.parse(result.content[0].text);
    if (expired) assert.equal(data.code, "OUTPUT_EXPIRED");
    else assert.equal(data.lockReleased, false);
    batch.confirmDelivery();
    mock.mock.restore();
  }
  function replace() {
    const before = sourceFileIdentity(blobPath);
    fs.copyFileSync(blobPath, blobPath + ".new");
    fs.renameSync(blobPath + ".new", blobPath);
    assert.notEqual(sourceFileIdentity(blobPath), before);
  }
  const batch = await stage(request);
  body(batch.finish());
  replace();
  batch.confirmDelivery();
  assert.equal(record.mock.callCount(), 0);
  await deliver(request);
  assert.equal((await write(ref, rect(1))).cropEvidence, "covered");
  const stat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === blobPath && options?.bigint) throw new Error("identity unavailable");
    return stat(file, options);
  });
  assert.equal((await write(ref, rect(1))).cropEvidence, "unverified");
  mock.mock.restore();
  replace();
  assert.equal((await write(ref, rect(1))).cropEvidence, "unverified");
});

test("same SHA in another vault, conversation, handler, child MCP or CLI cannot inherit coverage", async t => {
  const { png, session, env, dir } = fixture(t);
  const { sha256: ref, file } = png();
  const other = new IrisVault(path.join(dir, "other"));
  assert.equal(other.ingestFile(file).sha256, ref);
  const a = session(), b = session();
  const region = rect(1, 0, 12, 4);
  await a.deliver(crop(ref, [region]));
  assert.equal((await a.write(ref, region)).cropEvidence, "covered");
  for (const host of [null, " ", thread.toLowerCase()]) {
    assert.equal((await a.write(ref, region, {}, host)).cropEvidence, "unverified");
  }
  assert.equal((await a.write(ref, region, { conversationId: "other" })).cropEvidence, "unverified");
  assert.equal((await a.write(ref, region, { vaultDir: other.root })).cropEvidence, "unverified");
  assert.equal((await b.write(ref, region)).cropEvidence, "unverified");
  await b.deliver(crop(ref, [region]));
  a.close();
  assert.equal((await b.write(ref, region)).cropEvidence, "covered");
  const child = await runNode(dir, ["src/mcp-entry.mjs"], [init(), ready, note(ref, region)].map(line).join(""), env);
  assert.equal(body(JSON.parse(child.trim().split("\n").at(-1))).cropEvidence, "unverified");
  const cli = JSON.parse(await runNode(dir, ["src/cli.mjs", "note", ref, "--level", "verified-1:1",
    "--region", "1,0,12,4", "--text", "CLI", "--conversation-id", thread], undefined, env));
  assert.equal(cli.cropEvidence, "unverified");
  assert.equal((await session().write(ref, region)).cropEvidence, "unverified");
});
