import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  FOLDERS_FILE, createCustomFolderLocked, deleteCustomFolderLocked, folderIdentity, getFolderAssignment,
  moveConversationsLocked, normalizeFolderName, readFolders, renameCustomFolderLocked,
} from "../src/conversation-folders.mjs";
import { InvalidParamsError } from "../src/shared.mjs";
import { fixture, read, write } from "./fixtures/conversation-aliases-fixtures.mjs";

const folder = { id: "fld_1234567890abcdef", name: 'a: "quote" \\', parentClient: null, createdAt: new Date(0).toISOString() };
const agy = { client: "agy", conversationId: " __proto__: " }, peer = { ...agy, client: "codex" };
const assignment = { ...agy, folderId: folder.id };
const raw = fields => JSON.stringify({ schemaVersion: 1, revision: 0, folders: [folder], assignments: [assignment], ...fields }) + "\n";

function setup(t) {
  const f = fixture(t), { vault } = f, root = vault.root, file = path.join(root, FOLDERS_FILE);
  const edit = (fn, args) => vault.withLock(() => fn(root, args));
  return { ...f, root, file, state: () => readFolders(root),
    create: (name, expectedFolderRevision = 0, parentClient) => edit(createCustomFolderLocked, { name, parentClient, expectedFolderRevision }),
    rename: (folderId, name, expectedFolderRevision) => edit(renameCustomFolderLocked, { folderId, name, expectedFolderRevision }),
    remove: (folderId, expectedFolderRevision) => edit(deleteCustomFolderLocked, { folderId, expectedFolderRevision }),
    move: (conversations, targetFolderId, expectedFolderRevision) =>
      edit(moveConversationsLocked, { conversations, targetFolderId, expectedFolderRevision }),
  };
}

test("folder names use a trimmed 80-scalar boundary, with no controls, paths, lone surrogates or wildcards", () => {
  const limit = "🐈".repeat(80);
  assert.equal(normalizeFolderName("  " + limit + "  "), limit);
  for (const value of [null, 2, {}, "   ", "\na", "a\t", "abc\udfff", "abc\ud800", "a\u2028", "\u2029x",
    "a\u2069", "\u061c", limit + "x", "a".repeat(81), " C:\\temp", "./p", "/a", "..\\a", "\\server", "?** "]) {
    assert.throws(() => normalizeFolderName(value), InvalidParamsError);
  }
});

test("reader is zero-write and all four writers require an owned vault lock", t => {
  const { root, state } = setup(t);
  assert.equal(FOLDERS_FILE, "conversation-folders.json");
  assert.deepEqual(state(), { ok: true, exists: false, revision: 0, folders: new Map(), assignments: new Map(), identity: null });
  for (const fn of [createCustomFolderLocked, renameCustomFolderLocked, deleteCustomFolderLocked, moveConversationsLocked]) {
    assert.throws(() => fn(root, {}), { code: "VAULT_LOCK_REQUIRED" });
  }
  assert.equal(fs.existsSync(root), false);
});

test("strict UTF-8, exact fields including duplicate JSON keys, canonical IDs, dates, scope and references", t => {
  const { root, file, state, create } = setup(t);
  fs.mkdirSync(root);
  fs.writeFileSync(file, raw());
  assert.deepEqual([...state().folders.values()], [folder]);
  assert.equal(getFolderAssignment(state(), agy.conversationId), folder.id);
  const other = { ...folder, id: "fld_abcdef1234567890", name: folder.name.toUpperCase() };
  for (const input of ["null", "{", Buffer.from([0xff]), raw({ schemaVersion: 2 }), raw({ extra: 1 }),
    raw({ revision: -1 }), raw({ revision: 2 ** 53 }), raw({ folders: {} }), raw({ assignments: null }),
    raw().replace('{"schemaVersion"', '{"revision":0,"schemaVersion"'),
    raw().replace('"name":', '"name":"shadow","name":'), raw().replace('"client":', '"cl\\u0069ent":"agy","client":'),
    raw({ folders: [folder, folder] }), raw({ folders: [folder, other] }), raw({ assignments: [assignment, assignment] }),
    ...[{ extra: 1 }, { id: "fld_bad" }, { name: "" }, { parentClient: "AGY" }, { parentClient: "codex" },
      { createdAt: "2025-01-01" }, { createdAt: "not-a-date" }].map(change => raw({ folders: [{ ...folder, ...change }] })),
    ...[{ extra: 1 }, { client: " agy" }, { client: "AGY" }, { conversationId: " " }, { conversationId: 1 },
      { folderId: other.id }].map(change => raw({ assignments: [{ ...assignment, ...change }] }))]) {
    fs.writeFileSync(file, input);
    assert.deepEqual(state(), { ok: false, invalid: true, code: "FOLDERS_INVALID", revision: 0,
      folders: new Map(), assignments: new Map(), identity: folderIdentity(root) });
    assert.throws(() => create("New"), { code: "FOLDERS_INVALID" });
    assert.deepEqual(fs.readFileSync(file), Buffer.from(input));
  }
});

