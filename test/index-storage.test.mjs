import assert from "node:assert/strict";
import test from "node:test";
import { MAX_INLINE_BYTES } from "../src/mcp-server.mjs";
import { IrisVault } from "../src/vault.mjs";
import { fixture } from "./index-fixture.mjs";

test("P1-02: snapshot accounting charges a view's entire backing allocation", t => {
  const { queries, items, vault } = fixture(t, [{}], { maxBytes: 4096 });
  const page = queries.prepare({ fields: [] });
  const encode = () => Buffer.alloc(8192).subarray(0, 32);
  assert.throws(() => queries.freeze(page, vault, { items }, encode, MAX_INLINE_BYTES), { code: "SNAPSHOT_TOO_LARGE" });
});

test("freeze charges exact missing-index storage before note I/O and never retains metadata bodies", t => {
  const { queries, items, vault } = fixture(t, [{}, {}, {}]);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const query = Array.from({ length: 300 }, (_, i) => "term-" + i).join(" ");
  const freeze = () => {
    const page = queries.prepare({ query, fields: [], includeObservations: true });
    queries.freeze(page, vault, { items }, row => Buffer.alloc(Buffer.byteLength(JSON.stringify(row))), MAX_INLINE_BYTES);
    return page;
  };
  const partial = freeze();
  let vectorBytes = 0;
  for (const row of partial.rows) {
    assert.ok(!("it" in row));
    assert.equal(row.missing.length, 300);
    assert.equal(row.missing.buffer.byteLength, row.missing.byteLength);
    vectorBytes += row.missing.byteLength;
  }
  for (const item of Object.values(items)) item.summary = query;
  const complete = freeze();
  assert.ok(partial.bytes >= complete.bytes + vectorBytes);
  queries.maxBytes = partial.bytes - 1;
  for (const item of Object.values(items)) item.summary = "";
  assert.throws(freeze, { code: "SNAPSHOT_TOO_LARGE" });
  assert.equal(reads.mock.callCount(), 0);
});
