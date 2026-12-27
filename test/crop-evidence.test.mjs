import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { serializeReceipt } from "../src/mcp-server.mjs";
import { InvalidParamsError, validateNoteDocument } from "../src/vault.mjs";
import { dom, find, image } from "./app-fixture.mjs";
import { rect, thread, verified, overview, tool, crop, note, body, fixture } from "./fixtures/crop-evidence-fixtures.mjs";

const binding = { sessionKey: "session", physicalVaultKey: "vault", conversationId: thread,
  sha256: "a".repeat(64), sourceIdentity: "1:2:3:4:5" };

test("half-open sweep clips both axes, merges adjacent pieces and rejects even a 1 px interior hole", () => {
  const tracker = new CropEvidenceTracker();
  const target = rect(10, 10, 100, 100);
  const status = r => tracker.coverage(binding, r);
  tracker.record(binding, [rect(0, 0, 60, 120), rect(61, 0, 80, 120), rect(0, 5, 130, 55), rect(0, 61, 130, 55)]);
  assert.equal(status(target), "unverified"); // 9999/10000 covered, summed area exceeds the target
  assert.equal(status(rect(60, 60)), "unverified");
  assert.equal(status(rect(50, 5, 32, 55)), "covered");
  assert.equal(status(rect(10, 60, 50, 1)), "covered");
  const missing = rect(60, 60);
  tracker.record(binding, [missing]);
  missing.x = 0;
  assert.equal(status(target), "covered");
  for (const bad of [null, rect(-1), rect(1.2), rect(0, 0, 0), rect(Number.MAX_SAFE_INTEGER)]) {
    assert.equal(status(bad), "unverified");
  }
  tracker.clear();
  tracker.record(binding, [rect(0, 0, 5, 10), rect(6, 0, 4, 10)]);
  assert.equal(status(rect(0, 0, 10, 10)), "unverified");
  tracker.record(binding, [rect(5, 0, 1, 7), rect(5, 5, 1, 5)]);
  assert.equal(status(rect(0, 0, 10, 10)), "covered");
});

test("exact union agrees with an independent pixel mask over deterministic small targets", () => {
  const tracker = new CropEvidenceTracker();
  let seed = 42;
  const rand = n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  const box = () => rect(rand(10), rand(10), 1 + rand(6), 1 + rand(6));
  function pixels({ x, y, w, h }) {
    return Array.from({ length: w * h }, (_, i) => (y + Math.floor(i / w)) * 16 + x + i % w);
  }
  for (let i = 0; i < 80; i++) {
    tracker.clear();
    const pieces = Array.from({ length: 1 + rand(25) }, box);
    const mask = new Set(pieces.flatMap(pixels));
    tracker.record(binding, pieces);
    for (let j = 0; j < 20; j++) {
      const target = box();
      assert.equal(tracker.coverage(binding, target), pixels(target).every(p => mask.has(p)) ? "covered" : "unverified");
    }
  }
});

test("15-minute monotonic deadlines are per rectangle; reads touch recency but never renew coverage", () => {
  let now = 0;
  const tracker = new CropEvidenceTracker({ now: () => now });
  const pair = rect(0, 0, 2, 1);
  tracker.record(binding, [rect(0)]);
  now = 100;
  tracker.record(binding, [rect(1)]);
  now = 900000 - 1;
  assert.equal(tracker.coverage(binding, pair), "covered");
  now++;
  assert.equal(tracker.coverage(binding, pair), "unverified");
  assert.equal(tracker.coverage(binding, rect(1)), "covered");
  tracker.record(binding, [rect(0), rect(1)]);
  now += 101;
  assert.equal(tracker.coverage(binding, pair), "covered");
  now += 900000;
  assert.equal(tracker.coverage(binding, pair), "unverified");
});

test("per-key 128 and global 4096 LRU count rectangles rather than calls or bindings", () => {
  const tracker = new CropEvidenceTracker(() => 1);
  const group = i => ({ ...binding, conversationId: "group-" + i });
  const cells = Array.from({ length: 128 }, (_, i) => rect(i));
  tracker.record(group(0), cells);
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  tracker.record(group(0), [rect(128)]);
  assert.equal(tracker.coverage(group(0), rect(1)), "unverified");
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  assert.equal(tracker.coverage(group(0), rect(2, 0, 127, 1)), "covered");
  tracker.clear();
  for (let i = 0; i < 32; i++) tracker.record(group(i), cells);
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  tracker.record(group(32), [rect(0)]);
  assert.equal(tracker.coverage(group(0), rect(1)), "unverified");
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  assert.equal(tracker.coverage(group(0), rect(2)), "covered");
  assert.equal(tracker.coverage(group(32), rect(0)), "covered");
});

