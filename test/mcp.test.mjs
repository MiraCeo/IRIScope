import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { IrisVault } from "../src/vault.mjs";
import { cropRef } from "../src/imaging.mjs";
import test from "node:test";
import {
  InvalidParamsError, MAX_INLINE_BYTES, TOOLS, createMcpHandler, executeTool, resolveNoteAction,
  serializeBoundedJson, serializeCrops, serializeOverview, serializeReceipt,
} from "../src/mcp-server.mjs";
import { boundedJson, initParams, fixture, session, delayedClock } from "./fixtures/mcp-fixtures.mjs";
import { EXPECTED_MODEL_TOOLS, EXPECTED_APP_TOOLS, RELEASE_VERSION } from "./fixtures/app-protocol-fixtures.mjs";

test("overview schema, incompatible options and PAGE_LIMIT_EXCEEDED fail before ingest", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("over-limit", 13, 4473);
  const properties = TOOLS.find(tool => tool.name === "iris_overview").inputSchema.properties;
  assert.deepEqual(properties.layout.enum, ["auto", "single", "fold", "pages"]);
  assert.equal(properties.overlap.type, "integer");
  for (const opts of [
    { layout: "spread" }, { layout: "pages", ruler: true }, { layout: "fold", ruler: false },
    { layout: "auto", overlap: 0 }, { layout: "single", overlap: 120 }, { layout: "pages", overlap: 129 },
  ]) {
    assert.throws(() => call("iris_overview", { ref, maxSide: 256, ...opts }), InvalidParamsError);
  }
  const { handlePayload: run } = createMcpHandler();
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const result = run({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "iris_overview", arguments: { vaultDir, ref, layout: "pages", maxSide: 256 } },
  });
  assert.equal(result.error.code, -32602);
  assert.equal(result.error.data.error, "PAGE_LIMIT_EXCEEDED");
  assert.equal(result.error.data.requiredPages, 33);
  assert.equal(result.error.data.limit, 32);
  assert.ok(result.error.data.recommendation);
  for (const name of ["index.json", "blobs", "notes", "crops"]) assert.equal(fs.existsSync(path.join(vaultDir, name)), false);
});

test("overview focusBoxes schema and incompatible requests fail before ingest", t => {
  const { vaultDir, png, call } = fixture(t);
  const { required, properties } = TOOLS.find(tool => tool.name === "iris_overview").inputSchema;
  assert.deepEqual(required, ["ref"]);
  const { minItems, maxItems, items } = properties.focusBoxes;
  assert.deepEqual([minItems, maxItems, items.required, items.properties.label.type], [1, 8, ["x", "y", "w", "h"], "string"]);
  const ref = png("focus-invalid", 64, 64), box = { x: 0, y: 0, w: 2, h: 2 };
  for (const focusBoxes of [null, [], Array(9).fill(box), [{}], [{ ...box, label: 1 }], [{ ...box, id: 1 }],
    [{ ...box, w: 0 }], [box, { ...box, x: 64 }]]) {
    assert.throws(() => call("iris_overview", { ref, ruler: false, focusBoxes }), InvalidParamsError);
  }
  for (const layout of ["fold", "pages"]) {
    assert.throws(() => call("iris_overview", { ref, layout, focusBoxes: [box] }), InvalidParamsError);
  }
  assert.equal(fs.existsSync(path.join(vaultDir, "index.json")), false);
});

test("overview focus manifests keep paths, all delivered or unpacked regions and recovery facts within 8000 bytes", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("focus", 2300, 160), label = '标题"\\'.repeat(1000);
  const longRoot = path.join(path.parse(vaultDir).root, "深".repeat(4000));
  const flags = { archiveCommitted: true, noteCommitted: true, indexUpdated: false, pendingRecovery: true,
    recovery: "rebuild-index", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false };
  for (const key of ["focusRegions", "unpackedFocusBoxes"]) {
    const w = key === "focusRegions" ? 16 : 2200;
    const focusBoxes = Array.from({ length: 8 }, (_, i) => ({ x: i, y: 0, w, h: 8, label: "a" }));
    const args = { layout: "single", maxSide: 512, ref, focusBoxes };
    const data = call("iris_overview", args);
    assert.deepEqual(data[key].map(r => r.label), Array(8).fill("a"));
    const file = path.relative(vaultDir, data.outputPath);
    const relative = boundedJson(serializeOverview({ ...data, outputPath: path.join(longRoot, file) }, longRoot));
    assert.deepEqual(relative, { ...data, outputPath: file, relativeToVault: true });

    const stripped = call("iris_overview", { ...args, focusBoxes: focusBoxes.map(b => ({ ...b, label })) });
    const rows = data[key].map(({ label, ...row }) => row);
    assert.deepEqual(stripped[key], rows);
    assert.equal(stripped.outputPath, file);
    assert.equal(stripped.labelsOmitted, true);
    assert.equal(stripped.truncated, undefined);
    const raw = { ...data, ...flags, [key]: data[key].map(r => ({ ...r, label })), pendingError: "\u0001".repeat(4000) };
    const compact = boundedJson(serializeOverview(raw, vaultDir));
    assert.equal(compact.truncated, true);
    assert.equal(compact.relativeToVault, true);
    assert.equal(compact.labelsOmitted, true);
    assert.equal(compact.outputPath, file);
    assert.deepEqual(compact[key], rows);
    assert.equal(raw[key][0].label, label);
    for (const k of [...Object.keys(flags), "sha256", "layout", "strategy", "pixelExact", "maxNoteLevel", "overviewRegion",
      "composite", "focusBand", "focusFallback", "focusFallbackReason"]) assert.deepEqual(compact[k], raw[k]);
  }
});

