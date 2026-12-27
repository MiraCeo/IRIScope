import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { MAX_INLINE_BYTES, createMcpHandler, executeTool } from "../../src/mcp-server.mjs";

export function boundedJson(text) {
  assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
  assert.ok(!text.includes("\uFFFD"));
  return JSON.parse(text);
}

export const initParams = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };

export function fixture(t, maxCrops = 120) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const [key, value] of [["AGY_IRIS_OVERVIEW_MAX_SIDE", 2000], ["AGY_IRIS_MAX_CROPS", maxCrops]]) {
    const saved = process.env[key];
    process.env[key] = String(value);
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  const vaultDir = path.join(tmp, "vault");
  const png = (name, width, height) => {
    const file = path.join(tmp, name + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width, height })));
    return file;
  };
  const call = (name, args) => boundedJson(executeTool(name, { vaultDir, ...args }).text);
  const inspect = (paths, overview) => call("iris_inspect", { paths, ...(overview !== undefined && { overview }) }).items;
  return { tmp, vaultDir, png, call, inspect };
}

export function session(vaultDir) {
  const { handlePayload: run } = createMcpHandler();
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  let id = 1;
  const request = (name, args) => ({
    jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: { vaultDir, ...args } },
  });
  const body = reply => boundedJson(reply.result.content[0].text);
  return { run, request, body };
}

// Advance wall time only. Lock timeouts still use the real monotonic clock.
export function delayedClock(t) {
  const NativeDate = Date;
  let extra = 0;
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [NativeDate.now() + extra])); }
    static now() { return NativeDate.now() + extra; }
  };
  t.after(() => { globalThis.Date = NativeDate; });
  return () => { extra += 6500; };
}
