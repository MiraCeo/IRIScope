import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { aliasKey, getAlias, readAliases } from "../src/conversation-aliases.mjs";
import { previewVault } from "../src/config.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import {
  read, all, missing, doc, rename, write, fingerprint, thread, manual, fixture, folders,
} from "./fixtures/conversation-aliases-fixtures.mjs";

async function hostFolders(list, client = "agy") {
  const root = await list(folders);
  const host = root.items.find(row => row.kind === "client" && row.client === client);
  return { ...folders, nodeId: host.nodeId };
}

test("inclusive 8192-entry and 4 MiB limits are enforced both on read and on the serialized write", t => {
  const { vault, file } = fixture(t);
  fs.mkdirSync(vault.root);
  const rows = Array.from({ length: 8192 }, (_, i) => ({ conversationId: String(i), label: "abc" }));
  fs.writeFileSync(file, doc(rows));
  assert.equal(readAliases(vault.root).entries.size, 8192);
  assert.throws(() => write(vault, thread, manual), { code: "ALIASES_LIMIT" });
  assert.equal(write(vault, "0", "updated").aliasRevision, 1);
  fs.writeFileSync(file, doc([...rows, { conversationId: "extra", label: "abc" }]));
  assert.equal(readAliases(vault.root).invalid, true);
  const bytes = 4 * 1024 * 1024;
  const big = rows.slice(0, 4096).map(({ conversationId }) => ({ conversationId: conversationId.padStart(980, "0"), label: "A" }));
  for (let i = 0, excess = bytes - Buffer.byteLength(doc(big)) - 1; excess > 0; i++) {
    const added = Math.min(excess, 79);
    big[i].label += "x".repeat(added);
    excess -= added;
  }
  fs.writeFileSync(file, doc(big) + "\n");
  assert.equal(fs.statSync(file).size, bytes);
  assert.equal(readAliases(vault.root).entries.size, big.length);
  assert.throws(() => write(vault, thread, manual), { code: "ALIASES_LIMIT" });
  fs.appendFileSync(file, " ");
  assert.equal(readAliases(vault.root).invalid, true);
});

test("folder and breadcrumb alias precedence preserves node IDs, projects, short IDs, membership, search and covers", async t => {
  const { vault, file, ingest, session, opts } = fixture(t);
  const standalone = ingest(1, { conversationId: thread, aiTitle: "AI fallback" });
  const a = ingest(2, { project: "P", conversationId: thread, aiTitle: "AI", userTitle: "Manual title" });
  const b = ingest(3, { project: "P", conversationId: thread });
  ingest(4, { conversationId: thread.toLowerCase() });
  const { list, call, failure } = session();
  const root = await list(folders);
  assert.equal(root.aliasRevision, 0);
  const inside = await hostFolders(list);
  const pc = (await list(inside)).items.find(row => row.conversationId === thread);
  assert.equal(pc.name, "Manual title");
  const prior = await list({ ...all, nodeId: pc.nodeId });
  assert.equal(prior.total, 3);
  const whole = pc.nodeId;
  assert.ok(!fs.existsSync(file));
  const renameFile = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) {
      assert.equal(fs.existsSync(opts.configPath + ".lock"), true);
      assert.equal(fs.existsSync(vault.lockPath), true);
    }
    renameFile(from, to);
  });
  const receipt = await call("manage", rename(pc.nodeId, "  " + manual + " "), '"\\长'.repeat(50000));
  assert.deepEqual(receipt, { ok: true, action: "setAlias", nodeId: pc.nodeId, label: manual, aliasRevision: 1, changed: true });
  assert.ok(spy.mock.calls.some(c => c.arguments[1] === file));
  assert.deepEqual([...readAliases(vault.root).entries], [[aliasKey("agy", thread), manual]]);
  assert.deepEqual(await failure("list", { ...folders, snapshotId: root.snapshotId }), { code: "SNAPSHOT_EXPIRED" });
  const updated = await list(inside);
  assert.equal(updated.aliasRevision, 1);
  assert.deepEqual(updated.items.find(i => i.nodeId === whole), { ...pc, name: manual, alias: manual });
  assert.equal(updated.items.find(i => i.conversationId === thread.toLowerCase()).name, "design-4.png");
  assert.equal((await list({ ...inside, project: "P" })).items[0].count, 2);
  const [match] = (await list({ ...folders, query: "private-alias" })).items;
  assert.equal(match.nodeId, whole);
  assert.equal(match.count, 3);
  assert.equal(match.name, manual);
  assert.equal((await list({ ...inside, query: thread })).items.find(i => i.nodeId === whole).name, manual);
  for (const [project, expected] of [["P", [a, b]], [undefined, [standalone, a, b]]]) {
    const nodeId = whole;
    const page = await list({ ...all, nodeId, ...(project && { project }) });
    assert.deepEqual(new Set(page.items.map(i => i.sha256)), new Set(expected));
    assert.equal(page.aliasRevision, 1);
    assert.deepEqual(page.breadcrumbs.at(-1), { kind: "conversation", client: "agy", nodeId, name: manual, alias: manual });
  }
  assert.deepEqual(await failure("manage", rename(whole, manual)), { code: "ALIAS_CONFLICT", aliasRevision: 1 });
  assert.equal((await call("manage", rename(whole, manual, 1))).changed, false);
  assert.equal((await list({ ...inside, snapshotId: updated.snapshotId })).aliasRevision, 1);
  assert.equal((await call("manage", rename(whole, "", 1))).aliasRevision, 2);
  assert.deepEqual((await list(inside)).items.find(row => row.nodeId === whole), pc);
  assert.equal((await list({ ...folders, query: manual })).total, 0);
});

