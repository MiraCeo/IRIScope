import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { deployRuntime } from "../scripts/deployment.mjs";
import { historicalInstaller } from "./fixtures/historical-deployment.mjs";
import { RELEASE_VERSION, makeCurrentOpenReply, makeLegacyOpenReply, makeConsumptionReply } from "./fixtures/app-protocol-fixtures.mjs";
import { upgradeModules } from "./upgrade-vault.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = ".agy-iris-manifest.json";
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const json = (dir, rel) => JSON.parse(read(dir, rel));
const html = read(root, "assets/app.html");
const htmlSha = createHash("sha256").update(html).digest("hex");

test("package, installed lock graph, plugin and server agree on the release and runtime dependency boundary", async () => {
  const pkg = json(root, "package.json");
  const lock = json(root, "package-lock.json");
  const { SERVER_INFO } = await import("../src/mcp-server.mjs");
  const { PACKAGE_VERSION } = await import("../src/shared.mjs");
  assert.equal(PACKAGE_VERSION, RELEASE_VERSION);
  const plugin = json(root, "plugin.json");
  for (const descriptor of [pkg, lock, lock.packages[""], plugin, SERVER_INFO]) {
    assert.equal(descriptor.version, RELEASE_VERSION);
    assert.equal(descriptor.name, "agy-iris");
  }
  assert.equal(pkg.bin["agy-iris"], "./src/cli.mjs");
  assert.equal(plugin.displayName, "IRIScope");
  assert.ok(read(root, "rules/AGENTS.md").startsWith(`# IRIScope v${pkg.version} · `));
  const homepage = "https://github.com/MiraCeo/IRIScope";
  for (const descriptor of [pkg, plugin]) {
    assert.equal(descriptor.repository, homepage);
    assert.equal(descriptor.homepage, homepage);
    assert.equal(descriptor.license, "MIT");
  }
  assert.equal(pkg.bugs, homepage + "/issues");
  assert.match(read(root, "LICENSE"), /^MIT License\s+Copyright \(c\) 2026 MiraCeo/);
  assert.match(read(root, "README.md"), /\(README\.zh-CN\.md\)/);
  assert.match(read(root, "README.zh-CN.md"), /\(README\.md\)/);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(lock.packages[""].dependencies, undefined);
  assert.equal(pkg.devDependencies["jpeg-js"], "0.4.4");
  assert.equal(pkg.devDependencies.pngjs, "^7.0.0");
  assert.deepEqual(lock.packages[""].devDependencies, pkg.devDependencies);
  for (const name of ["jpeg-js", "pngjs", "esbuild", "@modelcontextprotocol/ext-apps", "zod"]) {
    assert.ok(pkg.devDependencies[name]);
    assert.equal(lock.packages["node_modules/" + name].dev, true);
  }
  assert.deepEqual(Object.keys(lock.packages).filter(name => lock.packages[name].dev !== true), [""]);
});

function fixture(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-app-deploy-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  return { tmp, target: path.join(tmp, "plugin"), vault: path.join(tmp, "vault") };
}

test("the runtime takes only a strict numeric release from its own package.json", async t => {
  const { target } = fixture(t);
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  for (const rel of ["src/shared.mjs", "src/model-profiles.mjs"]) {
    fs.copyFileSync(path.join(root, rel), path.join(target, rel));
  }
  const entry = pathToFileURL(path.join(target, "src/shared.mjs"));
  const load = version => {
    fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ version }));
    entry.search = "?case=" + encodeURIComponent(JSON.stringify(version));
    return import(entry);
  };
  assert.equal((await load("12.0.34")).PACKAGE_VERSION, "12.0.34");
  for (const version of [undefined, null, 123, ["1.2.3"], "1.2", "01.2.3", "0.02.3", "1.2.03", "1.2.3-rc", "1.2.3+dev"]) {
    await assert.rejects(load(version), /Invalid package\.json version/);
  }
});

