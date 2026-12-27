import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { IrisVault } from "../../src/vault.mjs";

const upload = { originalName: "draft.png", bytes: 8, via: "app-picker" };
const list = { scope: "all" };
const folders = { ...list, view: "folders" };
const change = (vaultDir, expectedRevision = 1) =>
  ({ action: "update", vaultDir, expectedRevision, createIfMissing: true });

function connect(configOptions, queueRead) {
  const run = createMcpHandler({ configOptions, queueRead }).handlePayload;
  let seq = 0;
  run({ jsonrpc: "2.0", id: ++seq, method: "initialize", params: {
    clientInfo: { name: "settings", version: "1" }, protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rpc = (name, args, id = ++seq) => run({
    jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
  });
  const app = (name, ...args) => rpc("iris_app_" + name, ...args);
  const call = async (...args) => {
    const frame = await app(...args);
    assert.equal(frame.error, undefined);
    const { data, ok, error } = frame.result.structuredContent;
    assert.equal(ok, true, JSON.stringify(error));
    return data;
  };
  const expect = async (name, args, code) => {
    const frame = await app(name, args);
    assert.deepEqual(frame.result.content, []);
    assert.equal(frame.result.isError, true);
    assert.equal(frame.result.structuredContent.error.code, code);
  };
  const listTools = () => run({ jsonrpc: "2.0", id: ++seq, method: "tools/list" }).result.tools;
  return { rpc, app, call, expect, listTools };
}

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-switch-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "prefs", "config.json");
  const a = path.join(home, "A"), b = path.join(home, "B");
  fs.mkdirSync(path.dirname(file));
  fs.mkdirSync(a);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision: 1, vaultDir: a, locale: "auto", hoverDwellMs: 400 }));
  const opts = { env: { AGY_IRIS_CONFIG: file }, legacyDir: path.join(home, "legacy"), home };
  const ingest = (n, dir = a) => {
    const file = path.join(home, n + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width: n, height: n })));
    return new IrisVault(dir).ingestFile(file, { project: "Album" });
  };
  return { home, file, a, b, opts, ingest, ...connect(opts) };
}

export { upload, list, folders, change, connect, fixture };
