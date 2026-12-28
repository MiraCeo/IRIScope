import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ALIASES_FILE, aliasIdentity, aliasKey, getAlias, readAliases, setConversationAliasLocked } from "../src/conversation-aliases.mjs";
import { validateGovernanceArgs } from "../src/governance.mjs";
import { InvalidParamsError } from "../src/vault.mjs";
import {
  read, missing, doc, rename, write, fingerprint, thread, manual, fixture,
} from "./fixtures/conversation-aliases-fixtures.mjs";

test("absent aliases are zero-write, scoped per vault and use exact Map keys even for prototype names", t => {
  const { vault, file, home, other } = fixture(t);
  assert.equal(ALIASES_FILE, "conversation-aliases.json");
  assert.deepEqual(readAliases(vault.root), missing);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.throws(() => setConversationAliasLocked(vault.root, { conversationId: thread, label: manual, expectedAliasRevision: 0 }),
    { code: "VAULT_LOCK_REQUIRED" });
  assert.deepEqual(write(vault, thread, "  "), { changed: false, aliasRevision: 0, label: "" });
  assert.deepEqual(readAliases(vault.root), missing);
  assert.equal(fs.existsSync(file), false);
  const ids = ["__proto__", "constructor", "Case", "case", " Case ", "toString"];
  const rows = ids.map((conversationId, i) => ({ conversationId, label: "Alias " + i }));
  for (const [i, { conversationId, label }] of rows.entries()) {
    assert.deepEqual(write(vault, conversationId, "  " + label + "  ", i), { aliasRevision: i + 1, changed: true, label });
  }
  assert.deepEqual(JSON.parse(read(file)), JSON.parse(doc(rows, rows.length)));
  const state = readAliases(vault.root);
  assert.ok(state.ok && state.exists && state.entries instanceof Map);
  assert.deepEqual([...state.entries], rows.map(({ conversationId, label }) => [aliasKey("agy", conversationId), label]));
  assert.deepEqual(readAliases(other.root), missing);
  write(other, "__proto__", "independent");
  assert.equal(getAlias(readAliases(vault.root), "__proto__"), "Alias 0");
  assert.equal(getAlias(readAliases(other.root), "__proto__"), "independent");
});

test("v1 aliases keep Antigravity rows legacy-readable and isolate equal IDs across normalized clients", t => {
  const { vault, file } = fixture(t);
  fs.mkdirSync(vault.root);
  const row = { conversationId: thread, label: "old" };
  fs.writeFileSync(file, doc([{ client: "agy", ...row }]));
  const set = (client, label, expectedAliasRevision) => vault.withLock(() =>
    setConversationAliasLocked(vault.root, { client, conversationId: thread, expectedAliasRevision, label }));
  set("agy", manual, 0);
  assert.deepEqual(JSON.parse(read(file)).entries, [{ ...row, label: manual }]);
  set(" Codex ", "peer", 1);
  assert.deepEqual(JSON.parse(read(file)).entries, [{ ...row, label: manual }, { client: "codex", ...row, label: "peer" }]);
  const aliases = readAliases(vault.root);
  assert.equal(getAlias(aliases, thread), manual);
  assert.equal(getAlias(aliases, thread, "CODEX"), "peer");
  assert.throws(() => set("a".repeat(65), "bad", 2), InvalidParamsError);
  set("agy", "", 2);
  assert.deepEqual(JSON.parse(read(file)).entries, [{ client: "codex", ...row, label: "peer" }]);
});

