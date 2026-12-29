// Shared by current-version integration tests and the historical upgrade processes.
// All writable state, including each historical module graph, belongs to one test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deployRuntime } from "../../scripts/deployment.mjs";
import { RELEASE_VERSION } from "./app-protocol-fixtures.mjs";
import { release012Rev, release057Modules, release063Modules, release070Modules, release071Modules,
  release073Files, release073Modules, releaseAtLeast, upgradeModules } from "../upgrade-vault.mjs";
import { extractHistoricalFiles, hasHistoricalObject, historicalGit, historicalInstaller } from "./historical-deployment.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const worker = fileURLToPath(new URL("./interrupted-install.mjs", import.meta.url));
const manifest = ".agy-iris-manifest.json";
const modulesByVersion = [
  ["0.5.7", release057Modules], ["0.6.3", release063Modules], ["0.7.0", release070Modules], ["0.7.1", release071Modules],
  ["0.7.3", release073Modules],
];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const json = (...parts) => JSON.parse(read(...parts));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

// Include empty directories and binary file contents, not timestamps or inodes.
export function snapshotTree(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map(ent => {
    const file = path.join(dir, ent.name);
    return [ent.name, ent.isDirectory() ? snapshotTree(file) : sha(fs.readFileSync(file))];
  }));
}

export function layout(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-deploy-tx-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const parent = path.join(tmp, "plugins");
  const target = path.join(parent, "agy-iris");
  const canonical = process.platform === "win32" ? target.toLowerCase() : target;
  const prefix = path.join(parent, ".agy-iris-deploy-" + sha(canonical));
  return { target, canonical, tmp, vault: path.join(tmp, "vault"), lock: prefix + ".lock", tx: prefix + ".tx.json" };
}

export async function assertLegacy012ManifestUpgrade(t) {
  const { tmp, vault } = layout(t);
  const legacy = await historicalInstaller(t, tmp, vault, release012Rev);
  if (!legacy) return;
  const { hiddenLock } = legacy;
  const target = path.join(tmp, "plugins", "legacy");
  legacy.install(target);
  assert.equal(fs.existsSync(path.join(target, manifest)), false);
  const original = read(target, hiddenLock);
  const rename = fs.renameSync;
  let interrupt = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target) throw Object.assign(new Error("busy"), { code: "EPERM" });
    if (interrupt && to === path.join(target, manifest)) {
      assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
      assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
      throw new Error("stop at manifest");
    }
    rename(from, to);
  });
  const extra = path.join(target, "node_modules", ".private.json");
  fs.writeFileSync(extra, "unowned");
  assert.throws(() => deployRuntime(root, target, vault), /No deletion authority for legacy files/);
  assert.equal(fs.readFileSync(extra, "utf8"), "unowned");
  fs.unlinkSync(extra);
  const extraDir = path.join(target, "node_modules", "user-stuff");
  fs.mkdirSync(extraDir);
  assert.throws(() => deployRuntime(root, target, vault), /No deletion authority for legacy directories/);
  fs.rmdirSync(extraDir);
  fs.writeFileSync(path.join(target, hiddenLock), "{}");
  assert.throws(() => deployRuntime(root, target, vault), /Unrecognized legacy npm lock/);
  assert.equal(read(target, hiddenLock), "{}");
  fs.writeFileSync(path.join(target, hiddenLock), original);
  const before = snapshotTree(target);
  assert.throws(() => deployRuntime(root, target, vault), /stop at manifest/);
  assert.equal(fs.existsSync(path.join(target, "node_modules")), true);
  assert.deepEqual(snapshotTree(target), before);
  assert.equal(read(target, hiddenLock), original);
  assert.equal(json(target, "plugin.json").version, "0.1.2");
  interrupt = false;
  const result = deployRuntime(root, target, vault);
  assert.equal(result.mode, "in-place");
  assert.equal(read(result.backupPath, hiddenLock), original);
  assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
  assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
  assert.equal(json(target, manifest).version, RELEASE_VERSION);
}

