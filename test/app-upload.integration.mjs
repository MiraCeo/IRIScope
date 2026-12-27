import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cancelUpload, cleanupUploads, commitUpload, uploadStats, writeChunk } from "../src/app-upload.mjs";
import { cropRef, overviewRef } from "../src/imaging.mjs";
import { sha256Buffer } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { MiB, image, begin, chunk, dir, part, session, fixture, age, failReceipts } from "./fixtures/app-upload-fixtures.mjs";

test("reservations survive process boundaries; count and declared bytes are both bounded", async t => {
  const vault = fixture(t);
  const reserve = bytes => begin(vault, image, "A", { bytes });
  const id = reserve(100 * MiB);
  reserve(100 * MiB);
  reserve(56 * MiB);
  const child = [
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { beginUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'try { beginUpload(new IrisVault(process.argv[1]), {originalName:"x",via:"app-drop",bytes:1}); }',
    'catch(e) { console.log(e.code); }',
  ].join("\n");
  const output = await runNode(path.dirname(vault.root), ["--input-type=module", "-e", child, vault.root]);
  assert.equal(output.trim(), "UPLOAD_QUOTA");
  assert.equal(uploadStats(vault).reservedBytes, 256 * MiB);
  cancelUpload(vault, { uploadId: id });
  reserve(1);
  reserve(1);
  assert.equal(uploadStats(vault).activeUploads, 4);
  assert.throws(() => reserve(1), { code: "UPLOAD_QUOTA" });
});

test("G03: recovery in another process defers behind a normal live vault owner and retries cleanly", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  failReceipts(t, vault, uploadId, 1);
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), err => err.details.code === "UPLOAD_RECEIPT_FAILED");
  const peer = [
    'import assert from "node:assert/strict";',
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { commitUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'const vault = new IrisVault(process.argv[1], { lockTimeoutMs: 100 });',
    'assert.throws(() => commitUpload(vault, {uploadId: process.argv[2]}, "A"),',
    '  e => e.code === "VAULT_BUSY" && e.details.retryable && e.details.lockReleased === undefined);',
  ].join("\n");
  vault.withLock(() => {
    const owner = fs.readdirSync(vault.lockPath);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", peer, vault.root, uploadId], {
      env: { ...process.env, AGY_IRIS_VAULT: vault.root }, windowsHide: true, stdio: "inherit", timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.deepEqual(fs.readdirSync(vault.lockPath), owner);
    const state = JSON.parse(fs.readFileSync(session(vault, uploadId)));
    assert.equal(state.state, "committing");
    assert.equal(state.receipt, undefined);
  });
  const recovered = commitUpload(vault, { uploadId }, "A");
  assert.equal(recovered.seenCount, 1);
  assert.equal(recovered.lockReleased, undefined);
  assert.equal(recovered.lockRecovery, undefined);
  assert.equal(recovered.pendingRecovery, undefined);
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), recovered);
  assert.equal(vault.verify().ok, true);
});

test("P1-01: process death during receipt rename leaves a reclaimable upload lock and no permanent quota", async t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const script = [
    'import fs from "node:fs";',
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { commitUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'const [root, uploadId, target] = process.argv.slice(1);',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  if (to === target && JSON.parse(fs.readFileSync(from)).state === "completed") process.exit(0);',
    '  rename(from, to);',
    '};',
    'commitUpload(new IrisVault(root), { uploadId }, "A");',
    'throw new Error("fault was not reached");',
  ].join("\n");
  await runNode(path.dirname(vault.root), ["--input-type=module", "-e", script, vault.root, uploadId, session(vault, uploadId)]);
  assert.equal(vault.loadNoteDoc(sha256Buffer(image)).seenCount, 1);
  assert.ok(fs.existsSync(path.join(vault.uploadsDir, ".upload.lock")));
  const result = cleanupUploads(vault);
  assert.equal(result.invalidUploads, 0);
  assert.equal(result.committingUploads, 0);
  assert.equal(result.reservedBytes, 0);
  assert.deepEqual(fs.readdirSync(dir(vault, uploadId)), ["session.json"]);
  assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
  assert.equal(vault.loadNoteDoc(sha256Buffer(image)).seenCount, 1);
  age(vault, uploadId, "completedAt", 11);
  assert.equal(cleanupUploads(vault).invalidUploads, 0);
  assert.deepEqual(fs.readdirSync(vault.uploadsDir), []);
});

