import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { fixture, seen } from "./index-fixture.mjs";
import { IrisVault } from "../src/vault.mjs";
import { getAppImage } from "../src/app-images.mjs";
import {
  appIndex, configureCatalogForTest, detailNodeIssuer, issueCustomFolderNodes, resolveConversationNode, resolveCustomFolderNode,
} from "../src/app-catalog.mjs";
import {
  createCustomFolderLocked, deleteCustomFolderLocked, moveConversationsLocked, renameCustomFolderLocked,
} from "../src/conversation-folders.mjs";
import { all, album, folders, byName, deep, obs, shas, setup } from "./fixtures/app-catalog-fixtures.mjs";

async function childrenOf(list, client = "agy") {
  const top = await list(folders);
  const host = top.items.find(row => row.kind === "client" && row.client === client);
  return { ...folders, nodeId: host.nodeId };
}

test("P1-02: contradictory PNG/JPEG headers count as unresolved and skipped; legacy omissions on either side remain readable", async t => {
  const png = { bitDepth: 8, exifOrientation: 1, interlace: 0 };
  const jpeg = { format: "jpeg", ext: "jpg", mimeType: "image/jpeg", supportedJPEG: true, estimatedDecoderBytes: 4096 };
  const { list, note, vault, items, keys } = setup(t, [png, png, png, jpeg, jpeg, png, {}, png]);
  for (const i of [3, 4]) items[keys[i]].blobRelPath = vault.blobRelPath(keys[i], "jpg");
  vault.saveIndex({ items });
  const headers = [{ interlace: 1 }, { exifOrientation: 6 }, { bitDepth: 16 },
    { supportedJPEG: false }, { estimatedDecoderBytes: 2048 }, {}, png, png];
  for (const [i, fields] of headers.entries()) {
    const file = note(i, [], [obs(null, "needle")]);
    const doc = JSON.parse(fs.readFileSync(file));
    Object.assign(doc.image, fields);
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  const before = fs.readFileSync(vault.indexPath);
  const top = await list(await childrenOf(list));
  assert.equal(top.unresolvedCount, 5);
  assert.deepEqual(top.items.map(i => [i.group, i.count]), [["unlinked", 3]]);
  assert.deepEqual(shas(await list({ ...all, nodeId: top.items[0].nodeId })), keys.slice(5));
  let page = await list({ ...all, ...deep });
  const matches = shas(page);
  while (page.nextOffset !== null) {
    page = await list({ ...all, ...deep, snapshotId: page.snapshotId, offset: page.nextOffset });
    matches.push(...shas(page));
  }
  assert.equal(page.skipped, 5);
  assert.deepEqual(matches, keys.slice(5));
  const images = await list(all);
  assert.deepEqual(shas(images), keys);
  assert.equal(images.items[6].pixelOpsSupported, null);
  assert.equal(images.items[0].nativePreviewEligible, false);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.deepEqual(fs.readdirSync(vault.blobsDir), []);
});

test("P2-01: forced note-only refresh seals the old scan frontier, not previously confirmed hits", async t => {
  const { list, rpc, vault, note, keys } = setup(t, [{}, {}]);
  const args = { ...all, ...deep, limit: 1 };
  note(0, ["C"], [obs("C", "needle A")]);
  note(1, ["C"], [obs("C", "other")]);
  const original = fs.readFileSync(vault.indexPath);
  const first = await list(args);
  const scoped = await list({ ...deep, limit: 1 }, "C");
  assert.equal(first.scanComplete, false);
  assert.equal(first.nextOffset, 1);
  note(0, ["C"], [obs("C", "other")]);
  note(1, ["C"], [obs("C", "needle B")]);
  await list({ ...folders, refresh: true });
  assert.deepEqual(fs.readFileSync(vault.indexPath), original);
  for (const [page, params, host] of [[first, args], [scoped, { ...deep, limit: 1 }, "C"]]) {
    const replay = { ...params, snapshotId: page.snapshotId };
    const stale = await rpc({ ...replay, offset: page.nextOffset }, host);
    assert.equal(stale.result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
    assert.deepEqual((await list(replay, host)).items, page.items);
    assert.equal(page.items[0].hit.text, "needle A");
  }
  assert.deepEqual(shas(await list(args)), [keys[1]]);
});

test("P2-01: refreshing during the read rejects the in-flight slice; concurrent refreshes share one build", async t => {
  const { list, rpc, note } = setup(t, [{}, {}]);
  note(0, ["A"], [obs("A", "needle-first")]);
  note(1, ["A"], [obs("A", "needle-second")]);
  const args = { ...all, ...deep, limit: 1 };
  const first = await list(args);
  const replay = { ...args, snapshotId: first.snapshotId };
  const pending = rpc({ ...replay, offset: first.nextOffset });
  const reads = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const [left, right] = await Promise.all([list({ ...folders, refresh: true }), list({ ...folders, refresh: true })]);
  assert.deepEqual(left.items, right.items);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal((await pending).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  const old = await list(replay);
  assert.equal(old.scanned, 1);
  assert.deepEqual(old.items, first.items);
});

test("P2-03: full conversation names are independent of project and facet subsets and renew on refresh", async t => {
  const { list, note, items, keys, vault } = setup(t, [
    { projects: ["P"], aiTitle: "项目局部", tags: ["切片"] },
    { projects: ["P"], userTitle: "项目代表" },
    { projects: ["Q"], userTitle: "全局代表" },
    { aiTitle: "独立入口" },
  ]);
  for (let i = 0; i < 4; i++) note(i, [{ conversationId: "Thread", recordedAt: i === 2 ? "2026-12-24" : seen }]);
  const root = await list(folders);
  const host = root.items.find(i => i.client === "agy");
  const whole = (await list({ ...folders, query: "Thread" })).items[0];
  assert.equal(whole.name, "全局代表");
  const pc = (await list({ ...folders, nodeId: host.nodeId, project: "P" })).items[0];
  const open = (entry, extra) => list({ ...all, nodeId: entry.nodeId, ...extra });
  const crumb = async (...args) => (await open(...args)).breadcrumbs.at(-1).name;
  const intersection = await open(pc, { project: "P" });
  assert.equal(intersection.total, 2);
  assert.equal(pc.nodeId, whole.nodeId);
  assert.equal(await crumb(whole), "全局代表");
  const subset = (await list({ ...folders, nodeId: host.nodeId, tag: "切片" })).items[0];
  assert.equal(subset.nodeId, pc.nodeId);
  assert.equal(subset.count, 1);
  assert.equal(subset.name, "全局代表");
  assert.equal(await crumb(pc, { tag: "切片" }), "全局代表");
  assert.equal(await crumb(whole, { query: "项目局部" }), "全局代表");
  items[keys[2]].userTitle = "刷新后的全局名";
  items[keys[1]].userTitle = "刷新后的项目名";
  vault.saveIndex({ items });
  assert.equal(await crumb(whole, { refresh: true }), "刷新后的全局名");
  assert.equal(await crumb(pc), "刷新后的全局名");
  assert.equal(await crumb(pc, { project: "P", snapshotId: intersection.snapshotId }), "全局代表");
});

test("root lists only hosts, while mixed root search sorts matching hosts and conversations together", async t => {
  const { list, note } = setup(t, [
    { userTitle: "命中1" }, { clients: ["命中10"] }, { userTitle: "命中3" }, { clients: ["命中2"] }, {},
  ]);
  note(0, ["A"]);
  note(1);
  note(2, ["B"]);
  note(3);
  note(4);
  for (const order of ["asc", "desc"]) {
    for (const sortBy of ["name", "activity", "count"]) {
      const args = { ...folders, nodeId: "root", sortBy, order, limit: 2 };
      const first = await list(args);
      const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
      for (const page of [first, second]) {
        assert.deepEqual(page.groupCounts, { custom: 0, clients: 3, conversations: 0, unlinked: 0 });
      }
      const entries = [...first.items, ...second.items];
      assert.ok(entries.every(row => row.kind === "client" && row.group === "clients"));
      assert.equal(second.nextOffset, null);
      if (sortBy === "name") {
        assert.deepEqual(entries.filter(i => i.client !== "agy").map(i => i.name),
          order === "asc" ? ["命中2", "命中10"] : ["命中10", "命中2"]);
      }
    }
  }
  const mixed = await list({ ...folders, ...byName, query: "命中" });
  assert.deepEqual(mixed.groupCounts, { custom: 0, clients: 2, conversations: 2, unlinked: 0 });
  assert.deepEqual(mixed.items.map(i => i.name), ["命中1", "命中2", "命中3", "命中10"]);
});

test("folder terms can span the displayed name or alias and the same conversation ID", async t => {
  const { list, note, vault } = setup(t, [
    { projects: ["Blue summer"] }, { userTitle: "Blue cover" }, { userTitle: "Green" }, { userTitle: "Blue" },
  ]);
  note(0, ["summer-1"]);
  note(1, ["summer-2"]);
  note(2, ["summer-3"]);
  note(3, ["other"]);
  fs.writeFileSync(path.join(vault.root, "conversation-aliases.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, entries: [{ conversationId: "summer-1", label: "Blue alias" }],
  }));
  const page = await list({ ...folders, ...byName, query: " summer\tBLUE  blue " });
  assert.deepEqual(page.items.map(row => row.name), ["Blue alias", "Blue cover"]);
  assert.equal(page.items[0].alias, "Blue alias");
  assert.equal((await list({ ...folders, query: "aliassummer" })).total, 0);
  assert.deepEqual((await list({ ...folders, query: "  " })).items, (await list(folders)).items);
});

test("host groupCounts count filtered folders, not members or page rows, and keep conversations contiguous", async t => {
  const { list, note } = setup(t, Array.from({ length: 7 }, (_, i) => ({
    projects: ["P"], tags: i === 6 ? [] : ["visible"],
  })));
  note(0, ["single"]);
  for (const i of [1, 2, 3]) note(i, ["triple"]);
  for (const i of [4, 5]) note(i);
  note(6, ["filtered"]);
  const { nodeId } = (await list(folders)).items[0];
  const args = { ...folders, nodeId, tag: "visible", sortBy: "count", order: "asc", limit: 1 };
  const first = await list(args);
  const next = offset => list({ ...args, snapshotId: first.snapshotId, offset });
  const pages = [first, await next(1), await next(2)];
  for (const page of pages) assert.deepEqual(page.groupCounts, { custom: 0, clients: 0, conversations: 2, unlinked: 1 });
  assert.deepEqual(pages.map(({ items: [item] }) => [item.group, item.count]),
    [["conversations", 1], ["conversations", 3], ["unlinked", 2]]);
  assert.deepEqual((await list({ ...args, tag: "absent" })).groupCounts, { custom: 0, clients: 0, conversations: 0, unlinked: 0 });
  assert.equal((await list({ ...all, nodeId })).groupCounts, undefined);
});

test("shared images retain per-host sessions, scoped hits, unlinked membership and distinct short IDs", async t => {
  const same = "equal-id-1234";
  const { list, note, keys } = setup(t, [
    { clients: ["agy", "codex", "cli"] }, { clients: ["codex"] }, { clients: [] },
  ]);
  note(0, [same, { client: "codex", conversationId: same }, { client: "cli" }], [
    { ...obs(same, "needle-private"), client: "codex" }, obs(same, "visible"),
  ]);
  note(1, [{ client: "codex" }]);
  note(2, []);
  const top = await list({ ...folders, ...byName }, same);
  assert.deepEqual(top.items.map(row => [row.name, row.current, row.count]),
    [["Antigravity", true, 2], ["CLI", false, 1], ["Codex", false, 2]]);
  const [agy, cli, codex] = top.items;
  for (const query of ["AGY", "Antigravity"]) {
    assert.deepEqual((await list({ ...folders, query })).items.map(row => row.nodeId), [agy.nodeId]);
  }
  assert.deepEqual((await list({ ...folders, client: " CoDeX " })).items.map(row => row.nodeId), [codex.nodeId]);
  const hits = (await list({ ...folders, query: same }, same)).items;
  assert.equal(hits.length, 2);
  assert.equal(new Set(hits.map(row => row.nodeId)).size, 2);
  assert.deepEqual(hits.map(row => [row.client, row.shortId, row.current]).sort(),
    [["agy", "equal-id", true], ["codex", "equal-id", false]]);
  assert.equal((await list({ ...folders, query: same, client: "agy" })).total, 1);
  assert.deepEqual(shas(await list({}, same)), [keys[0]]);
  assert.equal((await list(deep, same)).total, 0);
  for (const { client, nodeId } of hits) {
    const page = await list({ ...all, ...deep, nodeId });
    assert.deepEqual(shas(page), client === "codex" ? [keys[0]] : []);
    assert.equal(page.breadcrumbs[1].client, client);
  }
  assert.equal((await list({ ...folders, query: "unlinked" })).total, 3);
  for (const [host, key] of [[agy, keys[2]], [codex, keys[1]], [cli, keys[0]]]) {
    const children = await list({ ...folders, nodeId: host.nodeId });
    const unlinked = children.items.find(row => row.kind === "unlinked");
    assert.equal(unlinked.client, host.client);
    assert.deepEqual(shas(await list({ ...all, nodeId: unlinked.nodeId })), [key]);
  }
});

test("current scope always issues the host crumb, including before linking on a new host", async t => {
  const { list, rpc } = setup(t, []);
  const start = await list({});
  assert.deepEqual(start.breadcrumbs.map(row => row.kind), ["root", "client"]);
  assert.equal(start.breadcrumbs[1].client, "agy");
  assert.equal(start.conversationScoped, false);
  const next = await list({}, "linked");
  assert.deepEqual(next.breadcrumbs, start.breadcrumbs);
  assert.equal(next.conversationScoped, true);
  assert.equal((await rpc({ snapshotId: start.snapshotId }, "linked")).error.code, -32602);
  const parent = await list({ ...folders, nodeId: start.breadcrumbs[1].nodeId });
  assert.equal(parent.nodeMissing, undefined);
  assert.equal(parent.total, 0);
});

test("folder rollups deduplicate shared images, isolate host facets and reuse note links across moves", async t => {
  const { list, vault, note, keys } = setup(t, [
    { clients: ["agy", "codex"] }, { clients: ["codex"] }, { clients: ["codex"] }, {}, {},
  ]);
  const latest = "2026-12-27T12:00:00.000Z";
  const codex = { client: "codex", conversationId: "A" };
  note(0, ["A", { conversationId: "B", recordedAt: latest }, codex, "hosted"]);
  note(1, [codex]);
  // No note for image 2: it must still count toward the Codex inbox.
  note(3);
  note(4, ["free"]);
  await list(folders);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  vault.withLock(() => {
    const shared = createCustomFolderLocked(vault.root, { name: "Shared", expectedFolderRevision: 0 });
    const local = createCustomFolderLocked(vault.root, { name: "Local", parentClient: "agy", expectedFolderRevision: 1 });
    moveConversationsLocked(vault.root, { targetFolderId: shared.folderId, expectedFolderRevision: 2,
      conversations: [codex, { client: "agy", conversationId: "A" }, { client: "agy", conversationId: "B" }] });
    moveConversationsLocked(vault.root, { targetFolderId: local.folderId, expectedFolderRevision: 3,
      conversations: [{ client: "agy", conversationId: "hosted" }] });
  });
  const top = await list({ ...folders, ...byName });
  assert.deepEqual(top.groupCounts, { custom: 1, clients: 2, conversations: 0, unlinked: 0 });
  assert.deepEqual(top.items.map(i => [i.name, i.count]), [["Shared", 2], ["Antigravity", 3], ["Codex", 1]]);
  const [shared, agyHost, codexHost] = top.items;
  assert.equal(shared.conversationCount, 3);
  assert.equal(shared.activity, latest);
  assert.deepEqual(shas({ items: shared.covers }), keys.slice(0, 2));
  for (const [host, expected] of [[agyHost, [keys[0], keys[3], keys[4]]], [codexHost, [keys[2]]]]) {
    assert.deepEqual(shas(await list({ ...all, nodeId: host.nodeId })), expected);
  }
  for (const [client, count, conversations] of [["agy", 1, 2], ["codex", 2, 1]]) {
    const [row] = (await list({ ...folders, client })).items;
    assert.deepEqual([row.nodeId, row.count, row.conversationCount], [shared.nodeId, count, conversations]);
    assert.equal((await list({ ...folders, nodeId: shared.nodeId, client })).total, conversations);
  }
  const inside = await list({ ...folders, nodeId: agyHost.nodeId });
  assert.deepEqual(inside.items.map(i => i.group), ["custom", "conversations", "unlinked"]);
  assert.equal(inside.items[1].inCustomFolder, false);
  assert.equal((await list({ ...folders, query: "Local" })).items[0].nodeId, inside.items[0].nodeId);
  const assigned = (await list({ ...folders, nodeId: shared.nodeId })).items;
  assert.equal(assigned.length, 3);
  assert.ok(assigned.every(i => i.inCustomFolder && i.parentFolderNodeId === shared.nodeId));
  assert.equal(reads.mock.callCount(), 0);
});

test("empty folders keep their parent host reachable; deleted folders return its path for both views", async t => {
  const { vault, list, rpc } = setup(t, []);
  const start = await list({});
  assert.equal((await list(folders)).total, 0);
  const { folderId } = vault.withLock(() => createCustomFolderLocked(vault.root, {
    name: "Empty", parentClient: "codex", expectedFolderRevision: 0,
  }));
  assert.equal((await rpc({ snapshotId: start.snapshotId })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  const [host] = (await list(folders)).items;
  assert.equal(host.client, "codex");
  assert.equal(host.count, 0);
  assert.equal((await list({ ...all, nodeId: host.nodeId })).nodeMissing, undefined);
  const [empty] = (await list({ ...folders, nodeId: host.nodeId })).items;
  assert.deepEqual([empty.name, empty.count, empty.conversationCount, empty.covers, empty.activity], ["Empty", 0, 0, [], null]);
  assert.deepEqual((await list({ ...folders, query: "empty" })).items, [empty]);
  for (const facet of [{ tag: "other" }, { client: "codex" }, { project: "P" }, { noteStatus: "none" }]) {
    assert.equal((await list({ ...folders, query: "empty", ...facet })).total, 0);
  }
  for (const view of [folders, all]) assert.equal((await list({ ...view, nodeId: empty.nodeId })).nodeMissing, undefined);
  vault.withLock(() => deleteCustomFolderLocked(vault.root, { folderId, expectedFolderRevision: 1 }));
  for (const view of [folders, all]) {
    const page = await list({ ...view, nodeId: empty.nodeId });
    assert.equal(page.nodeMissing, true);
    assert.deepEqual(page.breadcrumbs.map(i => i.nodeId), ["root", host.nodeId]);
    assert.equal((await list({ ...view, nodeId: host.nodeId })).nodeMissing, true);
  }
});

test("a folder rename fences every dependent snapshot, not the unscoped image wall", async t => {
  const { vault, list, rpc, note } = setup(t, [{}, {}]);
  note(0, ["A"]);
  note(1, ["A"]);
  const { folderId } = vault.withLock(() => createCustomFolderLocked(vault.root, {
    name: "Original", expectedFolderRevision: 0,
  }));
  const [custom, host] = (await list(folders)).items;
  const [conversation] = (await list({ ...folders, nodeId: host.nodeId })).items;
  const plain = await list(all);
  const replays = [];
  for (const args of [{}, folders, { ...all, nodeId: conversation.nodeId },
    ...[host, custom].flatMap(({ nodeId }) => [{ ...folders, nodeId }, { ...all, nodeId }])]) {
    const page = await list(args, "A");
    assert.equal(page.folderRevision, 1);
    replays.push({ ...args, snapshotId: page.snapshotId });
  }
  vault.withLock(() => renameCustomFolderLocked(vault.root, { folderId, name: "Renamed", expectedFolderRevision: 1 }));
  for (const args of replays) {
    assert.equal((await rpc(args, "A")).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  }
  assert.deepEqual((await list({ ...all, snapshotId: plain.snapshotId })).items, plain.items);
  const [renamed] = (await list(folders)).items;
  assert.equal(renamed.name, "Renamed");
  assert.equal(renamed.nodeId, custom.nodeId);
});

test("issuing a full folder batch under pressure retains every token and active conversation proofs", async t => {
  t.after(configureCatalogForTest({ maxLibraryNodes: 1 }));
  const { vault, list, note } = setup(t, [{}]);
  note(0, ["A", "B"]);
  const inside = await childrenOf(list);
  const page = await list({ ...inside, limit: 1 });
  const batch = Array.from({ length: 256 }, (_, i) => ({ id: "fld_" + String(i).padStart(16, "0"), parentClient: null }));
  const ids = issueCustomFolderNodes(vault, batch.values());
  assert.deepEqual(ids.map(id => resolveCustomFolderNode(vault, id)), batch.map(folder => folder.id));
  assert.equal(resolveConversationNode(vault, page.items[0].nodeId).conversationId, page.items[0].conversationId);
  const next = await list({ ...inside, snapshotId: page.snapshotId, offset: 1 });
  assert.equal(resolveConversationNode(vault, next.items[0].nodeId).conversationId, next.items[0].conversationId);
});

test("cold search inside an issued host uses only the normalized index projection until deep hits are needed", async t => {
  const { list, keys, note, vault } = setup(t, [
    { clients: [" CoDeX "], userTitle: "focus" }, { clients: ["agy"], userTitle: "focus" }, { clients: [] },
  ]);
  note(0, [], [{ ...obs("dup", "needle from another host"), client: "agy" }]);
  const issuer = detailNodeIssuer(vault), nodeId = issuer.client("codex");
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  assert.deepEqual(shas(await list({ ...all, nodeId, query: "focus", refresh: true })), [keys[0]]);
  assert.deepEqual(shas(await list({ ...all, nodeId: issuer.client("agy") })), keys.slice(1));
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await list({ ...all, ...deep, nodeId })).total, 0);
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [keys[0]]);
});

test("P2-R01: a stalled continuation cannot revive a same-library snapshot evicted by 32 newer pages", async t => {
  const { list, rpc, note } = setup(t, [{}, {}]);
  note(0, [], [obs(null, "needle first")]);
  const sample = await fs.promises.open(note(1, [], [obs(null, "needle second")]), "r");
  const proto = Object.getPrototypeOf(sample);
  await sample.close();
  const args = { ...all, ...deep, limit: 1 };
  const first = await list(args);
  assert.equal(first.nextOffset, 1);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  // Pause the actual asynchronous note read, not a timer or an estimated I/O delay.
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const read = proto.read;
  t.mock.method(proto, "read", async function(...params) {
    entered();
    await resume;
    return read.apply(this, params);
  });
  const pending = rpc(next);
  let oldest;
  try {
    await started;
    oldest = await list(all);
    for (let i = 1; i < 32; i++) await list(all);
  } finally { release(); }
  assert.equal((await pending).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.equal((await rpc(next)).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.deepEqual((await list({ ...all, snapshotId: oldest.snapshotId })).items, oldest.items);
});

test("P2-09: library eviction skips in-flight builds and expires the idle victim's node-bearing snapshots", async t => {
  const { list, rpc, note, vault } = setup(t, [{ clients: ["agy"] }, { clients: ["codex"] }]);
  note(0, ["C"]);
  note(1);
  const page = await list({ ...folders, limit: 1 });
  const others = Array.from({ length: 8 }, () => fixture(t, [{}]));
  const pressure = () => { for (const other of others) appIndex(other.vault); };
  const original = IrisVault.prototype.loadNoteDoc;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...args) {
    pressure(); // while the forced build is actively reading its membership
    return original.apply(this, args);
  });
  const inFlight = await list({ ...folders, refresh: true });
  assert.equal(reads.mock.callCount(), 2);
  reads.mock.restore();
  assert.equal(inFlight.items[0].nodeId, page.items[0].nodeId);
  assert.equal((await list({ ...folders, snapshotId: page.snapshotId, offset: 1 })).total, 2);
  pressure();
  const renewed = await list(folders);
  assert.notEqual(renewed.items[0].nodeId, page.items[0].nodeId);
  const stale = await rpc({ ...folders, limit: 1, snapshotId: page.snapshotId, offset: page.nextOffset });
  assert.equal(stale.result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.equal((await list({ ...folders, nodeId: renewed.items[0].nodeId })).total, 1);
});

test("host sessions deduplicate CAS membership across projects and never trust a path or foreign node", async t => {
  const { list, note, keys, rpc } = setup(t, [
    { projects: ["P", "P", "P2", " "], userTitle: "共同图" }, { projects: ["P2"] },
    { projects: ["P"] }, {}, {}, {},
  ]);
  note(0, ["C", "C"], [obs("B", "other"), obs("C", "again")]);
  note(1, ["C"]);
  note(2);
  note(3, ["C", ""]);
  note(4, [" "]);
  note(5, [], [obs("A", "only observation")]);
  const top = await list({ ...folders, ...byName }, "C");
  assert.equal(top.total, 1);
  assert.deepEqual(top.items.map(i => [i.name, i.count, i.current]), [["Antigravity", 6, true]]);
  const [p] = top.items;
  const images = node => list({ ...all, nodeId: node.nodeId });
  const children = await list({ ...folders, nodeId: p.nodeId }, "C");
  assert.equal(children.total, 4);
  assert.deepEqual(children.items.filter(i => i.kind === "conversation").map(i => i.conversationId).sort(), ["A", "B", "C"]);
  assert.deepEqual(shas(await images(children.items.find(i => i.group === "unlinked"))), [keys[2], keys[4]]);
  const pc = children.items.find(i => i.conversationId === "C");
  assert.ok(pc.current);
  assert.equal(pc.count, 3);
  const page = await images(pc);
  assert.deepEqual(shas(page), [keys[0], keys[1], keys[3]]);
  assert.deepEqual(page.breadcrumbs.map(i => i.nodeId), ["root", p.nodeId, pc.nodeId]);
  assert.deepEqual(shas(await list({}, "C")), [keys[0], keys[1], keys[3]]);
  assert.deepEqual(shas(await list({})), []);
  assert.deepEqual(shas(await list({ ...all, project: "P" })), [keys[0], keys[2]]);
  assert.deepEqual((await list({ ...folders, project: "P" })).items.map(i => [i.name, i.count]), [["Antigravity", 2]]);
  assert.equal((await list({ ...all, project: "p" })).total, 0);
  assert.equal((await list({ ...all, nodeId: p.nodeId })).total, 6);
  assert.equal((await list({ ...all, nodeId: pc.nodeId, query: "共同" })).total, 1);
  assert.equal((await list({ ...folders, query: "共同" })).items.find(i => i.conversationId === "C").count, 3);
  assert.equal((await list({ ...folders, nodeId: p.nodeId, project: "P", query: "共同" })).items.find(i => i.conversationId === "C").count, 1);

  for (const args of [
    { ...all, nodeId: "../index.json" }, { ...all, nodeId: "a".repeat(24) }, { nodeId: p.nodeId }, { view: "folders" },
    { nodeId: "root" }, { ...folders, nodeId: pc.nodeId }, { ...all, sortBy: "activity" }, { ...folders, sortBy: "bytes" },
    { ...all, sortBy: "conversationActivity" }, { ...all, nodeId: p.nodeId, sortBy: "conversationActivity" },
    { ...folders, searchIn: "all", query: "x" }, { refresh: 1 }, { order: "ascending" }, { searchIn: "body" }, { conversationId: "C" },
    { ...folders, snapshotId: top.snapshotId, refresh: true }, { ...all, snapshotId: top.snapshotId },
  ]) assert.equal((await rpc(args, "C")).error.code, -32602, JSON.stringify(args));
  const other = fixture(t, [{}]);
  process.env.IRIS_VAULT = other.vault.root;
  assert.equal((await rpc({ ...all, nodeId: p.nodeId })).error.code, -32602);
  assert.equal((await rpc({ ...folders, ...byName, snapshotId: top.snapshotId }, "C")).error.code, -32602);
});

test("representative titles and stable covers, short-id collisions, local fallback dates and folder query by partial ID", async t => {
  const a = "12345678-aa", b = "12345678-ab", c = "other";
  const { list, keys, note } = setup(t, [
    { originalNames: ["image.png"] }, { aiTitle: "机器标题" }, { originalNames: ["有辨识度.png"] },
    { userTitle: "人工标题" }, { originalNames: ["IMG_2993.jpg"] },
    { originalNames: ["image.png", "clipboard.png", "截图.png", "Screenshot_20261224.png", "media_12.jpg", "IMG_1138.jpg",
      "2026-12-24.png", "2026-12-23T08-12-10.999Z.png"] },
    { originalNames: ["夏夜.png"] }, { userTitle: "截图.png", aiTitle: "分析标题" },
  ]);
  for (let i = 0; i < 5; i++) note(i, [a], [obs(a, "不应出现在目录", "2026-12-24T00:00:00.00" + i + "Z")]);
  note(5, [{ conversationId: b, recordedAt: "2026-03-15T12:00:00" }]);
  note(6, [c]);
  note(7, ["fourth"]);
  const inside = await childrenOf(list);
  const page = await list(inside, a);
  assert.ok(page.items.every(i => i.group === "conversations"));
  const first = page.items.find(i => i.conversationId === a);
  assert.equal(first.name, "人工标题");
  assert.equal(first.shortId, a);
  assert.ok(first.current);
  assert.equal(first.covers.length, 4);
  assert.deepEqual(first.covers.map(i => i.sha256), [keys[3], keys[4], keys[2], keys[1]]);
  assert.deepEqual(Object.keys(first.covers[0]).sort(), ["bytes", "exifOrientation", "format", "height",
    "nativePreviewEligible", "pixelOpsSupported", "sha256", "width"]);
  assert.doesNotMatch(JSON.stringify(page), /不应出现在目录|base64|blobRelPath|noteRelPath/);
  for (const sortBy of ["name", "count", "activity"]) {
    const sorted = await list({ ...inside, sortBy, order: "asc", refresh: true });
    assert.deepEqual(sorted.items.find(i => i.conversationId === a).covers, first.covers);
  }
  const dated = page.items.find(i => i.conversationId === b);
  assert.equal(dated.nameKey, "dated");
  assert.equal(dated.nameMs, Date.parse("2026-03-15T12:00:00Z"));
  const local = new Date(dated.nameMs);
  assert.equal(dated.name, "Conversation " + (local.getMonth() + 1) + "/" + local.getDate());
  assert.equal(page.breadcrumbs[0].nameKey, "library");
  assert.equal(first.nameKey, undefined);
  assert.equal(page.items.find(i => i.conversationId === c).name, "夏夜.png");
  assert.equal(page.items.find(i => i.conversationId === "fourth").name, "分析标题");
  assert.equal((await list({ ...folders, query: "345678" })).total, 2);
  assert.equal((await list({ ...folders, query: b })).total, 1);
});

test("bad, oversized, missing and pending notes stay unresolved, never unlinked; a manual refresh sees note-only repairs", async t => {
  const { vault, note, file, list, keys } = setup(t, [{}, {}, {}, {}, {}]);
  fs.writeFileSync(note(0), "{");
  fs.writeFileSync(note(1), Buffer.alloc(4 * 1024 * 1024 + 1));
  note(2);
  note(3, ["unknown"]);
  const pending = path.join(vault.pendingDir, keys[3] + ".json");
  fs.writeFileSync(pending, "unresolved");
  const load = t.mock.method(IrisVault.prototype, "loadIndex", () => assert.fail("implicit recovery"));
  const initial = await list(await childrenOf(list));
  assert.equal(initial.unresolvedCount, 4);
  assert.equal(initial.items.length, 1);
  assert.equal(initial.items[0].kind, "unlinked");
  assert.equal(initial.items[0].count, 1);
  assert.equal((await list(all)).total, 5);
  assert.equal((await list({}, "unknown")).total, 0);
  assert.equal(fs.readFileSync(pending, "utf8"), "unresolved");
  assert.ok(!fs.existsSync(vault.lockPath));
  assert.equal(load.mock.callCount(), 0);
  fs.unlinkSync(pending);
  assert.equal((await list({}, "unknown")).total, 1);
  assert.equal((await list(folders)).unresolvedCount, 3);
  assert.ok(!fs.existsSync(file(4)));
  note(0, ["repaired"]);
  assert.equal((await list(folders)).unresolvedCount, 3);
  assert.equal((await list({ ...folders, refresh: true })).unresolvedCount, 2);
  // Even five candidates can span multiple time slices. Only the last
  // page includes the cumulative skipped count for the entire fixture.
  let searched = await list({ ...all, ...deep });
  while (searched.nextOffset !== null) {
    assert.ok(searched.nextOffset > searched.offset);
    searched = await list({ ...all, ...deep, snapshotId: searched.snapshotId, offset: searched.nextOffset });
  }
  assert.equal(searched.scanned, keys.length);
  assert.equal(searched.scanComplete, true);
  assert.equal(searched.skipped, 2);
  assert.equal(searched.total, 0);
});

test("image order is global, millisecond-accurate, collated and stable both ways, with missing/invalid dates always last", async t => {
  const earlier = "2026-01-01T00:00:00.010Z", later = "2026-01-01T01:00:00.011+01:00";
  const rows = [
    { userTitle: "照片10", width: 5, bytes: 30, firstSeenAt: later, lastSeenAt: earlier, fileMtime: later },
    { aiTitle: "照片2", width: 3, bytes: 20, firstSeenAt: earlier, lastSeenAt: later, fileMtime: earlier },
    { originalNames: ["照片1"], width: 6, bytes: 10, firstSeenAt: undefined, lastSeenAt: null, fileMtime: "2026-02-30" },
    { userTitle: "照片1", width: 3, bytes: 20, firstSeenAt: "bad", lastSeenAt: "bad", fileMtime: null },
  ];
  const { list, keys, note } = setup(t, rows);
  for (let i = 0; i < 4; i++) note(i, [{ conversationId: "C", recordedAt: i ? earlier : later }], [obs("D", "other")]);
  for (const [sortBy, asc, desc] of [
    ["name", "2310", "0123"], ["bytes", "2130", "0132"], ["pixels", "1302", "2013"],
    ["firstSeenAt", "1023", "0123"], ["lastSeenAt", "0123", "1023"], ["fileMtime", "1023", "0123"],
    ["conversationActivity", "1230", "0123"],
  ]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      const opts = { sortBy, order, limit: 2 };
      const first = await list(opts, "C");
      assert.ok(Object.hasOwn(first.items[0], "firstSeenAt"));
      const second = await list({ ...opts, snapshotId: first.snapshotId, offset: first.nextOffset }, "C");
      assert.deepEqual([...shas(first), ...shas(second)], [...expected].map(i => keys[i]), sortBy + order);
      assert.equal(second.nextOffset, null);
      if (sortBy === "conversationActivity") continue;
      const wall = await list({ ...album("none"), sortBy, order });
      assert.deepEqual(shas(wall), [...expected].map(i => keys[i]));
      assert.ok(wall.items.every(item => item.groupKey === null && item.groupLabel === null));
      if (["firstSeenAt", "fileMtime"].includes(sortBy)) {
        const dates = await list({ ...album("date"), sortBy, order });
        assert.deepEqual(shas(dates), shas(wall));
        const valid = [Date.parse(earlier), Date.parse(later)];
        assert.deepEqual(dates.items.map(i => i.sortMs), [...(order === "asc" ? valid : valid.reverse()), null, null]);
      }
    }
  }
});

test("AND relevance leads explicit image sorts, stays inside project/size buckets and only breaks date ties", async t => {
  const early = "2026-01-01", mid = "2026-01-02", late = "2026-01-04";
  const { list, keys } = setup(t, [
    { userTitle: "amber", originalNames: ["blue.jpg"], projects: ["A"], firstSeenAt: late, bytes: 2_100_000 },
    { aiTitle: "blue", tags: ["amber"], projects: ["A"], firstSeenAt: mid, bytes: 500_000 },
    { userTitle: "amber", summary: "blue", projects: ["B"], firstSeenAt: late, bytes: 2_000_000 },
    { userTitle: "blue amber", projects: ["A", "B"], firstSeenAt: early, bytes: 2_000_000 },
    { aiTitle: "blue", originalNames: ["amber"], projects: ["A"], firstSeenAt: mid, bytes: 499_999 },
    { userTitle: "blue amber", projects: ["B"], firstSeenAt: null, bytes: 500_000 },
    { userTitle: "blue", projects: ["A"] },
    { userTitle: "amber blue", projects: ["B"], firstSeenAt: early, bytes: 2_120_000 },
  ]);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const unfiltered = await list(all);
  for (const searchIn of ["metadata", "all"]) {
    const cleared = await list({ ...all, query: " \t ", searchIn });
    assert.deepEqual(cleared.items, unfiltered.items);
    assert.equal(cleared.skipped, 0);
  }
  for (const [args, asc, desc] of [
    [{ ...all, sortBy: "bytes" }, "1537240", "7315204"],
    [{ ...album("none"), sortBy: "bytes" }, "1537240", "7315204"],
    [album("size"), "4153720", "7320154"],
    [album("date"), "3714205", "2014375"],
    [album("project"), "13043752"],
  ]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      if (!expected) continue;
      const page = await list({ ...args, order, query: " amber\tBLUE  blue " });
      assert.deepEqual(shas(page), [...expected].map(i => keys[i]), JSON.stringify({ args, order }));
      assert.ok(page.items.every(row => !("tier" in row || "missing" in row || "tokens" in row)));
    }
  }
  assert.equal(reads.mock.callCount(), 0);
});

test("album arguments are all-image only; the grouping is part of the snapshot identity", async t => {
  const { list, rpc, keys } = setup(t, [{ lastSeenAt: "2020-12-31" }, { firstSeenAt: "2020-12-31" }]);
  const legacy = await list(all);
  assert.deepEqual(shas(legacy), keys.toReversed());
  assert.ok("summary" in legacy.items[0] && !("sortMs" in legacy.items[0]));
  const dates = await list(album("date"));
  assert.deepEqual(shas(dates), keys);
  assert.deepEqual(shas(await list(album("none"))), keys);
  const { snapshotId } = dates;
  assert.deepEqual((await list({ ...album("date"), sortBy: "firstSeenAt", order: "desc", snapshotId })).items, dates.items);
  for (const args of [
    { ...album("date"), scope: "conversation" }, { groupBy: "project" }, { ...folders, groupBy: "date" },
    { ...album("none"), nodeId: "root" }, { ...album("size"), nodeId: "a".repeat(24) }, album("unknown"),
    { ...album("date"), sortBy: "lastSeenAt" }, { ...album("size"), sortBy: "pixels" },
    { ...album("project"), sortBy: "firstSeenAt" }, { ...album("project"), order: "desc" },
    { ...album("none"), sortBy: "conversationActivity" }, { ...all, sortBy: "project" },
    { ...album("none"), snapshotId }, { ...all, sortBy: "firstSeenAt", snapshotId },
    { ...album("date"), snapshotId: legacy.snapshotId }, { ...album("date"), order: "asc", snapshotId },
  ]) assert.equal((await rpc(args)).error?.code, -32602, JSON.stringify(args));
});

test("size uses decimal inclusive thresholds, global byte ordering and SHA ties before pagination", async t => {
  const sizes = [499999, 500000, 1999999, 2000000, 2000001, 499998, 500000, 2000000];
  const { list, keys } = setup(t, sizes.map(bytes => ({ bytes })));
  for (const [options, expected] of [[{}, "43721605"], [{ sortBy: "bytes", order: "asc" }, "50162374"]]) {
    const args = { ...album("size"), ...options, limit: 3 };
    const page = await list(args);
    const rows = [...page.items];
    for (const offset of [3, 6]) rows.push(...(await list({ ...args, offset, snapshotId: page.snapshotId })).items);
    assert.deepEqual(rows.map(i => i.sha256), [...expected].map(i => keys[i]));
    for (const i of rows) {
      assert.deepEqual([i.groupKey, i.groupLabel, i.sortMs], i.bytes < 500000 ? ["small", "Small", null] :
        i.bytes < 2000000 ? ["medium", "Medium", null] : ["large", "Large", null]);
    }
  }
});

test("project display rows are independent, naturally sorted, terse and distinct from the null bucket", async t => {
  const { list, keys } = setup(t, [
    { projects: ["项目10", "项目2", "项目10"], firstSeenAt: "2020-01-01", userTitle: "共享图" },
    { projects: ["项目2"] }, { projects: ["项目2", "项目10"] }, { projects: ["未标记项目"] },
    { projects: [] }, { projects: [" ", ""] }, { projects: ["项目02"] },
  ]);
  const args = album("project");
  const page = await list(args);
  assert.equal(page.total, 9);
  assert.deepEqual(shas(page), [..."361202045"].map(i => keys[i]));
  assert.deepEqual(page.items.map(i => i.groupLabel),
    ["未标记项目", "项目02", "项目2", "项目2", "项目2", "项目10", "项目10", "Unassigned", "Unassigned"]);
  const grouped = page.items.map(i => i.groupKey);
  assert.notEqual(grouped[0], grouped[7]);
  assert.equal(grouped[7], grouped[8]);
  assert.notEqual(grouped[4], grouped[6]);
  assert.equal(page.items[4].title, "共享图");
  for (const row of page.items) {
    for (const field of ["summary", "originalNames", "tags", "projects", "clients", "userTitle", "aiTitle"]) {
      assert.ok(!(field in row));
    }
  }
  const next = await list({ ...args, sortBy: "project", order: "asc", snapshotId: page.snapshotId, offset: 4, limit: 3 });
  assert.deepEqual(next.items, page.items.slice(4, 7));
  assert.equal(next.nextOffset, 7);
});

test("a many-project album paginates 48 display rows, not 48 unique SHA values", async t => {
  const many = Array.from({ length: 55 }, (_, i) => "组" + i);
  const { list } = setup(t, [{ projects: many }]);
  const first = await list(album("project"));
  assert.equal(first.total, 55);
  assert.equal(first.items.length, 48);
  assert.equal(first.nextOffset, 48);
  assert.deepEqual(first.items.map(i => i.groupLabel), many.slice(0, 48));
});

test("project deep search reads each SHA once across slices, concurrent continuations, duplicates and replay", async t => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ projects: ["P2", "P10"], summary: i === 3 ? "needle" : "" }));
  const { list, note, keys } = setup(t, rows);
  for (let i = 0; i < rows.length; i++) {
    const file = note(i, [], [obs(null, i < 2 ? "针".repeat(400) + "needle" : "unrelated")]);
    if (i < 3) continue;
    const doc = JSON.parse(fs.readFileSync(file));
    doc.image.bytes++;
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list({ ...args, refresh: true });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(first.totalCandidates, 10);
  const next = offset => list({ ...args, snapshotId: first.snapshotId, offset });
  const [second, twin] = await Promise.all([next(first.nextOffset), next(first.nextOffset)]);
  assert.deepEqual(second, twin);
  assert.equal(read.mock.callCount(), 2);
  const found = [...first.items, ...second.items];
  let page = second;
  while (page.nextOffset !== null) {
    assert.ok(page.nextOffset > page.offset);
    page = await next(page.nextOffset);
    found.push(...page.items);
  }
  assert.equal(page.total, 6);
  assert.equal(page.scanned, 10);
  assert.equal(page.skipped, 2);
  assert.deepEqual(found.map(i => i.sha256), [..."301301"].map(i => keys[i]));
  assert.deepEqual(found.map(i => i.groupLabel), ["P2", "P2", "P2", "P10", "P10", "P10"]);
  assert.equal(found[0].hit, undefined);
  assert.deepEqual(found[1].hit, found[4].hit);
  assert.notEqual(found[1].hit, found[4].hit);
  assert.ok(Buffer.byteLength(found[1].hit.text) <= 120 && found[1].hit.text.includes("needle"));
  assert.deepEqual((await next(0)).items, first.items);
  assert.deepEqual(read.mock.calls.map(c => c.arguments[0]), [..."30124"].map(i => keys[i]));
});

