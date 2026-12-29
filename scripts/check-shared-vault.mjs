// Offline black-box exercise: the two shipping stdio entry points share only
// a newly created Vault. Neither host talks to a desktop or an online model.
// Run: node scripts/check-shared-vault.mjs [--rounds 16] [--strict-history]
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const args = process.argv.slice(2);
const strict = args.at(-1) === "--strict-history";
if (strict) args.pop();
const rounds = args.length ? Number(args[1]) : 16;
if (args.length && (args.length !== 2 || args[0] !== "--rounds" ||
    !Number.isInteger(rounds) || rounds < 1 || rounds > 128)) {
  throw new Error("Usage: node scripts/check-shared-vault.mjs [--rounds 1..128] [--strict-history]");
}

const entry = file => fileURLToPath(new URL("../" + file, import.meta.url));
const clients = ["agy", "codex"];
const thread = "shared-thread-id"; // deliberately the same on both hosts
const boxes = [{ x: 3, y: 5, w: 23, h: 17 }, { x: 45, y: 21, w: 19, h: 13 }];
const memoryOnly = [];
const recent = [[], []];
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-shared-")));
const vault = path.join(root, "vault");

function options(client) {
  const home = path.join(root, client);
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:AGY_IRIS_|IRIS_|CODEX_|NODE_OPTIONS$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|TMPDIR$|TMP$|TEMP$)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
    IRIS_VAULT: vault, IRIS_CONFIG: path.join(home, "config.json"), IRIS_PREWARM: "0",
  });
  return { env, cwd: home, windowsHide: true, timeout: 180000 };
}

