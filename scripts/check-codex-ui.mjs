// Run after npm run build:app. Edge + real packaged HTML + local stdio adapter.
// Only the host is simulated. No Codex installation, sign-in, model or real Vault.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const require = createRequire(import.meta.url);
const engine = process.env.IRIS_PLAYWRIGHT || path.join(os.homedir(), ".cache", "codex-runtimes",
  "codex-primary-runtime", "dependencies", "node", "node_modules", "playwright");
const uri = "ui://iris/app.html", mime = "text/html;profile=mcp-app";
const report = { ok: false, mockHost: true, engine: "msedge", pageErrors: 0, blockedImages: 0, unexpectedRequests: 0, messages: 0 };
let stage = "isolation";

function check(condition) {
  if (!condition) throw new Error(stage);
}

function environment(root) {
  function dir(name) {
    const filename = path.join(root, name);
    fs.mkdirSync(filename, { recursive: true });
    return filename;
  }
  const { SystemRoot, ComSpec, PATHEXT } = process.env;
  const temp = dir("temp"), proxy = "http://127.0.0.1:1";
  return {
    SystemRoot, WINDIR: SystemRoot, ComSpec, PATHEXT,
    PATH: [path.dirname(process.execPath), path.join(SystemRoot, "System32"), SystemRoot].join(";"),
    HOME: root, USERPROFILE: root, HOMEDRIVE: root.slice(0, 2), HOMEPATH: root.slice(2),
    TEMP: temp, TMP: temp, APPDATA: dir("roaming"), LOCALAPPDATA: dir("local"),
    IRIS_CONFIG: path.join(dir("settings"), "config.json"), IRIS_VAULT: dir("vault"), IRIS_PREWARM: "0",
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
  };
}

function stdio(env) {
  const entry = fileURLToPath(new URL("../codex/entry.mjs", import.meta.url));
  const guard = [
    "import os from 'node:os'; import net from 'node:net';",
    "if (os.homedir() !== " + JSON.stringify(env.HOME) + ") process.exit(91);",
    "net.Socket.prototype.connect = () => { throw Error('offline'); };",
  ].join("\n");
  const child = spawn(process.execPath, [
    "--import", "data:text/javascript;base64," + Buffer.from(guard).toString("base64"), entry,
  ], { windowsHide: true, env, cwd: env.HOME });
  const closed = new Promise(resolve => child.once("close", resolve));
  let seq = 0;
  const requests = new Map();
  const stop = () => { for (const finish of requests.values()) finish({ error: true }); };
  child.on("error", stop);
  child.on("close", stop);
  child.stdin.on("error", stop);
  child.stderr.resume();
  const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  createInterface({ input: child.stdout }).on("line", line => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m?.method) requests.get(m?.id)?.(m);
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => requests.get(id)?.({ error: true }), 12000);
    requests.set(id, msg => {
      requests.delete(id);
      clearTimeout(timer);
      if (msg.error) {
        if (Number.isSafeInteger(msg.error.code)) report.rpcCode = msg.error.code;
        reject(new Error(method));
      }
      else resolve(msg.result);
    });
    send({ id, method, params });
  });
  return { send, rpc, async close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3500);
    await closed;
    clearTimeout(timer);
  } };
}

async function appHTML({ rpc, send }) {
  stage = "initialize";
  const info = await rpc("initialize", {
    protocolVersion: "2025-11-25", clientInfo: { name: "Codex", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [mime] }, "openai/ui": {} } },
  });
  check(info.protocolVersion === "2025-11-25" && info.capabilities.resources);
  send({ method: "notifications/initialized" });
  stage = "discovery";
  const { tools } = await rpc("tools/list");
  check(tools.find(t => t.name === "iris_app_open")?._meta?.ui?.resourceUri === uri);
  const { resources } = await rpc("resources/list");
  check(resources.some(r => r.uri === uri && r.mimeType === mime));
  stage = "resource";
  const { contents } = await rpc("resources/read", { uri });
  const html = contents.find(r => r.uri === uri && r.mimeType === mime)?.text;
  check(html && html === fs.readFileSync(new URL("../assets/app.html", import.meta.url), "utf8"));
  report.matchesBuild = true;
  return html;
}

