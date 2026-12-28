import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { previewVault } from "../src/config.mjs";
import { FOLDERS_FILE, readFolders } from "../src/conversation-folders.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";
import { all, fixture, folders, read, rename as setAlias, thread } from "./fixtures/conversation-aliases-fixtures.mjs";

const destinations = { action: "listFolders", vaultEpoch: 1 };
const create = (expectedFolderRevision, name, parentNodeId = "root") =>
  ({ action: "createFolder", vaultEpoch: 1, expectedFolderRevision, name, parentNodeId });
const rename = (expectedFolderRevision, nodeId, name) =>
  ({ action: "renameFolder", vaultEpoch: 1, expectedFolderRevision, nodeId, name });
const remove = (expectedFolderRevision, nodeId) =>
  ({ action: "deleteFolder", vaultEpoch: 1, expectedFolderRevision, nodeId });
const move = (expectedFolderRevision, targetNodeId, ...nodeIds) =>
  ({ action: "moveConversations", vaultEpoch: 1, expectedFolderRevision, targetNodeId, nodeIds });
const children = nodeId => ({ ...folders, nodeId });
const images = nodeId => ({ ...all, nodeId });
const pathIds = page => page.breadcrumbs.map(row => row.nodeId);
const shas = page => page.items.map(row => row.sha256).sort();

function setup(t) {
  const ctx = fixture(t), peer = ctx.session(ctx.vault, thread);
  return {
    ...ctx, ...peer, file: path.join(ctx.vault.root, FOLDERS_FILE),
    manage: args => peer.call("manage", args), reject: args => peer.failure("manage", args),
  };
}

test("folder governance moves sessions, not image provenance, across the library and host inboxes", async t => {
  const { app, call, rpc, manage, reject, list, ingest, vault, opts, other } = setup(t);
  const first = ingest(1, { conversationId: thread });
  const second = ingest(2, { conversationId: thread });
  const free = ingest(3, { conversationId: "unfiled" });
  const local = ingest(4);
  const foreign = ingest(5, { client: "codex", conversationId: thread });
  const open = (await app("open", {})).result;
  assert.equal(open._meta["agy-iris/governance"].folders, 1);
  assert.equal(open.structuredContent.data.conversationId, thread);
  const top = await list(folders);
  assert.equal(top.folderRevision, 0);
  const agy = top.items.find(row => row.client === "agy").nodeId;
  const codex = top.items.find(row => row.client === "codex").nodeId;
  const current = (await list(children(agy))).items.find(row => row.conversationId === thread).nodeId;
  const peer = (await list(children(codex))).items[0].nodeId;
  assert.notEqual(current, peer);
  assert.deepEqual(pathIds(await list({})), ["root", agy]);
  assert.deepEqual(pathIds(await list(images(current))), ["root", agy, current]);

  async function provenance() {
    const { result } = await rpc("iris_index", { fields: ["sha256", "clients", "title"] });
    assert.equal(result.isError, false);
    const index = JSON.parse(result.content[0].text).items;
    assert.equal(index.length, 5);
    return {
      index, raw: read(vault.indexPath), sources: (await call("detail", { sha256: first })).sources,
      overview: (await list({ ...all, groupBy: "date" })).items,
      all: (await list(all)).items, facet: (await list({ ...all, client: "agy" })).items,
    };
  }
  const before = await provenance();
  assert.equal(before.facet.length, 4);
  const shared = await manage(create(0, "  Shared  "));
  const work = await manage(create(1, "Work", agy));
  assert.deepEqual(await manage(destinations), { ...destinationsResult(2), folders: [
    { nodeId: shared.nodeId, name: "Shared", parentClient: null },
    { nodeId: work.nodeId, name: "Work", parentClient: "agy" },
  ] });
  for (const parent of [shared.nodeId, work.nodeId, current]) {
    assert.deepEqual(await reject(create(2, "Nested", parent)), { code: "INVALID_FOLDER_NODE" });
  }
  assert.deepEqual(await manage(move(2, work.nodeId, current)), {
    ok: true, action: "moveConversations", changed: true, movedConversations: 1, folderRevision: 3,
  });
  const inbox = await list(children(agy));
  assert.deepEqual(inbox.items.map(row => [row.kind, row.count]), [["custom", 2], ["conversation", 1], ["unlinked", 1]]);
  assert.deepEqual(inbox.groupCounts, { custom: 1, clients: 0, conversations: 1, unlinked: 1 });
  assert.deepEqual(shas(await list(images(agy))), [first, second, free, local].sort());
  assert.deepEqual(pathIds(await list({})), ["root", agy, work.nodeId]);
  assert.deepEqual(pathIds(await list(images(current))), ["root", agy, work.nodeId, current]);
  const [filed] = (await list(children(work.nodeId))).items;
  assert.equal(filed.nodeId, current);
  assert.equal(filed.inCustomFolder, true);
  assert.equal(filed.parentFolderNodeId, work.nodeId);

  assert.equal((await manage(move(3, shared.nodeId, current, peer))).movedConversations, 2);
  const moved = await list(folders);
  assert.deepEqual(moved.items.map(row => [row.nodeId, row.count]), [[shared.nodeId, 3], [agy, 2], [codex, 0]]);
  assert.equal(moved.items[0].conversationCount, 2);
  assert.deepEqual(shas(await list(images(agy))), [free, local].sort());
  assert.deepEqual(shas(await list(images(shared.nodeId))), [first, second, foreign].sort());
  for (const args of [children(codex), images(codex), children(work.nodeId), images(work.nodeId)]) {
    const page = await list(args);
    assert.equal(page.total, 0);
    assert.equal(page.nodeMissing, undefined);
  }
  assert.deepEqual(pathIds(await list({})), ["root", shared.nodeId]);
  assert.deepEqual(pathIds(await list(images(current))), ["root", shared.nodeId, current]);
  assert.deepEqual(await provenance(), before);
  const updated = await manage(rename(4, shared.nodeId, "Archive"));
  assert.equal(updated.nodeId, shared.nodeId);
  assert.equal((await list({})).breadcrumbs.at(-1).name, "Archive");
  assert.equal((await list({ ...folders, query: "Archive" })).items[0].nodeId, shared.nodeId);
  assert.equal(previewVault(vault.root, { ...opts, vaultDir: other.root }).kind, "existing");
  assert.equal(vault.verify().ok, true);
  assert.equal((await manage(remove(5, shared.nodeId))).releasedConversations, 2);
  const gone = await list(children(shared.nodeId));
  assert.equal(gone.nodeMissing, true);
  assert.deepEqual(pathIds(gone), ["root"]);
  assert.deepEqual(pathIds(await list({})), ["root", agy]);
  assert.equal((await list(children(codex))).items[0].nodeId, peer);
  await manage(move(6, work.nodeId, current));
  assert.equal((await manage(remove(7, work.nodeId))).releasedConversations, 1);
  const parent = await list(children(work.nodeId));
  assert.equal(parent.nodeMissing, true);
  assert.deepEqual(pathIds(parent), ["root", agy]);
  assert.equal((await list(children(agy))).items.find(row => row.nodeId === current).inCustomFolder, false);
  assert.deepEqual(await provenance(), before);
});

