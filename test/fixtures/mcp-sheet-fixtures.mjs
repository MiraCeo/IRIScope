import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { conversationField } from "../../src/consumption.mjs";
import { CropEvidenceTracker } from "../../src/crop-evidence.mjs";
import { createMcpHandler } from "../../src/mcp-server.mjs";
import { SheetQueries } from "../../src/sheet.mjs";
import { IrisVault } from "../../src/vault.mjs";

export const host = "private-host", filter = "private-filter";
export function bounded(text) {
  assert.ok(Buffer.byteLength(text) <= 8000);
  return JSON.parse(text);
}

export function body(frame, error = false) {
  assert.equal(frame.error, undefined);
  const text = frame.result.content[0].text;
  assert.equal(frame.result.isError, error, text);
  return bounded(text);
}

export function fixture(t, scan = {}, tracker = new CropEvidenceTracker()) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-mcp-sheet-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  const configOptions = { home: dir, vaultDir: vault.root, configPath: path.join(dir, "prefs", "config.json"),
    legacyDir: path.join(dir, "legacy"), env: {} };
  const records = tracker && t.mock.method(tracker, "record");
  const sheetQueries = new SheetQueries({ scan: { now: () => 0, ...scan } });
  const { handlePayload: run, close } = createMcpHandler({ configOptions, sheetQueries, evidenceTracker: tracker });
  t.after(() => {
    close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let id = 0, n = 0;
  run({ jsonrpc: "2.0", id: ++id, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "sheet", version: "1" }, capabilities: {},
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  function call(args, conversation, options, name = "iris_sheet") {
    return run({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args,
      ...(conversation !== undefined && { _meta: { [conversationField]: conversation } }) } }, options);
  }
  const stage = (args, conversation) => call(args, conversation, { deferBatch: true });
  async function deliver(args, conversation) {
    const batch = await stage(args, conversation);
    const result = body(batch.finish());
    await batch.confirmDelivery();
    batch.log();
    return result;
  }
  function image(width = 60, height = 30) {
    const file = path.join(dir, "private-file-" + ++n + ".png");
    fs.writeFileSync(file, PNG.sync.write({ width, height, data: Buffer.alloc(4 * width * height, n) }));
    return vault.ingestFile(file, { conversationId: filter, project: "private-project", tags: ["private-tag"],
      aiTitle: "private-title-" + n });
  }
  return { dir, vault, configOptions, run, call, stage, deliver, image, records, tracker };
}