// Executed in the synthetic parent, never inside the app iframe. Both surfaces
// declare updateModelContext and fullscreen; only global has a deep link.
function installHost(global) {
  if (window !== parent) return;
  window.updates = [];
  window.methods = [];
  window.notify = state => document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc: "2.0", method: "ui/notifications/host-context-changed",
    params: state === undefined ? {} : { "openai/modelContext": state },
  }, "*");
  addEventListener("message", async ({ source, data: msg }) => {
    if (source !== document.querySelector("iframe")?.contentWindow || msg?.jsonrpc !== "2.0" || !msg.method) return;
    window.methods.push(msg.method);
    if (msg.id == null) return;
    let result;
    if (msg.method === "ui/initialize") {
      result = {
        protocolVersion: "2026-01-26", hostInfo: { name: "Codex", version: "1" },
        hostCapabilities: { serverTools: {}, updateModelContext: { text: {} }, experimental: { "openai/modelContext": {} } },
        hostContext: { theme: "light", locale: "zh-CN", displayMode: "fullscreen",
          ...(global && { "openai/deepLink": { url: "https://host.invalid/global" } }) },
      };
    } else if (msg.method === "tools/call") {
      const opening = msg.params.name === "iris_app_open";
      const hold = opening && window.holdOpen;
      if (hold) window.holdOpen = false;
      result = await window.callTool(msg.params);
      if (hold) await new Promise(resolve => { window.releaseOpen = resolve; });
      else if (opening && window.releaseOpen) window.newerOpen = true;
    } else if (msg.method === "ui/update-model-context") {
      const n = window.updates.push(msg.params.content);
      result = { _meta: { "openai/modelContext": { updateId: "mock-" + n } } };
    }
    source.postMessage({ jsonrpc: "2.0", id: msg.id, ...(result ? { result } :
      { error: { code: -32601, message: "Unsupported" } }) }, "*");
  });
}

async function decoded(frame, selector, name) {
  stage = "decode-" + name;
  const node = frame.locator(selector).first();
  await node.waitFor({state: "visible"});
  const size = await node.evaluate(async img => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight, img.currentSrc.startsWith("data:image/")];
  });
  check(size[0] > 0 && size[1] > 0 && size[2]);
  report[name] = size[0] + "x" + size[1];
}