test("same-parent folded uniqueness, case-only self rename, no-op and CAS precede publication", t => {
  const { file, root, state, create, rename, move, remove } = setup(t);
  const { folderId } = create(" Work ");
  assert.match(folderId, /^fld_[A-Za-z0-9_-]{16}$/);
  assert.equal(state().folders.get(folderId).name, "Work");
  assert.throws(() => create("work", 1), { code: "FOLDER_NAME_EXISTS" });
  assert.throws(() => create("work", 1, "AGY"), InvalidParamsError);
  assert.equal(rename(folderId, "WORK", 1).folderRevision, 2);
  const scoped = create("work", 2, "agy").folderId;
  const another = create("another", 3).folderId;
  const before = folderIdentity(root);
  assert.throws(() => rename(another, "Work", 4), { code: "FOLDER_NAME_EXISTS" });
  assert.throws(() => rename(folderId, "WORK", 1), { code: "FOLDER_CONFLICT", details: { code: "FOLDER_CONFLICT", folderRevision: 4 } });
  assert.equal(rename(folderId, " WORK ", 4).changed, false);
  assert.deepEqual(move([agy], null, 4), { changed: false, movedConversations: 0, folderRevision: 4 });
  assert.throws(() => move([agy, peer], scoped, 4), { code: "FOLDER_SCOPE_MISMATCH" });
  for (const invalid of [() => move([agy], "unknown", 4), () => rename("missing", "work", 4), () => remove("absent", 4)]) {
    assert.throws(invalid, { code: "INVALID_FOLDER_NODE" });
  }
  assert.equal(folderIdentity(root), before);
  assert.equal(JSON.parse(read(file)).revision, 4);
});

test("move counts actual transitions per session; delete releases only its own assignments, touching no provenance", t => {
  const { vault, root, state, ingest, create, move, remove } = setup(t);
  const sha = ingest(1, agy);
  write(vault, agy.conversationId, "Alias");
  const history = path.join(root, "conversation-history.json");
  fs.writeFileSync(history, "history sentinel");
  const item = vault.loadIndexRaw().items[sha];
  const untouched = [history, path.join(root, "conversation-aliases.json"), vault.indexPath,
    vault.absPath(item.blobRelPath), vault.absPath(item.noteRelPath)].map(file => [file, fs.readFileSync(file)]);
  const a = create("root").folderId, b = create("host", 1, "agy").folderId;
  assert.deepEqual(move([agy, peer], a, 2), { changed: true, movedConversations: 2, folderRevision: 3 });
  assert.equal(move([agy, peer], a, 3).changed, false);
  assert.equal(move([{ ...agy, client: " AGY " }], b, 3).movedConversations, 1);
  assert.equal(getFolderAssignment(state(), agy.conversationId), b);
  assert.equal(getFolderAssignment(state(), peer.conversationId, "codex"), a);
  assert.equal(remove(a, 4).releasedConversations, 1);
  assert.deepEqual([...state().assignments.values()], [{ ...agy, folderId: b }]);
  assert.equal(move([agy], null, 5).movedConversations, 1);
  for (const [file, bytes] of untouched) assert.deepEqual(fs.readFileSync(file), bytes);
});

test("inclusive count and serialized byte limits and MAX_SAFE_INTEGER never leave unreadable writes", t => {
  const { root, file, state, create, rename, move, remove } = setup(t);
  fs.mkdirSync(root);
  const folders = Array.from({ length: 257 }, (_, i) => ({ ...folder, id: "fld_" + String(i).padStart(16, "0"), name: "f" + i }));
  const assignments = Array.from({ length: 8193 }, (_, i) => ({ ...assignment, conversationId: String(i) }));
  const limit = 4 * 1024 * 1024;
  const full = raw().replace(agy.conversationId, agy.conversationId + "x".repeat(limit - Buffer.byteLength(raw())));
  for (const invalid of [raw({ folders, assignments: [] }), raw({ assignments }), full + " "]) {
    fs.writeFileSync(file, invalid);
    assert.equal(state().code, "FOLDERS_INVALID");
  }
  for (const [data, update] of [
    [raw({ folders: folders.slice(0, 256), assignments: [] }), () => create("extra")],
    [raw({ assignments: assignments.slice(0, 8192) }), () => move([peer], folder.id, 0)],
    [full, () => rename(folder.id, "Longer".repeat(10), 0)],
  ]) {
    fs.writeFileSync(file, data);
    assert.ok(state().ok);
    assert.throws(update, { code: "FOLDERS_LIMIT" });
    assert.equal(read(file), data);
  }
  const max = Number.MAX_SAFE_INTEGER, previous = raw({ revision: max });
  fs.writeFileSync(file, previous);
  for (const update of [() => remove(folder.id, max), () => rename(folder.id, "next", max),
    () => move([peer], folder.id, max), () => create("other", max)]) {
    assert.throws(update, { code: "FOLDERS_INVALID" });
    assert.equal(read(file), previous);
  }
});