test("iris_note: rules and tool guidance follow the user, not the UI language", () => {
  const tool = TOOLS.find(t => t.name === "iris_note");
  const rules = fs.readFileSync(new URL("../rules/AGENTS.md", import.meta.url), "utf8");
  for (const text of [rules, tool.description]) {
    assert.match(text, /language requested by the user, otherwise the conversation language/);
    assert.match(text, /observations/);
    assert.doesNotMatch(text, /Chinese characters/i);
  }
  for (const field of ["aiTitle", "summary"]) {
    const spec = tool.inputSchema.properties[field];
    assert.equal(spec.type, "string");
    assert.match(spec.description, /requested or conversation language/);
    assert.doesNotMatch(spec.description, /Chinese characters/i);
  }
});

test("iris_note: changing languages preserves earlier text, identifiers and unrelated metadata", t => {
  const { png, call } = fixture(t);
  const title = "MMCode: Python utilities in VS Code";
  const summary = "MMCode shows testing_utils.py and utils.py side by side.";
  const original = "核对 testing_utils.py 中的 TimeoutException。";
  const english = "utils.py imports BytesIO from io.";
  const first = call("iris_note", { ref: png("language", 96, 72), level: "overview", content: original });
  const ref = first.sha256;
  const second = call("iris_note", { ref, aiTitle: title, summary,
    observations: [{ level: "overview", content: english }] });
  assert.ok(second.noteCommitted && second.indexUpdated);
  call("iris_note", { ref, level: "overview", content: "再核对 import 行。" });
  const { note } = call("iris_note", { action: "read", ref });
  assert.equal(note.aiTitle, title);
  assert.equal(note.summary, summary);
  assert.deepEqual(note.observations.map(row => row.text), [original, english, "再核对 import 行。"]);
});

test("iris_note: one compact batch receipt, strict alternatives and no replay after index failure", (t) => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("note", 2400, 1);
  const row = { level: "overview", content: "图".repeat(3000) };
  const observations = [row, { level: "verified-1:1", content: "单元格", region: { x: 1, y: 0, w: 1, h: 1 } }];
  assert.equal(resolveNoteAction({ observations, aiTitle: "title" }), "append");
  assert.ok(!JSON.stringify(TOOLS).includes("oneOf"));
  for (const extra of [
    { observations: [] }, { observations: Array(33).fill(row) }, { level: "overview" },
    { content: "flat" }, { full: false }, { region: observations[1].region }, { action: "read" },
    { userTitle: "x" }, { observations: [{ ...row, userTitle: "x" }] },
    { observations: [{ ...observations[1], full: true }] },
  ]) {
    assert.throws(() => call("iris_note", { ref, observations, ...extra }), InvalidParamsError);
  }
  assert.ok(!fs.existsSync(path.join(vaultDir, "index.json")));
  const res = call("iris_note", { ref, observations, aiTitle: "layout", tags: ["tag"] });
  assert.equal(res.noteCommitted, true);
  assert.equal(res.indexUpdated, true);
  assert.deepEqual([res.appended, res.firstId, res.lastId], [2, "obs_1", "obs_2"]);
  assert.deepEqual(res.tags, ["tag"]);
  assert.equal(res.noteStatus, "verified-1:1");
  assert.ok(!JSON.stringify(res).includes("单元格"));
  const fail = t.mock.method(IrisVault.prototype, "saveIndex", () => { throw new Error("disk busy"); });
  const partial = call("iris_note", { ref: res.sha256, observations: [row], tags: ["长".repeat(9000)] });
  assert.equal(fail.mock.callCount(), 1);
  fail.mock.restore();
  assert.equal(partial.truncated, true);
  assert.equal(partial.noteCommitted, true);
  assert.equal(partial.indexUpdated, false);
  assert.equal(partial.recovery, "rebuild-index");
  assert.equal(partial.lastId, "obs_3");
  assert.equal(partial.notePath, res.notePath);
  assert.equal(JSON.parse(fs.readFileSync(res.notePath, "utf8")).observations.length, 3);
});

test("MCP lifecycle rejects premature, malformed, batched or repeated initialization", () => {
  const { handlePayload: handle, getState } = createMcpHandler();
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: initParams };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  assert.equal(handle(ready), null);
  assert.equal(handle(list).error.code, -32600);
  assert.equal(handle([init])[0].error.code, -32600);
  assert.equal(handle({ ...init, params: {} }).error.code, -32602);
  assert.equal(handle({ ...init, id: 1.25 }).error.code, -32600);
  assert.equal(getState().phase, "uninitialized");
  assert.equal(handle(init).result.protocolVersion, initParams.protocolVersion);
  assert.equal(getState().phase, "initializing");
  assert.equal(handle({ ...list, method: "tools/call" }).error.code, -32600);
  assert.equal(handle(ready), null);
  assert.equal(getState().phase, "ready");
  assert.equal(handle(init).error.code, -32600);
  assert.equal(handle(list).result.tools.length, 6);
  assert.equal(handle([ready, ready]), null);
  assert.equal(handle([ready, list]).length, 1);
  assert.equal(handle([]).error.code, -32600);
  const old = createMcpHandler();
  const version = "2024-11-05";
  assert.equal(old.handlePayload({ ...init, params: { ...initParams, protocolVersion: version } }).result.protocolVersion, version);
});