test("all five identity dimensions are mandatory, case-sensitive and isolated; SHA invalidation spans sessions", () => {
  const tracker = new CropEvidenceTracker();
  const pixel = rect(1);
  tracker.record(binding, [pixel]);
  for (const key of Object.keys(binding)) {
    for (const value of [undefined, "", null, 123, binding[key].toUpperCase()]) {
      const different = { ...binding, [key]: value };
      if (value === binding[key]) continue;
      assert.equal(tracker.coverage(different, pixel), "unverified");
      if (typeof value !== "string" || !value) {
        tracker.record(different, [pixel]);
        assert.equal(tracker.coverage(different, pixel), "unverified");
      }
    }
  }
  const peer = { ...binding, sessionKey: "other" };
  const elsewhere = { ...binding, physicalVaultKey: "elsewhere" };
  const other = { ...binding, sha256: "b".repeat(64) };
  for (const key of [peer, elsewhere, other]) tracker.record(key, [pixel]);
  tracker.invalidateForSha(binding.physicalVaultKey, binding.sha256);
  for (const key of [binding, peer]) assert.equal(tracker.coverage(key, pixel), "unverified");
  for (const key of [elsewhere, other]) assert.equal(tracker.coverage(key, pixel), "covered");
  tracker.clear();
  assert.equal(tracker.coverage(other, pixel), "unverified");
});

test("32 mixed observations retain weakest evidence, exact per-row nulls and commit flags under the 8000 B cap", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { run, deliver } = session();
  await deliver(crop(ref, [rect(0, 0, 10, 10)]));
  const observations = Array.from({ length: 32 }, (_, i) => i % 3 === 0 ? overview : verified(rect(i)));
  const expected = observations.map((row, i) => row === overview ? null : i < 10 ? "covered" : "unverified");
  const receipt = body(await run(tool("note", { ref, observations, tags: ["x".repeat(20000)] })));
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.appended, 32);
  assert.equal(receipt.cropEvidence, "unverified");
  assert.deepEqual(receipt.cropEvidenceByRow, expected);
  const saved = vault.loadNoteDoc(ref).observations;
  assert.deepEqual(saved.map(row => row.cropEvidence ?? null), expected);
  const covered = body(await run(tool("note", { ref, observations: [overview, verified(rect(1))] })));
  assert.equal(covered.cropEvidence, "covered");
  assert.deepEqual(covered.cropEvidenceByRow, [null, "covered"]);
  const general = body(await run(tool("note", { ref, observations: [overview, overview] })));
  assert.ok(!("cropEvidence" in general) && !("cropEvidenceByRow" in general));
  const mandatory = { noteCommitted: true, archiveCommitted: true, indexUpdated: false, pendingRecovery: true,
    retryable: false, recovery: "rebuild-index", lockReleased: false, lockRecovery: "offline-lock-recovery",
    cropEvidence: "unverified", cropEvidenceByRow: expected };
  const text = serializeReceipt({ notePath: "x".repeat(7500), indexError: "\n".repeat(6000), ...mandatory });
  assert.ok(Buffer.byteLength(text) <= 8000);
  assert.deepEqual(JSON.parse(text), { truncated: true, ...mandatory });
});

