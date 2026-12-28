import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tryThumbLock } from "../src/cache-maintenance.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { getHistoryConversation, historySessionKey, MAX_HISTORY_BYTES, effectiveClearEpoch, historyIdentity } from "../src/conversation-history.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { sha, roi, item, batch, doc, empty, io, fixture } from "./fixtures/conversation-history-fixtures.mjs";

// Keep a reviewed model reply in this process while a real independent
// stdio server reads or clears the same vault (no shared tracker or fence).
function session(t) {
  const store = fixture(t);
  const { home, root, vault } = store;
  const sha256 = store.ingest();
  const configPath = path.join(home, "configuration", "config.json");
  const server = createMcpHandler({ configOptions: { configPath, vaultDir: root } });
  t.after(() => server.close());
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "history", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const run = server.handlePayload;
  run(init);
  run(ready);
  let id = 1;
  const request = (name, args, conversationId) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call",
    params: { name, arguments: args, _meta: { [conversationField]: conversationId } } });
  const poll = conversationId => request("iris_app_consumption", {
    items: [null, roi].map(region => ({ sha256, region })), includeHistory: true,
  }, conversationId);
  const clear = (scope, conversationId) => request("iris_app_manage", { action: "clearHistory", vaultEpoch: 1, scope }, conversationId);
  const local = conversationId => consumption.history(vault.physicalKey, conversationId);
  const staged = async (conversationId, name = "iris_inspect", args = { paths: [sha256], overview: false }) => {
    const pending = await run(request(name, args, conversationId), { deferBatch: true });
    assert.equal(pending.finish().result.isError, false);
    return pending;
  };
  const content = response => {
    assert.equal(response.error, undefined);
    return response.result.structuredContent;
  };
  const app = async message => content(await run(message));
  const peer = async message => {
    const input = [init, ready, message].map(row => JSON.stringify(row)).join("\n") + "\n";
    const entry = fileURLToPath(new URL("../src/mcp-entry.mjs", import.meta.url));
    const output = await runNode(home, [entry], input, { ...process.env, IRIS_VAULT: root, IRIS_CONFIG: configPath });
    const result = content(JSON.parse(output.trim().split("\n").at(-1)));
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  };
  return { ...store, sha256, poll, clear, staged, app, peer, local };
}

test("only confirmed pointers survive a stdio restart; epoch and pending queue credits remain process-local", async t => {
  const { staged, sha256, read, poll, app, peer, local, file } = session(t);
  const pending = await staged("A");
  assert.equal(read().exists, false);
  await pending.confirmDelivery();
  await pending.confirmDelivery();
  assert.equal(read().revision, 1);
  await (await staged("A", "iris_overview", { ref: sha256 })).confirmDelivery();
  await (await staged("A", "iris_crop", { ref: sha256, boxes: [{ ...roi, label: "private" }] })).confirmDelivery();
  const disk = read();
  assert.equal(disk.revision, 3);
  assert.equal(getHistoryConversation(disk, "A").entries.length, 2);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private|\.png|blobPath|label|startedSeq|persisted/);
  assert.ok(local("A").every(entry => entry.persisted));
  const here = (await app(poll("A"))).data;
  assert.ok(here.consumed.every(n => n > 0));
  const fresh = await peer(poll("A"));
  assert.notEqual(fresh.epoch, here.epoch);
  assert.deepEqual(fresh.consumed, [null, null]);
  assert.deepEqual(fresh.history, here.history);
  assert.deepEqual(fresh.history.map(({ sha256, region, consumedAt }) => ({ sha256, region, consumedAt })),
    getHistoryConversation(disk, "A").entries);
});

