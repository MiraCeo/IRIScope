import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/build-codex.mjs", import.meta.url));
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const files = dir => fs.readdirSync(dir).sort();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "iris-codex-build-"));
  t.after(() => {
    assert.equal(fs.realpathSync.native(root), root);
    fs.rmSync(root, { recursive: true, maxRetries: 5 });
  });
  const env = { ...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    IRIS_CONFIG: path.join(root, "settings", "config.json"), IRIS_VAULT: path.join(root, "vault") };
  function run(...args) {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root, windowsHide: true, env, encoding: "utf8", timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  return { root, run };
}

test("Codex local marketplace packages only the selected runtime and a relative stdio entry", t => {
  const { root, run } = fixture(t);
  const out = path.join(root, "local market");
  fs.mkdirSync(out);
  const result = run("--out", out);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(files(root), ["local market"]);
  assert.deepEqual(files(out), [".agents", "plugins"]);
  const market = json(path.join(out, ".agents", "plugins", "marketplace.json"));
  assert.equal(market.name, "iriscope-local");
  assert.equal(market.plugins.length, 1);
  const [item] = market.plugins;
  assert.equal(item.name, "iriscope");
  assert.deepEqual(item.source, { source: "local", path: "./plugins/iriscope" });
  assert.equal(item.policy.installation, "AVAILABLE");
  const plugin = path.join(out, item.source.path);
  assert.deepEqual(files(plugin), [
    ".codex-plugin", ".mcp.json", "LICENSE", "assets", "codex", "package.json", "src",
  ]);
  assert.deepEqual(files(path.join(plugin, "codex")), ["delivery.mjs", "entry.mjs", "transport.mjs"]);
  assert.deepEqual(files(path.join(plugin, "assets")), ["app.html", "logo.svg"]);
  assert.ok(fs.statSync(path.join(plugin, "src", "vendor-codecs.mjs")).size > 0);
  const pkg = json(path.join(plugin, "package.json"));
  assert.equal(pkg.version, json(new URL("../package.json", import.meta.url)).version);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.dependencies, undefined);
  const manifest = json(path.join(plugin, ".codex-plugin", "plugin.json"));
  assert.equal(manifest.name, item.name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.interface.composerIcon, "./assets/logo.svg");
  assert.equal(manifest.interface.logo, "./assets/logo.svg");
  assert.deepEqual(manifest.interface.capabilities, ["Interactive"]);
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.deepEqual(json(path.join(plugin, manifest.mcpServers)), {
    mcpServers: { iriscope: { command: "node", args: ["./codex/entry.mjs"], cwd: "." } },
  });
});

test("Codex build creates missing parents and refuses to merge with a previous build", t => {
  const { root, run } = fixture(t);
  const out = path.join("nested", "market");
  const result = run("--out", out);
  assert.equal(result.status, 0, result.stderr);
  const marker = path.join(root, out, ".agents", "plugins", "marketplace.json");
  const before = fs.readFileSync(marker);
  assert.match(run("--out", out).stderr, /empty or nonexistent/);
  assert.deepEqual(fs.readFileSync(marker), before);
});

test("Codex build rejects invalid arguments, files, nonempty directories and junctions without changes", t => {
  const { root, run } = fixture(t);
  const occupied = path.join(root, "occupied"), file = path.join(occupied, "unknown");
  fs.mkdirSync(occupied);
  fs.writeFileSync(file, "unchanged");
  const empty = path.join(root, "empty"), alias = path.join(root, "alias");
  fs.mkdirSync(empty);
  fs.symlinkSync(empty, alias, "junction");
  for (const args of [["--out"], ["--out", " "], ["--out", "new", "--force"], ["--install", "new"]]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Usage:/);
  }
  for (const target of [file, occupied, alias]) {
    const result = run("--out", target);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /empty or nonexistent/);
  }
  assert.deepEqual(files(root), ["alias", "empty", "occupied"]);
  assert.deepEqual(files(empty), []);
  assert.deepEqual(files(occupied), ["unknown"]);
  assert.equal(fs.readFileSync(file, "utf8"), "unchanged");
});
