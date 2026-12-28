import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { PNG } from "pngjs";
import { createCaller } from "../app/bridge.mjs";
import { ALIASES_FILE, getAlias, readAliases } from "../src/conversation-aliases.mjs";
import { HISTORY_FILE, getHistoryConversation, readConversationHistory } from "../src/conversation-history.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { body, ready } from "./fixtures/crop-evidence-fixtures.mjs";

const conversationId = "same-id";
const root = { view: "folders", scope: "all" };
const region = { x: 2, y: 1, w: 100, h: 6 };
const read = file => JSON.parse(fs.readFileSync(file));
const rpc = (method, id, params) => ({ jsonrpc: "2.0", method, id, params });

// The same requests exercise separate in-process sessions and real stdio processes.
async function connect(client, send) {
  const agy = client === "agy";
  const protocolVersion = agy ? "2025-11-25" : "2026-07-28";
  const extensions = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    [agy ? "com.google.antigravity/ui" : "openai/ui"]: {} };
  let id = 0;
  const init = await send(rpc("initialize", ++id, {
    protocolVersion, clientInfo: { name: client, version: "1" }, capabilities: { extensions },
  }));
  assert.equal(init.result.protocolVersion, protocolVersion);
  await send(ready);
  const meta = agy ? { "antigravity.google/conversation_id": conversationId, "antigravity.google/surface": "global" }
    : { "codex/thread_id": conversationId, "openai/surface": "thread", "antigravity.google/conversation_id": "foreign" };
  const call = (name, args, extra, defer) => send(rpc("tools/call", ++id, {
    name: "iris_" + name, arguments: args, _meta: { ...meta, ...extra },
  }), defer);
  const app = async (name, args = {}, error, extra) => {
    const frame = await call("app_" + name, args, extra);
    assert.equal(frame.error, undefined);
    const reply = frame.result.structuredContent;
    assert.equal(reply.error?.code, error, JSON.stringify(reply.error));
    return reply.data;
  };
  const model = async (name, args, extra) => body(await call(name, args, extra));
  const manage = (action, args, error) => app("manage", { vaultEpoch: 1, action, ...args }, error);
  const folder = async () => {
    const host = (await app("list", root)).items.find(row => row.client === client);
    assert.equal(host.current, true);
    const page = await app("list", { ...root, nodeId: host.nodeId });
    return page.items.find(row => row.conversationId === conversationId);
  };
  const history = async (items = []) => app("consumption", { items, includeHistory: true });
  return { call, app, model, manage, folder, history };
}

async function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-hosts-")));
  const a = path.join(home, "A"), b = path.join(home, "B"), file = path.join(home, "prefs", "config.json");
  const configOptions = { home, env: { IRIS_CONFIG: file } };
  const handlers = [];
  t.after(() => {
    for (const handler of handlers) handler.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.mkdirSync(a);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision: 1, locale: "auto", hoverDwellMs: 400, vaultDir: a }));
  const source = path.join(home, "large.png");
  const bytes = PNG.sync.write(new PNG({ width: 2100, height: 10 }));
  fs.writeFileSync(source, bytes);
  const sha256 = sha256Buffer(bytes);
  const session = client => {
    const handler = createMcpHandler({ configOptions });
    handlers.push(handler);
    return connect(client, (msg, deferBatch = false) => handler.handlePayload(msg, { deferBatch }));
  };
  const agy = await session("agy"), codex = await session("codex");
  const inspect = peer => peer.model("inspect", { paths: [source], overview: false, conversationId });
  return { home, file, a, b, agy, codex, vault: new IrisVault(a), sha256, source, bytes, inspect };
}

async function confirm(batch) {
  body(batch.finish());
  await batch.confirmDelivery();
  batch.log();
}