for (const phase of ["blob", "note"]) {
  test("P1-01: abrupt exit after " + phase + " link retires the upload and permits explicit offline repair", t => {
    const vault = fixture(t);
    const uploadId = begin(vault);
    writeChunk(vault, chunk(uploadId));
    const writer = fileURLToPath(new URL("./fixtures/crash-writer.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [writer, vault.root, uploadId, phase, "upload"], {
      stdio: "inherit", windowsHide: true, timeout: 15_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 86);
    const owner = fs.readdirSync(vault.lockPath);
    const pending = vault.pendingFiles();
    assert.equal(owner.length, 1);
    assert.equal(pending.length, 1);
    const draft = JSON.parse(fs.readFileSync(pending[0]));
    const sha = sha256Buffer(image);
    assert.equal(draft.sha256, sha);
    assert.deepEqual(draft.note.uploadCommits, { [draft.operationId]: 1 });
    const note = vault.absPath(vault.noteRelPath(sha));
    let raw = phase === "note" ? fs.readFileSync(note) : null;
    const blobLinks = Number(phase === "blob"), noteLinks = Number(phase === "note");
    const temps = fs.readdirSync(vault.blobsDir).filter(name => name.endsWith(".tmp"));
    assert.equal(temps.length, blobLinks);
    const staged = blobLinks && path.join(vault.blobsDir, temps[0]);
    if (blobLinks) {
      assert.match(temps[0], /^\.[a-f0-9-]{36}\.tmp$/);
      assert.equal(fs.lstatSync(staged).nlink, 2);
    }
    const stats = cleanupUploads(vault);
    assert.equal(stats.activeUploads, 0);
    assert.equal(stats.reservedBytes, 0);
    const receipt = commitUpload(vault, { uploadId }, "A");
    assert.equal(receipt.blobPublished, true);
    assert.equal(receipt.noteCommitted, phase === "note");
    assert.equal(receipt.archiveCommitted, phase === "note");
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(receipt.indexUpdated, false);
    assert.equal(receipt.lockReleased, false);
    assert.equal(receipt.lockRecovery, "offline-lock-recovery");
    assert.equal(receipt.retryable, false);
    assert.deepEqual(fs.readdirSync(vault.lockPath), owner);
    assert.deepEqual(vault.pendingFiles(), pending);
    assert.ok(!fs.existsSync(part(vault, uploadId)));
    // Simulate operator recovery only after the real child has exited.
    fs.rmdirSync(path.join(vault.lockPath, owner[0]));
    fs.rmdirSync(vault.lockPath);
    for (let i = 0; i < 2; i++) {
      assert.equal(vault.loadIndex().items[sha].seenCount, 1);
      raw ??= fs.readFileSync(note);
      assert.deepEqual(fs.readFileSync(note), raw);
      assert.deepEqual(vault.loadNoteDoc(sha), draft.note);
    }
    const diagnostic = vault.verify();
    assert.equal(diagnostic.ok, false);
    assert.equal(diagnostic.code, "HARDLINK_REPAIR_REQUIRED");
    assert.equal(diagnostic.repairableBlobLinks, blobLinks);
    assert.equal(diagnostic.repairableNoteLinks, noteLinks);
    assert.throws(() => vault.rebuildIndex(), /--repair-links/);
    assert.equal(fs.lstatSync(receipt.blobPath).nlink, 1 + blobLinks);
    assert.equal(fs.lstatSync(note).nlink, 1 + noteLinks);
    if (blobLinks) assert.equal(fs.lstatSync(staged).nlink, 2);
    const sync = t.mock.method(vault, "syncDir");
    const repaired = vault.rebuildIndex({ repairLinks: true });
    const repairedDir = blobLinks ? vault.blobsDir : path.dirname(note);
    assert.ok(sync.mock.calls.some(call => call.arguments[0] === repairedDir));
    assert.equal(repaired.repairedBlobLinks, blobLinks);
    assert.equal(repaired.repairedNoteLinks, noteLinks);
    if (blobLinks) assert.equal(fs.existsSync(staged), false);
    assert.equal(vault.verify().ok, true);
    assert.equal(overviewRef(vault, sha, { ruler: true }).ruler, true);
    const crop = cropRef(vault, sha, { boxes: [{ x: 0, y: 0, w: 2, h: 2 }] });
    assert.equal(crop.crops[0].size, "2x2");
    const target = vault.readDeleteTarget(sha);
    assert.equal(target.state, "111");
    assert.equal(target.noteRev, sha256Buffer(raw));
    const again = vault.rebuildIndex({ repairLinks: true });
    assert.equal(again.repairedBlobLinks, 0);
    assert.equal(again.repairedNoteLinks, 0);
    assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
    assert.equal(sha256Buffer(fs.readFileSync(receipt.blobPath)), sha);
    assert.deepEqual(fs.readFileSync(note), raw);
    assert.deepEqual(vault.loadNoteWithRevision(sha), { note: draft.note, noteRev: target.noteRev });
  });
}
