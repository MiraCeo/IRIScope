import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runNode } from "./run-node.mjs";
import { serializerExports, schemaExports } from "./fixtures/module-parity-fixtures.mjs";

// A fresh Node process per entry point catches order-dependent module initialization.
for (const [module, expected, forbidden] of [
  ["mcp-serializers", [...serializerExports, "modelJson", "encodeIndexItem", "serializeInspect", "serializeIndexStats"], "mcp-server"],
  ["vault-schema", [...schemaExports, "bindHeader", "bindImage", "projectIndexItemFromNote", "computeNoteStatus",
    "prepareObservations", "appendPrepared", "noteReceipt", "validProbe", "validDate", "validSortTime",
    "validStats", "normalizeAppDates", "recommend"], "vault"],
  ["diff", ["renderDiff", "MAX_CONCURRENT_DIFF_BYTES", "MAX_DIFF_BOXES", "MAX_PATCH_PAIRS", "clearDiffMetaCache"], "sheet"],
]) {
  test(module + " cold import, no reverse facade import", async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-parity-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const url = new URL("../src/" + module + ".mjs", import.meta.url);
    assert.ok(!fs.readFileSync(url, "utf8").includes("./" + forbidden + ".mjs"));
    const code = `const api = await import(${JSON.stringify(url.href)}); console.log(JSON.stringify(Object.keys(api)))`;
    const keys = JSON.parse(await runNode(tmp, ["--input-type=module", "-e", code]));
    for (const key of expected) assert.ok(keys.includes(key), module + "." + key);
  });
}