test("one physical image, two hosts: equal conversation IDs retain separate aliases, history, credits and proof", async t => {
  const { agy, codex, inspect, sha256, vault } = await fixture(t);
  for (const [client, peer] of [["agy", agy], ["codex", codex]]) {
    const open = await peer.app("open");
    assert.equal(open.hostClient, client);
    assert.equal(open.conversationId, conversationId);
    assert.equal(open.surface, client === "agy" ? "global" : "aux_pane");
    assert.equal(open.capabilities.fileView, client === "agy");
    assert.ok(!("hostLabel" in open));
    await inspect(peer);
  }
  const hosts = await agy.app("list", root);
  assert.deepEqual(hosts.items.map(row => row.name).sort(), ["Antigravity", "Codex"]);
  assert.deepEqual(hosts.groupCounts, { custom: 0, clients: 2, conversations: 0, unlinked: 0 });
  assert.equal((await codex.app("list", { scope: "all" })).total, 1);
  const first = await agy.folder(), second = await codex.folder();
  assert.notEqual(first.nodeId, second.nodeId);
  assert.ok(first.current && second.current);
  await agy.manage("setAlias", { nodeId: first.nodeId, label: "Alpha", expectedAliasRevision: 0 });
  await codex.manage("setAlias", { nodeId: second.nodeId, label: "Beta", expectedAliasRevision: 1 });
  assert.equal((await agy.folder()).alias, "Alpha");
  assert.equal((await codex.folder()).alias, "Beta");
  const crop = { ref: sha256, boxes: [region], conversationId };
  const note = { ref: sha256, action: "append", level: "verified-1:1", region, content: "seen", conversationId };
  const items = [{ sha256, region }];
  await confirm(await agy.call("crop", crop, {}, true));
  assert.ok((await agy.history(items)).consumed[0] > 0);
  assert.deepEqual((await codex.history(items)).consumed, [null]);
  assert.deepEqual((await codex.history()).history, []);
  assert.equal((await agy.model("note", note)).cropEvidence, "covered");
  assert.equal((await codex.model("note", note)).cropEvidence, "unverified");
  await confirm(await codex.call("crop", crop, {}, true));
  assert.equal((await codex.model("note", note)).cropEvidence, "covered");
  const detail = await codex.app("detail", { sha256 });
  assert.deepEqual(detail.verificationConversationIds, [conversationId, conversationId]);
  assert.deepEqual(detail.verificationAliases, ["Alpha", "Beta"]);
  for (const row of [...detail.sources, ...detail.observations]) {
    assert.equal(row.alias, row.client === "agy" ? "Alpha" : "Beta");
    assert.equal(row.nodeId, row.client === "agy" ? first.nodeId : second.nodeId);
  }
  const preview = await agy.manage("previewDelete", { paneId: randomUUID(), sha256 });
  assert.deepEqual(preview.conversationAliases, ["Alpha", "Beta"]);
  const delayed = await codex.call("crop", crop, {}, true);
  await codex.manage("clearHistory", { scope: "current" });
  await confirm(delayed);
  assert.deepEqual((await codex.history()).history, []);
  assert.ok((await codex.history(items)).consumed[0] > 0);
  assert.equal((await agy.history()).history.length, 1);
  assert.equal(getHistoryConversation(readConversationHistory(vault.root), conversationId, "codex"), undefined);
  const bridge = createCaller({ callServerTool: async ({ name, arguments: args }) =>
    (await codex.call(name.slice(5), args)).result });
  assert.equal((await bridge("consumption", { items })).conversationId, conversationId);
  assert.equal(vault.verify().ok, true);
});

