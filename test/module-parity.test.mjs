import assert from "node:assert/strict";
import test from "node:test";
import { APP_TOOLS } from "../src/app-router.mjs";
import * as server from "../src/mcp-server.mjs";
import * as serializers from "../src/mcp-serializers.mjs";
import * as schema from "../src/vault-schema.mjs";
import * as vault from "../src/vault.mjs";
import { serializerExports, schemaExports } from "./fixtures/module-parity-fixtures.mjs";
import { EXPECTED_MODEL_TOOLS, EXPECTED_APP_TOOLS } from "./fixtures/app-protocol-fixtures.mjs";

test("MCP facade keeps the original named exports, serializer identity and tool counts", () => {
  assert.deepEqual(Object.keys(server).sort(), [...serializerExports, "InvalidParamsError", "truncateUtf8Safe",
    "SERVER_INFO", "SUPPORTED_PROTOCOL_VERSIONS", "DEFAULT_PROTOCOL_VERSION", "UnknownToolError", "TOOLS", "MODEL_TOOLS",
    "resolveNoteAction", "toolError", "executeTool", "createMcpHandler", "handleJsonRpcMessage",
    "startStdioServer", "isDirectExecution"].sort());
  for (const name of serializerExports) assert.equal(server[name], serializers[name], name);
  assert.deepEqual([server.MODEL_TOOLS.length, APP_TOOLS.length], [6, 15]);
  assert.deepEqual(server.MODEL_TOOLS.map(tool => tool.name), EXPECTED_MODEL_TOOLS);
  assert.deepEqual(APP_TOOLS.map(tool => tool.name), EXPECTED_APP_TOOLS);
  assert.equal(new Set([...server.MODEL_TOOLS, ...APP_TOOLS].map(tool => tool.name)).size, 21);
});

test("vault facade keeps the original named exports and schema identity", () => {
  assert.deepEqual(Object.keys(vault).sort(), [...schemaExports, "ANTIGRAVITY_LOSSLESS_MAX_SIDE", "InvalidParamsError",
    "atomicWriteFile", "sha256Buffer", "DEFAULT_VAULT_DIR", "DEFAULT_MAX_CROPS", "DEFAULT_MAX_CROP_BYTES",
    "indexWrites", "indexVersion", "resolveVaultDir", "resolveMaxCrops", "releaseStatus", "IrisVault"].sort());
  for (const name of schemaExports) assert.equal(vault[name], schema[name], name);
});
