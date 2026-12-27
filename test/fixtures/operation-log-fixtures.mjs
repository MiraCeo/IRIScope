import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { executeAppTool } from "../../src/app-router.mjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { IrisVault } from "../../src/vault.mjs";

export function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-log-"));
  const old = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_VAULT = path.join(tmp, "vault");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = old;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const vault = new IrisVault();
  const current = path.join(vault.logsDir, "iris.jsonl");
  const previous = path.join(vault.logsDir, "iris.1.jsonl");
  const lock = path.join(vault.logsDir, ".writer.lock");
  const file = path.join(tmp, "secret-name.png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 100, height: 100 })));
  const run = createMcpHandler().handlePayload;
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", clientInfo: { name: "log", version: "1" }, capabilities: {},
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const model = (name, args) => {
    const response = run({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "iris_" + name, arguments: args } });
    assert.equal(response.result.isError, false);
    return JSON.parse(response.result.content[0].text);
  };
  return { vault, tmp, file, current, previous, lock, model, run };
}

export const app = (name, args) => executeAppTool("iris_app_" + name, args);
export const read = file => fs.readFileSync(file, "utf8");