test("provenance never selects the acting client and conflicting host fields cannot attest pixels", async t => {
  const { agy, codex, inspect, sha256, vault, source, home } = await fixture(t);
  await inspect(codex);
  const ref = sha256, crop = { ref, boxes: [region], conversationId };
  const note = { ref, content: "only here", level: "verified-1:1", conversationId, region };
  await confirm(await codex.call("crop", { ...crop, client: "agy" }, {}, true));
  assert.equal((await codex.model("note", note)).cropEvidence, "unverified");
  assert.equal((await codex.history()).history.length, 1);
  assert.equal((await agy.history()).history.length, 0);
  await confirm(await codex.call("crop", crop, {}, true));
  for (const meta of [{ "openai/conversation_id": "other" }, { "iris/conversation_id": " " }]) {
    assert.equal((await codex.app("open", {}, undefined, meta)).conversationId, null);
    assert.equal((await codex.model("note", note, meta)).cropEvidence, "unverified");
  }
  assert.equal((await codex.model("note", { ...note, client: "agy" })).cropEvidence, "unverified");
  assert.equal((await codex.model("note", note)).cropEvidence, "covered");
  await codex.model("overview", { ref: source, conversationId: "overview-id" });
  await codex.model("note", { action: "meta", ref: source, summary: "summary", client: "   ", conversationId: "meta-id" });
  const doc = vault.loadNoteDoc(sha256);
  assert.equal(doc.sources[0].client, "codex");
  for (const id of ["overview-id", "meta-id"]) assert.equal(doc.sources.find(r => r.conversationId === id).client, "codex");
  assert.equal(doc.observations.at(-1).client, "codex");
  const smallA = path.join(home, "small-a.png"), smallB = path.join(home, "small-b.png");
  const bytesA = PNG.sync.write(new PNG({ width: 120, height: 80 }));
  const bytesB = PNG.sync.write(new PNG({ width: 140, height: 80 }));
  fs.writeFileSync(smallA, bytesA);
  fs.writeFileSync(smallB, bytesB);
  await agy.model("inspect", { paths: [smallA, smallB], overview: false });
  const recorded = [];
  const baseTracker = new CropEvidenceTracker();
  const spyTracker = {
    start: () => baseTracker.start(),
    clearSession: k => baseTracker.clearSession(k),
    invalidateForSha: (v, s) => baseTracker.invalidateForSha(v, s),
    coverage: (b, r) => baseTracker.coverage(b, r),
    record(binding, regions, seq) {
      recorded.push({ client: binding.client, conversationId: binding.conversationId, sha256: binding.sha256, regions });
      return baseTracker.record(binding, regions, seq);
    },
  };
  const trackedHandler = createMcpHandler({ configOptions: { home, env: { IRIS_CONFIG: path.join(home, "prefs", "config.json") } }, evidenceTracker: spyTracker });
  t.after(() => trackedHandler.close());
  const trackedCodex = await connect("codex", (msg, deferBatch = false) => trackedHandler.handlePayload(msg, { deferBatch }));
  await confirm(await trackedCodex.call("sheet", { grid: "pack", client: "agy" }, {}, true));
  assert.deepEqual(
    recorded.map(r => [r.client, r.conversationId, r.sha256]).sort(),
    [["codex", conversationId, sha256Buffer(bytesA)], ["codex", conversationId, sha256Buffer(bytesB)]].sort(),
  );
});

test("v1 companion writes retain the strict default row shape and reject duplicate canonical sessions", async t => {
  const { a, agy, codex, sha256, inspect } = await fixture(t);
  await inspect(agy);
  await inspect(codex);
  const aliases = path.join(a, ALIASES_FILE), history = path.join(a, HISTORY_FILE);
  const row = { conversationId, label: "legacy" };
  const pointer = { sha256, region: null, consumedAt: 1 };
  const sent = { conversationId, updatedAt: 1, entries: [pointer] }, cleared = { conversationId, clearEpoch: 1 };
  const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
  const labels = { schemaVersion: 1, revision: 1, entries: [row] };
  const log = { schemaVersion: 1, revision: 1, clearAllEpoch: 0, conversations: [sent], clearedConversations: [cleared] };
  save(aliases, labels);
  save(history, log);
  assert.equal((await agy.folder()).alias, "legacy");
  assert.equal((await agy.history()).history.length, 1);
  for (const [peer, label, expectedAliasRevision] of [[agy, "updated", 1], [codex, "peer", 2]]) {
    await peer.manage("setAlias", { nodeId: (await peer.folder()).nodeId, label, expectedAliasRevision });
    await peer.manage("clearHistory", { scope: "current" });
    await confirm(await peer.call("crop", { ref: sha256, boxes: [region] }, {}, true));
    for (const rows of [read(aliases).entries, read(history).conversations, read(history).clearedConversations]) {
      assert.equal(rows.length, expectedAliasRevision);
      assert.equal(rows.filter(r => !Object.hasOwn(r, "client")).length, 1);
      assert.equal(rows.filter(r => r.client === "codex").length, expectedAliasRevision - 1);
    }
  }
  for (const client of ["agy", " AGY", "", null, "a".repeat(65)]) {
    save(aliases, { ...labels, entries: [row, { ...row, client }] });
    assert.equal(readAliases(a).code, "ALIASES_INVALID");
    for (const key of ["conversations", "clearedConversations"]) {
      save(history, { ...log, [key]: [...log[key], { ...log[key][0], client }] });
      assert.equal(readConversationHistory(a).code, "HISTORY_INVALID");
    }
  }
});