test("H6: advertised model schemas are closed recursively; unknown keys fail before filesystem access", t => {
  function closed(schema) {
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false);
      for (const child of Object.values(schema.properties)) closed(child);
    }
    if (schema.type === "array") closed(schema.items);
  }
  const listing = ui => {
    const { handlePayload: run } = createMcpHandler();
    const capabilities = ui ? { extensions: {
      "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    } } : {};
    const init = run({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { ...initParams, protocolVersion: "2025-11-25", capabilities } });
    assert.equal(init.result.serverInfo.version, RELEASE_VERSION);
    run({ jsonrpc: "2.0", method: "notifications/initialized" });
    const tools = run({ jsonrpc: "2.0", id: 2, method: "tools/list" }).result.tools;
    assert.equal(tools.length, ui ? 21 : 6);
    assert.deepEqual(tools.map(t => t.name), ui ? [...EXPECTED_MODEL_TOOLS, ...EXPECTED_APP_TOOLS] : EXPECTED_MODEL_TOOLS);
    assert.deepEqual(tools.slice(0, 6), TOOLS);
    for (const name of ["iris_inspect", "iris_note", "iris_crop"]) {
      assert.match(tools.find(t => t.name === name).description, name === "iris_crop" ? /readId/ : /verifiedScope/);
    }
    for (const tool of tools.slice(0, 6)) closed(tool.inputSchema);
    return run;
  };
  listing(true);
  const run = listing(false);
  const access = ["lstatSync", "statSync", "existsSync", "openSync", "readFileSync", "mkdirSync"]
    .map(name => t.mock.method(fs, name));
  const requests = t.mock.method(IrisVault, "forRequest");
  const ref = "abcd1234", box = { x: 1, y: 2, w: 3, h: 4, extra: true };
  const row = { level: "verified-1:1", content: "checked" };
  for (const [name, args] of [
    ["iris_inspect", { paths: [ref], extra: true }],
    ["iris_overview", { ref, extra: true }],
    ["iris_crop", { ref, grid: { cols: 1, rows: 1 }, extra: true }],
    ["iris_note", { ref, extra: true }],
    ["iris_index", { extra: true }],
    ["iris_sheet", { extra: true }],
    ["iris_crop", { ref, boxes: [box] }],
    ["iris_crop", { ref, grid: { cols: 1, rows: 1, extra: true } }],
    ["iris_note", { ref, ...row, region: box }],
    ["iris_note", { ref, observations: [{ ...row, extra: true }] }],
    ["iris_note", { ref, observations: [{ ...row, region: box }] }],
  ]) {
    const { error } = run({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
    assert.equal(error.code, -32602, name);
    assert.match(error.message, /Unknown parameter: extra/);
  }
  for (const fn of [...access, requests]) assert.equal(fn.mock.callCount(), 0, fn.name);
});

test("8000B cap holds for long paths, deep data, omitted final observation and tool errors", t => {
  const { tmp, vaultDir } = fixture(t);
  const huge = "图🙂\n".repeat(4000);
  const note = { observations: [{ text: huge }] };
  const dropped = boundedJson(serializeBoundedJson({ note, tags: ["x".repeat(7900)] }));
  assert.equal(dropped.omittedObservations, 0);
  assert.equal(dropped.note.observations[0].textTruncated, true);
  assert.equal(dropped.note.observations[0].originalTextBytes, Buffer.byteLength(huge));
  const tiny = boundedJson(serializeBoundedJson({ note }, 96));
  assert.equal(tiny.omittedObservations, 1);
  assert.deepEqual(tiny.note.observations, []);
  assert.equal(note.observations[0].text, huge);
  assert.equal(boundedJson(serializeBoundedJson({ text: huge }, 8000, huge)).truncated, true);
  let deep = "value";
  for (let i = 0; i < 10000; i++) deep = { nested: deep };
  assert.equal(boundedJson(serializeBoundedJson(deep)).truncated, true);

  const { handlePayload: handle } = createMcpHandler();
  const request = (method, params) => handle({ jsonrpc: "2.0", id: 1, method, params });
  request("initialize", initParams);
  handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  const unknown = request(huge);
  assert.equal(boundedJson(JSON.stringify(unknown)).error.code, -32601);
  const invalid = request("tools/call", { name: "iris_inspect", arguments: { paths: [deep] } });
  assert.equal(invalid.error.code, -32602);
  const longPath = request("tools/call", { name: "iris_index", arguments: { vaultDir: path.join(tmp, "大".repeat(3000)) } });
  boundedJson(longPath.result.content[0].text);
  const failed = request("tools/call", { name: "iris_note", arguments: { ref: huge, vaultDir } });
  assert.equal(failed.result.isError, true);
  assert.ok(boundedJson(failed.result.content[0].text).error);
});

test("bounded note reads retain verification scope for intact, reduced and oversized observations", () => {
  const scope = { verifiedScope: "full", verifiedAreaRatio: 1, verifiedScopeSource: "explicit" };
  const row = { id: "obs_1", level: "verified-1:1", region: "full", cropEvidence: "unverified", text: "ok" };
  const huge = "图🙂".repeat(2000);
  for (const [observations, omitted, shortened] of [
    [[{ ...row, text: huge }, { ...row, id: "obs_2" }], 1, false],
    [[{ ...row, metadata: huge }], 0, false],
    [[{ ...row, text: huge }], 0, true],
  ]) {
    const result = boundedJson(serializeBoundedJson({ ...scope, noteStatus: row.level, note: { observations } }));
    assert.equal(result.truncated, true);
    assert.equal(result.omittedObservations, omitted);
    assert.equal(result.note.observations.length, 1);
    const [latest] = result.note.observations;
    assert.equal(latest.id, observations.at(-1).id);
    assert.equal(latest.cropEvidence, "unverified");
    assert.equal(!!latest.textTruncated, shortened);
    for (const [key, value] of Object.entries(scope)) assert.equal(result[key], value, key);
  }
});

test("bounded note receipts prioritize verification scope over tags that would otherwise fit", () => {
  const facts = { noteCommitted: true, noteStatus: "verified-1:1", cropEvidence: "unverified" };
  const scope = { verifiedScope: "full", verifiedAreaRatio: 1, verifiedScopeSource: "union" };
  const room = MAX_INLINE_BYTES - Buffer.byteLength(JSON.stringify({ truncated: true, ...facts, tags: [""] }));
  const tags = ["图".repeat(Math.floor(room / 3))];
  const receipt = boundedJson(serializeReceipt({ ...facts, tags, ...scope }));
  assert.ok(!Object.hasOwn(receipt, "tags"));
  assert.deepEqual(receipt, { truncated: true, ...facts, ...scope });
});

test("8000B compact crop fallback retains all 32 standalone read IDs, coordinates and commit fields", () => {
  const sha256 = "a".repeat(64);
  const cropsDir = path.join("vault", "crops");
  const crops = Array.from({ length: 32 }, (_, i) => {
    const x = 10000000 + i, y = 20000000, w = 30000000, h = 40000000;
    return {
      readId: "#32." + (i + 1), label: "标签".repeat(10), region: { x, y, w, h },
      outputPath: path.join(cropsDir, `${sha256}_c_v4_${x}_${y}_${w}x${h}.png`),
    };
  });
  const facts = {
    idMode: "request-v1", sha256, shortId: sha256.slice(0, 12), originalSize: "99999999x99999999",
    count: 32, regionCount: 32, blobPublished: true, archiveCommitted: true, noteCommitted: true,
    indexUpdated: false, pendingRecovery: true, recovery: "rebuild-index", recoveryRequired: true,
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false, deduplicated: false,
    renderCompleted: true, retryBy: "sha256", retryAfterMs: 1000,
  };
  const text = serializeCrops({ ...facts, crops, indexError: "\u0001".repeat(240) }, cropsDir);
  assert.ok(Buffer.byteLength(text, "utf8") <= 8000);
  const result = boundedJson(text);
  assert.equal(result.truncated, true);
  assert.equal(result.labelsOmitted, true);
  assert.equal(result.relativeToVault, true);
  for (const [key, value] of Object.entries(facts)) assert.equal(result[key], value, key);
  assert.deepEqual(result.crops, crops.map(({ readId, region, outputPath }) => ({
    readId, region, file: path.basename(outputPath),
  })));
});

test("packed crop compaction drops visible destinations before headerless ones at the exact ID width", () => {
  const cropsDir = path.join("长".repeat(50), "crops");
  // A six-character readId fits at 43px (8px padding + 35px glyphs), not 42px.
  const packedRegions = [42, 43].map((w, i) => ({
    slot: "#" + (i + 1), readId: "#32." + (32 - i), region: { x: 100 * i, y: 0, w, h: 20 },
    dst: { x: 46 * i, y: 20, w, h: 20 },
  }));
  const crops = [
    { packed: true, pixelExact: true, size: "89x40", outputPath: path.join(cropsDir, "sheet.png"), packedRegions },
    { readId: "#1", region: { x: 0, y: 100, w: 10, h: 20 }, outputPath: path.join(cropsDir, "single.png") },
  ];
  const manifest = { idMode: "request-v1", count: 2, regionCount: 3, packed: true, crops };
  const compact = boundedJson(serializeCrops(manifest, cropsDir));
  assert.equal(compact.idMode, manifest.idMode);
  assert.deepEqual(compact.crops[0].packedRegions, packedRegions);
  assert.equal(compact.crops[1].readId, "#1");
  const relative = { ...compact, cropsDir: "crops", relativeToVault: true, indexError: "" };
  const room = MAX_INLINE_BYTES - Buffer.byteLength(JSON.stringify(relative));
  // Overflow the relative envelope by just enough to require one or both dst removals.
  for (const excess of [1, 30]) {
    const result = boundedJson(serializeCrops({ ...manifest, indexError: "x".repeat(room + excess) }, cropsDir));
    assert.equal(result.dstOmitted, true);
    assert.equal(result.truncated, undefined);
    assert.ok(packedRegions.every(row => row.dst), "compaction must not mutate the renderer's placements");
    assert.deepEqual(result.crops[0].packedRegions, packedRegions.map(({ dst, ...row }, i) =>
      i === 0 && excess === 1 ? { ...row, dst } : row));
  }
});

test("MCP: overlapping auto-tiles map by readId to partial then full verified note scope", t => {
  const { png, call, inspect } = fixture(t);
  const [item] = inspect([png("scope", 2100, 16)], false);
  assert.equal(item.verifiedScope, "none");
  const ref = item.sha256;
  const crop = call("iris_crop", { ref, boxes: [{ x: 0, y: 0, w: 2100, h: 16 }] });
  assert.equal(crop.idMode, "request-v1");
  const tiles = crop.crops[0].packedRegions;
  assert.deepEqual(tiles.map(t => [t.slot, t.readId]), [["#1", "#1.1"], ["#2", "#1.2"]]);
  const append = ({ readId, region }) => call("iris_note", { ref, region, level: "verified-1:1", content: readId });
  assert.equal(append(tiles[0]).verifiedScope, "partial");
  const [partial] = inspect([ref]);
  assert.equal(partial.noteStatus, "verified-1:1");
  assert.equal(partial.verifiedScope, "partial");
  assert.equal(partial.overviewPath, undefined);
  for (const result of [append(tiles[1]), call("iris_note", { ref }), inspect([ref])[0]]) {
    assert.equal(result.verifiedScope, "full");
    assert.equal(result.verifiedScopeSource, "union");
    assert.equal(result.verifiedAreaRatio, 1);
  }
});

test("H3: escaped failures cannot crowd out later commit facts, false routing flags or the retry SHA", t => {
  const { vaultDir, call } = fixture(t);
  const huge = '\u0001\n"\\中文🙂'.repeat(600);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    sha256: i.toString(16).padStart(12, "0").padEnd(64, "a"), bytes: 123,
    blobPublished: true, archiveCommitted: true, noteCommitted: true, indexUpdated: false, deduplicated: false,
    code: "PENDING_RECOVERY", recoveryRequired: true,
    pendingRecovery: true, recovery: "rebuild-index", retryable: false, indexError: huge,
    noteStatus: "overview", fitsLosslessReadFile: false, pixelOpsSupported: false,
    pixelOpsReason: huge, tags: [huge], recommendation: huge,
  }));
  rows[0] = { error: huge, input: huge, code: "ENOENT" };
  rows[1] = { error: "\0".repeat(240), input: huge, code: "NOTE_COMMIT_FAILED",
    noteCommitted: false, blobPublished: true, pendingRecovery: true, retryable: false };
  const last = rows.at(-1);
  Object.assign(last, { code: "RENDER_FAILED", renderCompleted: false, overviewError: huge,
    retryBy: "sha256", retryAfterMs: 0, recoveryRequired: true, lockReleased: false,
    lockRecovery: "offline-lock-recovery", lockError: huge, pendingError: huge });
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const report = call("iris_inspect", { vaultDir, paths: Array(20).fill("x") });
  assert.deepEqual([report.truncated, report.partial, report.failed, report.overviewFailed], [true, true, 2, 1]);
  assert.equal(report.items.length, 20);
  for (const [i, item] of report.items.entries()) {
    assert.equal(item.i, i);
    assert.equal(item.ok, i > 1);
    if (!item.ok) assert.ok(item.error.trim());
    for (const key of ["code", "blobPublished", "archiveCommitted", "noteCommitted", "indexUpdated", "deduplicated",
      "pendingRecovery", "recovery", "retryable", "noteStatus", "fitsLosslessReadFile", "pixelOpsSupported",
      "renderCompleted", "retryBy", "retryAfterMs", "recoveryRequired", "lockReleased", "lockRecovery"]) {
      assert.equal(item[key], rows[i][key], key + " at " + i);
    }
  }
  assert.ok(report.items.slice(2, -1).some(item => !item.sha256), "must be too tight for all full digests");
  assert.ok(report.items.at(-1).overviewError.trim());
  assert.equal(report.items.at(-1).sha256, last.sha256);
});