test("alias validation counts Unicode scalars after trim and rejects controls, newlines, surrogates and BiDi controls", t => {
  const { vault, file } = fixture(t);
  const boundary = "🐈".repeat(80);
  assert.equal(Buffer.byteLength(boundary), 320);
  const valid = "  " + boundary + "  ";
  assert.equal(validateGovernanceArgs(rename("n".repeat(24), valid)).label, boundary);
  assert.equal(write(vault, thread, valid).label, boundary);
  const before = fingerprint(file);
  for (const label of [null, 3, {}, "x".repeat(81), boundary + "🐈", "x\ud800", "\udfff", "\n", "\tx", "x\r",
    ...[...Array.from({ length: 32 }, (_, i) => i), 127, 0x85, 0x61c, 0x200e, 0x200f, 0x2028, 0x2029,
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map(c => "a" + String.fromCodePoint(c) + "b")]) {
    assert.throws(() => validateGovernanceArgs(rename("n".repeat(24), label)), InvalidParamsError);
    assert.throws(() => write(vault, thread, label, 1), InvalidParamsError);
  }
  assert.deepEqual(fingerprint(file), before);
});

test("CAS precedes no-op detection; no-ops skip file publication, changed writes fsync and atomically replace", t => {
  const { vault, file } = fixture(t);
  write(vault, thread, manual);
  const before = fingerprint(file);
  const flush = t.mock.method(fs, "fsyncSync");
  const renameFile = fs.renameSync;
  let reject = false;
  const publish = t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, file);
    assert.equal(path.dirname(from), vault.root);
    assert.notEqual(from, file);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.ok(flush.mock.callCount() > 0);
    if (reject) throw Object.assign(new Error("PRIVATE-DISK-ERROR"), { code: "EIO" });
    renameFile(from, to);
  });
  assert.throws(() => write(vault, thread, manual), err => err.code === "ALIAS_CONFLICT" && err.details.aliasRevision === 1);
  assert.deepEqual(write(vault, thread, "  " + manual, 1), { changed: false, aliasRevision: 1, label: manual });
  assert.deepEqual(write(vault, "absent", "", 1), { changed: false, aliasRevision: 1, label: "" });
  assert.equal(publish.mock.callCount(), 0);
  assert.deepEqual(fingerprint(file), before);
  reject = true;
  assert.throws(() => write(vault, thread, "new", 1), { code: "ALIASES_WRITE_FAILED" });
  assert.deepEqual(fingerprint(file), before);
  reject = false;
  assert.deepEqual(write(vault, thread, "", 1), { changed: true, aliasRevision: 2, label: "" });
  assert.deepEqual(JSON.parse(read(file)), JSON.parse(doc([], 2)));
  assert.deepEqual(fs.readdirSync(vault.root), [ALIASES_FILE]);
});

test("strict UTF-8, schema, duplicate IDs and keys, empty stored labels and bad revisions fail closed", t => {
  const { file, vault } = fixture(t);
  fs.mkdirSync(vault.root);
  const row = { conversationId: "one", label: "name" };
  for (const raw of ["", "null", "[]", "{", "{}", doc({}), '{"schemaVersion":2,"revision":0,"entries":[]}',
    '{"revision":0,' + doc().slice(1), doc([{ ...row, extra: true }]), doc([row, row]), doc([null]),
    doc([row, { ...row, client: "agy" }]), doc(["a", "a"].map(client => ({ client, ...row }))),
    doc([{ ...row, client: "codex" }]).replace('"client":', '"client":"agy","client":'),
    ...[null, "", "AGY", " codex", "x\u0001y", "x\u007f", "x\ud800", "🐈".repeat(17), 2].map(client => doc([{ ...row, client }])),
    doc([{ ...row, conversationId: 2 }]), doc([{ ...row, conversationId: " " }]),
    ...["", "  ", 2, "x".repeat(81), "\ud800", "x\u202e"].map(label => doc([{ ...row, label }])),
    ...[-1, 0.5, 2 ** 53, null, "1"].map(revision => doc([], revision)),
    Buffer.from([0xff, 0xfe]), Buffer.alloc(4 * 1024 * 1024 + 1, 32)]) {
    fs.writeFileSync(file, raw);
    const identity = aliasIdentity(vault.root);
    assert.deepEqual(readAliases(vault.root), { ok: false, invalid: true, code: "ALIASES_INVALID", revision: 0,
      entries: new Map(), identity });
    assert.throws(() => write(vault, thread, "do not overwrite"), { code: "ALIASES_INVALID" });
    assert.equal(aliasIdentity(vault.root), identity);
  }
  fs.writeFileSync(file, doc([], Number.MAX_SAFE_INTEGER));
  assert.throws(() => write(vault, thread, manual, Number.MAX_SAFE_INTEGER), { code: "ALIASES_INVALID" });
});