test("only a live conversation node issued for this physical vault authorizes setAlias; never use the host as fallback", async t => {
  const { appResource, file, vault, other, ingest, session } = fixture(t);
  const sha = ingest(1, { conversationId: thread });
  ingest(2, { project: "P" });
  ingest(3);
  ingest(4, { conversationId: thread }, "other.png", other);
  const { list, app, failure } = session();
  const inside = await hostFolders(list);
  const nodes = (await list(inside)).items;
  const conversation = nodes.find(n => n.kind === "conversation");
  const peerList = session(other).list;
  const foreign = (await peerList(await hostFolders(peerList))).items[0];
  assert.deepEqual(nodes.map(n => n.kind), ["conversation", "unlinked"]);
  for (const nodeId of [inside.nodeId, nodes[1].nodeId, "q".repeat(24), foreign.nodeId]) {
    assert.deepEqual(await failure("manage", rename(nodeId, manual)), { code: "INVALID_ALIAS_NODE" });
  }
  const args = rename(conversation.nodeId, manual);
  for (const extra of [{ conversationId: thread }, { vaultDir: vault.root }, { nodeId: "root" }]) {
    assert.equal((await app("manage", { ...args, ...extra })).error.code, -32602);
  }
  assert.deepEqual(await failure("manage", { ...args, vaultEpoch: 2 }), { code: "VAULT_CHANGED" });
  appResource.file = "external.html";
  assert.equal((await app("open", {})).result._meta["agy-iris/governance"].aliases, 0);
  assert.deepEqual(await failure("manage", args), { code: "GOVERNANCE_DISABLED" });
  delete appResource.file;
  const note = vault.loadNoteDoc(sha);
  note.sources[0].conversationId = "replacement";
  vault.withLock(() => vault.saveNoteDoc(note));
  assert.deepEqual(await failure("manage", args), { code: "INVALID_ALIAS_NODE" });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(readAliases(other.root), missing);
});

test("reopening a conversation after its representative moved refreshes the member used to verify rename", async t => {
  const { vault, ingest, session } = fixture(t);
  const lead = ingest(1, { conversationId: thread, userTitle: "Initial representative" });
  const remaining = ingest(2, { conversationId: thread });
  const { list, call } = session();
  const [node] = (await list(await hostFolders(list))).items;
  assert.equal(node.covers[0].sha256, lead);
  const moved = vault.loadNoteDoc(lead);
  moved.sources[0].conversationId = "other";
  vault.withLock(() => vault.saveNoteDoc(moved));
  vault.rebuildIndex();
  const page = await list({ ...all, nodeId: node.nodeId });
  assert.deepEqual(page.items.map(i => i.sha256), [remaining]);
  await call("manage", rename(node.nodeId, manual, page.aliasRevision));
  assert.equal(getAlias(readAliases(vault.root), thread), manual);
});

test("a legacy conversation ID larger than a frame cannot strand a detail page or become a misleading partial ID", async t => {
  const { vault, ingest, session } = fixture(t);
  const sha256 = ingest(1);
  vault.appendNote(sha256, { conversationId: "x".repeat(300000), content: "read", level: "verified-1:1", full: true });
  vault.appendNote(sha256, { conversationId: thread, content: "tail", level: "verified-1:1", full: true });
  write(vault, thread, manual);
  const { call } = session();
  const page = await call("detail", { sha256, obsLimit: 1 });
  assert.equal(page.observations[0].truncated, true);
  assert.equal(page.observations[0].conversationId, undefined);
  assert.equal(page.verificationAliases.length, page.verificationConversationIds.length);
  assert.equal(page.nextObsOffset, 1);
  const tail = await call("detail", { sha256, obsOffset: 1 });
  assert.equal(tail.observations[0].alias, manual);
});