async function upload(page, frame, index, expected = index) {
  stage = "upload-" + index;
  const png = new PNG({ width: 160, height: 80 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data.set([index === 1 ? 220 : 30 + index, (i / 4) % png.width, index === 1 ? 30 : 220, 255], i);
  }
  const buffer = PNG.sync.write(png);
  const sha = createHash("sha256").update(buffer).digest("hex");
  await frame.locator("#capture input[type=file]").setInputFiles({ name: "test-" + index + ".png", mimeType: "image/png", buffer });
  stage = "context-" + index;
  await page.waitForFunction(n => window.updates.length >= n, index, { timeout: 5000 }).catch(async e => {
    report.capture = await frame.evaluate(() => ({
      mode: document.querySelector("#capture")?.dataset.mode,
      state: document.querySelector("#capture [data-status]")?.dataset.status,
      hidden: document.hidden,
      jobs: document.querySelectorAll(".capture-job").length,
      dialog: !!document.querySelector("dialog[open]"),
    }));
    throw e;
  });
  stage = "ack-" + index;
  await frame.locator('#capture[data-queued=true] [data-status="attached"]').waitFor({ state: "attached" });
  const content = await page.evaluate(() => window.updates.at(-1));
  stage = "thumbnail-" + index;
  check(content.length === expected);
  const block = content.at(-1), icon = block._meta?.["openai/thumbnail"];
  check(block.type === "text" && block.text.startsWith("[IRIScope] ref=" + sha + "\n"));
  check(icon?.mimeType === "image/png" && icon.src.startsWith("data:image/png;base64,"));
  const image = PNG.sync.read(Buffer.from(icon.src.split(",")[1], "base64"));
  check(image.width === 96 && image.height === 48 &&
    (index === 1 ? image.data[0] > image.data[2] : image.data[0] < image.data[2]));
  return content;
}

async function exercise(browser, html, rpc, global) {
  const surface = global ? "global" : "thread", initial = randomUUID();
  let activeThread = initial;
  stage = "mount-" + surface;
  const context = await browser.newContext({ offline: true, viewport: { width: global ? 1440 : 660, height: 900 } });
  try {
    const parentURL = "https://host.invalid/", frameURL = "https://app.invalid/";
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url === parentURL) return route.fulfill({ contentType: "text/html", body:
        '<!doctype html><style>*{margin:0;border:0}iframe{display:block;width:100vw;height:100vh}</style>' +
        '<iframe sandbox="allow-scripts" src="' + frameURL + '"></iframe>' });
      if (url === frameURL) return route.fulfill({ contentType: "text/html; charset=utf-8",
        headers: { "Content-Security-Policy": "img-src 'self' data:" }, body: html });
      report.unexpectedRequests++;
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", () => report.pageErrors++);
    page.on("console", message => {
      if (/img-src/i.test(message.text()) && /blocked|violates|refused/i.test(message.text())) report.blockedImages++;
    });
    const seen = new Set();
    await page.exposeFunction("callTool", async params => {
      const threadId = activeThread;
      check(/^iris_app_/.test(params.name));
      if (/^iris_app_[a-z_]+$/.test(params.name)) {
        report.calls ??= {};
        report.calls[params.name] = (report.calls[params.name] ?? 0) + 1;
      }
      const result = await rpc("tools/call", { ...params, _meta: { ...params._meta, threadId } });
      const body = result.structuredContent;
      if (/^[A-Z_]+$/.test(body?.error?.code)) report.mcpError = body.error.code;
      if (!result.isError && body?.ok) {
        if (params.name === "iris_app_open") check(body.data.hostClient === "codex" && body.data.conversationId === threadId);
        seen.add(params.name);
      }
      return result;
    });
    await page.addInitScript(installHost, global);
    await page.goto(parentURL);
    const frame = page.frames().find(f => f.url() === frameURL);
    await frame.locator("#gallery").waitFor();
    await frame.locator("#refresh:enabled").waitFor();
    check(await page.evaluate(() => !window.updates.length && window.methods.includes("ui/notifications/initialized")));
    stage = "tools-" + surface;
    check(["open", "settings", "list"].every(name => seen.has("iris_app_" + name)));
    stage = "surface-" + surface;
    check(await frame.locator("body").getAttribute("data-surface") === (global ? "global" : "aux_pane"));
    check(await frame.locator("#capture").isVisible() === !global);
    report[surface] = true;
    if (!global) {
      stage = "onboarding";
      await frame.locator(".onboarding-dialog button.primary").click();
      await frame.locator(".onboarding-dialog").waitFor({ state: "detached" });
      const first = await upload(page, frame, 1);
      await decoded(frame, ".queue-rail .queue-cover img", "queue");
      await decoded(frame, "#images .tile img", "gallery");
      const both = await upload(page, frame, 2);
      check(first[0].text === both[0].text && both[0].text !== both[1].text);
      check(["begin", "chunk", "commit"].every(name => seen.has("iris_app_ingest_" + name)));
      report.uploads = 2;
      report.thumbnails = "96x48 PNG";
      // Reuse one frame. B's empty composer must not clear A's two cards.
      stage = "switch-B";
      activeThread = randomUUID();
      await page.evaluate(() => window.notify(null));
      await frame.locator("#capture[data-queued=false]").waitFor();
      stage = "back-A";
      activeThread = initial;
      await page.evaluate(() => window.notify());
      await frame.waitForFunction(() => document.querySelectorAll(".queue-rail .queue-card").length === 2);
      check(await page.evaluate(() => window.updates.length === 2));
      stage = "partial-removal-out-of-order";
      await page.evaluate(() => {
        window.holdOpen = true;
        window.notify({ updateId: "user-edit", content: [window.updates[1][1]] });
      });
      stage = "await-older-sample";
      await page.waitForFunction(() => !!window.releaseOpen);
      await page.evaluate(() => window.notify());
      stage = "await-newer-sample";
      await page.waitForFunction(() => window.newerOpen);
      await page.evaluate(() => { window.releaseOpen(); delete window.releaseOpen; });
      stage = "after-out-of-order-samples";
      await frame.waitForFunction(() => document.querySelectorAll(".queue-rail .queue-card").length === 1);
      check((await frame.locator(".queue-rail .queue-name").innerText()).includes("test-2"));
      report.partialRemoval = true;
      const next = await upload(page, frame, 3, 2);
      check(next[0].text === both[1].text && !next.some(b => b.text === both[0].text));
      report.noReplayAfterSwitch = true;
      stage = "clear";
      await page.evaluate(() => window.notify(null));
      await frame.locator("#capture[data-queued=false]").waitFor();
      check(await frame.locator(".queue-rail .queue-card").count() === 0);
      check(await page.evaluate(() => window.updates.length === 3));
      report.clearWithoutEcho = true;
      const history = async () => (await rpc("tools/call", {
        name: "iris_app_consumption", arguments: {items: [], includeHistory: true}, _meta: {threadId: initial},
      })).structuredContent.data.history;
      check(!(await history()).length);
      // No host notification: use a real delivery from the same MCP process.
      const [item] = await upload(page, frame, 4, 1);
      const ref = item.text.match(/ref=([a-f0-9]{64})/)[1];
      stage = "delivery-without-composer-event";
      const result = await rpc("tools/call", {
        name: "iris_overview", arguments: { ref }, _meta: { threadId: initial },
      });
      check(result.content.some(b => b.type === "image"));
      await frame.locator("#capture[data-queued=false]").waitFor();
      const sent = await history();
      check(sent.length === 1 && sent[0].sha256 === ref);
      check(await page.evaluate(() => window.updates.length === 4));
      report.consumptionWithoutNotice = true;
      stage = "long-image";
      let buffer;
      if (process.argv[2] === "--tall-png") {
        // Optional explicit reproduction file, never auto-read a Vault. The
        // test receives a copy and neither its name nor contents are logged.
        buffer = fs.readFileSync(process.argv[3]);
        check(buffer.readUInt32BE(16) === 512 && buffer.readUInt32BE(20) === 4096);
        report.tallFixture = "provided";
      } else {
        const png = new PNG({ width: 512, height: 4096 });
        png.data.fill(255);
        buffer = PNG.sync.write(png);
        report.tallFixture = "generated";
      }
      await frame.locator("#capture input[type=file]").setInputFiles({
        name: "tall.png", mimeType: "image/png", buffer,
      });
      await frame.locator(".queue-rail .queue-name").filter({hasText:"tall"}).waitFor();
      await decoded(frame, ".queue-rail .queue-cover img", "longQueue");
      const thumb = '#images .tile:has-text("512×4096")';
      await frame.locator(thumb).first().scrollIntoViewIfNeeded();
      await decoded(frame, thumb + " img", "longGallery");
      await frame.locator(thumb + " .tile-open").first().dblclick();
      await decoded(frame, ".viewer-stage img", "longViewer");
      stage = "model-view";
      await frame.getByRole("button", { name: "模型视角", exact: true }).click();
      await frame.locator(".viewer-model .viewer-tag").first().waitFor();
      await decoded(frame, ".viewer-stage img:visible", "longModel");
      report.uploads = 5;
    }
    report.messages += await page.evaluate(() => window.methods.filter(m => m === "ui/message").length);
  } finally { await context.close(); }
}

