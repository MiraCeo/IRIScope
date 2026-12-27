import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { ALIASES_FILE, aliasIdentity, setConversationAliasLocked } from "../../src/conversation-aliases.mjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { IrisVault } from "../../src/vault.mjs";

export const read = file => fs.readFileSync(file, "utf8");
export const all = { scope: "all" }, folders = { ...all, view: "folders" };
export const missing = { ok: true, exists: false, revision: 0, entries: new Map(), identity: null };
export const doc = (entries = [], revision = 0) => JSON.stringify({ schemaVersion: 1, revision, entries });
export const rename = (nodeId, label, expectedAliasRevision = 0) =>
  ({ action: "setAlias", vaultEpoch: 1, nodeId, label, expectedAliasRevision });
export const write = (vault, conversationId, label, expectedAliasRevision = 0) =>
  vault.withLock(() => setConversationAliasLocked(vault.root, { conversationId, label, expectedAliasRevision }));
export const fingerprint = file => [aliasIdentity(path.dirname(file)), read(file)];
export const thread = "CaseSensitive-PRIVATE-CONVERSATION";
export const manual = "PRIVATE-ALIAS-🐈";

export function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-alias-")));
  const old = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (old === undefined) delete process.env.IRIS_APP_HTML;
    else process.env.IRIS_APP_HTML = old;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new IrisVault(path.join(home, "vault")), other = new IrisVault(path.join(home, "other"));
  const file = path.join(vault.root, ALIASES_FILE), configPath = path.join(home, "preferences", "config.json");
  const opts = { home, env: {}, legacyDir: path.join(home, "legacy"), configPath };
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vault.root };
  let seq = 0;
  function session(active = vault, host = "HOST-NOT-THE-NODE") {
    const { handlePayload: run, close } = createMcpHandler({ configOptions: { ...opts, vaultDir: active?.root } });
    t.after(close);
    run({ jsonrpc: "2.0", method: "initialize", id: ++seq, params: {
      protocolVersion: "2025-11-25", clientInfo: { name: "aliases", version: "1" },
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
    } });
    run({ jsonrpc: "2.0", method: "notifications/initialized" });
    const rpc = (name, args, id = ++seq) => run({ jsonrpc: "2.0", method: "tools/call", id,
      params: { name, arguments: args, _meta: { "antigravity.google/conversation_id": host } } });
    const app = (name, args, id) => rpc("iris_app_" + name, args, id);
    async function call(...args) {
      const frame = await app(...args);
      assert.equal(frame.error, undefined);
      const body = frame.result.structuredContent;
      assert.equal(body.ok, true, JSON.stringify(body.error));
      return body.data;
    }
    async function failure(name, args) {
      const { result } = await app(name, args);
      assert.equal(result.isError, true);
      return result.structuredContent.error;
    }
    return { app, call, rpc, failure, list: args => call("list", args) };
  }
  function ingest(n, meta = {}, name = "design-" + n + ".png", target = vault) {
    const png = new PNG({ width: 8 + n, height: 8 });
    png.data.fill(n);
    const input = path.join(home, name);
    fs.writeFileSync(input, PNG.sync.write(png));
    return target.ingestFile(input, meta).sha256;
  }
  return { home, env, opts, vault, other, file, ingest, session };
}
