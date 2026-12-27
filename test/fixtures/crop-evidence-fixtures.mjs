import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { conversationField } from "../../src/consumption.mjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { IrisVault } from "../../src/vault.mjs";

export const rect = (x, y = 0, w = 1, h = 1) => ({ x, y, w, h });
export const thread = "PRIVATE-Conversation";

export const verified = (region, content = "PRIVATE-Observation") =>
  ({ level: "verified-1:1", content, ...(region ? { region } : { full: true }) });
export const overview = { level: "overview", content: "summary" };
export const init = (protocolVersion = "2025-11-25") => ({ jsonrpc: "2.0", method: "initialize", id: 1, params: {
  protocolVersion, clientInfo: { name: "crop-evidence", version: "1" },
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
} });
export const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
let seq = 1;
export const tool = (name, args, conversation = thread) => ({ jsonrpc: "2.0", method: "tools/call", id: ++seq,
  params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: conversation } } });
export const line = msg => JSON.stringify(msg) + "\n";
export const crop = (ref, boxes, extra = {}, host) => tool("crop", { ref, boxes, ...extra }, host);
export const note = (ref, region, extra = {}, host) => tool("note", { ref, ...verified(region), ...extra }, host);
export function body(frame) {
  assert.equal(frame.error, undefined);
  const text = frame.result.content[0].text;
  assert.equal(frame.result.isError, false, text);
  assert.ok(Buffer.byteLength(text) <= 8000);
  return JSON.parse(text);
}

export function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-evidence-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  const configPath = path.join(dir, "prefs", "config.json");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vault.root };
  const previous = {};
  for (const [key, value] of Object.entries({ AGY_IRIS_PREWARM: "1", AGY_IRIS_MAX_CROPS: "120",
    AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vault.root })) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  function ingest(bytes, ext = "png") {
    const file = path.join(dir, "fixture-" + ++seq + "." + ext);
    fs.writeFileSync(file, bytes);
    return { ...vault.ingestFile(file), file };
  }
  function png(w = 2001, h = 12) {
    const src = new PNG({ width: w, height: h });
    src.data.fill(seq % 256);
    return ingest(PNG.sync.write(src));
  }
  function session(evidenceTracker, version) {
    const { handlePayload: run, close } = createMcpHandler({ vaultDir: vault.root, evidenceTracker });
    t.after(close);
    run(init(version));
    run(ready);
    const stage = request => run(request, { deferBatch: true });
    async function deliver(request) {
      const batch = await stage(request);
      const frame = batch.finish();
      batch.confirmDelivery();
      batch.log();
      return body(frame);
    }
    const write = async (...args) => body(await run(note(...args)));
    const app = async (name, args) => {
      const { result } = await run(tool("app_" + name, args));
      assert.equal(result.structuredContent.ok, true, JSON.stringify(result.structuredContent.error));
      return result.structuredContent.data;
    };
    return { run, stage, deliver, write, app, close };
  }
  return { vault, dir, env, session, ingest, png };
}