test("inspect: recovery details outrank large tags and diagnostics in the final slot", t => {
  const { vaultDir } = fixture(t);
  const huge = "x".repeat(30000);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    sha256: i.toString(16).padStart(64, "0"), noteCommitted: true, archiveCommitted: true, indexUpdated: true,
    tags: [huge], deduplicated: false, noteStatus: "overview", verifiedScope: "none",
  }));
  Object.assign(rows.at(-1), {
    indexUpdated: false, recovery: "rebuild-index", retryable: false, pendingRecovery: true,
    lockReleased: false, lockRecovery: "offline-lock-recovery", lockError: huge,
  });
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const reply = executeTool("iris_inspect", { vaultDir, paths: Array(20).fill("x") });
  const result = boundedJson(reply.text);
  assert.equal(reply.isError, false);
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 20);
  assert.ok(result.items.every(item => item.verifiedScope === "none"));
  const last = result.items.at(-1);
  assert.equal(last.i, 19);
  assert.equal(last.indexUpdated, false);
  assert.equal(last.noteCommitted, true);
  assert.equal(last.pendingRecovery, true);
  assert.equal(last.lockReleased, false);
  assert.equal(last.lockRecovery, "offline-lock-recovery");
  assert.equal(last.recovery, "rebuild-index");
  assert.equal(last.retryable, false);
});

