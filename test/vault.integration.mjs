import assert from "node:assert/strict";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IrisVault } from "../src/vault.mjs";
import { makeTempDir, writeTestPng, sample } from "./fixtures/vault-fixtures.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

test("a failed hardlink must never publish by rename; cleanup failure is not a failed publication", (t) => {
  const { vault, img } = sample(t);
  let destination;
  const link = t.mock.method(fs, "linkSync", (_, to) => {
    destination = to;
    throw Object.assign(new Error("hardlink denied"), { code: "EPERM" });
  });
  assert.throws(() => vault.ingestFile(img));
  assert.ok(destination);
  assert.equal(fs.existsSync(destination), false);
  link.mock.restore();

  const unlink = fs.unlinkSync;
  const cleanup = t.mock.method(fs, "unlinkSync", (p) => {
    if (typeof p === "string" && path.dirname(p) === path.dirname(destination)) {
      throw Object.assign(new Error("temporary file busy"), { code: "EBUSY" });
    }
    return unlink(p);
  });
  const published = vault.ingestFile(img);
  cleanup.mock.restore(); // Node 20's recursive fixture cleanup calls unlinkSync with Buffer paths.
  assert.equal(published.deduplicated, false);
  assert.deepEqual(fs.readFileSync(published.blobPath), fs.readFileSync(img));
  assert.equal(published.code, "HARDLINK_REPAIR_REQUIRED");
  assert.equal(published.noteCommitted, true);
  assert.equal(published.indexUpdated, false);
  assert.equal(published.pendingRecovery, true);
  // Pending diagnostics take precedence until ordinary recovery projects the note.
  assert.match(vault.verify().errors.join(" "), /Pending create/);
  assert.equal(vault.loadIndex().items[published.sha256].seenCount, 1);
  const report = vault.verify();
  assert.equal(report.ok, false);
  assert.equal(report.code, "HARDLINK_REPAIR_REQUIRED");
  assert.equal(report.repairableBlobLinks, 1);
  assert.throws(() => vault.rebuildIndex(), { code: report.code, message: /--repair-links/ });
  assert.equal(vault.rebuildIndex({ repairLinks: true }).repairedBlobLinks, 1);
  assert.equal(fs.lstatSync(published.blobPath).nlink, 1);
  assert.equal(vault.verify().ok, true);
});

test("a live writer keeps its lock beyond 30s; a timed-out writer can retry after release", (t) => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const other = new IrisVault(vault.root, { lockTimeoutMs: 40 });
  const appendB = () => other.appendNote(sha256, { level: "overview", content: "B" });
  vault.withLock(() => {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(vault.lockPath, old, old);
    assert.throws(appendB, {
      code: "VAULT_BUSY", message: /Timed out/, details: { code: "VAULT_BUSY", retryable: true },
    });
    vault.appendNote(sha256, { level: "overview", content: "A" });
  });
  appendB();
  assert.deepEqual(vault.readNote(sha256).note.observations.map((o) => o.text), ["A", "B"]);
  assert.equal(vault.verify().ok, true);
});

test("transient rename failures retry; an interrupted projection recovers the committed note exactly once", (t) => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const before = fs.readFileSync(vault.indexPath);
  const rename = fs.renameSync;
  let transient = 0;
  const fault = t.mock.method(fs, "renameSync", (source, dest) => {
    if (dest === vault.indexPath) throw Object.assign(new Error("interrupted"), { code: "EIO" });
    if (++transient <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(source, dest);
  });
  const receipt = vault.appendNote(sha256, {
    observations: [{ level: "overview", content: "only once" }, { level: "verified-1:1", content: "second" }],
    aiTitle: "saved",
  });
  fault.mock.restore();
  assert.equal(transient, 4); // two retries plus pending and note publication
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.indexUpdated, false);
  assert.equal(receipt.recovery, "rebuild-index");
  assert.equal(receipt.appended, 2);
  assert.equal(receipt.lastId, "obs_2");
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.equal(vault.verify().ok, false);
  vault.rebuildIndex();
  assert.equal(vault.loadIndex().items[sha256].aiTitle, "saved");
  assert.deepEqual(vault.readNote(sha256).note.observations.map(o => o.text), ["only once", "second"]);
  assert.equal(vault.verify().ok, true);
});

test("cross-process concurrent writes preserve all observations under vault lock (P0-01)", async () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, "vault");
    const img = path.join(tmp, "shared.png");
    writeTestPng(img, 80, 60, 33);
    const vault = new IrisVault(vaultDir);
    const r = vault.ingestFile(img);

    const runCli = async args => JSON.parse(await runNode(tmp, [CLI_PATH, ...args]));

    // Launch 4 concurrent note appends across separate OS processes
    const results = await Promise.all([
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-1", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-2", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-3", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-4", "--vault", vaultDir]),
    ]);

    const obsIds = new Set(results.map((x) => x.observationId));
    assert.equal(obsIds.size, 4);

    const finalNote = vault.readNote(r.sha256).note;
    assert.equal(finalNote.observations.length, 4);
    const texts = finalNote.observations.map((o) => o.text).sort();
    assert.deepEqual(texts, ["worker-1", "worker-2", "worker-3", "worker-4"]);
    assert.equal(vault.verify().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneCrops protects planned Windows aliases and retries transient PNG and sidecar unlinks", t => {
  const { vault } = sample(t);
  vault.maxCrops = 1;
  vault.ensureLayout();
  const prefix = path.join(vault.cropsDir, "a".repeat(64) + "_c_v4_");
  const keep = prefix + "keep.png", old = prefix + "old.png", orphan = prefix + "missing.png.sha256";
  const alias = process.platform === "win32" ? keep.toUpperCase() : keep;
  const pending = new Set([old, old + ".sha256", orphan]);
  for (const file of [keep, ...pending]) {
    fs.writeFileSync(file, "cache");
    fs.utimesSync(file, 1, 1);
  }
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (pending.delete(file)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    unlink(file);
  });
  assert.equal(vault.pruneCrops(new Set([alias])), 1);
  assert.equal(vault.pruneCrops(new Set([keep, alias])), 0);
  assert.equal(pending.size, 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), [path.basename(keep)]);
});