function destinationsResult(folderRevision) {
  return { ok: true, action: "listFolders", folderRevision };
}

test("a move fences in-progress pages and retains unresolved images in their indexed host", async t => {
  const { ingest, list, vault, manage, failure } = setup(t);
  const moved = ingest(1, { conversationId: thread });
  const unreadable = ingest(2, { conversationId: thread });
  const kept = ingest(3, { conversationId: "peer" });
  fs.writeFileSync(vault.absPath(vault.noteRelPath(unreadable)), "{truncated");
  const { nodeId } = await manage(create(0, "Archive"));
  const top = await list({ ...folders, limit: 1 });
  assert.equal(top.unresolvedCount, 1);
  const host = (await list(folders)).items[1];
  const inside = await list({ ...children(host.nodeId), limit: 1 });
  const hostImages = await list({ ...images(host.nodeId), limit: 1 });
  const conversation = (await list(children(host.nodeId))).items.find(i => i.conversationId === thread);
  await manage(move(1, nodeId, conversation.nodeId));
  for (const [page, args] of [[top, folders], [inside, children(host.nodeId)], [hostImages, images(host.nodeId)]]) {
    assert.equal(page.nextOffset, 1);
    assert.deepEqual(await failure("list", { ...args, limit: 1, snapshotId: page.snapshotId, offset: 1 }),
      { code: "SNAPSHOT_EXPIRED" });
  }
  const [folder, hostAfter] = (await list(folders)).items;
  assert.equal(folder.count, 1);
  assert.deepEqual(shas(await list(images(folder.nodeId))), [moved]);
  const after = await list(images(host.nodeId));
  assert.equal(hostAfter.count, after.total);
  assert.deepEqual(shas(after), [kept, unreadable].sort());
});