test("detail labels are App-only; neither iris_index, notes, operations nor rebuilt projections receive aliases", async t => {
  const { vault, file, ingest, session } = fixture(t);
  const sha256 = ingest(1, { conversationId: thread });
  vault.appendNote(sha256, { conversationId: thread, content: "verified", level: "verified-1:1", full: true });
  vault.appendNote(sha256, { conversationId: "__proto__", content: "v".repeat(300000), level: "verified-1:1", full: true });
  const noteFile = vault.absPath(vault.noteRelPath(sha256));
  const before = [read(vault.indexPath), read(noteFile)];
  const { list, call, failure, rpc } = session();
  const nodes = (await list(await hostFolders(list))).items;
  const id = cid => nodes.find(n => n.conversationId === cid).nodeId;
  await call("manage", rename(id(thread), manual));
  await call("manage", rename(id("__proto__"), "private verification", 1));
  assert.equal((await failure("manage", rename(id(thread), "STALE-PRIVATE"))).code, "ALIAS_CONFLICT");
  const detail = await call("detail", { sha256 });
  assert.equal(detail.aliasRevision, 2);
  assert.equal(detail.sources[0].alias, manual);
  assert.equal(detail.sources[0].conversationId, thread);
  assert.deepEqual(detail.verificationConversationIds, [thread, "__proto__"]);
  assert.deepEqual(detail.verificationAliases, [manual, "private verification"]);
  assert.equal(detail.observations[0].alias, manual);
  const compact = (await call("detail", { sha256, obsOffset: 1 })).observations[0];
  assert.equal(compact.truncated, true);
  assert.equal(compact.conversationId, "__proto__");
  assert.equal(compact.alias, "private verification");
  assert.deepEqual([read(vault.indexPath), read(noteFile)], before);
  for (const args of [{}, { query: manual }, { query: manual, includeObservations: true }]) {
    const { result } = await rpc("iris_index", args);
    assert.equal(result.isError, false);
    assert.ok(!JSON.stringify(result).includes(manual));
    assert.equal(JSON.parse(result.content[0].text).items.length, args.query ? 0 : 1);
  }
  const logs = readOperations(vault).items;
  assert.equal(logs.length, 3);
  for (const event of logs) {
    assert.equal(event.event, "alias.set");
    assert.equal(event.source, "app");
    assert.deepEqual(Object.keys(event).sort(), ["durationMs", "event", "id", "ok", "recordedAt", "source",
      ...(!event.ok ? ["code"] : [])].sort());
  }
  assert.equal(logs[0].code, "ALIAS_CONFLICT");
  const raw = read(path.join(vault.logsDir, "iris.jsonl"));
  for (const secret of [manual, "private verification", "STALE-PRIVATE", thread, "__proto__", id(thread), sha256, vault.root]) {
    assert.ok(!raw.includes(secret));
  }
  const stored = fingerprint(file);
  assert.equal(vault.rebuildIndex().ok, true);
  assert.deepEqual(fingerprint(file), stored);
  assert.ok(!read(vault.indexPath).includes(manual));
});

test("an external alias-only commit expires cached pages and updates dates, search and breadcrumbs without index churn", async t => {
  const { vault, ingest, session, home, env } = fixture(t);
  ingest(1, { conversationId: thread }, "image.png");
  const { list, failure, call } = session();
  const inside = await hostFolders(list);
  const first = await list(inside);
  const [{ nameKey, nodeId }] = first.items;
  assert.equal(nameKey, "dated");
  const page = await list({ ...all, nodeId });
  const index = read(vault.indexPath);
  const child = [
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { setConversationAliasLocked } from "' + new URL("../src/conversation-aliases.mjs", import.meta.url).href + '";',
    "const v = new IrisVault(process.env.IRIS_VAULT);",
    "v.withLock(() => setConversationAliasLocked(v.root, " + JSON.stringify({
      conversationId: thread, expectedAliasRevision: 0, label: manual,
    }) + "));",
  ].join("\n");
  await runNode(home, ["--input-type=module", "-"], child, env);
  assert.equal(read(vault.indexPath), index);
  assert.equal((await failure("list", { ...all, nodeId, snapshotId: page.snapshotId })).code, "SNAPSHOT_EXPIRED");
  assert.equal((await failure("list", { ...inside, snapshotId: first.snapshotId })).code, "SNAPSHOT_EXPIRED");
  const current = await list(inside);
  assert.equal(current.items[0].name, manual);
  assert.equal(current.items[0].nameKey, undefined);
  assert.equal(current.items[0].nodeId, nodeId);
  assert.equal((await list({ ...all, nodeId })).breadcrumbs.at(-1).name, manual);
  assert.equal((await list({ ...folders, query: manual })).total, 1);
  assert.deepEqual(await failure("manage", rename(nodeId, "clobber")), { code: "ALIAS_CONFLICT", aliasRevision: 1 });
  await call("manage", rename(nodeId, "", 1));
  assert.equal((await list(inside)).items[0].nameKey, "dated");
});