test("unsafe links are refused; transient OS failures are not parsed as missing or corrupt data", t => {
  const { root, home, file, state, vault, create } = setup(t);
  fs.mkdirSync(root);
  const external = path.join(home, "outside");
  fs.writeFileSync(external, raw());
  fs.linkSync(external, file);
  assert.throws(state, { code: "UNSAFE_VAULT_ENTRY" });
  assert.throws(() => create("test"), { code: "UNSAFE_VAULT_ENTRY" });
  assert.equal(vault.verify().code, "UNSAFE_VAULT_ENTRY");
  fs.unlinkSync(file);
  fs.symlinkSync(root, file, process.platform === "win32" ? "junction" : "dir");
  assert.throws(state, { code: "UNSAFE_VAULT_ENTRY" });
  fs.unlinkSync(file);
  fs.writeFileSync(file, raw());
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === file) throw Object.assign(new Error(), { code: "EIO" });
    return open(name, ...args);
  });
  assert.throws(state, { code: "EIO" });
  assert.equal(vault.verify().code, "FOLDERS_UNREADABLE");
  assert.equal(read(external), raw());
});

test("descriptor checks reject swaps before open and bound growth or same-length edits during a read", t => {
  const { root, file, state } = setup(t);
  fs.mkdirSync(root);
  fs.writeFileSync(file, raw());
  const open = fs.openSync, readBytes = fs.readSync;
  const swap = t.mock.method(fs, "openSync", (name, flags, ...rest) => {
    if (name === file) {
      fs.writeFileSync(file + ".next", raw({ revision: 1 }));
      fs.renameSync(file + ".next", file);
    }
    return open(name, flags, ...rest);
  });
  assert.throws(state, { code: "UNSAFE_VAULT_ENTRY" });
  swap.mock.restore();
  for (const grow of [true, false]) {
    fs.writeFileSync(file, raw());
    const size = fs.statSync(file).size;
    let touched = false;
    const edit = t.mock.method(fs, "readSync", (fd, buf, ...rest) => {
      assert.equal(buf.length, size + 1);
      if (!touched) {
        touched = true;
        if (grow) fs.appendFileSync(file, " ".repeat(4096));
        else fs.utimesSync(file, 10, 10);
      }
      return readBytes(fd, buf, ...rest);
    });
    assert.equal(state().code, "FOLDERS_INVALID");
    assert.ok(touched);
    edit.mock.restore();
  }
});

test("even a same-revision replacement after the read fences publication under an owned vault lock", t => {
  const { root, file, rename } = setup(t);
  fs.mkdirSync(root);
  fs.writeFileSync(file, raw());
  const open = fs.openSync, close = fs.closeSync, latest = raw({ folders: [{ ...folder, name: "peer" }] });
  let replaced = false, reader;
  t.mock.method(fs, "openSync", (name, ...args) => {
    const fd = open(name, ...args);
    if (name === file) reader = fd;
    return fd;
  });
  t.mock.method(fs, "closeSync", fd => {
    close(fd);
    if (!replaced && fd === reader) {
      replaced = true;
      fs.writeFileSync(file + ".next", latest);
      fs.renameSync(file + ".next", file);
    }
  });
  assert.throws(() => rename(folder.id, "new", 0), { code: "FOLDER_CONFLICT", details: { code: "FOLDER_CONFLICT", folderRevision: 0 } });
  assert.ok(replaced);
  assert.equal(read(file), latest);
});

test("publication failures distinguish pre-rename and post-rename durability outcomes", t => {
  const { file, create, state } = setup(t);
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== file) return rename(from, to);
    if (committed) rename(from, to);
    throw Object.assign(new Error("disk failure"), { code: "EIO", directorySyncFailed: committed });
  });
  assert.throws(() => create("new"), { details: { code: "FOLDERS_WRITE_FAILED" } });
  assert.equal(state().exists, false);
  committed = true;
  assert.throws(() => create("new"), { details: { code: "FOLDERS_WRITE_FAILED", folderCommitted: true,
    folderRevision: 1, dirSyncFailed: true, retryable: false } });
  assert.equal(state().revision, 1);
});