test("moves reject mixed host targets, foreign vault tokens, duplicates and stale revisions atomically", async t => {
  const { session, ingest, other, list, manage, reject, file, app } = setup(t);
  ingest(1, { conversationId: thread });
  ingest(2, { client: "codex", conversationId: thread });
  ingest(3);
  ingest(4, { conversationId: thread }, "elsewhere.png", other);
  const { list: otherList } = session(other);
  const elsewhere = (await otherList(children((await otherList(folders)).items[0].nodeId))).items[0].nodeId;
  const hosts = (await list(folders)).items;
  const agy = hosts.find(row => row.client === "agy").nodeId;
  const codex = hosts.find(row => row.client === "codex").nodeId;
  const [first, unlinked] = (await list(children(agy))).items;
  const [second] = (await list(children(codex))).items;
  const { nodeId } = await manage(create(0, "Host", agy));
  const shared = await manage(create(1, "Library"));
  const prior = read(file);
  for (const target of [nodeId, agy, codex]) {
    assert.deepEqual(await reject(move(2, target, first.nodeId, second.nodeId)), { code: "FOLDER_SCOPE_MISMATCH" });
  }
  for (const bad of [agy, unlinked.nodeId, shared.nodeId, elsewhere]) {
    assert.deepEqual(await reject(move(2, shared.nodeId, first.nodeId, bad)), { code: "INVALID_FOLDER_NODE" });
  }
  assert.deepEqual(await reject(move(2, first.nodeId, second.nodeId)), { code: "INVALID_FOLDER_NODE" });
  assert.deepEqual(await reject(rename(2, agy, "No")), { code: "INVALID_FOLDER_NODE" });
  assert.equal((await app("manage", move(2, nodeId, first.nodeId, first.nodeId))).error.code, -32602);
  assert.deepEqual(await reject(move(1, shared.nodeId, first.nodeId)), { code: "FOLDER_CONFLICT", folderRevision: 2 });
  assert.equal(read(file), prior);
  await manage(move(2, shared.nodeId, first.nodeId, second.nodeId));
  assert.equal((await manage(move(3, agy, first.nodeId))).movedConversations, 1);
  assert.equal((await manage(move(4, "inbox", first.nodeId, second.nodeId))).movedConversations, 1);
  assert.equal(readFolders(path.dirname(file)).assignments.size, 0);
});

test("only mutations emit anonymous folder events; reads and no-ops leave the log untouched", async t => {
  const { vault, ingest, list, manage, reject, file } = setup(t);
  const client = "private-host", name = "Private-Folder";
  const sha = ingest(1, { client, conversationId: thread });
  const [host] = (await list(folders)).items;
  const [item] = (await list(children(host.nodeId))).items;
  const { nodeId } = await manage(create(0, name, host.nodeId));
  await manage(rename(1, nodeId, name.toLowerCase()));
  await manage(move(2, nodeId, item.nodeId));
  const log = path.join(vault.logsDir, "iris.jsonl");
  const saved = [read(log), read(file)];
  await manage(destinations);
  assert.equal((await manage(move(3, nodeId, item.nodeId))).changed, false);
  assert.equal((await manage(rename(3, nodeId, name.toLowerCase()))).changed, false);
  assert.deepEqual([read(log), read(file)], saved);
  assert.deepEqual(await reject(rename(0, nodeId, "Private-Draft")), { code: "FOLDER_CONFLICT", folderRevision: 3 });
  await manage(remove(3, nodeId));
  const rows = readOperations(vault).items;
  assert.deepEqual(rows.map(r => r.event), ["folder.delete", "folder.rename", "folder.move", "folder.rename", "folder.create"]);
  assert.equal(rows[1].code, "FOLDER_CONFLICT");
  for (const row of rows) {
    assert.equal(row.source, "app");
    assert.deepEqual(Object.keys(row).sort(), ["id", "recordedAt", "event", "source", "ok", "durationMs",
      ...(!row.ok ? ["code"] : [])].sort());
  }
  const raw = read(log);
  for (const secret of [sha, thread, client, name, name.toLowerCase(), "Private-Draft", item.nodeId, nodeId, vault.root]) {
    assert.ok(!raw.includes(secret));
  }
});

