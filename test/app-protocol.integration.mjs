import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { createCaller, readImage } from "../app/bridge.mjs";
import { createThumbnails, imageTitle, previewTier } from "../app/gallery.mjs";
import { makePill } from "../app/pills.mjs";
import { createMcpHandler, startStdioServer } from "../src/mcp-server.mjs";
import { runNode } from "./run-node.mjs";
import { rpc, tool, init, ready, app, size, session, setup } from "./fixtures/app-session.mjs";

test("prewarm reports positional terminal states for singles and packed images, including duplicate entries", async t => {
  const { vault, ingest } = setup(t);
  const old = process.env.AGY_IRIS_PREWARM;
  process.env.AGY_IRIS_PREWARM = "1";
  t.after(() => { if (old === undefined) delete process.env.AGY_IRIS_PREWARM; else process.env.AGY_IRIS_PREWARM = old; });
  const { handlePayload: run, closePrewarm } = createMcpHandler({ queueRead: () => assert.fail("read slot") });
  t.after(closePrewarm);
  run(init()); run(ready);
  const small = { sha256: ingest(1).sha256, region: null };
  const verified = { sha256: ingest(2).sha256, region: null };
  vault.appendNote(verified.sha256, { level: "verified-1:1", content: "private", full: true });
  const missing = { sha256: "a".repeat(64), region: null };
  const crop = { ...small, region: { x: 1, y: 1, w: 4, h: 4 }, attempt: Number.MAX_SAFE_INTEGER };
  for (const [revision, items, states] of [
    [1, [small, small], ["direct", "direct"]],
    [2, [verified, verified], ["skip", "skip"]],
    // Both whole images now share a 1:1 sheet, even with a verified note.
    [Number.MAX_SAFE_INTEGER, [small, crop, missing, verified, missing, crop, verified, small],
      ["ready", "ready", "cold", "ready", "cold", "ready", "ready", "ready"]],
  ]) {
    const request = app("prewarm", {
      vaultEpoch: 1, paneId: "3dcca113-0cd0-42ca-868a-2025a395187a", revision, waitForResult: true, items,
    });
    const { result } = await run(request);
    assert.deepEqual(result, { content: [], structuredContent: { ok: true, data: { accepted: true, revision, states } } });
    assert.ok(size(request) <= 4096);
    assert.ok(size(result.structuredContent) <= 256);
    assert.equal(CallToolResultSchema.safeParse(result).success, true);
  }
});

test("the App model tier reuses exactly iris_overview's default PNG, not the model's path or write route", async t => {
  const { tools, call, run, tmp, vault } = setup(t);
  const spec = tools.find(t => t.name === "iris_app_image");
  assert.deepEqual(spec.inputSchema.properties.tier.enum, ["thumb", "preview", "original", "region", "model"]);
  assert.equal(spec.annotations.readOnlyHint, true);
  // Exceed the 2000 px direct limit but stay below the 2:1 auto-fold threshold.
  const file = path.join(tmp, "single.png");
  const png = new PNG({ width: 2048, height: 1080 });
  png.data.fill(128);
  fs.writeFileSync(file, PNG.sync.write(png));
  const { sha256 } = vault.ingestFile(file);
  const args = { sha256, tier: "model" };
  const first = await call("image", args, "A");
  assert.equal(first.modelView.strategy, "single");
  assert.equal(first.modelView.ruler, true);
  assert.equal(first.modelView.cached, false);
  assert.equal(first.eof, true);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.deepEqual((await call("consumption", { items: [], includeHistory: true }, "A")).history, []);
  const model = await run(tool("overview", "iris_overview", { ref: sha256 }));
  const { outputPath } = JSON.parse(model.result.content[0].text);
  assert.deepEqual(Buffer.from(first.base64, "base64"), fs.readFileSync(path.resolve(vault.root, outputPath)));
  const cached = await call("image", args, "A");
  assert.deepEqual(cached, { ...first, modelView: { ...first.modelView, cached: true } });
  assert.doesNotMatch(JSON.stringify(cached), /outputPath|blobPath|cropsDir|artifact|_ov_/);
});

