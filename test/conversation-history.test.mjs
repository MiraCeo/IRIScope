import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { previewVault, resolveConfig } from "../src/config.mjs";
import {
  getHistoryConversation, historySessionKey, HISTORY_FILE, MAX_CLEARED_CONVERSATIONS, MAX_HISTORY_BYTES, MAX_HISTORY_CONVERSATIONS,
  MAX_HISTORY_PER_CONVERSATION, appendConversationHistoryLocked, clearConversationHistoryLocked,
  effectiveClearEpoch, historyIdentity, purgeShaFromHistoryLocked, readClearEpoch,
  readConversationHistory,
} from "../src/conversation-history.mjs";
import { IrisVault } from "../src/vault.mjs";
import { sha, roi, item, batch, doc, empty, io, fixture } from "./fixtures/conversation-history-fixtures.mjs";

test("missing history is read-only, all writers require the vault lock, and purge misses are zero-write", t => {
  const { root, file, read, append, purge } = fixture(t);
  assert.equal(HISTORY_FILE, "conversation-history.json");
  assert.deepEqual([MAX_HISTORY_CONVERSATIONS, MAX_HISTORY_PER_CONVERSATION, MAX_CLEARED_CONVERSATIONS, MAX_HISTORY_BYTES],
    [256, 64, 512, 4 * 1024 * 1024]);
  assert.deepEqual(read(), { ok: true, exists: false, identity: null, ...empty });
  assert.equal(readClearEpoch(root, "a"), 0);
  for (const fn of [
    () => appendConversationHistoryLocked(root, [batch("a", [item(1)])]),
    () => clearConversationHistoryLocked(root, { scope: "all" }),
    () => purgeShaFromHistoryLocked(root, sha(1)),
  ]) assert.throws(fn, { code: "VAULT_LOCK_REQUIRED" });
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(purge(sha(1)), { changed: false });
  assert.equal(fs.existsSync(file), false);
  append([batch("a", [item(2)])]);
  const before = historyIdentity(root);
  assert.deepEqual(purge(sha(1)), { changed: false });
  assert.equal(historyIdentity(root), before);
});

test("a history lock timeout is per acquisition, including busy and exceptional paths", t => {
  const { root, vault } = fixture(t);
  const contender = new IrisVault(root, { lockTimeoutMs: 500 });
  const wait = t.mock.method(Atomics, "wait", () => assert.fail("nonblocking acquisition must not wait"));
  vault.withLock(() => {
    assert.throws(() => contender.withLock(assert.fail, { lockTimeoutMs: 0 }), { code: "VAULT_BUSY" });
    assert.equal(contender.lockTimeoutMs, 500);
  });
  wait.mock.restore();
  assert.throws(() => contender.withLock(() => {
    assert.equal(contender.lockTimeoutMs, 500);
    throw io();
  }, { lockTimeoutMs: 50 }), { code: "EIO" });
  assert.equal(contender.lockTimeoutMs, 500);
  assert.equal(fs.existsSync(vault.lockPath), false);
});

test("corruption warns without poisoning the CAS; only explicit clear-all may reset the evidence", t => {
  const { root, file, vault, append, purge, clear, read, ingest } = fixture(t);
  const id = ingest();
  fs.writeFileSync(file, "{");
  const before = historyIdentity(root);
  assert.equal(readClearEpoch(root, "a"), 0);
  assert.deepEqual(append([batch("a", [item(1)])]), { ok: false, invalid: true, code: "HISTORY_INVALID", persisted: [] });
  assert.deepEqual(purge(id), { changed: false });
  assert.throws(() => clear("current", "a"), { code: "HISTORY_INVALID" });
  const report = vault.verifyReadOnly();
  assert.equal(report.ok, true);
  assert.ok(report.warnings.includes("HISTORY_INVALID"));
  assert.equal(vault.rebuildIndex().ok, true);
  assert.ok(vault.loadIndex().items[id]);
  assert.equal(historyIdentity(root), before);
  assert.deepEqual(clear("all"), {
    ok: true, action: "clearHistory", scope: "all", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), JSON.parse(doc({ clearAllEpoch: 1 })));
  assert.equal(read().ok, true);
});