test("the shipped rename pencil is hover-only on grid folders and reachable by keyboard and touch", () => {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const hover = /@media\(hover:hover\)\{(?:[^{}]|\{[^{}]*\})*\}/g;
  const selector = "[data-layout=grid] .folder:not(:hover,:focus-within)>.alias-rename";
  assert.ok(css.match(hover).some(block => block.includes(selector + "{opacity:0;pointer-events:none}")));
  assert.ok(!css.replace(hover, "").includes(selector));
  for (const [, selectors, declarations] of css.matchAll(/([^{}]*\.alias-rename[^{}]*)\{([^{}]*)\}/g)) {
    assert.doesNotMatch(declarations, /display:none|visibility:hidden/);
    if (/opacity:0|pointer-events:none/.test(declarations)) assert.ok(selectors.endsWith(selector));
  }
});

// Test the shipped bytes (including the bundled App client) with a tiny iframe
// host. No browser storage, network APIs, npm runtime imports or eval.
test("self-contained app opens Folders at the current conversation in aux and the library root in global", async () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(html, /(?:https?|wss?|ftp):\/\/|<script[^>]+src=|<link\b|sourceMappingURL|@import\b|localStorage|indexedDB/i);
  assert.match(html, /Content-Security-Policy" content="default-src 'none';[^"]*img-src blob:/);
  assert.doesNotMatch(html, /药丸|capture-pick/);
  const logo = read(root, "assets/logo.svg");
  assert.doesNotMatch(logo, /<rect\b/);
  assert.match(logo, /viewBox="0 0 24 24"[^>]+fill="none" stroke="#525866" stroke-width="1\.6"/);
  assert.match(html, /class="iris"[^>]+fill="none" stroke="currentColor" stroke-width="1\.6"/);
  assert.doesNotMatch(html.split("<script>")[0], /url\s*\(|\b(?:href|src|download)\s*=/i);
  for (const [surface, capabilities, scope, settings = false, codex = false] of [
    ["global", { message: {} }, "all"], // messaging alone cannot mount a pill
    ["aux_pane", { updateModelContext: {} }, "conversation"],
    ["global", {}, "all", true],
    ["aux_pane", { updateModelContext: {} }, "conversation", true],
    ["aux_pane", {}, "conversation", true, true], // explicit thread wins over missing updateModelContext
    ["global", { updateModelContext: {} }, "all", true, true], // explicit global wins over updateModelContext
  ]) {
    const aux = surface === "aux_pane";
    const hostClient = codex ? "codex" : "agy";
    const hostNode = { nodeId: "h", kind: "client", nameKey: "client", client: hostClient };
    const calls = [];
    const cover = { sha256: "a".repeat(64), width: 4, height: 2, bytes: 108, format: "png", pixelOpsSupported: true };
    let listener;
    const parent = {
      postMessage(message) {
        const { method, id, params } = message;
        calls.push(structuredClone(message));
        if (id === undefined) return;
        const result = method === "ui/initialize" ? {
          protocolVersion: params.protocolVersion, hostInfo: { name: "test", version: "1" },
          hostCapabilities: { serverTools: {}, ...capabilities }, hostContext: { locale: "en-US", displayMode: "fullscreen" },
        } : params.name === "iris_app_open" ? {
          content: [], structuredContent: { ok: true, data: settings
            ? makeCurrentOpenReply({ vaultEpoch: 3, settingsRevision: 4, hostClient, capabilities: { settings: true, fileView: !codex },
              ...(codex && { surface: aux ? "thread" : "global" }) })
            : makeLegacyOpenReply("0.2.5") },
        } : params.name === "iris_app_settings" ? {
          content: [], structuredContent: { ok: true, data: {
            revision: 4, vaultEpoch: 3, locale: "zh", hoverDwellMs: 0, onboardingDismissed: false,
            vaultDir: "/fixture/vault", vaultSource: "config", vaultOverridden: false, reloadRequired: false,
          } },
        } : params.name === "iris_app_consumption" ? (settings ? {
          content: [], structuredContent: { ok: true, data: makeConsumptionReply({ epoch: "fixture", seq: 0, history: [] }) },
          _meta: { "antigravity.google/conversation_id": "A", "iris/client": hostClient },
        } : { content: [], isError: true }) : {
          content: [], structuredContent: { ok: true, data: {
            total: 1, conversationScoped: scope === "conversation", nextOffset: null,
            ...(!aux && { groupCounts: { clients: 1, conversations: 0, unlinked: 0 } }),
            breadcrumbs: [{ nodeId: "root", name: "图片资料库", kind: "root" }, ...(aux ? [hostNode] : [])],
            items: [aux
              ? { ...cover, title: "<unsafe>", noteStatus: "none" }
              : { nodeId: "p", kind: "client", group: "clients", nameKey: "client", client: "<unsafe>",
                name: "<unsafe>", count: 1, covers: [cover] }],
          } },
        };
        // postMessage creates records in the receiver's realm, not the host's.
        const data = parseFrame(JSON.stringify({ jsonrpc: "2.0", id, result }));
        queueMicrotask(() => listener({ source: parent, data }));
      },
    };
    const element = () => ({
      children: [], dataset: {}, style: {}, classList: { toggle() {} }, value: "", lastChild: {},
      append(...nodes) { this.children.push(...nodes); }, prepend(...nodes) { this.children.unshift(...nodes); },
      contains(node) { return this === node || this.children.some(child => child?.contains?.(node)); },
      replaceChildren(...nodes) { this.children = nodes; }, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    });
    const nodes = Object.fromEntries([...html.split("<script>")[0].matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], element()]));
    const document = { getElementById: id => nodes[id], createElement: element, createElementNS: element,
      body: element(), documentElement: element(), addEventListener() {}, querySelectorAll: () => [] };
    const local = nodes["nav-refresh"];
    const markup = html.match(/<button id="home"[^>]*><\/button>\s*(<button id="nav-refresh"[^>]*>)<\/button>\s*<div id="address"/)[1];
    assert.match(markup, /data-icon="refresh"/);
    local.getAttribute = key => markup.match(new RegExp(key + '="([^"]+)"'))?.[1];
    local.setAttribute = (key, value) => { local[key] = value; };
    document.body.append(local);
    class Observer { observe() {} disconnect() {} }
    const context = createContext({
      window: { parent, addEventListener(name, fn) { if (name === "message") listener = fn; }, removeEventListener() {} },
      document, IntersectionObserver: Observer, ResizeObserver: Observer, MutationObserver: Observer, requestAnimationFrame() {},
      URL, AbortController, AbortSignal, TextEncoder, TextDecoder, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    }, { codeGeneration: { strings: false, wasm: false } });
    const parseFrame = runInContext("JSON.parse", context);
    runInContext(scripts[0][1], context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(m => m.method), ["ui/initialize", "ui/notifications/initialized",
      "tools/call", ...(settings ? ["tools/call"] : []), ...(aux ? ["tools/call"] : []), "tools/call"]);
    assert.equal(calls[0].params.appInfo.version, RELEASE_VERSION);
    assert.equal(calls[2].params.name, "iris_app_open");
    assert.equal(nodes["settings-toggle"].hidden, !settings);
    assert.equal(nodes["update-notice"].hidden, settings);
    assert.equal(document.documentElement.lang, settings ? "zh-CN" : "en");
    if (settings) {
      assert.equal(calls[3].params.name, "iris_app_settings");
      assert.deepEqual(calls[3].params.arguments, { action: "get", vaultEpoch: 3 });
      assert.equal(nodes["hover-dwell"].value, "0");
    } else {
      nodes["dismiss-update"].onclick();
      assert.equal(nodes["update-notice"].hidden, true);
    }
    if (aux) {
      assert.equal(calls.at(-2).params.name, "iris_app_consumption");
      assert.deepEqual(calls.at(-2).params.arguments, { items: [], includeHistory: true, ...(settings && { vaultEpoch: 3 }) });
    }
    assert.equal(calls.at(-1).params.name, "iris_app_list");
    assert.deepEqual(calls.at(-1).params.arguments, {
      scope, view: aux ? "images" : "folders", sortBy: aux ? "lastSeenAt" : "activity",
      order: "desc", offset: 0, limit: aux ? 48 : 24, ...(settings && { vaultEpoch: 3 }),
    });
    assert.equal(document.body.dataset.surface, surface);
    assert.equal(document.body.dataset.page, "gallery");
    assert.equal(nodes.boot.hidden, true);
    assert.equal(nodes.gallery.hidden, false);
    assert.ok(nodes.viewer.hidden && nodes.settings.hidden && nodes.health.hidden);
    assert.equal(nodes["health-toggle"].hidden, aux);
    assert.equal(nodes["settings-toggle"].disabled, !settings);
    assert.doesNotMatch(html.split("<script>")[0], /<dialog\b|aria-haspopup="dialog"/);
    assert.equal(nodes.conversation, undefined);
    assert.ok(nodes.folders && nodes.overview);
    assert.equal(nodes.home.hidden, !aux);
    assert.equal(nodes.back.disabled, true);
    assert.equal(nodes.forward.disabled, true);
    assert.equal(nodes.up.disabled, !aux);
    assert.notEqual(nodes.trail.hidden, true);
    assert.equal(nodes.scope.hidden, false);
    assert.equal(nodes.facets.hidden, false);
    assert.equal(nodes.sortBy.value, aux ? "lastSeenAt" : "activity");
    assert.equal(nodes.empty.hidden, true);
    const hasSafeTitle = node => node.textContent === "<unsafe>" || node.children?.some(hasSafeTitle);
    assert.ok(hasSafeTitle(nodes.images));
    assert.equal(local.title, settings ? "刷新当前视图" : "Refresh current view");
    assert.equal(local["aria-label"], local.title);
    assert.equal(local.disabled, false);
    const before = calls.length, args = calls.at(-1).params.arguments;
    await local.onclick();
    assert.deepEqual(calls.slice(before).map(m => m.params.name), ["iris_app_list"]);
    assert.deepEqual(calls.at(-1).params.arguments, { ...args, refresh: true });
    assert.equal(local.disabled, false);
  }
});