export async function assertManifestUpgrade(t, { version, rev, extras }) {
  const { tmp, vault } = layout(t);
  const history = await historicalInstaller(t, tmp, vault, rev, extras);
  if (!history) return;
  const { hiddenLock } = history;
  const htmlSha = sha(fs.readFileSync(path.join(root, "assets/app.html")));
  for (const mode of ["atomic", "in-place"]) {
    const target = path.join(tmp, mode);
    history.install(target);
    const previous = json(target, manifest);
    assert.equal(previous.version, version);
    assert.equal(Boolean(previous.files[hiddenLock]), version === "0.1.3");
    assert.equal(fs.existsSync(path.join(target, "assets/app.html")), version !== "0.1.3");
    for (const file of release073Files) {
      assert.equal(Boolean(previous.files[file]), extras.includes(file), file);
    }
    const hasSheet = extras.includes("src/sheet.mjs");
    assert.equal(fs.existsSync(path.join(target, "src/sheet.mjs")), hasSheet);
    assert.deepEqual(json(target, "mcp_config.json").mcpServers.iris.tools.iris_sheet, hasSheet ? { eager: true } : undefined);
    const hasPackGrouping = releaseAtLeast(version, "0.5.5");
    assert.equal(extras.includes("src/pack-grouping.mjs"), hasPackGrouping);
    assert.equal(Boolean(previous.files["src/pack-grouping.mjs"]), hasPackGrouping);
    assert.equal(fs.existsSync(path.join(target, "src/pack-grouping.mjs")), hasPackGrouping);
    for (const [since, modules] of modulesByVersion) {
      const expected = releaseAtLeast(version, since);
      for (const mod of modules) {
        const file = "src/" + mod + ".mjs";
        assert.equal(Boolean(previous.files[file]), expected, file);
        assert.equal(fs.existsSync(path.join(target, file)), expected, file);
      }
    }
    if (version !== "0.1.3") assert.notEqual(previous.files["assets/app.html"], htmlSha);
    const rename = fs.renameSync;
    const busy = t.mock.method(fs, "renameSync", (from, to) => {
      if (mode === "in-place" && from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return rename(from, to);
    });
    let result;
    try { result = deployRuntime(root, target, vault); }
    finally { busy.mock.restore(); }
    assert.equal(result.mode, mode);
    assert.equal(result.version, RELEASE_VERSION);
    assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
    assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
    assert.equal(json(target, "package.json").dependencies, undefined);
    const { files, version: installed } = json(target, manifest);
    assert.equal(installed, result.version);
    assert.deepEqual(json(target, "mcp_config.json").mcpServers.iris.tools.iris_sheet, { eager: true });
    for (const file of release073Files) {
      const bytes = fs.readFileSync(path.join(root, file));
      assert.equal(files[file], sha(bytes), file);
      assert.deepEqual(fs.readFileSync(path.join(target, file)), bytes, file);
    }
    assert.equal(fs.existsSync(vault), false);
  }
}

export function runInterrupted({ tmp, target }, at) {
  const log = path.join(tmp, "result");
  const fd = fs.openSync(log, "w");
  try {
    const proc = spawnSync(process.execPath, [worker, target, at], {
      stdio: ["ignore", fd, fd], cwd: tmp, windowsHide: true, timeout: 30_000,
      env: { ...process.env, HOME: tmp, USERPROFILE: tmp, IRIS_VAULT: path.join(tmp, "vault"),
        IRIS_CONFIG: path.join(tmp, "config", "config.json") },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, at === "finalization" ? 1 : 86, fs.readFileSync(log, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
  return fs.readFileSync(log, "utf8");
}

export function diagnose({ target, tx }, phase) {
  // In the double-rename gap there is no target. Compare the whole plugin
  // parent to catch accidental fresh installs, journal changes and lost staging.
  const parent = path.dirname(target);
  const current = snapshotTree(parent);
  const stamp = () => {
    const { ino, mtimeNs } = fs.lstatSync(tx, { bigint: true });
    return [ino, mtimeNs];
  };
  const original = stamp();
  let details;
  assert.throws(() => deployRuntime(root, target), err => {
    if (Array.isArray(phase)) assert.ok(phase.includes(err.phase), err.message);
    else assert.equal(err.phase, phase, err.message);
    assert.equal(err.transactionPath, tx);
    assert.equal(err.recovery, "offline-deployment-recovery");
    assert.equal(err.retryable, false);
    const record = json(tx);
    if (record.mode !== "atomic" && err.phase !== "invalid") assert.equal(err.backupPath, record.backupPath);
    details = err.details;
    return true;
  });
  assert.deepEqual(snapshotTree(parent), current);
  assert.deepEqual(stamp(), original);
  return details;
}

export async function interruptedUpgrade(t, version, load) {
  const first = layout(t);
  const history = await load(t, first.tmp, first.vault);
  if (!history) return;
  for (const [phase, state] of [["partial", first], ["committed", layout(t)]]) {
    const { target, lock, tx, vault } = state;
    history.install(target, vault);
    const before = snapshotTree(target);
    assert.equal(json(target, manifest).version, version);
    assert.equal(Boolean(before.src["governance.mjs"]), version !== "0.3.2");
    assert.equal(Boolean(before.src["conversation-history.mjs"]), releaseAtLeast(version, "0.5.2"));
    assert.equal(Boolean(before.src["verified-scope.mjs"]), releaseAtLeast(version, "0.5.3"));
    assert.equal(Boolean(before.src["sheet.mjs"]), releaseAtLeast(version, "0.5.4"));
    assert.equal(Boolean(before.src["pack-grouping.mjs"]), releaseAtLeast(version, "0.5.5"));
    for (const [since, modules] of modulesByVersion) {
      for (const mod of modules) assert.equal(Boolean(before.src[mod + ".mjs"]), releaseAtLeast(version, since), mod);
    }
    runInterrupted(state, phase);
    const record = json(tx);
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.deepEqual(snapshotTree(record.backupPath), before);
    const live = snapshotTree(target);
    assert.equal(live[manifest], phase === "committed" ? record.newManifestDigest : record.oldManifestDigest);
    assert.equal(json(target, manifest).version, phase === "committed" ? RELEASE_VERSION : version);
    if (phase === "committed") {
      assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
      for (const mod of ["governance", ...upgradeModules]) {
        const name = mod + ".mjs";
        assert.equal(live.src[name], sha(fs.readFileSync(path.join(root, "src", name))), name);
      }
      assert.notEqual(live.assets["app.html"], before.assets["app.html"]);
      assert.equal(live.assets["app.html"], sha(fs.readFileSync(path.join(root, "assets/app.html"))));
    }
    // The fixture process has exited; simulate offline removal of its own lock only.
    fs.unlinkSync(path.join(lock, "owner"));
    fs.rmdirSync(lock);
    diagnose(state, phase);
    assert.deepEqual(snapshotTree(record.backupPath), before);
    assert.equal(fs.existsSync(vault), false);
  }
}

// Force one failure at the publication boundary, then retry the same mode.
function rollbackAndRetry(t, mode, target, vault, before) {
  const rename = fs.renameSync;
  let fail = true;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (mode === "in-place" && from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    const publishing = mode === "in-place" ? to === path.join(target, manifest)
      : to === target && path.basename(from) === "next";
    if (fail && publishing) {
      fail = false;
      throw new Error("publish fault");
    }
    rename(from, to);
  });
  try {
    assert.throws(() => deployRuntime(root, target, vault), /publish fault/);
    assert.deepEqual(snapshotTree(target), before);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
    const result = deployRuntime(root, target, vault);
    assert.equal(result.mode, mode);
    assert.equal(result.published, true);
    assert.equal(result.version, RELEASE_VERSION);
    assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
    const control = json(target, manifest);
    assert.equal(control.version, result.version);
    for (const mod of upgradeModules) {
      const rel = "src/" + mod + ".mjs";
      assert.equal(control.files[rel], sha(fs.readFileSync(path.join(root, rel))), rel);
    }
    assert.notEqual(control.files["assets/app.html"], before.assets["app.html"]);
    assert.equal(control.files["assets/app.html"], sha(fs.readFileSync(path.join(root, "assets/app.html"))));
    for (const [rel, hash] of Object.entries(control.files)) {
      assert.equal(sha(fs.readFileSync(path.join(target, rel))), hash, rel);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
    return result;
  } finally {
    mock.mock.restore();
  }
}

export async function rollbackUpgrade(t, version, load) {
  const { tmp, vault } = layout(t);
  const history = await load(t, tmp, vault);
  if (!history) return;
  for (const mode of ["atomic", "in-place"]) {
    const target = path.join(tmp, mode, "plugin");
    history.install(target);
    const before = snapshotTree(target);
    assert.equal(json(target, manifest).version, version);
    for (const mod of upgradeModules) {
      const name = mod + ".mjs";
      const original = path.join(history.source, "src", name);
      assert.equal(before.src[name], fs.existsSync(original) ? sha(fs.readFileSync(original)) : undefined);
    }
    rollbackAndRetry(t, mode, target, vault, before);
  }
  assert.equal(fs.existsSync(vault), false);
}

// Build a pre-manifest layout with the two installed runtime dependencies.
export function legacyTarget(tmp, { caret = false } = {}) {
  const target = path.join(tmp, "plugins", "agy-iris");
  deployRuntime(root, target);
  fs.unlinkSync(path.join(target, manifest));
  for (const file of release073Files) fs.unlinkSync(path.join(target, file));
  for (const dep of ["jpeg-js", "pngjs"]) {
    fs.cpSync(path.join(root, "node_modules", dep), path.join(target, "node_modules", dep), { recursive: true });
  }
  const config = path.join(target, "mcp_config.json");
  const legacyConfig = json(config);
  delete legacyConfig.mcpServers.iris.tools.iris_sheet;
  save(config, legacyConfig);
  for (const rel of ["package.json", "plugin.json"]) {
    const file = path.join(target, rel);
    const pkg = json(file);
    pkg.version = "0.1.2";
    if (rel === "package.json") pkg.dependencies = { "jpeg-js": caret ? "^0.4.4" : "0.4.4", pngjs: "^7.0.0" };
    save(file, pkg);
  }
  return target;
}

export function assertLegacy012Rollback(t) {
  const { tmp, vault } = layout(t);
  const base = legacyTarget(tmp, { caret: true });
  const git = historicalGit();
  if (hasHistoricalObject(git, release012Rev + ":package.json")) {
    extractHistoricalFiles(git, release012Rev, ["package.json", "plugin.json", "mcp_config.json", "assets/logo.svg",
      "rules/AGENTS.md", "src/cli.mjs", "src/headers.mjs", "src/imaging.mjs", "src/mcp-entry.mjs", "src/mcp-server.mjs",
      "src/shared.mjs", "src/vault.mjs"], base, { flag: "w" });
    assert.match(read(base, "src/mcp-server.mjs"), /version: "0\.1\.2"/);
  } else {
    // Only local source exports without Git history exercise the reconstructed layout.
    t.diagnostic("7e41dea unavailable; exercising the v0.1.2 runtime layout with reconstructed metadata");
    const pkgFile = path.join(base, "package.json");
    const pkg = json(pkgFile);
    pkg.scripts.test = "node --test test/*.test.mjs";
    save(pkgFile, pkg);
    assert.match(read(base, "src/mcp-server.mjs"), /version: PACKAGE_VERSION/);
    for (const mod of ["imaging", "sheet"]) {
      const file = path.join(base, "src", mod + ".mjs");
      if (!fs.existsSync(file)) continue;
      const legacy = read(file)
        .replace('import { jpeg, PNG } from "./vendor-codecs.mjs";', 'import jpeg from "jpeg-js";\nimport { PNG } from "pngjs";')
        .replace('import { PNG } from "./vendor-codecs.mjs";', 'import { PNG } from "pngjs";');
      assert.doesNotMatch(legacy, /vendor-codecs/);
      fs.writeFileSync(file, legacy);
    }
  }
  // Actual hidden lock from an offline npm ci of 7e41dea, not the current
  // development node_modules or the root package-lock.json.
  const hidden = "node_modules/.package-lock.json";
  fs.copyFileSync(new URL("./npm-0.1.2-installed.json", import.meta.url), path.join(base, hidden));
  const before = snapshotTree(base);
  assert.equal(before.src["clipboard.mjs"], undefined);
  assert.equal(before.src["conversation-folders.mjs"], undefined);
  assert.equal(fs.existsSync(path.join(base, manifest)), false);
  assert.equal(json(base, "plugin.json").version, "0.1.2");
  assert.equal(json(base, "package.json").version, "0.1.2");
  assert.equal(json(base, "package.json").dependencies["jpeg-js"], "^0.4.4");
  for (const mode of ["atomic", "in-place"]) {
    const parent = path.join(tmp, mode);
    const target = path.join(parent, "plugins", "agy-iris");
    fs.cpSync(base, target, { recursive: true });
    const result = rollbackAndRetry(t, mode, target, vault, before);
    assert.equal(path.dirname(result.backupPath), path.join(parent, ".agy-iris-backups"));
    assert.equal(fs.existsSync(path.join(target, hidden)), false);
    assert.deepEqual(fs.readFileSync(path.join(result.backupPath, hidden)), fs.readFileSync(path.join(base, hidden)));
    assert.deepEqual(snapshotTree(result.backupPath), before);
    assert.equal(json(target, manifest).version, RELEASE_VERSION);
    assert.equal(json(target, "package.json").dependencies, undefined);
    assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(target, "src/vendor-codecs.mjs")), true);
    assert.equal(deployRuntime(root, target).backupPath, undefined);
    assert.deepEqual(snapshotTree(result.backupPath), before);
  }
}
