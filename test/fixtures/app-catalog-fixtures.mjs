import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, seen } from "../index-fixture.mjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";

const all = { scope: "all" };
const album = groupBy => ({ ...all, view: "images", groupBy });
const folders = { ...all, view: "folders" };
const byName = { sortBy: "name", order: "asc" };
const deep = { query: "needle", searchIn: "all" };
const cid = "antigravity.google/conversation_id";
const obs = (conversationId, text, recordedAt = seen) => ({ conversationId, text, recordedAt });
const shas = page => page.items.map(i => i.sha256);

function setup(t, rows) {
  const ctx = fixture(t, rows);
  const { vault, items } = ctx;
  const previous = process.env.AGY_IRIS_VAULT;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = previous;
  });
  process.env.AGY_IRIS_VAULT = vault.root;
  const keys = Object.keys(items);
  const file = i => vault.absPath(items[keys[i]].noteRelPath);
  function note(i, ids = [], texts = []) {
    const { sha256, blobRelPath, width, height, bytes, format, mimeType, projects } = items[keys[i]];
    const doc = {
      schemaVersion: 1, sha256, blobRelPath, image: { width, height, bytes, format, mimeType },
      clients: [], projects, tags: [], originalNames: [], userTitle: "", aiTitle: "", summary: "",
      sources: ids.map(id => ({ recordedAt: seen, client: "agy", via: "test",
        ...(typeof id === "string" ? { conversationId: id } : id) })),
      observations: texts.map((o, n) => ({ id: "obs_" + n, client: "agy", level: "overview", ...o })),
    };
    const target = file(i);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(doc));
    return target;
  }
  const run = createMcpHandler().handlePayload;
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "catalog", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  let seq = 1;
  const rpc = (args, host, id = ++seq) => run({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "iris_app_list", arguments: args, _meta: { [cid]: host } } });
  const list = async (...args) => {
    const frame = await rpc(...args);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024);
    assert.equal(frame.error, undefined);
    const body = frame.result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.data;
  };
  const cancel = requestId => run({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  return { ...ctx, note, file, keys, rpc, list, cancel };
}

export { all, album, folders, byName, deep, obs, shas, setup };