test("peer clears fence in-flight confirms, including empty history, but never cancel pending queue credits", async t => {
  const { staged, poll, clear, app, peer, local, read } = session(t);
  const lateA = await staged("A"), untouchedB = await staged("B");
  assert.deepEqual(await peer(clear("current", " A ")), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  await lateA.confirmDelivery();
  assert.equal(read().revision, 1);
  assert.equal(local("A")[0].persisted, false);
  const credit = (await app(poll("A"))).data;
  assert.ok(credit.consumed[0] > 0);
  assert.deepEqual(credit.history, []);
  await untouchedB.confirmDelivery();
  await (await staged("A")).confirmDelivery();
  assert.equal(local("A")[0].clearEpoch, 1);
  assert.equal((await app(poll("A"))).data.history.length, 1);
  assert.equal(read().conversations.size, 2);
  const lateB = await staged("B");
  const cleared = await peer(clear("all"));
  assert.equal(cleared.clearedConversations, 2);
  assert.equal(cleared.clearedEntries, 2);
  await lateB.confirmDelivery();
  assert.equal(read().revision, cleared.revision);
  assert.equal(read().conversations.size, 0);
  assert.equal(local("A")[0].persisted, true); // Never merge a peer-cleared persisted pointer.
  for (const id of ["A", "B"]) {
    const data = (await app(poll(id))).data;
    assert.deepEqual(data.history, []);
    assert.ok(data.consumed[0] > 0);
  }
});

test("current clear hides only its host; corrupt storage falls back locally and requires explicit clear-all", async t => {
  const { staged, poll, clear, app, local, file, read } = session(t);
  for (const id of ["A", "B"]) await (await staged(id)).confirmDelivery();
  const before = (await app(poll("A"))).data;
  assert.equal((await app(clear("current"))).error.code, "CONVERSATION_REQUIRED");
  assert.deepEqual((await app(clear("current", "A"))).data, {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 1, clearedConversations: 1, revision: 3,
  });
  assert.deepEqual((await app(poll("A"))).data, { ...before, history: [] });
  assert.deepEqual(local("A"), []);
  assert.deepEqual([...read().conversations.values()].map(row => row.conversationId), ["B"]);
  fs.writeFileSync(file, "{");
  assert.equal((await app(poll("B"))).data.history.length, 1);
  assert.deepEqual((await app(poll("A"))).data.history, []);
  assert.equal((await app(clear("current", "B"))).error.code, "HISTORY_INVALID");
  await (await staged("B")).confirmDelivery();
  const fallback = (await app(poll("B"))).data;
  assert.equal(fallback.history.length, 1);
  assert.equal(local("B")[0].persisted, false);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  assert.equal((await app(clear("all"))).data.revision, 1);
  assert.deepEqual(local("B"), []);
  assert.deepEqual((await app(poll("B"))).data, { ...fallback, history: [] });
});

test("only a committed history write failure hides local history, even when the directory sync fails", async t => {
  const { staged, poll, clear, app, local, file } = session(t);
  await (await staged("A")).confirmDelivery();
  const before = (await app(poll("A"))).data;
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== file) return rename(from, to);
    if (committed) rename(from, to);
    throw Object.assign(io(), { directorySyncFailed: committed });
  });
  assert.deepEqual((await app(clear("all"))).error, { code: "HISTORY_WRITE_FAILED" });
  assert.equal(local("A").length, 1);
  committed = true;
  assert.deepEqual((await app(clear("all"))).error, {
    code: "HISTORY_WRITE_FAILED", committed: true, retryable: false, dirSyncFailed: true,
  });
  assert.deepEqual(local("A"), []);
  assert.deepEqual((await app(poll("A"))).data, { ...before, history: [] });
});

test("in-flight delivery started before corrupt-file reset cannot bypass the in-process clear fence", async t => {
  const { staged, poll, clear, app, read, file } = session(t);
  await app(clear("all"));
  await app(clear("all"));
  assert.equal(read().clearAllEpoch, 2);
  const pending = await staged("A");
  fs.writeFileSync(file, "{");
  assert.equal((await app(clear("all"))).data.ok, true);
  assert.equal(read().clearAllEpoch, 1);
  await pending.confirmDelivery();
  assert.equal(read().conversations.size, 0);
  assert.deepEqual((await app(poll("A"))).data.history, []);
});

test("a delivery rechecks the delete fence and pinned source inside the history lock, and only marks a clean unlock", async t => {
  const { staged, local, vault, read, home, sha256 } = session(t);
  const blob = vault.absPath(vault.loadIndexRaw().items[sha256].blobRelPath);
  const original = IrisVault.prototype.withLock;
  let step;
  t.mock.method(IrisVault.prototype, "withLock", function (fn, options) {
    if (options?.lockTimeoutMs !== 50) return original.call(this, fn, options);
    const written = original.call(this, () => { step(); return fn(); }, options);
    if (written) written.lockReleased = false;
    return written;
  });
  step = () => consumption.invalidateForSha(vault.physicalKey, sha256);
  await (await staged("A")).confirmDelivery();
  assert.equal(read().exists, false);
  step = () => {
    const replacement = path.join(home, "replacement.png");
    fs.copyFileSync(blob, replacement);
    fs.renameSync(replacement, blob);
  };
  await (await staged("A")).confirmDelivery();
  assert.equal(read().exists, false);
  step = () => {};
  await (await staged("A")).confirmDelivery();
  assert.equal(read().revision, 1);
  assert.equal(local("A")[0].persisted, false);
});