test("P2-03: cancel after the final project note read but before parsing; immediate retry does not reread disk", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{ projects: ["A", "B"] }, { projects: ["A", "B"] }]);
  note(0, [], [obs(null, "needle first")]);
  const file = note(1, [], [obs(null, "needle second" + "文".repeat(1000))]);
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list(args);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  const probe = await fs.promises.open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  const size = fs.statSync(file).size;
  let retry;
  const reads = t.mock.method(proto, "read", async function(...params) {
    const result = await original.apply(this, params);
    if (!retry) {
      assert.equal(result.bytesRead, size);
      cancel("abort-final-read");
      retry = list(next);
    }
    return result;
  });
  assert.equal(await rpc(next, null, "abort-final-read"), null);
  const resumed = await retry;
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(shas(resumed), [keys[1]]);
  assert.deepEqual([resumed.scanned, resumed.total, resumed.skipped], [2, 2, 0]);
  assert.match(resumed.items[0].hit.text, /needle second/);
  assert.ok(Buffer.byteLength(resumed.items[0].hit.text) <= 120);
  const copies = await list({ ...next, offset: resumed.nextOffset, limit: 2 });
  assert.deepEqual(shas(copies), keys);
  assert.deepEqual(copies.items[1].hit, resumed.items[0].hit);
  assert.equal(reads.mock.callCount(), 1);
});