test("implicit note reads reject ambiguous source-only fields and empty tags before opening the vault", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("ambiguous", 12, 9);
  for (const extra of [{ model: "m" }, { client: "reader" }, { conversationId: "t" }, { tags: [] }]) {
    assert.throws(() => call("iris_note", { ref, ...extra }), InvalidParamsError);
    assert.throws(() => resolveNoteAction(extra), InvalidParamsError);
  }
  assert.equal(fs.existsSync(vaultDir), false);
  assert.equal(resolveNoteAction({ ref }), "read");
  assert.equal(resolveNoteAction({ ref, tags: ["tag"] }), "meta");
  assert.equal(resolveNoteAction({ ref, content: "note", level: "overview", model: "m" }), "append");
});

test("note read excludes write fields, prioritizes intact observations and marks only oversized text", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("note-read", 200, 100);
  for (const extra of [
    { content: "text" }, { aiTitle: "" }, { summary: "s" }, { project: "p" }, { tags: [] },
    { model: "m" }, { conversationId: "c" }, { client: "write" }, { full: false },
  ]) assert.throws(() => call("iris_note", { action: "read", ref, ...extra }), InvalidParamsError);
  assert.equal(fs.existsSync(vaultDir), false);
  const text = "正文🙂".repeat(280);
  const row = { level: "overview", content: text };
  const { sha256, notePath } = call("iris_note", { ref, observations: [row, row, row], tags: ["y".repeat(10000)] });
  const read = () => call("iris_note", { action: "read", ref: sha256 });
  const page = read();
  assert.equal(page.truncated, true);
  assert.equal(page.omittedObservations, 1);
  assert.deepEqual(page.note.observations.map(item => item.id), ["obs_2", "obs_3"]);
  assert.ok(page.note.observations.every(item => item.text === text && !item.textTruncated));
  const huge = '中"🙂\n'.repeat(3500).trim();
  const region = { x: 1, y: 2, w: 3, h: 4 };
  call("iris_note", { ref: sha256, level: "verified-1:1", content: huge, region });
  const shortened = read();
  assert.equal(shortened.notePath, notePath);
  assert.equal(shortened.omittedObservations, 3);
  const [obs] = shortened.note.observations;
  assert.equal(obs.id, "obs_4");
  assert.equal(obs.level, "verified-1:1");
  assert.deepEqual(obs.region, region);
  assert.equal(obs.originalTextBytes, Buffer.byteLength(huge));
  assert.equal(obs.textTruncated, true);
  assert.ok(obs.text.endsWith("...") && huge.startsWith(obs.text.slice(0, -3)));
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).observations.at(-1).text, huge);
});