test("App history merges only fresh unpersisted reads and never treats linked or unreadable storage as empty", async t => {
  const { staged, vault, file, home, app, poll, clear, sha256, append } = session(t);
  await (await staged("A")).confirmDelivery();
  const newer = Number.MAX_SAFE_INTEGER;
  append([batch("A", [{ sha256, consumedAt: newer }])]);
  consumption.record(vault.physicalKey, "A", consumption.start(), [{ sha256 }, { sha256, region: roi }]);
  const visible = (await app(poll("A"))).data;
  assert.deepEqual(visible.history.map(row => row.region), [null, roi]);
  assert.equal(visible.history[0].consumedAt, newer);
  const open = fs.openSync;
  const failure = t.mock.method(fs, "openSync", (p, ...args) => {
    if (p === file) throw io();
    return open(p, ...args);
  });
  assert.equal((await app(poll("A"))).error.code, "HISTORY_UNREADABLE");
  assert.equal((await app(clear("all"))).error.code, "HISTORY_UNREADABLE");
  failure.mock.restore();
  fs.linkSync(file, path.join(home, "linked.json"));
  assert.equal((await app(poll("A"))).error.code, "UNSAFE_VAULT_ENTRY");
  assert.equal((await app(clear("all"))).error.code, "UNSAFE_VAULT_ENTRY");
  const basic = poll("A");
  delete basic.params.arguments.includeHistory;
  assert.deepEqual((await app(basic)).data.consumed, visible.consumed);
});

test("closed schema rejects duplicate fields at every level, bad keys, non-integers, invalid UTF-8 and oversize maps", t => {
  const { root, file, read } = fixture(t);
  fs.mkdirSync(root);
  const row = { conversationId: "a", updatedAt: 4, entries: [item(4, 4, roi)] };
  const cleared = { conversationId: "a", clearEpoch: 2 };
  const good = doc({ conversations: [row], clearedConversations: [cleared] });
  const rows = (...conversations) => doc({ conversations });
  const entries = (...entries) => rows({ ...row, entries });
  const ids = Array.from({ length: 513 }, (_, i) => String(i));
  fs.writeFileSync(file, good.padEnd(MAX_HISTORY_BYTES, " "));
  assert.equal(read().ok, true);
  fs.appendFileSync(file, " ");
  assert.equal(read().code, "HISTORY_INVALID");
  for (const raw of ["", "{", "[]", "null", "{}", Buffer.from([255, 254]), "\ufeff" + good,
    ...["revision", "clearEpoch", "updatedAt", "consumedAt", "x"].map(k =>
      good.replace('"' + k + '":', '"' + k + '":1,"' + k + '":')),
    doc({ schemaVersion: 2 }), doc({ extra: 1 }), doc({ conversations: {} }), doc({ clearedConversations: null }),
    rows(null), rows(row, row), rows({ ...row, title: "private" }), rows({ ...row, entries: null }),
    entries(null), entries(row.entries[0], row.entries[0]), entries({ ...item(1), path: "private" }),
    entries({ sha256: sha(1), consumedAt: 1 }), entries({ ...item(1), sha256: "A".repeat(64) }),
    entries({ ...item(1), sha256: "f".repeat(63) }), entries({ ...item(1), sha256: "g".repeat(64) }),
    ...[false, {}, { ...roi, x: -1 }, { ...roi, y: -1 }, { ...roi, w: 0 }, { ...roi, h: 0 },
      { ...roi, y: 0.5 }, { ...roi, h: 2 ** 53 }, { ...roi, note: "private" }].map(r => entries(item(1, 1, r))),
    doc({ clearedConversations: [cleared, cleared] }), doc({ clearedConversations: [{ ...cleared, extra: 1 }] }),
    ...[null, "", " ", 2, "a\0b", "x".repeat(4097), "\ud800"].flatMap(conversationId => [
      rows({ ...row, conversationId }), doc({ clearedConversations: [{ ...cleared, conversationId }] }),
    ]),
    ...[-1, 0.5, 2 ** 53, null, "1"].flatMap(n => [
      doc({ revision: n }), doc({ clearAllEpoch: n }), doc({ clearedConversations: [{ ...cleared, clearEpoch: n }] }),
      rows({ ...row, updatedAt: n }), entries(item(1, n)),
    ]),
    rows(...ids.slice(0, 257).map(conversationId => ({ ...row, conversationId }))),
    entries(...ids.slice(0, 65).map((_, i) => item(i))),
    doc({ clearedConversations: ids.map(conversationId => ({ ...cleared, conversationId })) }),
  ]) {
    fs.writeFileSync(file, raw);
    assert.deepEqual(read(), { ok: false, invalid: true, code: "HISTORY_INVALID", identity: historyIdentity(root), ...empty },
      String(raw).slice(0, 200));
  }
});

