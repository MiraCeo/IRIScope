import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { APP_TOOLS } from "../src/app-router.mjs";
import * as server from "../src/mcp-server.mjs";
import * as serializers from "../src/mcp-serializers.mjs";
import * as schema from "../src/vault-schema.mjs";
import * as vault from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

const serializerExports = [
  "MAX_INLINE_BYTES", "inspectReport", "needsRecovery", "serializeBoundedJson", "serializeCrops",
  "serializeIndexPage", "serializeOverview", "serializePages", "serializeReceipt", "serializeSheet",
];
const schemaExports = [
  "INDEX_SCHEMA_VERSION", "NOTE_SCHEMA_VERSION", "validateIndexItem", "validateNoteDocument", "validateRegion",
];

test("MCP facade keeps the original named exports, serializer identity and tool counts", () => {
  assert.deepEqual(Object.keys(server).sort(), [...serializerExports, "InvalidParamsError", "truncateUtf8Safe",
    "SERVER_INFO", "SUPPORTED_PROTOCOL_VERSIONS", "DEFAULT_PROTOCOL_VERSION", "UnknownToolError", "TOOLS", "MODEL_TOOLS",
    "resolveNoteAction", "toolError", "executeTool", "createMcpHandler", "handleJsonRpcMessage",
    "startStdioServer", "isDirectExecution"].sort());
  for (const name of serializerExports) assert.equal(server[name], serializers[name], name);
  assert.deepEqual([server.MODEL_TOOLS.length, APP_TOOLS.length], [6, 15]);
  assert.equal(new Set([...server.MODEL_TOOLS, ...APP_TOOLS].map(tool => tool.name)).size, 21);
});

test("vault facade keeps the original named exports and schema identity", () => {
  assert.deepEqual(Object.keys(vault).sort(), [...schemaExports, "ANTIGRAVITY_LOSSLESS_MAX_SIDE", "InvalidParamsError",
    "atomicWriteFile", "sha256Buffer", "DEFAULT_VAULT_DIR", "DEFAULT_MAX_CROPS", "DEFAULT_MAX_CROP_BYTES",
    "indexWrites", "indexVersion", "resolveVaultDir", "resolveMaxCrops", "releaseStatus", "IrisVault"].sort());
  for (const name of schemaExports) assert.equal(vault[name], schema[name], name);
});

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