test("JSON-RPC batch protects crop, pages and inspect across aliases beyond grace; refreshes per physical vault", t => {
  const { vaultDir, png, tmp } = fixture(t, 4);
  const alias = path.join(tmp, "alias");
  fs.mkdirSync(vaultDir);
  fs.symlinkSync(vaultDir, alias, process.platform === "win32" ? "junction" : "dir");
  const other = path.join(tmp, "other");
  const ref = png("short", 130, 90);
  const strip = png("pages", 14, 330);
  const { run, request, body } = session(vaultDir);
  const original = IrisVault.prototype.pruneCrops;
  t.mock.method(IrisVault.prototype, "pruneCrops", function (...args) {
    const old = new Date(Date.now() - 20000);
    for (const name of fs.readdirSync(this.cropsDir)) fs.utimesSync(path.join(this.cropsDir, name), old, old);
    return original.apply(this, args);
  });
  const refresh = t.mock.method(IrisVault.prototype, "refreshOutputs");
  const replies = run([
    request("iris_crop", { ref, boxes: [{ x: 0, y: 0, w: 6, h: 10 }] }),
    request("iris_overview", { vaultDir: alias, ref: strip, layout: "pages", maxSide: 256, overlap: 0 }),
    request("iris_inspect", { paths: [ref], overview: true }),
    request("iris_overview", { vaultDir: alias, ref: png("over", 99, 101), layout: "single" }),
    request("iris_overview", { vaultDir: other, ref, layout: "single" }),
  ]);
  const [crop, pages, inspect, refused, separate] = replies.map(body);
  assert.equal(refresh.mock.callCount(), 2);
  assert.equal(pages.count, 2);
  assert.equal(replies[3].result.isError, true);
  assert.equal(refused.code, "CACHE_BUSY");
  assert.equal(refused.archiveCommitted, true);
  assert.equal(refused.renderCompleted, false);
  assert.equal(refused.retryBy, "sha256");
  assert.equal(refused.retryAfterMs, undefined);
  const expected = [
    crop.crops[0].outputPath, ...pages.pages.map(p => path.join(pages.cropsDir, pages.filePrefix + p.suffix)),
    inspect.items[0].overviewPath, separate.outputPath,
  ];
  for (const file of expected) assert.ok(Date.now() - fs.statSync(file).mtimeMs < 5000);
  assert.ok(!JSON.stringify(replies).includes(".png.sha256"));
});

test("batch expiry preserves archive receipts and leaves other vaults and direct-blob output intact", t => {
  const { vaultDir, png, tmp } = fixture(t, 10);
  const ref = png("expire", 170, 100);
  const { run, request, body } = session(vaultDir);
  const refresh = IrisVault.prototype.refreshOutputs;
  const key = new IrisVault(vaultDir).physicalKey;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths) {
    if (this.physicalKey === key) for (const file of paths) fs.unlinkSync(file);
    return refresh.call(this, paths);
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_crop", { ref, grid: { cols: 2, rows: 1, overlap: 0 } }),
    request("iris_overview", { ref, layout: "pages" }),
    request("iris_inspect", { paths: [ref], overview: true }),
    request("iris_overview", { ref, vaultDir: path.join(tmp, "other") }),
    request("iris_overview", { ref, ruler: false, layout: "single" }),
  ]);
  const data = replies.map(body);
  for (const [i, failure] of data.slice(0, 3).entries()) {
    assert.equal(replies[i].result.isError, true);
    assert.equal(failure.code, "OUTPUT_EXPIRED");
    assert.equal(failure.archiveCommitted, true);
    assert.equal(failure.noteCommitted, true);
    assert.equal(failure.retryBy, "sha256");
    assert.equal(failure.renderCompleted, false);
    assert.ok(failure.sha256);
    assert.ok(!failure.outputPath && !failure.crops && !failure.pages);
  }
  const report = data[3];
  assert.equal(report.partial, true);
  assert.equal(report.overviewFailed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.items[0].code, "OUTPUT_EXPIRED");
  assert.equal(report.items[0].archiveCommitted, true);
  assert.equal(report.items[0].overviewPath, undefined);
  assert.ok(fs.existsSync(data[4].outputPath));
  assert.equal(data[5].strategy, "direct-blob");
  assert.ok(fs.existsSync(data[5].outputPath));
});

test("MCP crop contract: 60 always default, 120 suggested, grid expands each side", t => {
  const { png, call } = fixture(t);
  const schema = TOOLS.find(tool => tool.name === "iris_crop").inputSchema;
  assert.match(schema.properties.overlap.description, /defaults to 60.*consider 120.*2×overlap/);
  const ref = png("long-grid", 96, 2400);
  for (const [args, overlap] of [
    [{ grid: { cols: 1, rows: 2 } }, 2 * 60],
    [{ boxes: [{ x: 0, y: 0, w: 96, h: 2400 }] }, 60],
  ]) {
    const separate = call("iris_crop", { ref, ...args, pack: false });
    assert.equal(separate.crops.length, 2);
    const regions = separate.crops.map(item => item.region);
    const [first, second] = regions;
    assert.equal(first.y + first.h - second.y, overlap);
    const packed = call("iris_crop", { ref: separate.sha256, ...args });
    assert.equal(packed.crops.length, 1);
    assert.equal(packed.regionCount, 2);
    assert.deepEqual(packed.crops[0].packedRegions.map(item => item.region), regions);
  }
});

test("MCP late index + unlock failure preserves both recovery instructions and blocks replay in the same batch", t => {
  const { vaultDir, png, call } = fixture(t, 1);
  const { run, body, request } = session(vaultDir);
  const ref = png("commit", 123, 12);
  call("iris_overview", { ref: png("warm", 120, 12) });
  const save = t.mock.method(IrisVault.prototype, "saveIndex", () => { throw new Error("index failure"); });
  const remove = fs.rmdirSync;
  const locked = t.mock.method(fs, "rmdirSync", function (file, ...args) {
    if (String(file) === path.join(vaultDir, ".vault.lock")) throw new Error("lock removal failure");
    return remove.call(this, file, ...args);
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_note", { ref, level: "overview", content: "Do not append" }),
  ]);
  locked.mock.restore();
  save.mock.restore();
  assert.ok(replies.every(reply => reply.result.isError));
  const [failure, blocked] = replies.map(body);
  assert.equal(failure.code, "INDEX_RECOVERY_REQUIRED");
  assert.equal(failure.noteCommitted, true);
  assert.equal(failure.indexUpdated, false);
  assert.equal(failure.pendingRecovery, true);
  assert.equal(failure.recovery, "rebuild-index");
  assert.equal(failure.lockReleased, false);
  assert.equal(failure.lockRecovery, "offline-lock-recovery");
  assert.equal(failure.retryable, false);
  assert.equal(failure.retryBy, undefined);
  assert.equal(failure.retryAfterMs, undefined);
  assert.equal(blocked.code, "LOCK_RECOVERY_REQUIRED");
  const vault = new IrisVault(vaultDir);
  const note = vault.loadNoteDoc(failure.sha256);
  assert.equal(note.seenCount, 1);
  assert.equal(note.observations.length, 0);
  assert.ok(fs.existsSync(vault.lockPath));
});