test("corrupt aliases fall back to automatic names, warn in CLI and zero-write App verify, and survive rebuild", async t => {
  const { vault, session, ingest, file, home, env } = fixture(t);
  const sha256 = ingest(1, { userTitle: "Automatic name", conversationId: thread });
  const { call, list, failure } = session();
  const audit = () => call("health", { mode: "verify" });
  assert.equal((await audit()).ok, true);
  assert.equal(fs.existsSync(file), false);
  write(vault, thread, manual);
  const inside = await hostFolders(list);
  assert.equal((await list(inside)).items[0].name, manual);
  fs.writeFileSync(file, "{truncated");
  const before = fingerprint(file);
  const page = await list(inside);
  assert.equal(page.aliasRevision, 0);
  assert.equal(page.items[0].name, "Automatic name");
  assert.equal((await call("detail", { sha256 })).sources[0].alias, undefined);
  const cli = JSON.parse(await runNode(home, ["src/cli.mjs", "verify", "--vault", vault.root], undefined, env));
  const probe = fs.statSync(vault.root, { bigint: true }).mtimeNs;
  const app = await audit();
  assert.equal(fs.statSync(vault.root, { bigint: true }).mtimeNs, probe);
  assert.equal(fs.existsSync(vault.logsDir), false);
  for (const report of [cli, app]) {
    assert.equal(report.ok, true);
    assert.ok(report.warnings.includes("ALIASES_INVALID"));
  }
  assert.deepEqual(await failure("manage", rename(page.items[0].nodeId, "new")), { code: "ALIASES_INVALID" });
  assert.equal(vault.rebuildIndex().ok, true);
  assert.deepEqual(fingerprint(file), before);
});

test("verify snapshot includes in-place changes to the alias file, without relying on a root timestamp change", async t => {
  const { vault, session, ingest, file } = fixture(t);
  ingest(1, { conversationId: thread });
  write(vault, thread, manual);
  const original = IrisVault.prototype.verifyReadOnly;
  t.mock.method(IrisVault.prototype, "verifyReadOnly", function() {
    const report = original.call(this);
    fs.appendFileSync(file, " ");
    return report;
  });
  assert.deepEqual(await session().failure("health", { mode: "verify" }), { code: "VERIFY_BUSY" });
});

test("linked companions are never followed by reads, writes, selection or verification", async t => {
  const { home, file, vault, ingest, opts, other, session } = fixture(t);
  ingest(1, { conversationId: thread });
  const { list, call, failure } = session();
  const [{ nodeId }] = (await list(await hostFolders(list))).items;
  const outside = path.join(home, "external");
  fs.mkdirSync(outside);
  const target = path.join(outside, "external.json");
  fs.writeFileSync(target, doc([{ conversationId: thread, label: manual }]));
  const unsafe = { code: "UNSAFE_VAULT_ENTRY" };
  const denied = async () => {
    assert.throws(() => readAliases(vault.root), unsafe);
    assert.throws(() => write(vault, thread, "bad"), unsafe);
    assert.deepEqual(await failure("manage", rename(nodeId, "bad")), unsafe);
    assert.equal(vault.verify().code, unsafe.code);
    assert.equal((await call("health", { mode: "verify" })).code, unsafe.code);
    assert.throws(() => previewVault(vault.root, { ...opts, vaultDir: other.root }), { code: "VAULT_INVALID" });
  };
  fs.linkSync(target, file);
  await denied();
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  await denied();
  fs.rmdirSync(file);
  fs.symlinkSync(outside, file, "junction");
  await denied();
  assert.throws(() => readAliases(path.join(file, "child")), unsafe);
  assert.deepEqual(fs.readdirSync(outside), ["external.json"]);
  assert.equal(read(target), doc([{ conversationId: thread, label: manual }]));
});