test("a corrupt companion degrades browsing, blocks writes, and remains diagnosable without being repaired", async t => {
  const { vault, ingest, list, manage, reject, file, call } = setup(t);
  const sha = ingest(1, { conversationId: thread });
  const [host] = (await list(folders)).items;
  const [item] = (await list(children(host.nodeId))).items;
  const { nodeId } = await manage(create(0, "Work"));
  await manage(move(1, nodeId, item.nodeId));
  fs.writeFileSync(file, "{truncated");
  for (const args of [folders, children(host.nodeId), images(item.nodeId), {}]) {
    const page = await list(args);
    assert.equal(page.foldersInvalid, true);
    assert.equal(page.folderRevision, null);
  }
  assert.equal((await list(children(host.nodeId))).items[0].nodeId, item.nodeId);
  assert.deepEqual(shas(await list({})), [sha]);
  for (const args of [destinations, create(0, "X"), rename(0, nodeId, "Y"), remove(0, nodeId), move(0, "inbox", item.nodeId)]) {
    assert.deepEqual(await reject(args), { code: "FOLDERS_INVALID" });
  }
  for (const report of [vault.verify(), await call("health", { mode: "verify" })]) {
    assert.equal(report.ok, true);
    assert.ok(report.warnings.includes("FOLDERS_INVALID"));
  }
  assert.equal(read(file), "{truncated");
});

test("linked folder data is refused by selection, verification and manage; audit detects in-place changes", async t => {
  const { home, vault, other, ingest, file, manage, reject, failure, opts } = setup(t);
  ingest(1);
  await manage(create(0, "Work"));
  const link = path.join(home, "link.json");
  fs.linkSync(file, link);
  assert.throws(() => previewVault(vault.root, { ...opts, vaultDir: other.root }), { code: "VAULT_INVALID" });
  assert.equal(vault.verify().code, "UNSAFE_VAULT_ENTRY");
  assert.deepEqual(await reject(destinations), { code: "UNSAFE_VAULT_ENTRY" });
  fs.unlinkSync(link);
  const verify = IrisVault.prototype.verifyReadOnly;
  t.mock.method(IrisVault.prototype, "verifyReadOnly", function() {
    const report = verify.call(this);
    fs.appendFileSync(file, " ");
    return report;
  });
  assert.deepEqual(await failure("health", { mode: "verify" }), { code: "VERIFY_BUSY" });
});

test("disabled folder management leaves the virtual directory readable and legacy actions closed", async t => {
  const { ingest, appResource, app, list, manage, reject, file } = setup(t);
  const sha256 = ingest(1, { conversationId: thread });
  const [host] = (await list(folders)).items;
  const [item] = (await list(children(host.nodeId))).items;
  const { nodeId } = await manage(create(0, "Work"));
  await manage(move(1, nodeId, item.nodeId));
  const before = read(file);
  const preview = { action: "previewDelete", paneId: randomUUID(), sha256 }, expectedRev = "a".repeat(64);
  for (const action of [setAlias(item.nodeId, "Old"), { action: "patchMetadata", sha256, expectedRev, patch: { userTitle: "Old" } },
    preview, { ...preview, action: "confirmDelete", expectedRev, confirmToken: expectedRev },
    { action: "clearCache", target: "both" }, { action: "clearHistory", scope: "all" }]) {
    for (const extra of [{ name: "New" }, { parentNodeId: "root" }, { nodeIds: [item.nodeId] },
      { targetNodeId: "inbox" }, { expectedFolderRevision: 2 }]) {
      assert.equal((await app("manage", { vaultEpoch: 1, ...action, ...extra })).error.code, -32602);
    }
  }
  appResource.file = "external.html";
  assert.equal((await app("open", {})).result._meta["agy-iris/governance"].folders, 0);
  for (const args of [destinations, create(2, "X"), rename(2, nodeId, "Y"), remove(2, nodeId), move(2, "inbox", item.nodeId)]) {
    assert.deepEqual(await reject(args), { code: "GOVERNANCE_DISABLED" });
  }
  assert.equal((await list(children(nodeId))).items[0].nodeId, item.nodeId);
  assert.equal(read(file), before);
});

test("a committed folder survives vault unlock failure and returns a non-retryable receipt without diagnostics", async t => {
  const { vault, ingest, manage } = setup(t);
  ingest(1);
  const removeDir = fs.rmdirSync;
  const fault = t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === vault.lockPath) throw Object.assign(new Error("private lock failure"), { code: "EIO" });
    return removeDir(dir, ...args);
  });
  try {
    const receipt = await manage(create(0, "Saved"));
    assert.equal(receipt.changed, true);
    assert.equal(receipt.folderRevision, 1);
    assert.equal(receipt.lockReleased, false);
    assert.equal(receipt.vaultLockReleased, false);
    assert.equal(receipt.retryable, false);
    assert.equal(receipt.lockRecovery, "offline-lock-recovery");
    assert.ok(!JSON.stringify(receipt).includes("private lock failure"));
    assert.equal(readFolders(vault.root).folders.size, 1);
  } finally {
    fault.mock.restore();
  }
});