test("selection and verification reject links and directories, while an active vault can still read CAS data", t => {
  const { home, root, file, vault, read, append, clear, ingest } = fixture(t);
  const id = ingest(), opts = { home, env: {} };
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const target = path.join(outside, "external.json");
  fs.writeFileSync(target, doc());
  const denied = () => {
    const unsafe = { code: "UNSAFE_VAULT_ENTRY" };
    assert.throws(() => historyIdentity(root), unsafe);
    assert.throws(read, unsafe);
    assert.equal(readClearEpoch(root, "a"), 0);
    assert.throws(() => append([batch("a", [item(1)])]), unsafe);
    assert.throws(() => clear("all"), unsafe);
    assert.equal(vault.verifyReadOnly().code, unsafe.code);
    assert.throws(() => previewVault(root, opts), { code: "VAULT_INVALID" });
    assert.equal(resolveConfig(opts).root, root);
    assert.ok(vault.loadIndex().items[id]);
  };
  fs.linkSync(target, file);
  denied();
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  denied();
  fs.rmdirSync(file);
  fs.symlinkSync(outside, file, "junction");
  denied();
  assert.throws(() => readConversationHistory(path.join(file, "child")), { code: "UNSAFE_VAULT_ENTRY" });
  assert.equal(fs.readFileSync(target, "utf8"), doc());
  assert.deepEqual(fs.readdirSync(outside), ["external.json"]);
});

test("read errors propagate instead of becoming absence or permitting destructive clear-all", t => {
  const { root, vault, file, read, clear } = fixture(t);
  clear("all");
  const before = historyIdentity(root), open = fs.openSync;
  t.mock.method(fs, "openSync", (p, ...args) => {
    if (p === file) throw io();
    return open(p, ...args);
  });
  assert.throws(read, { code: "EIO" });
  assert.equal(readClearEpoch(root, "a"), 0);
  assert.throws(() => clear("all"), { code: "HISTORY_UNREADABLE" });
  assert.equal(vault.verifyReadOnly().code, "HISTORY_UNREADABLE");
  assert.equal(historyIdentity(root), before);
});

test("out-of-band replacement between read and publication never gets clobbered", t => {
  const { root, file, append, read } = fixture(t);
  fs.mkdirSync(root);
  fs.writeFileSync(file, doc());
  const replacement = path.join(root, "new.json");
  fs.writeFileSync(replacement, doc({ revision: 42 }));
  const now = () => { fs.renameSync(replacement, file); return 123; };
  assert.throws(() => append([batch("a", [{ sha256: sha(1) }])], { now }), { code: "HISTORY_WRITE_FAILED" });
  assert.equal(read().revision, 42);
});

test("a swapped descriptor is unsafe; growth during a read is bounded to one probe byte", t => {
  const { root, file, read } = fixture(t);
  fs.mkdirSync(root);
  const other = path.join(root, "other.json"), open = fs.openSync;
  fs.writeFileSync(file, doc());
  fs.writeFileSync(other, doc({ revision: 2 }));
  const swap = t.mock.method(fs, "openSync", (p, ...args) => open(p === file ? other : p, ...args));
  assert.throws(read, { code: "UNSAFE_VAULT_ENTRY" });
  swap.mock.restore();
  const originalRead = fs.readSync;
  let total = 0;
  t.mock.method(fs, "readSync", (fd, ...args) => {
    if (!total) fs.appendFileSync(file, " ".repeat(10000));
    const bytes = originalRead(fd, ...args);
    total += bytes;
    return bytes;
  });
  assert.equal(read().code, "HISTORY_INVALID");
  assert.equal(total, Buffer.byteLength(doc()) + 1);
});

test("clear maps failed publication separately from a committed directory-sync failure", t => {
  const { file, clear, read } = fixture(t);
  clear("all");
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (a, b) => {
    if (b !== file) return rename(a, b);
    if (committed) rename(a, b);
    throw Object.assign(io(), { directorySyncFailed: committed });
  });
  assert.throws(() => clear("all"), { code: "HISTORY_WRITE_FAILED" });
  assert.equal(read().revision, 1);
  committed = true;
  assert.throws(() => clear("all"), err => err.code === "HISTORY_WRITE_FAILED" &&
    err.details.committed && err.details.dirSyncFailed && err.details.retryable === false);
  assert.equal(read().revision, 2);
});

test("one durable write merges batches by SHA and ROI with stable ties, pure pointers and exact Map keys", t => {
  const { file, root, append, read, purge, vault } = fixture(t);
  const id = 'quoted:"\\:猫';
  const privateItem = { sha256: sha(2), region: { ...roi, title: "private" }, note: "private", filename: "private" };
  const flush = t.mock.method(fs, "fsyncSync"), rename = fs.renameSync;
  const publish = t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, file);
    assert.equal(path.dirname(from), root);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.ok(flush.mock.callCount() > 0);
    rename(from, to);
  });
  const result = append([
    batch("__proto__", [item(2, 8)]), batch(id, [privateItem, item(2, 3)]), batch(id, [item(2, 9), item(1, 9)]),
  ], { now: () => 9 });
  assert.equal(publish.mock.callCount(), 1);
  const entries = [item(1, 9), item(2, 9), item(2, 9, roi)];
  assert.deepEqual(result, { ok: true, changed: true, revision: 1, persisted: [
    { client: "agy", conversationId: id, items: entries }, { client: "agy", conversationId: "__proto__", items: [item(2, 8)] },
  ] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), JSON.parse(doc({ conversations: [
    { conversationId: id, updatedAt: 9, entries }, { conversationId: "__proto__", updatedAt: 8, entries: [item(2, 8)] },
  ] })));
  append([batch(id, [item(1, 4), item(2, 10)])]);
  assert.deepEqual(getHistoryConversation(read(), id).entries, [item(2, 10), item(1, 9), item(2, 9, roi)]);
  assert.deepEqual(purge(sha(2)), { changed: true, removedEntries: 3, removedConversations: 1, revision: 3 });
  assert.deepEqual([...read().conversations.values()], [{ client: "agy", conversationId: id, updatedAt: 9, entries: [item(1, 9)] }]);
});

