import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { IrisVault } from "../../src/vault.mjs";

const ui = "io.modelcontextprotocol/ui", agy = "com.google.antigravity/ui";
const cid = "antigravity.google/conversation_id";
const mimeType = "text/html;profile=mcp-app", uri = "ui://iris/app.html";
const standard = { [ui]: { mimeTypes: ["text/plain", mimeType] } };
const both = { ...standard, [agy]: { entrypoints: ["aux_pane", "global"] } };
const rpc = (id, method, params) => ({ jsonrpc: "2.0", ...(id !== undefined && { id }), method, params });
const tool = (id, name, args, conversationId) => rpc(id, "tools/call", {
  name, arguments: args, _meta: { [cid]: conversationId },
});
const init = (extensions = both, protocolVersion = "2025-11-25") => rpc(1, "initialize", {
  protocolVersion, clientInfo: { name: "test", version: "1" }, capabilities: { extensions },
});
const ready = rpc(undefined, "notifications/initialized");
const app = (name, args, conversationId) => tool("app:" + name, "iris_app_" + name, args, conversationId);
const size = obj => Buffer.byteLength(JSON.stringify(obj));

function session(...args) {
  const run = createMcpHandler({ launcher: { platform: "win32" } }).handlePayload;
  const handshake = run(init(...args)).result;
  assert.equal(run(ready), null);
  const call = async (...a) => {
    const result = await run(app(...a));
    assert.equal(result.id, "app:" + a[0]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.result.content, []);
    assert.equal(result.result.structuredContent.ok, true, JSON.stringify(result.result.structuredContent.error));
    const max = a[0] === "open" ? 512 : a[0] === "image" ? 768 * 1024 : 256 * 1024;
    assert.ok(size(result) <= max);
    return result.result.structuredContent.data;
  };
  return { run, handshake, call, tools: run(rpc(2, "tools/list")).result.tools };
}

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-protocol-"));
  const old = { AGY_IRIS_VAULT: process.env.AGY_IRIS_VAULT, AGY_IRIS_CONFIG: process.env.AGY_IRIS_CONFIG,
    IRIS_APP_HTML: process.env.IRIS_APP_HTML };
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.AGY_IRIS_VAULT = path.join(tmp, "vault");
  process.env.AGY_IRIS_CONFIG = path.join(tmp, "config.json");
  delete process.env.IRIS_APP_HTML;
  const vault = new IrisVault();
  const ingest = (n, opts = {}) => {
    const file = path.join(tmp, "sample-" + n + ".png");
    const png = new PNG({ width: 25 + n, height: 9 });
    png.data.fill(n);
    fs.writeFileSync(file, PNG.sync.write(png));
    return vault.ingestFile(file, opts);
  };
  return { ...session(), tmp, vault, ingest };
}

export { ui, agy, cid, mimeType, uri, standard, both, rpc, tool, init, ready, app, size, session, setup };