test("App model focus matches iris_overview without publishing or leaking private geometry", async t => {
  const { tools, call, run, tmp, vault } = setup(t);
  const { inputSchema } = tools.find(t => t.name === "iris_app_image");
  assert.deepEqual(inputSchema.required, ["sha256", "tier"]);
  const { minItems, maxItems, items } = inputSchema.properties.focusBoxes;
  assert.deepEqual([minItems, maxItems, items.required], [1, 8, ["x", "y", "w", "h"]]);
  const file = path.join(tmp, "focus.png");
  const png = new PNG({ width: 2048, height: 1080 });
  png.data.fill(128);
  fs.writeFileSync(file, PNG.sync.write(png));
  const { sha256 } = vault.ingestFile(file);
  const focusBoxes = Array.from({ length: 8 }, (_, x) => ({ x, y: 3, w: 12, h: 5 }));
  const args = { sha256, tier: "model", focusBoxes };
  const invalid = await run(app("image", { ...args, focusBoxes: [{ ...focusBoxes[0], x: png.width - 1 }] }));
  assert.equal(invalid.result.structuredContent.error.code, "INVALID_PARAMS");
  const first = await call("image", args, "A");
  const { strategy, layout, focusCount, pixelExact, maxNoteLevel, cached } = first.modelView;
  assert.deepEqual([strategy, layout, focusCount, pixelExact, maxNoteLevel, cached],
    ["overview-focus", "single", 8, false, "overview", false]);
  assert.doesNotMatch(JSON.stringify(first), /outputPath|artifact|focusBoxes|focusRegions|focusPlacements|slotY|_ov_/);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.deepEqual((await call("consumption", { items: [], includeHistory: true }, "A")).history, []);
  const model = await run(tool("overview", "iris_overview", { ref: sha256, focusBoxes }));
  const { outputPath } = JSON.parse(model.result.content[0].text);
  assert.deepEqual(Buffer.from(first.base64, "base64"), fs.readFileSync(path.resolve(vault.root, outputPath)));
  assert.deepEqual(await call("image", args, "A"), { ...first, modelView: { ...first.modelView, cached: true } });
});

test("P2-10: actual legacy Adam7 worker probe → router → gallery → native bytes, with no index rewrite", async t => {
  const { call, run, vault, tmp } = setup(t);
  const file = path.join(tmp, "adam7.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(file, bytes);
  const { sha256 } = vault.ingestFile(file);
  const old = vault.loadIndexRaw();
  delete old.items[sha256].interlace;
  const original = JSON.stringify(old);
  fs.writeFileSync(vault.indexPath, original);
  const [item] = (await call("list", { scope: "all" })).items;
  assert.equal(item.pixelOpsSupported, null);
  assert.equal(item.browserPreviewEligible, false);
  const requests = [];
  const client = createCaller({ async callServerTool(params) {
    requests.push(params.arguments.tier);
    const { result } = await run(rpc(12, "tools/call", params));
    if (requests.length === 1) {
      const error = result.structuredContent.error;
      assert.equal(error.code, "IMAGE_UNSUPPORTED");
      assert.equal(error.browserPreviewEligible, true);
      assert.equal(error.sha256, sha256);
      assert.equal(error.mimeType, "image/png");
      assert.equal(error.bytes, bytes.length);
    }
    return result;
  } });
  const thumbs = createThumbnails((args, signal) => readImage(client, args, signal));
  t.after(() => thumbs.clear());
  const data = await new Promise((resolve, reject) => thumbs.observe({
    item, tier: previewTier(item), show: resolve, failed: () => reject(new Error("Fallback failed")),
  }, true));
  assert.deepEqual(Buffer.from(await data.blob.arrayBuffer()), bytes);
  assert.deepEqual(requests, ["thumb", "original"]);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), original);
});

test("a bounded detail keeps the meaningful name beyond an omitted originalNames tail", async t => {
  const { ingest, call, vault } = setup(t);
  const { sha256 } = ingest(2);
  const file = vault.absPath(vault.noteRelPath(sha256)), note = vault.loadNoteDoc(sha256);
  note.originalNames = ["image.png", ...Array.from({ length: 18000 }, (_, i) => "image_" + i + ".png"), "receipt.png"];
  fs.writeFileSync(file, JSON.stringify(note));
  const detail = await call("detail", { sha256 });
  assert.ok(detail.omitted.originalNames > 0);
  assert.equal(detail.originalNames[0], "image.png");
  assert.equal(detail.originalNames.includes("receipt.png"), false);
  assert.deepEqual(detail.pillNameHint, { nameKind: "name", title: "receipt.png", filenameTitle: true });
  assert.equal(imageTitle(detail), "receipt");
  assert.equal(makePill(detail).label, "🖼 receipt.png");
  for (const field of ["userTitle", "aiTitle"]) {
    note[field] = "receipt.png";
    fs.writeFileSync(file, JSON.stringify(note));
    const literal = await call("detail", { sha256 });
    assert.deepEqual(literal.pillNameHint, { nameKind: "name", title: "receipt.png" });
    assert.equal(imageTitle(literal), "receipt.png");
    note[field] = "";
  }
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /filenameTitle|pillNameHint/);
});