test("an exception reviewing one RPC result cannot discard a same-vault output or a note receipt", t => {
  const { vaultDir, png } = fixture(t);
  const { run, body, request } = session(vaultDir);
  const ref = png("review", 128, 32);
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (...args) {
    const review = refresh.apply(this, args);
    const has = review.expired.has.bind(review.expired);
    review.expired.has = file => {
      if (file.includes("_ov_") && !fs.existsSync(this.lockPath)) throw new Error("injected final review error");
      return has(file);
    };
    return review;
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_crop", { ref, grid: { cols: 1, rows: 1 } }),
    request("iris_note", { ref, level: "overview", content: "confirmed" }),
  ]);
  const [expired, crop, receipt] = replies.map(body);
  assert.ok(replies[0].result.isError);
  assert.equal(expired.code, "OUTPUT_EXPIRED");
  assert.equal(expired.archiveCommitted, true);
  assert.equal(expired.outputPath, undefined);
  assert.ok(fs.existsSync(crop.crops[0].outputPath));
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.lastId, "obs_1");
});

for (const [tool, options, reason] of [
  ["iris_crop", { boxes: [{ x: 12, y: 0, w: 1, h: 1 }] }, /empty intersection/],
  ["iris_overview", { layout: "pages", maxSide: 256 }, /PAGE_LIMIT_EXCEEDED/],
]) {
  test(`F1-01: SHA ${tool} planning error preserves failed recovery unlock and blocks the next write`, t => {
    const { vaultDir, png } = fixture(t);
    const { run, request, body } = session(vaultDir);
    const vault = new IrisVault(vaultDir);
    const { sha256: ref } = vault.ingestFile(png("pending", 12, 4473));
    const fault = t.mock.method(vault, "saveIndex", () => { throw new Error("projection interrupted"); });
    const receipt = vault.appendNote(ref, { level: "overview", content: "recorded once" });
    fault.mock.restore();
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(vault.readIntent(vault.pendingFiles()[0]).kind, "reindex");
    const remove = fs.rmdirSync;
    const unlock = t.mock.method(fs, "rmdirSync", dir => {
      if (dir === vault.lockPath) throw new Error("recovery unlock failed");
      return remove(dir);
    });
    // Fail fast if the dispatcher reaches a second write instead of rejecting it before lock acquisition.
    const writes = t.mock.method(IrisVault.prototype, "appendNote", () => { throw new Error("unexpected write"); });
    const [invalid, next] = run([
      request(tool, { ref, ...options }),
      request("iris_note", { ref, level: "overview", content: "must not run" }),
    ]);
    unlock.mock.restore();
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(vault.loadIndexRaw().items[ref].noteStatus, "overview");
    assert.equal(vault.loadNoteDoc(ref).observations.length, 1);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.equal(invalid.error.code, -32602);
    assert.match(invalid.error.message, reason);
    const details = invalid.error.data;
    assert.equal(details?.lockReleased, false);
    assert.equal(details.lockRecovery, "offline-lock-recovery");
    assert.equal(details.retryable, false);
    if (tool === "iris_overview") {
      assert.equal(details.error, "PAGE_LIMIT_EXCEEDED");
      assert.equal(details.requiredPages, 33);
      assert.equal(details.limit, 32);
    }
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(next.result.isError, true);
    assert.equal(body(next).code, "LOCK_RECOVERY_REQUIRED");
  });
}

test("an invalid region plus failed release marks the vault offline before -32602 and expires unconfirmed outputs", t => {
  const { vaultDir, png, tmp } = fixture(t);
  const { run, body, request } = session(vaultDir);
  const vault = new IrisVault(vaultDir);
  const ref = png("bad-region", 12, 16);
  const remove = fs.rmdirSync;
  let releaseCount = 0;
  const fault = t.mock.method(fs, "rmdirSync", dir => {
    // Path overview ingests, preflights and publishes. The fourth lock is the invalid append.
    if (dir === vault.lockPath && ++releaseCount === 4) throw new Error("failed to unlock invalid append");
    remove(dir);
  });
  const attempts = t.mock.method(IrisVault.prototype, "appendNote");
  const row = { ref, level: "overview", content: "never replay" };
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_note", { ...row, region: { x: 12, y: 0, w: 5, h: 1 } }),
    request("iris_note", row),
    request("iris_note", { ...row, vaultDir: path.join(tmp, "other") }),
  ]);
  fault.mock.restore();
  assert.equal(releaseCount, 4);
  assert.equal(attempts.mock.callCount(), 2); // invalid append + unrelated vault, no lock attempt by the blocked request
  assert.equal(replies[1].error.code, -32602);
  assert.equal(replies[1].error.data.lockReleased, false);
  const blocked = body(replies[2]);
  assert.equal(blocked.code, "LOCK_RECOVERY_REQUIRED");
  assert.equal(blocked.lockRecovery, "offline-lock-recovery");
  assert.equal(blocked.retryable, false);
  const expired = body(replies[0]);
  assert.equal(expired.code, "OUTPUT_EXPIRED");
  assert.equal(expired.archiveCommitted, true);
  assert.equal(expired.noteCommitted, true);
  assert.equal(expired.lockReleased, false);
  assert.equal(expired.outputPath, undefined);
  assert.equal(vault.loadNoteDoc(expired.sha256).observations.length, 0);
  assert.equal(body(replies[3]).noteCommitted, true);
});