test("shared config switches fence admitted uploads and old readers even after A to B to A", async t => {
  const { a, b, agy, codex, bytes, sha256, vault } = await fixture(t);
  const change = (vaultDir, expectedRevision) => ({ action: "update", expectedRevision, vaultDir, createIfMissing: true });
  const { uploadId } = await codex.app("ingest_begin", { via: "app-picker", originalName: "capture.png", bytes: bytes.length });
  const session = read(path.join(a, ".uploads", uploadId, "session.json"));
  assert.equal(session.beginClient, "codex");
  assert.equal(session.vaultEpoch, 1);
  await agy.app("settings", change(b, 1), "VAULT_BUSY");
  await codex.app("ingest_chunk", { uploadId, offset: 0, chunkSha256: sha256, base64: bytes.toString("base64") });
  assert.equal((await agy.app("ingest_commit", { uploadId })).attachAllowed, false);
  assert.equal((await codex.app("ingest_commit", { uploadId })).attachAllowed, true);
  assert.equal(vault.loadNoteDoc(sha256).sources[0].client, "codex");
  assert.equal((await agy.app("settings", change(b, 1))).vaultEpoch, 2);
  await codex.app("ingest_commit", { uploadId, vaultEpoch: 1 }, "VAULT_CHANGED");
  await codex.app("list", { ...root, vaultEpoch: 1 }, "VAULT_CHANGED");
  assert.equal((await agy.app("settings", change(a, 2))).vaultEpoch, 3);
  await codex.app("detail", { sha256, vaultEpoch: 1 }, "VAULT_CHANGED");
  await codex.app("ingest_commit", { uploadId }, "VAULT_CHANGED");
  assert.equal((await codex.app("open")).vaultEpoch, 3);
  assert.deepEqual(fs.readdirSync(b), []);
});

async function processHost(client, { home, file }) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, IRIS_CONFIG: file };
  for (const key of Object.keys(env)) if (/^iris_vault$/i.test(key)) delete env[key];
  const child = spawn(process.execPath, ["src/mcp-entry.mjs"], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"], timeout: 30000,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = once(child, "close");
  // One outstanding request per process; the two processes run concurrently.
  const session = await connect(client, async msg => {
    child.stdin.write(JSON.stringify(msg) + "\n");
    if (!Object.hasOwn(msg, "id")) return;
    const line = await lines.next();
    assert.equal(line.done, false);
    const frame = JSON.parse(line.value);
    assert.equal(frame.id, msg.id);
    return frame;
  });
  return { ...session, async close() {
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  } };
}