test("P2-R05: 100 image requests do not block ping/open or cancellation; queued jobs never reach the worker", async t => {
  const { ingest } = setup(t);
  const { sha256 } = ingest(7);
  const jobs = [], replies = [];
  let release;
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    jobs.push(job.tier);
    if (jobs.length === 1) release = () => post.call(this, job);
    else post.call(this, job);
  });
  // Hold the first real cold request, leaving one survivor inside the
  // decoder queue and the majority of the requests in the outer queue.
  const ids = [0, "0", ...Array.from({ length: 98 }, (_, i) => i + 10)];
  const image = id => tool(id, "iris_app_image", id === "0"
    ? { sha256, tier: "region", region: { x: 1, y: 2, w: 3, h: 4 } } : { sha256, tier: "preview" });
  const cancel = requestId => rpc(undefined, "notifications/cancelled", { requestId });
  const messages = [init(), ready, ...ids.map(image), rpc("live", "ping"), app("open", {}),
    ...ids.filter(id => id !== "0").map(cancel), cancel("not-in-flight")];
  const input = Readable.from([messages.map(m => JSON.stringify(m)).join("\n") + "\n"]);
  const output = new Writable({
    write(chunk, encoding, done) { replies.push(JSON.parse(chunk)); done(); },
  });
  const done = startStdioServer({ input, output });
  try {
    await yieldTurn();
    assert.deepEqual(jobs, ["preview"]);
    assert.deepEqual(replies.map(r => r.id), [1, "live", "app:open"]);
    assert.equal(replies.at(-1).result.structuredContent.ok, true);
  } finally {
    release?.();
    await done;
  }
  assert.deepEqual(jobs, ["preview", "region"]);
  assert.deepEqual(replies.map(r => r.id), [1, "live", "app:open", "0"]);
  assert.deepEqual(replies.at(-1).result.structuredContent.data.renderedSize, { width: 3, height: 4 });
});

test("P2-R05: cancellation is session-local and never consumes a later reuse of the same RPC id", async t => {
  const { ingest, run } = setup(t);
  const { sha256 } = ingest(4);
  const peer = session();
  const request = tool("image", "iris_app_image", { sha256, tier: "thumb" });
  const first = run(request);
  const other = peer.run(request);
  assert.equal(run(rpc(undefined, "notifications/cancelled", { requestId: "image" })), null);
  const reused = run(request);
  assert.equal(await first, null);
  for (const r of await Promise.all([other, reused])) {
    assert.equal(r.id, "image");
    assert.equal(r.result.structuredContent.ok, true);
  }
});

test("real stdio responds to model requests ahead of a page of cold images, preserving string/number ids through EOF", async t => {
  const { tmp, ingest } = setup(t);
  const { sha256 } = ingest(5);
  const images = Array.from({ length: 48 }, (_, i) => tool("image" + i, "iris_app_image", { sha256, tier: "thumb" }));
  const requests = [init(), ready, ...images, tool(7, "iris_index", {}), rpc("7", "ping")];
  const entry = fileURLToPath(new URL("../src/mcp-entry.mjs", import.meta.url));
  const stdout = await runNode(tmp, [entry], requests.map(r => JSON.stringify(r)).join("\r\n"));
  const replies = stdout.trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(replies.slice(0, 3).map(r => r.id), [1, 7, "7"]);
  assert.deepEqual(replies.slice(3).map(r => r.id).sort(), images.map(r => r.id).sort());
  assert.equal(JSON.parse(replies[1].result.content[0].text).matched, 1);
  assert.equal(replies[3].result.structuredContent.data.renderedSize.width, 30);
});