test("first install reports publication even if parent sync or the tail of rename fails", t => {
  const { tmp, target, vault } = fixture(t);
  const fault = new Error("post-rename fault");
  if (process.platform === "win32") {
    // syncDirectory is a no-op on Windows. Inject at the same publication boundary.
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to === target) throw fault;
    });
  } else {
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (file, ...args) => {
      if (file === tmp && fs.existsSync(target)) throw fault;
      return open(file, ...args);
    });
  }
  const receipt = deployRuntime(root, target, vault);
  assert.equal(receipt.published, true);
  assert.equal(receipt.cleanupCompleted, false);
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.cleanupError, fault.message);
  assert.equal(json(target, manifest).files["assets/app.html"], htmlSha);
});

test("production staging copies only runtime modules and the exact bundles, never node_modules", t => {
  const { tmp, target, vault } = fixture(t);
  const lock = json(root, "package-lock.json");
  assert.equal(lock.version, RELEASE_VERSION);
  assert.equal(lock.packages[""].version, lock.version);
  assert.deepEqual(Object.keys(lock.packages).filter(k => !lock.packages[k].dev), [""]);
  deployRuntime(root, target, vault);
  const source = path.join(tmp, "source");
  fs.cpSync(target, source, { recursive: true });
  for (const name of ["jpeg-js", "pngjs"]) {
    fs.cpSync(path.join(root, "node_modules", name), path.join(source, "node_modules", name), { recursive: true });
  }
  for (const rel of [".bin", "esbuild", "zod", "@modelcontextprotocol/ext-apps", "pngjs/node_modules/zod"]) {
    const dir = path.join(source, "node_modules", rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "dev.js"), "not for release");
  }
  fs.writeFileSync(path.join(source, "src", "unlisted.mjs"), "// dev only");
  const sourcePackage = json(root, "package.json");
  sourcePackage.scripts["test:future"] = "node scripts/not-for-deployment.mjs";
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify(sourcePackage, null, 2) + "\n");
  deployRuntime(source, target, vault);
  assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
  const pkg = json(target, "package.json");
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.dependencies, undefined);
  const { test, mcp, cli } = json(root, "package.json").scripts;
  assert.deepEqual(pkg.scripts, { test, mcp, cli });
  const { files } = json(target, manifest);
  assert.equal(files["assets/app.html"], htmlSha);
  assert.equal(files["src/vendor-codecs.mjs"], createHash("sha256").update(read(root, "src/vendor-codecs.mjs")).digest("hex"));
  assert.ok(!Object.keys(files).some(rel => /\.bin|esbuild|ext-apps|zod|unlisted/.test(rel)));
  for (const mod of ["app-router", "app-catalog", "app-upload", "app-images", "image-worker", "prewarm",
    "operation-log", "index-query", "timestamp", "pill-source", "consumption", "config", "governance", "conversation-aliases",
    "conversation-folders", "crop-evidence", "cache-maintenance", ...upgradeModules]) {
    assert.ok(files["src/" + mod + ".mjs"]);
  }
  assert.equal(fs.existsSync(vault), false);
});