// Keep only one request in flight per peer; contention is between processes.
// A failed write always fails the run. Never replay a potentially committed note.
function start(client) {
  const codex = client === "codex";
  const child = spawn(process.execPath, [entry(codex ? "codex/entry.mjs" : "src/mcp-entry.mjs")],
    { ...options(client), stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let counter = 0;
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  async function rpc(method, params) {
    const id = ++counter;
    send({ id, method, params });
    const line = await lines.next();
    assert(!line.done, client + ": early EOF");
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    assert(!reply.error, client + ": " + JSON.stringify(reply.error));
    return reply.result;
  }
  async function call(name, args = {}, id = thread) {
    const meta = codex ? { threadId: id } : { "antigravity.google/conversation_id": id };
    const result = await rpc("tools/call", { name: "iris_" + name, arguments: args, _meta: meta });
    if (result.isError) assert.fail(client + " " + name + ": " + JSON.stringify(result.structuredContent?.error ?? result.content));
    if (name.startsWith("app_")) {
      assert(result.structuredContent.ok, JSON.stringify(result.structuredContent.error));
      return result.structuredContent.data;
    }
    return { data: JSON.parse(result.content[0].text), images: result.content.slice(1) };
  }
  async function connect() {
    const prefix = "io.modelcontextprotocol/";
    const clientInfo = { name: client, version: "1" };
    const capabilities = { extensions: {
      [prefix + "ui"]: { mimeTypes: ["text/html;profile=mcp-app"] },
      [codex ? "openai/ui" : "com.google.antigravity/ui"]: {},
    } };
    if (codex) {
      await rpc("server/discover", { _meta: {
        [prefix + "protocolVersion"]: "2026-07-28", [prefix + "clientInfo"]: clientInfo,
        [prefix + "clientCapabilities"]: capabilities,
      } });
    } else {
      await rpc("initialize", { protocolVersion: "2025-11-25", clientInfo, capabilities });
      send({ method: "notifications/initialized" });
    }
    const settings = await call("app_settings", { action: "get" });
    assert.equal(settings.vaultSource, "env");
    assert.equal(fs.realpathSync.native(settings.vaultDir), vault);
    const open = await call("app_open");
    assert.equal(open.hostClient, client);
    assert.equal(open.conversationId, thread);
    assert.equal(!!open.capabilities.codexAttachments, codex);
  }
  async function close() {
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 5000);
    try { assert.deepEqual(await closed, [0, null]); }
    finally { clearTimeout(stop); }
  }
  return { connect, call, close };
}

async function session(work) {
  const hosts = clients.map(start);
  const both = fn => Promise.all(clients.map((client, i) => fn(hosts[i].call, i, client)));
  try {
    await Promise.all(hosts.map(h => h.connect()));
    await work(both);
  } finally {
    const stops = await Promise.allSettled(hosts.map(h => h.close()));
    for (const stop of stops) if (stop.status === "rejected") throw stop.reason;
  }
}

function sample(seed) {
  const pic = new PNG({ width: 80, height: 50 });
  for (let p = 0; p < pic.data.length; p += 4) {
    pic.data.set([(p / 4 + seed) % 251, (p + seed) % 253, seed % 255, 255], p);
  }
  const bytes = PNG.sync.write(pic);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const file = path.join(root, "image-" + seed + ".png");
  fs.writeFileSync(file, bytes, { flag: "wx" });
  return { sha, file, bytes, pic };
}

function readRoute(route) {
  const file = fs.realpathSync.native(path.resolve(vault, route));
  assert(file.startsWith(vault + path.sep));
  return fs.readFileSync(file);
}

// AGY gives a file route; Codex additionally delivers inline image bytes.
function payload(i, images, route) {
  const bytes = readRoute(route);
  assert.equal(images.length, i);
  if (i === 1) {
    assert.equal(images[0].mimeType, "image/png");
    assert.deepEqual(Buffer.from(images[0].data, "base64"), bytes);
  }
  return bytes;
}

async function writeRound(both, n) {
  const shared = sample(3 * n);
  const own = [sample(3 * n + 1), sample(3 * n + 2)];
  const ref = shared.sha;
  const duplicate = await both(async (call, i) => {
    const { data } = await call("inspect", {
      paths: [shared.file, own[i].file], overview: false, conversationId: thread,
    });
    assert.equal(data.succeeded, 2, JSON.stringify(data));
    assert.deepEqual(data.items.map(r => r.sha256), [ref, own[i].sha]);
    return data.items[0].deduplicated;
  });
  assert.deepEqual(duplicate.sort(), [false, true]);

  await both(async (call, i) => {
    const peer = own[1 - i];
    const { data, images } = await call("overview", { ref: peer.sha, ruler: false, conversationId: thread });
    assert.deepEqual(payload(i, images, data.outputPath), peer.bytes);
  });
  await both(async (call, i) => {
    const box = boxes[i];
    const { data, images } = await call("crop", { ref, boxes: [box], conversationId: thread });
    const roi = PNG.sync.read(payload(i, images, data.crops[0].outputPath));
    assert.deepEqual([roi.width, roi.height], [box.w, box.h]);
    for (let y = 0; y < box.h; y++) {
      const start = ((box.y + y) * shared.pic.width + box.x) * 4;
      assert.deepEqual(roi.data.subarray(y * box.w * 4, (y + 1) * box.w * 4),
        shared.pic.data.subarray(start, start + box.w * 4));
    }
  });
  await both(async (call, i, client) => {
    const { data } = await call("note", {
      action: "append", ref, level: "verified-1:1", region: boxes[i],
      content: client + "-" + n, conversationId: thread,
    });
    assert.equal(data.noteCommitted, true);
    assert.equal(data.indexUpdated, true);
    assert.equal(data.appended, 1);
  });
  const round = { n, shared, others: own.map(img => img.sha) };
  await histories(both, round, true);
  return round;
}

function pointer({ sha256, region }) {
  return region ? [sha256, region.x, region.y, region.w, region.h].join(":") : sha256;
}

function persisted() {
  const file = JSON.parse(readRoute("conversation-history.json"));
  assert.equal(file.clearAllEpoch, 0);
  assert.deepEqual(file.clearedConversations, []);
  for (const row of file.conversations) {
    assert.equal(row.conversationId, thread);
    assert(row.entries.length <= 64);
  }
  return clients.map(client =>
    file.conversations.find(row => (row.client ?? "agy") === client)?.entries.map(pointer) ?? []);
}

// History pointers are best effort under contention. Compare every round
// before eviction (64 per host), separately from durable notes and originals.
async function histories(both, round, live) {
  const sha256 = round.shared.sha;
  const args = { items: boxes.map(region => ({ sha256, region })), includeHistory: true };
  const disk = persisted();
  await both(async (call, i, client) => {
    const { consumed, history } = await call("app_consumption", args);
    assert.equal(consumed[1 - i], null);
    if (live) {
      assert(consumed[i] > 0);
      const expected = {
        shared: sha256, own: round.others[i], peer: round.others[1 - i],
        roi: pointer({ sha256, region: boxes[i] }),
      };
      for (const [kind, key] of Object.entries(expected)) {
        assert(history.some(item => pointer(item) === key), client + " missing live " + kind);
        const present = disk[i].includes(key);
        if (!present) memoryOnly.push({ client, round: round.n + 1, kind });
        recent[i].push({ key, present });
      }
      recent[i] = recent[i].slice(-64);
    } else {
      assert.equal(consumed[i], null); // a fresh process has no live credits
      assert.deepEqual(history.map(pointer).sort(), disk[i].sort());
    }
    for (const { key, present } of recent[i]) {
      if (present) assert(disk[i].includes(key), client + " lost a persisted pointer");
    }
    assert(!history.some(row => row.sha256 === sha256 && pointer(row) === pointer(args.items[1 - i])));
    const other = await call("app_consumption", args, "unrelated-thread");
    assert.deepEqual(other.consumed, [null, null]);
    assert.deepEqual(other.history, []);
  });
}

try {
  fs.mkdirSync(vault);
  const batches = [];
  await session(async both => {
    for (let n = 0; n < rounds; n++) batches.push(await writeRound(both, n));
  });
  await session(async both => {
    await histories(both, batches.at(-1), false);
    await both(async call => {
      assert.equal((await call("index")).data.matched, rounds * 3);
      for (const { n, shared: image } of batches) {
        const detail = await call("app_detail", { sha256: image.sha });
        assert.deepEqual(readRoute(detail.blobPath), image.bytes);
        assert.equal(detail.obsTotal, 2);
        assert.deepEqual(detail.observations.map(o => [o.client, o.conversationId, o.text, o.region]).sort(),
          clients.map((client, i) => [client, thread, client + "-" + n, boxes[i]]));
      }
    });
  });
  const report = JSON.parse(execFileSync(process.execPath, [entry("src/cli.mjs"), "verify"], options("verify")));
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.checkedBlobs, rounds * 3);
  assert.equal(report.checkedNotes, rounds * 3);
  assert.deepEqual(report.temporaryFiles, []);
  console.log("Integrity PASS:", rounds, "rounds,", report.checkedBlobs, "blobs,", report.checkedNotes,
    "note files,", rounds * 2, "observations; cross-host originals, crops, history isolation and restart checked.");
  const disk = persisted();
  const missing = recent.flatMap((items, i) => items.filter(item => !disk[i].includes(item.key)));
  const total = rounds * 8;
  console.log("History: %d/%d present on disk at end of each round; %d/%d absent after restart (latest 64 per host).",
    total - memoryOnly.length, total, missing.length, recent[0].length + recent[1].length);
  if (memoryOnly.length) {
    console.warn("Memory-only history pointers:", memoryOnly.length, "Examples:", memoryOnly.slice(0, 4));
    if (strict) process.exitCode = 1;
  }
} finally {
  assert.equal(fs.realpathSync.native(root), root);
  fs.rmSync(root, { recursive: true, maxRetries: 5 });
}