test("soft tracker exceptions never fail delivery or valid notes, and evidence never bypasses hard checks", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref, blobPath } = png();
  const broken = () => { throw new Error("PRIVATE-TRACKER"); };
  const tracker = { record: t.mock.fn(broken), coverage: t.mock.fn(broken) };
  const { write, run, deliver } = session(tracker);
  await deliver(crop(ref, [rect(4)]));
  assert.equal(tracker.record.mock.callCount(), 1);
  for (const args of [
    { ref, ...verified(), cropEvidence: "covered" }, { ref, ...verified(), cropEvidenceByRow: ["covered"] },
    { ref, observations: [{ ...verified(), cropEvidence: "unverified" }] },
    { ref, observations: [verified(), verified(rect(2001))] }, { ref, level: "verified-1:1", content: "no region" },
  ]) assert.equal((await run(tool("note", args))).error.code, -32602);
  assert.throws(() => vault.appendNote(ref, { ...verified(), cropEvidence: "covered" }), InvalidParamsError);
  assert.equal(tracker.coverage.mock.callCount(), 0);
  assert.equal(vault.loadNoteDoc(ref).observations.length, 0);
  const receipt = await write(ref, rect(4));
  assert.equal(receipt.cropEvidence, "unverified");
  assert.equal(receipt.noteCommitted, true);
  assert.equal(tracker.coverage.mock.callCount(), 1);
  fs.writeFileSync(blobPath, "corrupt");
  const bad = await run(note(ref, rect(4)));
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /corruption|mismatch/i);
  assert.equal(tracker.coverage.mock.callCount(), 1);
  assert.equal(vault.loadNoteDoc(ref).observations.length, 1);
  const log = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  assert.doesNotMatch(log, /PRIVATE|cropEvidence|sessionKey|sourceIdentity|region|boxes|rectangles|observations/);
});

test("truncated MCP reads, App detail and App search retain soft evidence while legacy v1 rows are never backfilled", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { run, app, write } = session();
  await write(ref, rect(0));
  const legacy = vault.loadNoteDoc(ref);
  const [row] = legacy.observations;
  for (const bad of [false, null, "verified", ""]) {
    row.cropEvidence = bad;
    assert.ok(validateNoteDocument(legacy, ref).some(message => message.includes("cropEvidence")));
  }
  delete row.cropEvidence;
  vault.withLock(() => vault.saveNoteDoc(legacy));
  assert.equal(vault.verify().ok, true);
  await write(ref, rect(1), { content: "needle " + "证据".repeat(55000) });
  const result = body(await run(tool("note", { ref, action: "read" })));
  const [latest] = result.note.observations;
  assert.equal(latest.textTruncated, true);
  assert.equal(latest.cropEvidence, "unverified");
  const detail = await app("detail", { sha256: ref, obsOffset: 1 });
  assert.equal(detail.observations[0].truncated, true);
  assert.equal(detail.observations[0].cropEvidence, "unverified");
  const page = await app("list", { scope: "all", searchIn: "all", query: "needle" });
  assert.equal(page.items[0].hit.cropEvidence, "unverified");
  assert.equal(vault.rebuildIndex().ok, true);
  assert.equal(vault.verify().ok, true);
  assert.ok(!Object.hasOwn(vault.loadNoteDoc(ref).observations[0], "cropEvidence"));
  assert.ok(!fs.readFileSync(vault.indexPath, "utf8").includes("cropEvidence"));
});

test("Viewer shows the bilingual amber marker only on unverified cards, not on covered or historical rows", async t => {
  const { viewer: panel } = dom(t);
  document.body.append(panel);
  setLocale("zh");
  const observations = ["unverified", "covered", null].map((value, i) => ({
    id: "obs_" + i, text: "row", region: "full", level: "verified-1:1", ...(value && { cropEvidence: value }),
  }));
  const viewer = createViewer({ root: panel, aux: false,
    call: async () => ({ ...image, image, sources: [], observations, obsTotal: 3 }) });
  await viewer.open(image.sha256);
  const reviews = find(panel, "viewer-cards").children;
  assert.equal(reviews.length, 3);
  const cards = reviews.map(row => find(row, "viewer-card"));
  const badge = find(cards[0], "viewer-evidence");
  assert.equal(badge.textContent, "缺少近期 1:1 覆盖证据");
  assert.equal(cards[0].dataset.evidence, "unverified");
  for (const card of cards.slice(1)) assert.equal(find(card, "viewer-evidence"), undefined);
  setLocale("en");
  assert.equal(badge.textContent, "Unverified 1:1 coverage");
  setLocale("zh");
  const css = fs.readFileSync(new URL("../app/viewer.css", import.meta.url), "utf8");
  assert.match(css, /\.viewer-evidence\s*\{[^}]*#fff0cb/);
  viewer.close();
});