test("independent stdio writers serialize aliases, folders and notes, invalidate peer snapshots and reject stale deletes", async t => {
  const state = await fixture(t);
  const { inspect, source, sha256, vault, a, b, codex: observer } = state;
  const [agy, codex] = await Promise.all(["agy", "codex"].map(id => processHost(id, state)));
  try {
    await Promise.all([inspect(agy), inspect(codex)]);
    const ref = sha256;
    await Promise.all([agy, codex].map((peer, i) =>
      peer.model("note", { ref, level: "overview", content: "peer " + i, conversationId })));
    const before = await observer.app("list", root);
    const nodes = await Promise.all([agy.folder(), codex.folder()]);
    const rename = (i, expectedAliasRevision) => [agy, codex][i].call("app_manage", {
      action: "setAlias", nodeId: nodes[i].nodeId, label: "Host " + i, expectedAliasRevision, vaultEpoch: 1,
    }).then(frame => frame.result.structuredContent);
    const writes = await Promise.all([rename(0, 0), rename(1, 0)]);
    const loser = writes.findIndex(w => w.error?.code === "ALIAS_CONFLICT");
    assert.equal(writes.filter(w => w.ok).length, 1);
    assert.notEqual(loser, -1);
    assert.equal((await rename(loser, 1)).ok, true);
    const aliases = readAliases(a);
    assert.equal(getAlias(aliases, conversationId), "Host 0");
    assert.equal(getAlias(aliases, conversationId, "codex"), "Host 1");
    await observer.app("list", { ...root, snapshotId: before.snapshotId }, "SNAPSHOT_EXPIRED");
    assert.equal((await observer.folder()).alias, "Host 1");

    // Each process must use its own token, even for the very same destination.
    const created = await agy.manage("createFolder", { parentNodeId: "root", name: "Shared", expectedFolderRevision: 0 });
    const { folders: [other] } = await codex.manage("listFolders");
    assert.notEqual(created.nodeId, other.nodeId);
    const current = await observer.app("list");
    const move = (i, expectedFolderRevision) => [agy, codex][i].call("app_manage", {
      action: "moveConversations", nodeIds: [nodes[i].nodeId], targetNodeId: [created, other][i].nodeId,
      expectedFolderRevision, vaultEpoch: 1,
    }).then(frame => frame.result.structuredContent);
    const moves = await Promise.all([move(0, 1), move(1, 1)]);
    const conflict = moves.findIndex(w => w.error?.code === "FOLDER_CONFLICT");
    assert.equal(moves.filter(w => w.ok).length, 1);
    assert.notEqual(conflict, -1);
    assert.equal(moves[conflict].error.folderRevision, 2);
    assert.equal((await move(conflict, 2)).data.movedConversations, 1);
    await observer.app("list", { snapshotId: current.snapshotId }, "SNAPSHOT_EXPIRED");
    const filed = await observer.app("list", root);
    assert.deepEqual(filed.groupCounts, { custom: 1, clients: 2, conversations: 0, unlinked: 0 });
    assert.deepEqual(filed.items.map(row => row.count), [1, 0, 0]);
    assert.equal(filed.items[0].conversationCount, 2);
    const inside = await observer.app("list", { ...root, nodeId: filed.items[0].nodeId });
    assert.deepEqual(inside.items.map(row => [row.client, row.alias]).sort(), [["agy", "Host 0"], ["codex", "Host 1"]]);
    assert.equal((await codex.manage("deleteFolder", { nodeId: other.nodeId, expectedFolderRevision: 3 })).releasedConversations, 2);
    assert.equal((await agy.folder()).nodeId, nodes[0].nodeId);
    assert.equal((await codex.folder()).nodeId, nodes[1].nodeId);
    assert.equal(vault.loadNoteDoc(ref).observations.length, 2);
    assert.equal(vault.verify().ok, true);
    const base = { paneId: randomUUID(), sha256 };
    const erase = (preview, error) => agy.manage("confirmDelete", { ...base, confirmToken: preview.confirmToken,
      expectedRev: preview.noteRev, forceProtectedCrops: true }, error);
    const stale = await agy.manage("previewDelete", base);
    await codex.model("inspect", { paths: [source], conversationId: "new", overview: false });
    // A later reply on the same stdout drains inspect delivery and its history lock.
    await codex.app("open");
    await erase(stale, "DELETE_CONFLICT");
    const { snapshotId } = await codex.app("list", root);
    assert.equal((await erase(await agy.manage("previewDelete", base))).deleteCommitted, true);
    await codex.app("list", { ...root, snapshotId }, "SNAPSHOT_EXPIRED");
    await codex.app("detail", { sha256 }, "IMAGE_NOT_FOUND");
    await codex.app("image", { sha256, tier: "original" }, "IMAGE_NOT_FOUND");
    for (const [expectedRevision, vaultDir] of [[1, b], [2, a]]) {
      await agy.app("settings", { action: "update", expectedRevision, vaultDir, createIfMissing: true });
    }
    await codex.app("list", { ...root, vaultEpoch: 1 }, "VAULT_CHANGED");
    assert.equal(vault.verify().ok, true);
  } finally {
    await Promise.all([agy.close(), codex.close()]);
  }
});