test("staging rejects broken ordinary, Antigravity and Codex replies before publication", t => {
  const { tmp, target, vault } = fixture(t);
  deployRuntime(root, target, vault);
  const source = path.join(tmp, "source");
  fs.cpSync(target, source, { recursive: true });
  const control = read(target, manifest);
  const entry = read(source, "src/mcp-entry.mjs");
  for (const [mutation, expected] of [
    ["if (r.id === 5 && r.error) { delete r.error; r.result = {} }", /non-UI access/],
    ["if (Array.isArray(r)) r.pop()", /legacy batch/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.pop()", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_prewarm').annotations.readOnlyHint = true", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage').annotations.destructiveHint = false", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage').inputSchema.oneOf.pop()", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage')._meta.ui.visibility.push('model')", /2025-11-25: tools\/list/],
    ["if (r.id === 4 && r.result) r.result.contents[0].text += '!'", /resources\/read/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_open').inputSchema = {}", /app entrypoints/],
    ["if (r.id === 5 && r.result) r.result.structuredContent.extra = 'x'.repeat(512)", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result.structuredContent.data.capabilities", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result.structuredContent.data.hostClient", /2025-11-25: iris_app_open/],
    ["if (r.id === 5 && r.result) r.result.structuredContent.data.capabilities.fileView = false", /2025-11-25: iris_app_open/],
    ["if (r.id === 5 && r.result) r.result.structuredContent.data.capabilities.fileView = true", /2026-07-28: iris_app_open/],
    ["if (r.id === 5 && r.result) r.result.structuredContent.data.hostClient = 'agy'", /2026-07-28: iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/prewarm']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/prewarm-result']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/governance']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/delete-gen']", /iris_app_open/],
    ...["aliases", "metadata", "delete", "cacheClear", "historyClear", "folders"].map(key =>
      ["if (r.id === 5 && r.result) r.result._meta['agy-iris/governance']." + key + " = 0", /iris_app_open/]),
    ["if (r.id === 5 && r.result) r.result.structuredContent.data.vaultDir = 'leak'", /iris_app_open/],
  ]) {
    fs.writeFileSync(path.join(source, "src/mcp-entry.mjs"), `
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) => {
        const r = JSON.parse(chunk);
        ${mutation};
        return write(JSON.stringify(r) + "\\n", ...args);
      };
      ${entry.slice(entry.indexOf("\n") + 1)}`);
    assert.throws(() => deployRuntime(source, target, vault), expected);
    assert.equal(read(target, manifest), control);
    assert.equal(read(target, "src/mcp-entry.mjs"), entry);
  }
});