test("4 MiB publication cap evicts whole oldest rows and never reports them persisted", t => {
  const { file, append, read } = fixture(t);
  const n = 10 ** 13;
  const batches = Array.from({ length: 256 }, (_, i) => batch(String(i).padStart(4096, "0"),
    Array.from({ length: 64 }, (_, j) => item(j, n + i, { x: n, y: n, w: n, h: n }))));
  const { persisted } = append(batches);
  const bytes = fs.statSync(file).size;
  assert.ok(bytes <= MAX_HISTORY_BYTES && bytes > MAX_HISTORY_BYTES - 20000);
  const kept = [...read().conversations.values()].map(row => row.conversationId);
  assert.ok(kept.length > 0 && kept.length < batches.length);
  assert.deepEqual(kept, batches.reverse().slice(0, kept.length).map(b => b.conversationId));
  assert.deepEqual(persisted.map(b => b.conversationId), kept);
});

test("escaped conversation IDs can exhaust the byte budget before the marker count cap; the floor still advances", t => {
  const { root, file, read, clear } = fixture(t);
  fs.mkdirSync(root);
  const id = i => String(i).padStart(4096, '"');
  const clearedConversations = Array.from({ length: 509 }, (_, i) => ({ conversationId: id(i), clearEpoch: i + 1 }));
  fs.writeFileSync(file, doc({ clearedConversations }));
  assert.equal(clear("current", id(509)).revision, 2);
  const disk = read();
  assert.ok(fs.statSync(file).size <= MAX_HISTORY_BYTES);
  assert.equal(disk.clearedConversations.has(historySessionKey("agy", id(0))), false);
  assert.equal(effectiveClearEpoch(disk, id(0)), 1);
  assert.equal(effectiveClearEpoch(disk, id(509)), 510);
});

for (const [step, committed] of [
  ["afterIntent", false], ["afterIndex", false], ["afterBlob", true], ["afterNote", true], ["afterCleanup", true],
]) {
  test("delete interrupted " + step + ": before losing the intent, purge only a committed SHA across conversations", t => {
    const { vault, ingest, append, read } = fixture(t);
    const sha256 = ingest(), { noteRev, blobIdentity } = vault.readDeleteTarget(sha256);
    const pointer = { sha256, consumedAt: 2 };
    append([batch("a", [pointer, item(1)]), batch("b", [{ ...pointer, region: roi }])]);
    const remove = vault.removeIntent.bind(vault);
    let atCleanup;
    const hook = t.mock.method(vault, "removeIntent", (...args) => {
      atCleanup = read();
      return remove(...args);
    });
    const run = () => vault.withLock(() => tryThumbLock(vault, () =>
      vault.deleteLocked({ sha256, expectedRev: noteRev, blobIdentity }, {
        onStep: s => { if (s === step) throw io(); },
      })));
    if (committed) assert.equal(run().deleteCommitted, true);
    else assert.throws(run, err => err.details?.deleteCommitted === false);
    if (step !== "afterCleanup") {
      assert.equal(vault.pendingFiles().length, 1);
      assert.equal(read().conversations.size, 2);
    }
    assert.equal(vault.rebuildIndex().ok, true);
    hook.mock.restore();
    assert.equal(atCleanup.conversations.size, committed ? 1 : 2);
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(ingest(), sha256);
    const current = read();
    assert.equal(current.revision, committed ? 2 : 1);
    assert.equal(!!getHistoryConversation(current, "b"), !committed);
    assert.deepEqual(getHistoryConversation(current, "a").entries, committed ? [item(1)] : [{ ...pointer, region: null }, item(1)]);
  });
}
