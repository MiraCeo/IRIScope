import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { all, folders, deep, obs, shas, setup } from "./fixtures/app-catalog-fixtures.mjs";

test("P1-01: exact 120-byte hits do not pin twenty 1 MiB observations in the live deep snapshot", async t => {
  const { dir, note } = setup(t, Array.from({ length: 20 }, () => ({})));
  const query = "AbCD".repeat(30);
  const padding = "x".repeat(512 * 1024 - 60);
  for (let i = 0; i < 20; i++) note(i, [], [{ ...obs(null, padding + query + padding), id: "observation_number_" + i }]);
  // Measure a separate process: no fixture strings, test mocks or parallel
  // tests contribute to the retained heap. Re-read after GC to keep the
  // snapshot live, rather than passing merely because it was discarded.
  const source = `
    import assert from "node:assert/strict";
    import { setImmediate as tick } from "node:timers/promises";
    import { executeAppTool } from "${new URL("../src/app-router.mjs", import.meta.url).href}";
    async function read(args) {
      const result = await executeAppTool("iris_app_list", { scope: "all", ...args });
      assert.ok(result.structuredContent.ok);
      return result.structuredContent.data;
    }
    const heap = async () => {
      await tick();
      global.gc();
      global.gc();
      return process.memoryUsage().heapUsed;
    };
    await read({});
    const before = await heap();
    const args = { query: "${query}", searchIn: "all" };
    let offset = 0, snapshotId, count = 0;
    do {
      const page = await read({ ...args, offset, ...(snapshotId && { snapshotId }) });
      for (const row of page.items) {
        assert.deepEqual(row.hit, { id: "observation_number_" + count++, text: args.query });
      }
      snapshotId = page.snapshotId;
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(count, 20);
    const retained = await heap() - before;
    assert.equal((await read({ ...args, snapshotId })).items[0].hit.text, args.query);
    console.log(retained);
  `;
  const stdout = (await runNode(dir, ["--expose-gc", "--input-type=module", "-"], source)).trim();
  assert.match(stdout, /^-?\d+$/, "expected one signed heap delta in bytes");
  const retained = Number(stdout);
  assert.ok(Number.isSafeInteger(retained));
  t.diagnostic("retained heap after GC: " + retained + " B");
  assert.ok(retained < 8 * 1024 * 1024, "a 120 B slice retained the observation body");
});

test("bounded slices allow empty intermediate pages, repeated backwards reads, and no scan through a changed index", async t => {
  const { list, rpc, note, keys, vault, items } = setup(t, Array.from({ length: 132 }, () => ({})));
  for (let i = 0; i < 132; i++) note(i, [], i >= 129 ? [obs("A", "needle")] : []);
  const args = { ...all, ...deep, limit: 1 };
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  let part = await list(args);
  assert.ok(!part.scanComplete && part.scanned > 0 && part.scanned <= 128);
  assert.equal(part.totalCandidates, 132);
  assert.equal(part.total, 0);
  assert.equal(part.items.length, 0);
  assert.equal(reads.mock.callCount(), part.scanned);
  const next = offset => list({ ...args, snapshotId: part.snapshotId, offset });
  const first = part;
  const pages = [];
  while (!part.scanComplete) {
    const scanned = part.scanned;
    assert.ok(part.nextOffset > part.offset);
    part = await next(part.nextOffset);
    assert.ok(part.scanned > scanned && part.scanned - scanned <= 128);
    if (part.items.length) pages.push(part);
  }
  assert.equal(part.total, 3);
  assert.equal(part.nextOffset, null);
  assert.deepEqual(pages.flatMap(shas), keys.slice(129));
  assert.equal((await next(0)).nextOffset, first.nextOffset);
  assert.deepEqual((await next(pages[0].offset)).items, pages[0].items);
  assert.equal(reads.mock.callCount(), 132);
  const again = await list(args);
  vault.saveIndex({ items });
  const stale = await rpc({ ...args, snapshotId: again.snapshotId, offset: again.nextOffset });
  assert.equal(stale.result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("byte budget defers rather than dropping the next note; cancellation discards a partially scanned page", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{}, {}, {}]);
  const prefix = "x".repeat(2200000);
  note(0, [], [obs("A", prefix)]);
  note(1, [], [obs("A", prefix + "needle")]);
  note(2);
  const opts = { ...all, ...deep };
  const first = await list(opts);
  assert.equal(first.scanned, 1);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.skipped, 0);
  const next = { ...opts, snapshotId: first.snapshotId, offset: 1 };
  const slow = rpc(next, null, "deep");
  cancel("deep");
  assert.equal(await slow, null);
  assert.deepEqual(shas(await list(next)), [keys[1]]);
});

test("cold aggregation shares a cancellable flight, yields between notes and does not publish a mixed generation", async t => {
  const { vault, items, keys, list, note, rpc, cancel } = setup(t, Array.from({ length: 2000 }, () => ({})));
  for (let i = 0; i < 2000; i++) note(i, ["A"]);
  const raw = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const orig = IrisVault.prototype.loadNoteDoc;
  let changed = false;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...args) {
    const doc = orig.apply(this, args);
    if (!changed && args[0] === keys[2]) {
      changed = true;
      note(0, ["B"]);
      items[keys[0]].userTitle = "changed";
      vault.saveIndex({ items });
    }
    return doc;
  });
  const abandoned = rpc(folders, "C", "stop");
  cancel("stop");
  assert.equal(await abandoned, null);
  await tick();
  assert.equal(reads.mock.callCount(), 0);
  raw.mock.resetCalls();
  const shared = rpc(folders, "A", "shared");
  const survivor = list(folders, "B");
  cancel("shared");
  assert.equal(await shared, null);
  await tick();
  assert.ok(reads.mock.callCount() <= 128);
  const result = await survivor;
  assert.equal(raw.mock.callCount(), 2, "one initial load plus the changed generation");
  assert.ok(changed);
  const host = result.items.find(i => i.current);
  assert.equal(host.client, "agy");
  const conversations = await list({ ...folders, nodeId: host.nodeId }, "B");
  assert.equal(conversations.items.find(i => i.current).conversationId, "B");
  assert.equal(conversations.items.find(i => i.conversationId === "A").count, 1999);
  const before = reads.mock.callCount();
  assert.deepEqual(shas(await list({}, "B")), [keys[0]]);
  assert.equal(reads.mock.callCount(), before);
});