async function run(root) {
  const env = environment(root);
  const mcp = stdio(env);
  try {
    const html = await appHTML(mcp);
    stage = "edge";
    const { chromium } = require(engine);
    // launch() supplies a fresh user-data-dir and newContext() is incognito.
    // Unlike the Node process, Edge runs OS input-method helpers which cannot
    // be redirected by substituting USERPROFILE for the browser profile.
    const browser = await chromium.launch({
      channel: "msedge", headless: true,
      args: ["--disable-background-networking", "--disable-component-update", "--disable-gpu",
        "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:1"],
    });
    try {
      await exercise(browser, html, mcp.rpc, true);
      await exercise(browser, html, mcp.rpc, false);
      stage = "audit";
      check(!report.pageErrors && !report.messages && !report.unexpectedRequests && !report.blockedImages);
    } finally { await browser.close(); }
  } finally { await mcp.close(); }
}

try {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "iriscope-ui-"));
  try { await run(root); }
  finally {
    report.cleaned = false;
    check(fs.realpathSync.native(root) === root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    report.cleaned = true;
  }
  report.ok = true;
} catch (e) {
  if (["EPERM", "EBUSY", "ENOENT", "EACCES"].includes(e.code)) report.fsFailure = e.code;
  report.failedAt = stage;
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