test("deployment protects auxiliary vault entries even when nested or empty", t => {
  const { target, vault } = fixture(t);
  deployRuntime(root, target, vault);
  for (const marker of [".uploads", "thumbs", "logs"]) {
    const dir = path.join(target, "src", marker);
    fs.mkdirSync(dir);
    assert.throws(() => deployRuntime(root, target, vault), /vault or lock/);
    fs.rmdirSync(dir);
  }
  for (const marker of [".iris-generations.json", "conversation-aliases.json", "conversation-history.json", "conversation-folders.json"]) {
    const file = path.join(target, "src", marker);
    fs.writeFileSync(file, "{}");
    assert.throws(() => deployRuntime(root, target, vault), /vault or lock/);
    assert.equal(fs.readFileSync(file, "utf8"), "{}");
    fs.unlinkSync(file);
  }
});

test("CI requires historical Git objects even for the schema-v1 fallback", async t => {
  const { tmp, vault } = fixture(t);
  const ci = process.env.CI;
  t.after(() => { if (ci === undefined) delete process.env.CI; else process.env.CI = ci; });
  process.env.CI = "true";
  const missing = "0".repeat(40);
  const ctx = { skip: () => assert.fail("CI must not skip historical tests") };
  for (const skipMissing of [true, false]) {
    await assert.rejects(historicalInstaller(ctx, tmp, vault, missing, [], { skipMissing }),
      new RegExp("Required historical Git object unavailable: " + missing));
  }
});