for (const phase of ["decode", "resolve path"]) {
  test(`P1-06: failed recovery unlock survives a second note's ${phase} error and blocks only that vault`, t => {
    const { tmp, vaultDir, png } = fixture(t);
    const { run, request, body } = session(vaultDir);
    const vault = new IrisVault(vaultDir);
    const a = vault.ingestFile(png("pending", 12, 14));
    const b = vault.ingestFile(png("unreadable", 13, 14));
    const interrupted = t.mock.method(vault, "saveIndex", () => { throw new Error("projection interrupted"); });
    const receipt = vault.appendNote(a.sha256, { level: "overview", content: "recover A once" });
    interrupted.mock.restore();
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(vault.readIntent(vault.pendingFiles()[0]).kind, "reindex");

    if (phase === "decode") {
      fs.writeFileSync(b.notePath, Buffer.from([0xff]));
    } else {
      const absPath = IrisVault.prototype.absPath;
      t.mock.method(IrisVault.prototype, "absPath", function (rel) {
        if (rel === vault.noteRelPath(b.sha256)) {
          throw Object.assign(new Error("note path unavailable"), { code: "EIO", details: { sha256: b.sha256 } });
        }
        return absPath.call(this, rel);
      });
    }
    const remove = fs.rmdirSync;
    const unlock = t.mock.method(fs, "rmdirSync", dir => {
      if (dir === vault.lockPath) throw new Error("recovery unlock failed");
      return remove(dir);
    });
    const loads = t.mock.method(IrisVault.prototype, "loadIndex");
    const reads = t.mock.method(IrisVault.prototype, "loadIndexReadOnly");
    const [failed, blocked, other] = run([
      request("iris_note", { action: "read", ref: b.sha256 }),
      request("iris_index", { fields: [] }),
      request("iris_index", { fields: [], vaultDir: path.join(tmp, "other") }),
    ]);
    unlock.mock.restore();
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(vault.loadIndexRaw().items[a.sha256].noteStatus, "overview");
    assert.ok(fs.existsSync(vault.lockPath));
    assert.equal(failed.result.isError, true);
    const error = body(failed);
    assert.equal(error.code, phase === "decode" ? "ERR_ENCODING_INVALID_ENCODED_DATA" : "EIO");
    if (phase !== "decode") assert.equal(error.sha256, b.sha256);
    assert.equal(error.lockReleased, false);
    assert.equal(error.lockRecovery, "offline-lock-recovery");
    assert.equal(error.retryable, false);
    assert.equal(error.lockError, "recovery unlock failed");
    assert.equal(blocked.result.isError, true);
    assert.equal(body(blocked).code, "LOCK_RECOVERY_REQUIRED");
    assert.equal(other.result.isError, false);
    assert.equal(body(other).matched, 0);
    assert.equal(loads.mock.callCount(), 1); // only iris_note may recover
    assert.equal(reads.mock.callCount(), 1); // only the unrelated vault
    assert.equal(reads.mock.calls[0].this.root, path.join(tmp, "other"));
  });
}

test("H6: iris_index stats rejects real pending recovery without locking, mutating or logging", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const { sha256 } = vault.ingestFile(png("index", 12, 17));
  const pending = path.join(vault.pendingDir, sha256 + ".json");
  const intent = JSON.stringify({ schemaVersion: 1, kind: "reindex", operationId: "recovery", sha256 });
  fs.writeFileSync(pending, intent);
  const before = fs.readFileSync(vault.indexPath);
  const locks = t.mock.method(IrisVault.prototype, "withLock");
  const { run, request, body } = session(vaultDir);
  const response = run(request("iris_index", { stats: true }));
  assert.equal(response.result.isError, true);
  const { error, ...status } = body(response);
  assert.ok(error);
  assert.deepEqual(status, { code: "PENDING_RECOVERY", pendingRecovery: true, recovery: "rebuild-index", retryable: false });
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(fs.readFileSync(pending, "utf8"), intent);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.equal(fs.existsSync(vault.logsDir), false);
});

test("H6: iris_index stats packs oversized byClient separately from pending recovery", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const { bytes } = vault.ingestFile(png("index", 12, 17), { client: "😃".repeat(3000) });
  const read = t.mock.fn(options => vault.loadIndexRaw(options));
  t.mock.method(IrisVault, "forRequest", () => ({
    root: vault.root, assertIndexReadable() {}, loadIndexReadOnly: read, indexStats: vault.indexStats.bind(vault),
  }));
  const result = boundedJson(executeTool("iris_index", { vaultDir, stats: true }).text);
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [[{ forQuery: true }]]);
  assert.equal(result.truncated, true);
  assert.equal(result.omittedClients, 1);
  assert.equal(result.totalItems, 1);
  assert.equal(result.totalBlobBytes, bytes);
  assert.deepEqual(result.byClient, {});
  assert.equal(result.items, undefined);
  assert.equal(result.lockReleased, undefined);
});

test("single-vault refresh takes one timestamp only after every slow digest check", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const paths = new Set(cropRef(vault, png("late", 256, 32), {
    grid: { cols: 2, rows: 1, overlap: 0 }, pack: false,
  }).crops.map(crop => crop.outputPath));
  assert.equal(paths.size, 2);
  const delay = delayedClock(t);
  const read = fs.readFileSync;
  let checks = 0, completed;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const result = read(file, ...args);
    if (String(file).endsWith(".sha256")) {
      checks++;
      delay();
      completed = Date.now();
    }
    return result;
  });
  assert.equal(vault.refreshOutputs(paths).expired.size, 0);
  assert.equal(checks, 2);
  const times = [...paths].map(file => Math.round(fs.statSync(file).mtimeMs));
  assert.equal(times[0], times[1]);
  assert.ok(times[0] >= completed);
});
