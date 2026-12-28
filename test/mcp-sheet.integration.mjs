import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { resolveConfig } from "../src/config.mjs";
import { consumption } from "../src/consumption.mjs";
import { getHistoryConversation, clearConversationHistoryLocked, readConversationHistory } from "../src/conversation-history.mjs";
import { PrewarmSession } from "../src/prewarm.mjs";
import { IrisVault } from "../src/vault.mjs";
import { host, filter, body, fixture } from "./fixtures/mcp-sheet-fixtures.mjs";

test("sheet browse: auto starts at 3x4, cursor stays vault-bound and a grid override resets the limit", t => {
  const { dir, vault, call, image } = fixture(t);
  const items = Array.from({ length: 17 }, () => image());
  const first = body(call({ tag: "private-tag", query: "private-title", project: "private-project" }));
  assert.deepEqual([first.mode, first.grid, first.count, first.matched], ["browse", "3x4", 12, 17]);
  assert.equal(first.sheets[0].pixelExact, false);
  const cursor = first.nextCursor;
  assert.ok(cursor);
  const index = args => call(args, undefined, undefined, "iris_index");
  assert.equal(body(index({ cursor }), true).code, "CURSOR_EXPIRED");
  assert.equal(body(call({ cursor: body(index({ limit: 1 })).nextCursor }), true).code, "CURSOR_EXPIRED");
  assert.equal(call({ cursor, tag: "private-tag" }).error.code, -32602);
  assert.equal(call({ cursor, vaultDir: path.join(dir, "wrong") }).error.code, -32602);
  const second = body(call({ cursor, grid: "2x2", vaultDir: vault.root }));
  assert.deepEqual([second.grid, second.count], ["2x2", 4]);
  assert.ok(second.nextCursor && second.nextCursor !== cursor);
  assert.equal(body(call({ cursor }), true).code, "CURSOR_EXPIRED");
  const last = body(call({ cursor: second.nextCursor }));
  assert.deepEqual([last.grid, last.count, last.nextCursor], ["2x2", 1, null]);
  const returned = [first, second, last].flatMap(page => page.sheets[0].slots.map(r => r.sha256));
  assert.deepEqual(returned.sort(), items.map(it => it.sha256).sort());
});

test("sheet cursor is leased across a real prewarm unlock wait, and is reusable after a render failure", async t => {
  const { configOptions: options, image, call } = fixture(t);
  const item = image();
  image(); image();
  const first = body(call({ grid: "pack", limit: 1 }));
  const cursor = first.nextCursor;
  assert.ok(cursor);
  const prewarm = new PrewarmSession();
  let release, entered;
  const pendingUnlock = new Promise(resolve => { release = resolve; });
  const publishing = new Promise(resolve => { entered = resolve; });
  t.mock.method(IrisVault.prototype, "publishCold", () => {
    entered(true);
    return { published: false, pendingUnlock };
  });
  const binding = { config: resolveConfig(options), options, state: { retired: false } };
  try {
    prewarm.replace(binding, { paneId: randomUUID(), revision: 1,
      items: [{ sha256: item.sha256, region: { x: 0, y: 0, w: 10, h: 10 } }] });
    assert.ok(await Promise.race([publishing, prewarm.whenIdle()]), "prewarm never reached the unlock barrier");
    const accepted = call({ cursor });
    assert.ok(accepted instanceof Promise);
    assert.equal(body(call({ cursor }), true).code, "CURSOR_EXPIRED");
    release();
    const next = body(await accepted);
    assert.equal(next.count, 1);
    const continuation = { cursor: next.nextCursor };
    const lock = t.mock.method(IrisVault.prototype, "withLock", () => { throw Object.assign(new Error(), { code: "EIO" }); });
    assert.equal(body(call(continuation), true).code, "EIO");
    lock.mock.restore();
    assert.equal(body(call(continuation)).nextCursor, null);
  } finally {
    release();
    await prewarm.whenIdle();
    prewarm.close();
  }
});

test("browse, contact grids, missing hosts and oversize originals never consume or persist history", async t => {
  const { image, vault, records, stage, deliver } = fixture(t);
  const a = image(), b = image(), refs = [a.sha256, b.sha256];
  const markers = (...extra) => [host, filter].map(id => consumption.query(vault.physicalKey, id, [a, b, ...extra]));
  const before = markers();
  await deliver({ refs }, host);
  await deliver({ grid: "2x2", refs }, host);
  await deliver({ grid: "pack", conversationId: filter }); // membership cannot stand in for host identity
  await deliver({ grid: "pack", conversationId: filter }, "  ");
  assert.equal(records.mock.callCount(), 0);
  await deliver({ grid: "pack", conversationId: filter }, host);
  assert.deepEqual(records.mock.calls.map(c => c.arguments[0].conversationId), [host, host]);
  assert.deepEqual(markers(), before, "browse and contact grids never start a consumption sequence");
  await deliver({ grid: "pack", refs });
  await deliver({ grid: "pack", refs }, "  ");
  assert.equal(records.mock.callCount(), 2);
  const large = image(2001, 4);
  const oversize = await deliver({ grid: "pack", refs: [large.sha256] }, host);
  assert.equal(oversize.sheets[0].reason, "OVERSIZE");
  const failed = stage({ grid: "pack", refs: [a.sha256, "0".repeat(64)] }, host);
  assert.equal(body(failed.finish(), true).code, "IMAGE_NOT_FOUND");
  await failed.confirmDelivery();
  for (const marker of markers(large)) assert.deepEqual(marker.consumed, [null, null, null]);
  assert.equal(readConversationHistory(vault.root).exists, false);
});

test("a clear during a pack join or after review fences history but preserves queue consumption", async t => {
  const { configOptions: options, image, vault, stage, deliver } = fixture(t);
  const items = [image(), image()], args = { grid: "pack", refs: items.map(it => it.sha256) };
  const clear = () => vault.withLock(() => clearConversationHistoryLocked(vault.root, { scope: "current", conversationId: host }));
  const read = () => readConversationHistory(vault.root);
  const prewarm = new PrewarmSession();
  try {
    prewarm.replace({ config: resolveConfig(options), options, state: { retired: false } }, {
      paneId: randomUUID(), revision: 1, items: items.map(({ sha256 }) => ({ sha256, region: null })),
    });
    await tick(); // After deferred dispatch, before the worker response.
    const pending = stage(args, host);
    assert.ok(pending instanceof Promise);
    const peer = clear(); // No in-process sequence fence: the disk epoch alone must prevent resurrection.
    const late = await pending;
    assert.equal(body(late.finish()).sheets[0].cached, true);
    await late.confirmDelivery();
    assert.equal(read().revision, peer.revision);
  } finally {
    await prewarm.whenIdle();
    prewarm.close();
  }
  assert.equal(read().conversations.size, 0);
  assert.ok(consumption.query(vault.physicalKey, host, items).consumed.every(seq => seq > 0));
  await deliver(args, host);
  assert.equal(getHistoryConversation(read(), host).entries.length, 2);
  const earlier = stage(args, host);
  body(earlier.finish());
  const local = clear();
  consumption.clearHistory(vault.physicalKey, host);
  await earlier.confirmDelivery();
  assert.equal(read().revision, local.revision);
  assert.deepEqual(consumption.history(vault.physicalKey, host), []);
});
