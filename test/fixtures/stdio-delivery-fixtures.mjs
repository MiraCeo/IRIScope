import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { PNG } from "pngjs";
import { IrisVault } from "../../src/vault.mjs";

export function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-delivery-"));
  const old = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_VAULT = path.join(root, "vault");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ref = path.join(root, "source.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 51, height: 43 })));
  return { ref, vault: new IrisVault(undefined, { maxCrops: 1 }), other: new IrisVault(path.join(root, "other")) };
}

export const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2025-03-26", clientInfo: { name: "delivery", version: "1" }, capabilities: {},
} };
export const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
export const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
export const inputFor = (...requests) => Readable.from([requests.map(row => JSON.stringify(row)).join("\n") + "\n"]);
export const crop = (id, ref, vault) => ({ jsonrpc: "2.0", id, method: "tools/call", params: {
  name: "iris_crop", arguments: { ref, vaultDir: vault.root, boxes: [{ x: 1, y: 1, w: 10, h: 10 }] },
} });
