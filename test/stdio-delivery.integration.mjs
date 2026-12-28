import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { cropRef } from "../src/imaging.mjs";
import { startStdioServer } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";
import { init, ready, inputFor, crop } from "./fixtures/stdio-delivery-fixtures.mjs";

function blocked(input) {
  const output = new EventEmitter(), replies = [];
  output.write = (line, complete) => {
    replies.push(JSON.parse(line));
    queueMicrotask(complete);
    return replies.length !== 1;
  };
  return { output, replies, done: startStdioServer({ input, output }) };
}

function stale(file) {
  const old = new Date("2000-01-01T00:00:00Z");
  fs.utimesSync(file, old, old);
  return fs.statSync(file).mtimeMs;
}

function singletons(tmp) {
  const ref = path.join(tmp, "large.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 2120, height: 64 })));
  const sessions = [];
  // Share the real five-second wait, but use independent streams and vaults
  // for every version, tool and outcome. No request below is a JSON-RPC array.
  for (const protocolVersion of ["2026-07-28", "2025-11-25", "2025-03-26", "2024-11-05"]) {
    const initVersion = { ...init, params: { ...init.params, protocolVersion } };
    const cases = [];
    for (const name of ["iris_crop", "iris_overview", "iris_inspect"]) {
      for (const evict of [true, false]) {
        const id = [protocolVersion, name, evict].join("-");
        const vault = new IrisVault(path.join(tmp, id));
        const request = crop(id, ref, vault);
        request.params.name = name;
        if (name === "iris_overview") request.params.arguments = { vaultDir: vault.root, ref, layout: "single", ruler: true };
        if (name === "iris_inspect") request.params.arguments = { vaultDir: vault.root, paths: [ref], overview: true };
        cases.push({ id, vault, request, name, evict });
      }
    }
    const input = inputFor(initVersion, ready, ...cases.map(c => c.request));
    sessions.push({ ...blocked(input), cases });
  }
  return sessions;
}

describe("stdio delivery after more than five seconds of backpressure", () => {
  let tmp, batch, sessions;
  let vault, other, sha256, survivor, oldMtime;
  after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-delivery-"));
    const ref = path.join(tmp, "source.png");
    fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 51, height: 43 })));
    vault = new IrisVault(path.join(tmp, "vault"), { maxCrops: 1 });
    other = new IrisVault(path.join(tmp, "other"));
    batch = blocked(inputFor(init, ready, [crop(2, ref, vault), crop(3, ref, other)]));
    sessions = singletons(tmp);
    const streams = [batch, ...sessions];
    const all = sessions.flatMap(s => s.cases);
    try {
      await tick();
      for (const { output, replies } of streams) {
        assert.equal(replies.length, 1);
        assert.equal(output.listenerCount("drain"), 1);
      }
      assert.equal(readOperations(vault).total, 0);
      assert.equal(fs.existsSync(vault.lockPath), false);
      [sha256] = Object.keys(vault.loadIndexRaw().items);
      const png = v => {
        const files = fs.readdirSync(v.cropsDir).filter(name => name.endsWith(".png"));
        assert.equal(files.length, 1, v.root);
        return path.join(v.cropsDir, files[0]);
      };
      const file = png(vault);
      assert.ok(fs.existsSync(file));
      survivor = png(other);
      oldMtime = stale(survivor);
      for (const c of all) {
        assert.equal(fs.existsSync(c.vault.lockPath), false);
        assert.equal(readOperations(c.vault).total, 0);
        c.outputPath = png(c.vault);
        [c.sha256] = Object.keys(c.vault.loadIndexRaw().items);
        if (!c.evict) c.oldMtime = stale(c.outputPath);
      }
      // Start the single real grace window only after every stream is blocked.
      await delay(5250);
      cropRef(vault, sha256, { boxes: [{ x: 10, y: 10, w: 10, h: 10 }] });
      assert.ok(!fs.existsSync(file));
      const child = [
        'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
        'import { cropRef } from "' + new URL("../src/imaging.mjs", import.meta.url).href + '";',
        'for (const root of process.argv.slice(1)) {',
        '  const vault = new IrisVault(root, { maxCrops: 1 });',
        '  const [sha] = Object.keys(vault.loadIndexRaw().items);',
        '  cropRef(vault, sha, { boxes: [{x: 25, y: 3, w: 11, h: 12}] });',
        '}',
      ].join("\n");
      await runNode(tmp, ["--input-type=module", "-e", child, ...all.filter(c => c.evict).map(c => c.vault.root)]);
      for (const c of all) assert.equal(fs.existsSync(c.outputPath), !c.evict, c.id);
      assert.equal(fs.statSync(survivor).mtimeMs, oldMtime);
      for (const c of all) {
        if (!c.evict) assert.equal(fs.statSync(c.outputPath).mtimeMs, c.oldMtime, c.id);
      }
    } finally {
      for (const s of streams) s.output.emit("drain");
      await Promise.all(streams.map(s => s.done));
    }
  });

  test("a batch expires an evicted crop, refreshes a survivor and logs final outcomes", () => {
    const { replies } = batch;
    assert.equal(replies.length, 2);
    const [missing, valid] = replies[1].map(r => JSON.parse(r.result.content[0].text));
    assert.equal(missing.code, "OUTPUT_EXPIRED");
    assert.ok(missing.archiveCommitted && missing.noteCommitted);
    assert.ok(!missing.crops && !missing.outputPath);
    assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
    assert.equal(valid.crops[0].outputPath, survivor);
    assert.ok(fs.statSync(survivor).mtimeMs > oldMtime);
    const records = readOperations(vault).items;
    assert.equal(records.length, 1);
    assert.equal(records[0].event, "crop");
    assert.equal(records[0].code, "OUTPUT_EXPIRED");
    assert.equal(records[0].ok, false);
    assert.equal(readOperations(other).items[0].ok, true);
  });

  test("all four protocols revalidate singleton crop, overview and inspect after cross-process eviction", () => {
    for (const { replies, cases } of sessions) {
      assert.deepEqual(replies.slice(1).map(r => r.id), cases.map(c => c.id));
      for (const [i, c] of cases.entries()) {
        const result = replies[i + 1].result;
        const text = result.content[0].text;
        assert.ok(Buffer.byteLength(text) <= 8000);
        const data = JSON.parse(text);
        const entry = c.name === "iris_inspect" ? data.items[0] : data;
        const promised = entry.crops?.[0].outputPath ?? entry.overviewPath ?? entry.outputPath;
        assert.equal(entry.sha256, c.sha256);
        assert.equal(c.vault.loadNoteDoc(c.sha256).seenCount, 1);
        const { items: logs } = readOperations(c.vault);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].ok, !c.evict, c.id);
        assert.equal(logs[0].source, "mcp");
        assert.equal(logs[0].ref, c.sha256.slice(0, 8));
        assert.equal(logs[0].cached, c.evict ? undefined : false);
        if (c.evict) {
          assert.equal(promised, undefined);
          assert.equal(entry.code, "OUTPUT_EXPIRED", c.id);
          assert.equal(logs[0].code, "OUTPUT_EXPIRED");
          assert.equal(entry.archiveCommitted, true);
          assert.equal(entry.noteCommitted, true);
        } else {
          assert.equal(promised, c.outputPath);
          assert.ok(fs.statSync(promised).mtimeMs > c.oldMtime, c.id);
        }
      }
    }
  });
});