test("cancelling after a project note is parsed and immediately retrying does not read it again", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{ projects: ["A", "B"] }, { projects: ["A", "B"] }]);
  note(0, [], [obs(null, "needle first")]);
  note(1, [], [obs(null, "needle second")]);
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list(args);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  const original = IrisVault.prototype.loadNoteDoc;
  let retry;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...params) {
    const doc = original.apply(this, params);
    // Abort before the asynchronous handle.close() can finish.
    if (!retry) {
      cancel("abort-project");
      retry = list(next);
    }
    return doc;
  });
  assert.equal(await rpc(next, null, "abort-project"), null);
  assert.deepEqual(shas(await retry), [keys[1]]);
  assert.equal(reads.mock.callCount(), 1);
});

test("only terse App rows carry bounded name hints; explicit titles, stored order and later meaningful names survive", async t => {
  const screenshot = "Screenshot 2026-12-25 at 6.30.15 PM.png";
  const { list, vault, keys, query } = setup(t, [
    { userTitle: "image.png", originalNames: [screenshot] },
    { aiTitle: "image.png", originalNames: ["real.png"] },
    { originalNames: ["image.png", screenshot] },
    { originalNames: [screenshot, "image.png"] },
    { originalNames: ["image.png", "payment-error.png"], seenCount: 12 },
    {},
  ]);
  const before = fs.readFileSync(vault.indexPath);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const full = await list(all);
  const overview = await list(album("none"));
  assert.deepEqual(overview.items.map(i => i.pillNameHint), [
    { title: "image.png", nameKind: "name" },
    { title: "image.png", nameKind: "name" },
    { title: "image.png", nameKind: "clipboard" },
    { title: screenshot, nameKind: "screenshot" },
    { title: "payment-error.png", nameKind: "name", filenameTitle: true },
    { title: keys[5].slice(0, 12), nameKind: "sha" },
  ]);
  assert.ok(overview.items.every(i => !("originalNames" in i) && !("userTitle" in i) && !("aiTitle" in i)));
  assert.ok(full.items.every(i => !("pillNameHint" in i)));
  for (const { items } of [full, overview]) assert.deepEqual(items.map(i => i.seenCount), [1, 1, 1, 1, 12, 1]);
  assert.equal(reads.mock.callCount(), 0);
  const model = query({ fields: ["title", "originalNames"] });
  assert.deepEqual(model.items.map(i => i.title), full.items.map(i => i.title));
  assert.deepEqual(model.items.map(i => i.title), overview.items.map(i => i.title));
  assert.deepEqual(model.items.map(i => i.originalNames), full.items.map(i => i.originalNames));
  assert.doesNotMatch(JSON.stringify(model), /pillNameHint|filenameTitle/);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("compact directory and overview rows keep name provenance and valid times without leaking the originals", async t => {
  const epoch = "1970-01-01T00:00:00." + "0".repeat(270000) + "Z";
  const { list } = setup(t, [
    { firstSeenAt: epoch, userTitle: "image.png", originalNames: ["meaningful.png"], seenCount: 17 },
    { firstSeenAt: "2026-02-30", fileMtime: epoch, originalNames: ["image.png"], seenCount: 43 },
  ]);
  for (const args of [all, album("none")]) {
    const first = await list(args);
    assert.equal(first.nextOffset, 1);
    const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
    assert.equal(second.nextOffset, null);
    const [manual, paste] = [...first.items, ...second.items];
    assert.deepEqual([manual.seenCount, paste.seenCount], [17, 43]);
    for (const item of [manual, paste]) {
      assert.equal(item.truncated, true);
      assert.equal(item.title, "image.png");
      assert.ok(!("originalNames" in item) && !("userTitle" in item));
    }
    assert.deepEqual(manual.pillNameHint, { title: "image.png", nameKind: "name" });
    assert.deepEqual(paste.pillNameHint, { title: "image.png", nameKind: "clipboard" });
    assert.equal(manual.firstSeenAt, new Date(0).toISOString());
    assert.equal(paste.firstSeenAt, null);
    assert.equal(paste.fileMtime, new Date(0).toISOString());
  }
});

test("oversized rows retain the selected filename provenance and count without expanding the wire budget", async t => {
  const { list, vault } = setup(t, [{ originalNames: ["image.png", "011.PNG"],
    seenCount: 21, fileMtime: "2024-01-01T00:00:00." + "0".repeat(270000) + "Z" }]);
  const before = fs.readFileSync(vault.indexPath);
  for (const args of [all, album("none"), album("project")]) {
    const [row] = (await list(args)).items;
    assert.equal(row.truncated, true);
    assert.equal(row.seenCount, 21);
    assert.deepEqual(row.pillNameHint, { title: "011.PNG", nameKind: "name", filenameTitle: true });
    assert.ok(!("originalNames" in row));
  }
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("oversized album rows retain distinct stable group identity, title and preview eligibility", async t => {
  const prefix = "项目".repeat(1000);
  const { list } = setup(t, [{ projects: [prefix + "1", prefix + "2"], bitDepth: 8, interlace: 0, exifOrientation: 1,
    userTitle: "相同的超长标题".repeat(30000), summary: "大".repeat(200000) }]);
  const args = album("project");
  const first = await list(args);
  assert.equal(first.nextOffset, 1);
  const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.notEqual(first.items[0].groupKey, second.items[0].groupKey);
  for (const page of [first, second]) {
    const [item] = page.items;
    assert.equal(item.truncated, true);
    assert.match(item.title, /^相同的超长标题/);
    assert.deepEqual(item.pillNameHint, { title: item.title, nameKind: "name" });
    assert.ok(Buffer.byteLength(item.pillNameHint.title) <= 640);
    assert.match(item.pillNameHint.title, /…$/);
    assert.equal(item.pixelOpsSupported, true);
    assert.equal(typeof item.browserPreviewEligible, "boolean");
    assert.ok(!("projects" in item) && !("summary" in item));
  }
  assert.deepEqual((await list(args)).items, first.items);
});

test("a pending intent appearing during aggregation invalidates the just-read associations before publication", async t => {
  const { list, vault, keys, note } = setup(t, [{}, {}]);
  note(0, ["changed"]);
  note(1);
  const intent = path.join(vault.pendingDir, keys[0] + ".json");
  const original = IrisVault.prototype.loadNoteDoc;
  t.mock.method(IrisVault.prototype, "loadNoteDoc", function(sha, options) {
    const doc = original.call(this, sha, options);
    if (sha === keys[0]) fs.writeFileSync(intent, "{}");
    return doc;
  });
  const result = await list(await childrenOf(list));
  assert.equal(result.unresolvedCount, 1);
  assert.deepEqual(result.items.map(i => [i.group, i.count]), [["unlinked", 1]]);
  assert.ok(fs.existsSync(intent) && !fs.existsSync(vault.lockPath));
});

test("24/48 page defaults and the actual 256 KiB frame cap apply before returning repeatable folder pages", async t => {
  const { list, note, keys } = setup(t, Array.from({ length: 55 }, (_, i) => ({ userTitle: "会话" + i })));
  for (let i = 0; i < keys.length; i++) note(i, [String(i).padStart(8, "0") + "a".repeat(3600)]);
  const images = await list(all);
  assert.equal(images.items.length, 48);
  assert.equal(images.nextOffset, 48);
  const inside = await childrenOf(list);
  const first = await list(inside);
  assert.equal(first.items.length, 24);
  assert.equal(first.nextOffset, 24);
  const next = await list({ ...inside, offset: first.nextOffset, snapshotId: first.snapshotId });
  assert.equal(next.items[0].name, "会话24");
  const bounded = await list({ ...inside, limit: 100 }, null, "长".repeat(40000));
  assert.ok(bounded.items.length > 0 && bounded.items.length < bounded.total);
  assert.equal(bounded.nextOffset, bounded.items.length);
  assert.deepEqual((await list({ ...inside, snapshotId: first.snapshotId })).items, first.items);
});

test("folder sort uses all candidates, not just the current page; equal counts break on collated name before SHA", async t => {
  const { list, note } = setup(t, [
    { clients: ["宿主10"], lastSeenAt: "2026-12-20" }, { clients: ["宿主2"], lastSeenAt: "2026-12-21" },
    { clients: ["宿主2"], lastSeenAt: "2026-12-22" }, { clients: ["宿主1"], lastSeenAt: "invalid" },
  ]);
  for (let i = 0; i < 4; i++) note(i);
  for (const [sortBy, asc, desc] of [["count", "012", "201"], ["name", "021", "120"], ["activity", "120", "210"]]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      const args = { ...folders, sortBy, order, limit: 1 };
      const page = await list(args);
      const names = [page.items[0].name];
      for (const offset of [1, 2]) names.push((await list({ ...args, snapshotId: page.snapshotId, offset })).items[0].name);
      assert.deepEqual(names, [...expected].map(i => ["宿主1", "宿主10", "宿主2"][i]));
    }
  }
});

test("conversation deep search only reads matching observations, returns one UTF-8 bounded excerpt and preserves metadata hits", async t => {
  const { list, note, keys } = setup(t, [{ projects: ["P"] }, { projects: ["P"] }, { summary: "needle from metadata" }]);
  note(0, ["A"], [obs("B", "needle-private"), obs("a", "needle-wrong-case"), obs(null, "needle-null")]);
  note(1, [], [obs("A", "needle-old"), obs("A", "中".repeat(80) + "Needle-visible" + "文".repeat(100)), obs("B", "needle-private")]);
  note(2, ["A"]);
  const p = (await list(folders)).items.find(i => i.kind === "client");
  const a = (await list({ ...folders, nodeId: p.nodeId })).items.find(i => i.conversationId === "A");
  const local = await list({ ...all, nodeId: a.nodeId, project: "P", ...deep }, "B");
  assert.deepEqual(shas(local), [keys[1]]);
  const { hit } = local.items[0];
  assert.equal(hit.id, "obs_1");
  assert.ok(Buffer.byteLength(hit.text) <= 120);
  assert.match(hit.text, /Needle-visible/);
  assert.doesNotMatch(hit.text, /private|�/);
  assert.deepEqual(shas(await list(deep, "A")), [keys[2], keys[1]]);
  assert.deepEqual(shas(await list({ ...all, nodeId: p.nodeId, project: "P", ...deep })), [keys[0], keys[1]]);
  assert.equal((await list({ ...all, query: "needle" })).total, 1);
  assert.equal((await list({ ...all, ...deep })).total, 3);
  assert.equal((await list(deep)).total, 0);
});

test("deep AND combines eligible observations only, retaining the newest contributing crop or metadata hit", async t => {
  const { list, note, keys } = setup(t, [
    { summary: "amber", width: 2600 }, { userTitle: "amber" }, { tags: ["amber", "blue", "violet"] },
    { userTitle: "amber" },
  ]);
  note(0, ["A"], [obs("A", "violet"), { ...obs("A", "blue crop"), level: "verified-1:1",
    region: { x: 0, y: 0, w: 3, h: 4 }, cropEvidence: "covered" }, obs("A", "amber"), obs("B", "violet blue")]);
  note(1, ["A"], [obs("A", "blue"), obs("a", "violet"), obs(null, "violet"), obs("B", "violet")]);
  note(2, ["A"], [obs("A", "blue"), obs("A", "amber"), obs("B", "violet")]);
  note(3, ["A"], [obs("A", "blue")]);
  async function hits(scope, host) {
    const args = { scope, query: "amber blue violet", searchIn: "all", limit: 1 };
    const items = [];
    let page = await list(args, host);
    for (;;) {
      items.push(...page.items);
      if (page.nextOffset === null) return items;
      page = await list({ ...args, snapshotId: page.snapshotId, offset: page.nextOffset }, host);
    }
  }
  const scoped = await hits("conversation", "A");
  assert.deepEqual(scoped.map(row => row.sha256), [keys[2], keys[0]]);
  assert.deepEqual(scoped.map(row => row.hit), [
    { id: "obs_1", text: "amber" }, { id: "obs_1", text: "blue crop", cropEvidence: "covered" },
  ]);
  const unscoped = await hits("all");
  assert.deepEqual(unscoped.map(row => row.sha256), [keys[2], keys[0], keys[1]]);
  assert.deepEqual(unscoped[1].hit, { id: "obs_3", text: "violet blue" });
  assert.deepEqual(unscoped[2].hit, { id: "obs_3", text: "violet" });
});

test("same-process writes invalidate only their SHA; metadata snapshots survive writes, not host changes or expiry", async t => {
  let tick = 1;
  t.after(configureCatalogForTest({ monotonicNow: () => tick }));
  const { dir, vault, list, rpc } = setup(t, []);
  const ingest = i => {
    const file = path.join(dir, i + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width: i, height: 2 })));
    return vault.ingestFile(file, { conversationId: "A", aiTitle: "图" + i });
  };
  ingest(1);
  const second = ingest(2);
  const opts = { ...byName, limit: 1 };
  const start = await list(opts, "A");
  const next = { ...opts, snapshotId: start.snapshotId, offset: 1 };
  assert.equal((await list(next, "A")).items[0].title, "图2");
  vault.appendNote(second.sha256, { conversationId: "B", level: "overview", content: "note", aiTitle: "新标题" });
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  assert.deepEqual(shas(await list({}, "B")), [second.sha256]);
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [second.sha256]);
  assert.equal((await list(next, "A")).items[0].title, "图2");
  assert.equal((await rpc(next, "B")).error.code, -32602);
  let wall = Date.now() + 900_000;
  t.mock.method(Date, "now", () => wall);
  tick += 299_999;
  assert.equal((await list(next, "A")).items[0].title, "图2");
  wall -= 1_800_000;
  tick += 300_000; // expiry is inclusive, measured from the successful replay
  assert.equal((await rpc(next, "A")).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("catalog byte pressure after raw load and association build evicts idle libraries, never the active one", async t => {
  t.after(configureCatalogForTest({ maxLibraryBytes: 32 * 1024 }));
  const { list, rpc, note, vault } = setup(t, [{}]);
  note(0, ["C".repeat(40_000)]);
  const first = await list(all);
  const large = fixture(t, [{ summary: "大".repeat(40_000) }]).vault;
  const index = appIndex(large);
  assert.equal(appIndex(large), index);
  assert.equal((await rpc({ ...all, snapshotId: first.snapshotId })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  const small = fixture(t, [{}]).vault;
  const before = appIndex(small);
  appIndex(vault);
  assert.equal(appIndex(small), before);
  const built = await list(folders);
  assert.equal(built.total, 1);
  assert.equal((await list({ ...folders, snapshotId: built.snapshotId })).items[0].nodeId, built.items[0].nodeId);
  assert.notEqual(appIndex(small), before);
});

test("a cold navigation pins its active node and library even with no evictable library", async t => {
  t.after(configureCatalogForTest({ maxLibraries: 1, maxLibraryNodes: 1 }));
  const { list, vault, note } = setup(t, [{}]);
  const other = fixture(t, [{}]).vault;
  note(0, ["A"]);
  const active = detailNodeIssuer(vault).conversation("agy", "A");
  const original = IrisVault.prototype.loadNoteDoc;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...args) {
    appIndex(other); // one in-flight and one active library: no legal victim
    detailNodeIssuer(vault).conversation("agy", "pressure");
    return original.apply(this, args);
  });
  const page = await list({ ...all, nodeId: active });
  assert.equal(reads.mock.callCount(), 1);
  reads.mock.restore();
  assert.equal(page.breadcrumbs.at(-1).nodeId, active);
  assert.deepEqual(resolveConversationNode(vault, active), { client: "agy", conversationId: "A" });
});

test("snapshot admission delivers an oversized candidate once without evicting healthy snapshots", async t => {
  t.after(configureCatalogForTest({ maxSnapshots: 1, maxSnapshotBytes: 32 * 1024 }));
  const { list, rpc } = setup(t, [{ tags: ["small"] }, { summary: "大".repeat(40_000) }]);
  const filtered = { ...all, tag: "small" };
  const first = await list(filtered);
  const large = await list({ ...all, limit: 1 });
  assert.equal(large.nextOffset, 1);
  const replay = { ...filtered, snapshotId: first.snapshotId };
  assert.deepEqual((await list(replay)).items, first.items);
  assert.equal((await rpc({ ...all, snapshotId: large.snapshotId, offset: 1 })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  await list(filtered);
  assert.equal((await rpc(replay)).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("combined snapshot bytes evict the least recently replayed page before the count cap", async t => {
  t.after(configureCatalogForTest({ maxSnapshots: 8, maxSnapshotBytes: 48 * 1024 }));
  const { list, rpc } = setup(t, [{ summary: "x".repeat(9000) }]);
  const first = await list(all), second = await list(all);
  const replay = { ...all, snapshotId: first.snapshotId };
  await list(replay);
  await list(all);
  assert.deepEqual((await list(replay)).items, first.items);
  assert.equal((await rpc({ ...all, snapshotId: second.snapshotId })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("project decisions and hit strings refresh the snapshot budget after a successful scan", async t => {
  t.after(configureCatalogForTest({ maxSnapshotBytes: 48 * 1024, monotonicNow: () => 0 }));
  const { list, rpc, note } = setup(t, Array.from({ length: 16 }, () => ({ projects: ["P"] })));
  for (let i = 0; i < 16; i++) note(i, [], [{ ...obs(null, "needle " + "x".repeat(120)), id: "s".repeat(512) }]);
  const args = { ...album("project"), ...deep };
  const first = await list({ ...args, limit: 1 });
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  assert.equal(first.scanned, 1);
  const last = await list(next);
  assert.equal(last.items.length, 15);
  assert.equal(last.items[0].hit.id.length, 512);
  assert.equal((await rpc(next)).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("detail response keeps every issued token through delivery under node pressure", async t => {
  t.after(configureCatalogForTest({ maxLibraryNodes: 1 }));
  const { list, vault, note } = setup(t, [{}]);
  note(0, ["A", "B"]);
  const issue = detailNodeIssuer(vault).conversation;
  const ids = [issue("agy", "A"), issue("agy", "B")];
  const pages = await Promise.all(ids.map(nodeId => list({ ...all, nodeId })));
  assert.deepEqual(pages.map(page => page.total), [1, 1]);
});

test("node LRU touches on issue, freeze and alias resolution; pruning drops both directions", async t => {
  t.after(configureCatalogForTest({ maxLibraryNodes: 2, maxSnapshots: 1 }));
  const { list, rpc, vault, note } = setup(t, [{}]);
  note(0, ["A", "B", "C"]);
  const issue = id => detailNodeIssuer(vault).conversation("agy", id);
  const a = issue("A"), b = issue("B");
  assert.equal(issue("A"), a);
  const c = issue("C");
  assert.equal((await rpc({ ...all, nodeId: b })).error.code, -32602);
  assert.equal((await list({ ...all, nodeId: a })).total, 1);
  await list(all); // retire A's snapshot, which also pinned its host parent
  assert.equal(issue("A"), a); // keep A newer than its host breadcrumb
  const renewedB = issue("B");
  assert.notEqual(renewedB, b);
  assert.equal((await rpc({ ...all, nodeId: c })).error.code, -32602);
  assert.deepEqual(resolveConversationNode(vault, a), { client: "agy", conversationId: "A" });
  assert.notEqual(issue("C"), c);
  assert.equal((await rpc({ ...all, nodeId: renewedB })).error.code, -32602);
  assert.equal(issue("A"), a);
});

test("node pressure protects live host rows, active navigation, breadcrumbs and conversation links", async t => {
  t.after(configureCatalogForTest({ maxLibraryNodes: 1, maxSnapshots: 1 }));
  const { list, vault, note } = setup(t, [{ clients: ["agy"] }, { clients: ["codex"] }]);
  note(0, ["C"]);
  note(1, [{ client: "codex", conversationId: "C" }]);
  const issue = id => detailNodeIssuer(vault).conversation("codex", id);
  const top = await list({ ...folders, ...byName, limit: 1 });
  issue("pressure-1");
  const page2 = await list({ ...folders, ...byName, snapshotId: top.snapshotId, offset: 1 });
  const host = page2.items[0].nodeId;
  const children = await list({ ...folders, nodeId: host });
  const child = children.items[0].nodeId;
  issue("pressure-2");
  const images = await list({ ...all, nodeId: child });
  assert.deepEqual(images.breadcrumbs.map(c => c.nodeId), ["root", host, child]);
  issue("pressure-3");
  assert.equal(issue("C"), child);
  assert.deepEqual(resolveConversationNode(vault, child), { client: "codex", conversationId: "C" });
  assert.equal((await list({ ...folders, nodeId: host })).items[0].nodeId, child);
});

test("monotonic 100ms slices and exact TTL need no sleep; restoring clears nodes, snapshots and overrides", async t => {
  let now = 0;
  const restore = configureCatalogForTest({ monotonicNow: () => now, snapshotTtlMs: 250, maxSnapshots: 1 });
  t.after(restore);
  const { list, rpc, note, vault } = setup(t, [{}, {}]);
  note(0, ["A"], [obs("A", "needle one")]);
  note(1, ["B"], [obs("B", "needle two")]);
  const original = IrisVault.prototype.loadNoteDoc;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...args) {
    now += 100;
    return original.apply(this, args);
  });
  const first = await list({ ...all, ...deep });
  assert.equal(first.scanned, 1);
  assert.equal(first.nextOffset, 1);
  assert.equal(reads.mock.callCount(), 1);
  now += 250;
  assert.equal((await rpc({ ...all, ...deep, snapshotId: first.snapshotId })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  const snapshot = await list(all);
  const id = detailNodeIssuer(vault).conversation("agy", "A");
  restore();
  assert.equal((await rpc({ ...all, snapshotId: snapshot.snapshotId })).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
  assert.equal((await rpc({ ...all, nodeId: id })).error.code, -32602);
  const fresh = await list(all);
  await list(all);
  now += 1_000_000;
  assert.deepEqual((await list({ ...all, snapshotId: fresh.snapshotId })).items, fresh.items);
});

test("hot thumbs reuse the raw projection, re-read a replaced index and verify even a same-size corrupt original", async t => {
  const { vault, dir, list } = setup(t, []);
  const file = path.join(dir, "test.png"), bytes = PNG.sync.write(new PNG({ width: 7, height: 4 }));
  fs.writeFileSync(file, bytes);
  const { sha256, blobPath } = vault.ingestFile(file);
  const read = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const get = () => getAppImage(vault, { sha256, tier: "thumb" });
  await list(folders);
  await get();
  await get();
  assert.equal(read.mock.callCount(), 1);
  const stat = fs.statSync(vault.indexPath), replacement = path.join(dir, "copy.json");
  fs.copyFileSync(vault.indexPath, replacement);
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, vault.indexPath);
  await get();
  assert.equal(read.mock.callCount(), 2);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(blobPath, bytes);
  await assert.rejects(get(), { code: "IMAGE_CORRUPT" });
});

test("P2-05: generated folder names match both Chinese and English displayed names without changing sort order", async t => {
  const march15 = "2026-03-15T10:00:00.000Z";
  const { list, note } = setup(t, [
    { originalNames: ["IMG_0001.png"], lastSeenAt: march15 },
    { originalNames: ["IMG_0002.png"], lastSeenAt: march15 },
  ]);
  note(0, [{ conversationId: "conv-dated", recordedAt: march15 }]);
  note(1, []);
  for (const query of ["未关联对话的本地图片", "Unlinked local images"]) {
    const res = await list({ ...folders, query });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].kind, "unlinked");
  }
  for (const query of ["3月15日的对话", "Conversation on March 15", "Conversation 3/15"]) {
    const res = await list({ ...folders, query });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].conversationId, "conv-dated");
  }
});