test("64-pointer limit keeps newest distinct entries; the 256-conversation LRU uses updatedAt then ID", t => {
  const { append, read } = fixture(t);
  const entries = Array.from({ length: 66 }, (_, i) => item(i)).reverse();
  const { persisted } = append([batch("old", [...entries, item(65, 1)])]);
  assert.deepEqual(persisted, [{ client: "agy", conversationId: "old", items: entries.slice(0, 64) }]);
  assert.deepEqual(getHistoryConversation(read(), "old").entries, entries.slice(0, 64));
  const batches = Array.from({ length: 255 }, (_, i) => batch(String(i).padStart(3, "0"), [item(1, 100)]));
  append(batches.reverse());
  assert.equal(read().conversations.size, 256);
  append([batch("old", [item(1, 200)]), batch("new", [item(2, 150)])]);
  const keys = [...read().conversations.values()].map(row => row.conversationId);
  assert.equal(keys.length, 256);
  assert.deepEqual(keys.slice(0, 4), ["old", "new", "000", "001"]);
  assert.equal(keys.at(-1), "253");
});

test("every clear rotates the epoch, including on a missing file, without disturbing other conversations", t => {
  const { root, read, append, clear } = fixture(t);
  assert.throws(() => clear("bogus"));
  assert.throws(() => clear("current", "  "), { code: "CONVERSATION_REQUIRED" });
  assert.deepEqual(clear("current", "a"), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  assert.equal(readClearEpoch(root, "a"), 1);
  assert.equal(readClearEpoch(root, "b"), 0);
  const first = append([batch("a", [item(1)]), batch("b", [item(2)]), batch("a", [item(3), item(4)], 1)]);
  assert.equal(first.revision, 2);
  assert.deepEqual(getHistoryConversation(read(), "a").entries, [item(4), item(3)]);
  assert.deepEqual(clear("current", "a"), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 2, clearedConversations: 1, revision: 3,
  });
  assert.equal(readClearEpoch(root, "a"), 2);
  const before = historyIdentity(root);
  assert.deepEqual(append([batch("a", [item(1)], 1)]), { ok: true, changed: false, revision: 3, persisted: [] });
  assert.equal(historyIdentity(root), before);
  assert.deepEqual([...read().conversations.values()].map(row => row.conversationId), ["b"]);
  append([batch("a", [item(1), item(3)], 2)]);
  assert.deepEqual(clear("all"), {
    ok: true, action: "clearHistory", scope: "all", changed: true, clearedEntries: 3, clearedConversations: 2, revision: 5,
  });
  assert.equal(read().clearedConversations.size, 0);
  assert.equal(readClearEpoch(root, "b"), 3);
  assert.equal(clear("all").changed, true);
  assert.equal(read().clearAllEpoch, 4);
  assert.equal(append([batch("b", [item(2)], 3)]).changed, false);
  assert.equal(read().conversations.size, 0);
});

test("evicting the oldest of 513 clear markers raises the global floor and cannot resurrect a forgotten key", t => {
  const { root, file, read, append, clear } = fixture(t);
  fs.mkdirSync(root);
  const clearedConversations = Array.from({ length: 512 }, (_, i) => ({ conversationId: String(i), clearEpoch: i + 1 }));
  fs.writeFileSync(file, doc({ clearedConversations }));
  clear("current", "extra");
  const disk = read();
  assert.equal(disk.clearedConversations.size, 512);
  assert.equal(disk.clearedConversations.has(historySessionKey("agy", "0")), false);
  assert.equal(disk.clearAllEpoch, 1);
  assert.equal(effectiveClearEpoch(disk, "extra"), 513);
  assert.equal(effectiveClearEpoch(disk, "1"), 2);
  assert.equal(append([batch("0", [item(1)])]).changed, false);
  assert.equal(append([batch("0", [item(2)], 1)]).changed, true);
  assert.deepEqual(getHistoryConversation(read(), "0").entries, [item(2)]);
});
