import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { PNG } from "pngjs";
import {
  deploymentPaths, previewVault, readSettings, resolveConfig, updateConfig, updateSettings, withConfigLock,
} from "../src/config.mjs";
import { beginUpload, cancelUpload } from "../src/app-upload.mjs";
import { executeTool, startStdioServer } from "../src/mcp-server.mjs";
import { recordOperation } from "../src/operation-log.mjs";
import { physicalKey } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";

const prefs = { schemaVersion: 1, revision: 1, locale: "zh", hoverDwellMs: 200 };
const displayDefaults = { gridSizeGlobal: "medium", gridSizeAux: "medium", showSeconds: true };
const display = ({ gridSizeGlobal, gridSizeAux, showSeconds }) => ({ gridSizeGlobal, gridSizeAux, showSeconds });
function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-preferences-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const defaultDir = path.join(home, ".iris-vault");
  const candidate = path.join(home, "candidate");
  const file = path.join(home, "prefs", "prefs.json");
  const env = { IRIS_CONFIG: file };
  const opts = { home, env };
  const write = (doc = prefs) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof doc === "object" && !Buffer.isBuffer(doc) ? JSON.stringify(doc) : doc);
  };
  const read = () => JSON.parse(fs.readFileSync(file));
  return { home, defaultDir, candidate, file, env, opts, write, read };
}

test("transient config lock mkdir failures contend until success or CONFIG_CONFLICT", t => {
  const { opts, file } = fixture(t);
  const mkdir = fs.mkdirSync;
  const codes = ["EBUSY", "EPERM", "EACCES"];
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === file + ".lock" && codes.length) throw Object.assign(new Error(), { code: codes.shift() });
    return mkdir(dir, ...args);
  });
  assert.equal(withConfigLock(current => current.revision, opts), 0);
  assert.deepEqual(codes, []);
  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    codes.push(code);
    assert.throws(() => withConfigLock(assert.fail, { ...opts, lockTimeoutMs: 0 }), { code: "CONFIG_CONFLICT" });
  }
  assert.equal(fs.existsSync(file + ".lock"), false);
  assert.equal(fs.existsSync(file), false);
});

test("obsolete verify lease directories neither block a switch nor get reclaimed", t => {
  const { opts, file, home } = fixture(t);
  const old = file + ".verify";
  fs.mkdirSync(old, { recursive: true });
  const lease = path.join(old, "old.json");
  const raw = JSON.stringify({ pid: process.pid, vaultKey: resolveConfig(opts).physicalKey });
  fs.writeFileSync(lease, raw);
  const result = updateConfig({ expectedRevision: 0, vaultDir: path.join(home, "new"), createIfMissing: true }, opts);
  assert.equal(result.reloadRequired, true);
  assert.equal(fs.readFileSync(lease, "utf8"), raw);
});

test("home defaults ignore old environment variables and never create a preference", t => {
  const { home, opts } = fixture(t);
  const current = resolveConfig({ ...opts, env: { AGY_IRIS_VAULT: "bad", AGY_IRIS_CONFIG: "bad" } });
  assert.deepEqual(current, {
    root: path.join(home, ".iris-vault"), physicalKey: physicalKey(path.join(home, ".iris-vault")),
    source: "default", revision: 0, locale: "auto", hoverDwellMs: 400, overridden: false,
    ...displayDefaults, onboardingDismissed: false,
    configPath: path.join(home, ".iris", "config.json"), vaultEpoch: 1,
  });
  assert.deepEqual(fs.readdirSync(home), []);
});

test("v0.4.7 defaults only missing display fields in v0.4.6 and partial v1 preferences without rewriting the file", t => {
  const { opts, write, read } = fixture(t);
  for (const saved of [
    {}, { gridSizeGlobal: "large" }, { gridSizeAux: "small" }, { showSeconds: false },
    { gridSizeGlobal: "small", gridSizeAux: "large" },
  ]) {
    const doc = { ...prefs, ...saved };
    write(doc);
    const current = readSettings(opts);
    assert.deepEqual(display(current), { ...displayDefaults, ...saved });
    assert.equal(current.revision, 1);
    assert.deepEqual(read(), doc);
    const next = updateSettings({ expectedRevision: 1, locale: "en" }, opts);
    assert.deepEqual(display(next), display(current));
    assert.deepEqual(read(), { ...doc, revision: 2, locale: "en" });
  }
});

test("onboarding defaults only in metadata and preserves sparse v0.4.7 preferences across unrelated edits", t => {
  const { opts, write, read } = fixture(t);
  for (const saved of [{}, { onboardingDismissed: true }, { onboardingDismissed: false }]) {
    const doc = { ...prefs, gridSizeAux: "small", showSeconds: false, ...saved };
    write(doc);
    const expected = saved.onboardingDismissed ?? false;
    assert.equal(readSettings(opts).onboardingDismissed, expected);
    assert.deepEqual(read(), doc);
    const next = updateSettings({ expectedRevision: 1, locale: "en" }, opts);
    assert.equal(next.onboardingDismissed, expected);
    assert.deepEqual(read(), { ...doc, revision: 2, locale: "en" });
  }
});

test("display patches preserve the vault, locale, dwell and epoch and use the same revision CAS", t => {
  const { home, opts, write, read } = fixture(t);
  const vaultDir = path.join(home, "saved");
  fs.mkdirSync(vaultDir);
  let saved = { ...prefs, vaultDir };
  write(saved);
  for (const patch of [
    { gridSizeGlobal: "small" }, { gridSizeAux: "large" }, { showSeconds: false },
    { showSeconds: false }, { gridSizeGlobal: "large", gridSizeAux: "small", showSeconds: true },
    { gridSizeGlobal: "medium", gridSizeAux: "medium" },
  ]) {
    const next = updateConfig({ expectedRevision: saved.revision, ...patch }, opts);
    saved = { ...saved, ...patch, revision: saved.revision + 1 };
    assert.deepEqual(read(), saved);
    assert.deepEqual(display(next), display({ ...displayDefaults, ...saved }));
    assert.equal(next.revision, saved.revision);
    assert.equal(next.root, vaultDir);
    assert.equal(next.locale, prefs.locale);
    assert.equal(next.hoverDwellMs, prefs.hoverDwellMs);
    assert.equal(next.vaultEpoch, 1);
    assert.equal(next.reloadRequired, false);
    assert.deepEqual(next, { ...resolveConfig(opts), reloadRequired: false });
  }
  assert.throws(() => updateConfig({ expectedRevision: 1, showSeconds: false }, opts), { code: "CONFIG_CONFLICT" });
  assert.deepEqual(read(), saved);
});

test("invalid display values fail both updates and disk validation without changing the config", t => {
  const { opts, write, read } = fixture(t);
  for (const patch of [
    { gridSizeGlobal: "SMALL" }, { gridSizeGlobal: 0 }, { gridSizeGlobal: null },
    { gridSizeAux: "tiny" }, { gridSizeAux: ["medium"] }, { gridSizeAux: null },
    { showSeconds: 1 }, { showSeconds: "false" }, { showSeconds: null },
    { onboardingDismissed: 1 }, { onboardingDismissed: "false" }, { onboardingDismissed: null },
  ]) {
    write();
    assert.throws(() => updateConfig({ expectedRevision: 1, locale: "en", ...patch }, opts), { code: "CONFIG_INVALID" });
    assert.deepEqual(read(), prefs);
    const broken = { ...prefs, ...patch };
    write(broken);
    assert.throws(() => resolveConfig(opts), { code: "CONFIG_INVALID" });
    assert.throws(() => updateConfig({ expectedRevision: 1, ...displayDefaults }, opts), { code: "CONFIG_INVALID" });
    assert.deepEqual(read(), broken);
  }
});

test("explicit > env > saved; overrides canonicalize aliases and never overwrite the preference", t => {
  const { home, opts, env, write, read } = fixture(t);
  const saved = path.join(home, "saved"), explicit = path.join(home, "explicit"), alias = path.join(home, "alias");
  fs.mkdirSync(saved);
  fs.mkdirSync(explicit);
  fs.symlinkSync(explicit, alias, "junction");
  write({ ...prefs, vaultDir: saved });
  env.IRIS_VAULT = path.join(home, "env");
  const first = resolveConfig({ ...opts, vaultDir: alias });
  assert.equal(first.root, explicit);
  assert.equal(first.source, "explicit");
  assert.equal(first.overridden, true);
  const second = resolveConfig(opts);
  assert.equal(second.root, env.IRIS_VAULT);
  assert.equal(second.source, "env");
  assert.equal(second.overridden, true);
  assert.throws(() => updateConfig({ expectedRevision: 1, vaultDir: explicit }, opts), { code: "VAULT_OVERRIDDEN" });
  const changed = updateConfig({ expectedRevision: 1, locale: "en", hoverDwellMs: 0 }, opts);
  assert.equal(changed.reloadRequired, false);
  assert.equal(changed.vaultEpoch, 1);
  assert.deepEqual(read(), { ...prefs, revision: 2, vaultDir: saved, locale: "en", hoverDwellMs: 0 });
  delete env.IRIS_VAULT;
  assert.equal(resolveConfig(opts).source, "config");
  assert.equal(resolveConfig(opts).root, saved);
});

test("display-only preferences never select an unrelated v1 vault or pin the default", t => {
  const { candidate, opts, file, defaultDir, write, read } = fixture(t);
  new IrisVault(candidate).saveIndex({ items: {} });
  write();
  assert.deepEqual(deploymentPaths(opts), { root: defaultDir, configPath: file, configuredRoot: undefined });
  assert.equal(resolveConfig(opts).source, "default");
  assert.equal(withConfigLock(current => current.root, opts), defaultDir);
  assert.deepEqual(read(), prefs);
  updateConfig({ expectedRevision: 1, locale: "en" }, opts);
  assert.deepEqual(read(), { ...prefs, revision: 2, locale: "en" });
  assert.ok(!fs.existsSync(defaultDir));
});

test("stdio startup cleans expired default uploads without pinning a first-run preference", async t => {
  const { defaultDir, file, opts } = fixture(t);
  const vault = new IrisVault(defaultDir);
  const { uploadId } = beginUpload(vault, { originalName: "tmp.png", bytes: 100, via: "app-paste" });
  const dir = path.join(vault.uploadsDir, uploadId);
  const session = path.join(dir, "session.json");
  fs.writeFileSync(session, JSON.stringify({ ...JSON.parse(fs.readFileSync(session)), updatedAt: Date.now() - 700000 }));

  await startStdioServer({ input: Readable.from([]), output: new Writable(), configOptions: opts });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test("iris_index reads one preference snapshot without waiting for either lock", t => {
  const { defaultDir, file, opts, write, read } = fixture(t);
  const vault = new IrisVault(defaultDir);
  vault.saveIndex({ items: {} });
  write();
  const locks = [file + ".lock", vault.lockPath];
  for (const lock of locks) fs.mkdirSync(lock);

  t.mock.method(IrisVault, "forRequest", root => {
    assert.equal(root, vault.root);
    return {
      root, physicalKey: vault.physicalKey,
      assertIndexReadable() {},
      loadIndexReadOnly(options) {
        assert.deepEqual(options, { forQuery: true });
        return vault.loadIndexRaw(options);
      },
    };
  });
  const open = t.mock.method(fs, "openSync");
  const mkdir = t.mock.method(fs, "mkdirSync");
  const sleep = t.mock.method(Atomics, "wait");
  const result = executeTool("iris_index", {}, { configOptions: { ...opts, lockTimeoutMs: 0 } });
  assert.deepEqual(JSON.parse(result.text), { matched: 0, items: [], nextCursor: null });
  assert.equal(open.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(sleep.mock.callCount(), 0);
  assert.deepEqual(read(), prefs);
  for (const lock of locks) assert.ok(fs.statSync(lock).isDirectory());
});

for (const kind of ["bad index", "missing projection", "invalid pending", "junction", "inaccessible"]) {
  test("selection rejects a damaged archive without creating or replacing a preference: " + kind, t => {
    const { home, candidate, opts, write, read } = fixture(t);
    write();
    if (kind === "junction") fs.symlinkSync(path.dirname(opts.env.IRIS_CONFIG), candidate, "junction");
    else fs.mkdirSync(candidate);
    if (kind === "bad index") fs.writeFileSync(path.join(candidate, "index.json"), "{");
    if (kind === "missing projection") {
      fs.mkdirSync(path.join(candidate, "blobs"));
      fs.writeFileSync(path.join(candidate, "blobs", "image.jpg"), "do not modify");
    }
    if (kind === "invalid pending") {
      fs.mkdirSync(path.join(candidate, ".pending"));
      fs.writeFileSync(path.join(candidate, ".pending", "bad.json"), "do not replay");
    }
    if (kind === "inaccessible") {
      const readdir = fs.readdirSync;
      t.mock.method(fs, "readdirSync", (dir, ...args) => {
        if (dir === candidate) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
        return readdir(dir, ...args);
      });
    }
    assert.throws(() => previewVault(candidate, opts), { code: "VAULT_INVALID" });
    assert.equal(resolveConfig(opts).source, "default");
    assert.deepEqual(read(), prefs);
    assert.equal(fs.existsSync(path.join(home, ".iris-vault")), false);
  });
}

test("malformed, oversized, mistyped, unsupported or unknown preferences are never overwritten", t => {
  const { file, opts, write } = fixture(t);
  for (const value of [
    "{", "null", Buffer.from([0xff]), Buffer.alloc(65537, 32), { ...prefs, revision: 0 }, { ...prefs, revision: 1.5 },
    JSON.stringify(prefs).replace("{", '{"schemaVersi\\u006fn":2,'),
    JSON.stringify({ ...prefs, showSeconds: false }).replace("{", '{"show\\u0053econds":true,'),
    JSON.stringify({ ...prefs, ...displayDefaults }).padEnd(65537),
    { ...prefs, schemaVersion: 2 }, { ...prefs, schemaVersion: "1" }, { ...prefs, extra: 1 },
    { ...prefs, vaultDir: "relative" }, { ...prefs, vaultDir: null }, { ...prefs, locale: "fr" },
    { ...prefs, locale: undefined }, { ...prefs, hoverDwellMs: "200" }, { ...prefs, hoverDwellMs: 600 },
  ]) {
    write(value);
    const before = fs.readFileSync(file);
    assert.throws(() => resolveConfig({ ...opts, recover: true }), { code: "CONFIG_INVALID" });
    assert.throws(() => updateConfig({ expectedRevision: 1, locale: "en" }, opts), { code: "CONFIG_INVALID" });
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test("config override rejects relative paths, directories, symlink ancestors and multiply-linked files", t => {
  const { home, file, opts, write } = fixture(t);
  write();
  const link = path.join(home, "link"), hard = path.join(home, "hard");
  fs.symlinkSync(path.dirname(file), link, "junction");
  fs.linkSync(file, hard);
  for (const configPath of ["", "prefs.json", home, link, path.join(link, "prefs.json"), file, hard]) {
    assert.throws(() => resolveConfig({ ...opts, env: { IRIS_CONFIG: configPath } }), { code: "CONFIG_INVALID" });
  }
});

test("config lock serializes admission and stale revisions conflict before any creation", t => {
  const { file, home, opts, write, read } = fixture(t);
  write();
  const stale = { expectedRevision: 0, vaultDir: path.join(home, "stale"), createIfMissing: true };
  assert.throws(() => updateConfig(stale, opts), { code: "CONFIG_CONFLICT" });
  assert.equal(fs.existsSync(stale.vaultDir), false);
  withConfigLock(current => {
    assert.equal(current.revision, 1);
    assert.ok(fs.statSync(file + ".lock").isDirectory());
    assert.throws(() => updateConfig({ expectedRevision: 1, locale: "en" }, { ...opts, lockTimeoutMs: 0 }),
      { code: "CONFIG_CONFLICT" });
    assert.equal(fs.existsSync(path.join(current.root, ".vault.lock")), false);
  }, opts);
  assert.equal(fs.existsSync(file + ".lock"), false);
  assert.deepEqual(read(), prefs);
});

test("preview is side-effect free, rejects managed overlap, links, broken archives and unrelated content", t => {
  const { file, home, opts } = fixture(t);
  const root = path.join(home, "new"), link = path.join(home, "link");
  assert.deepEqual(previewVault(root, opts), { vaultDir: root, kind: "missing", needsCreate: true });
  assert.deepEqual(fs.readdirSync(home), []);
  fs.mkdirSync(root);
  assert.equal(previewVault(root, opts).kind, "empty");
  fs.symlinkSync(root, link, "junction");
  for (const dir of ["relative", link, path.join(link, "child"), home, path.dirname(file), path.join(file, "child"),
    path.join(home, ".iris-vault", "blobs"), path.join(home, "plugin", "new")]) {
    assert.throws(() => previewVault(dir, { ...opts, pluginDir: path.join(home, "plugin") }), { code: "VAULT_INVALID" });
  }
  fs.writeFileSync(path.join(root, "other"), "unrelated");
  assert.throws(() => previewVault(root, opts), { code: "VAULT_INVALID" });
  fs.writeFileSync(path.join(root, "index.json"), "{");
  assert.throws(() => previewVault(root, opts), { code: "VAULT_INVALID" });
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test("an interrupted first capture can switch back to the recognizable staging-only vault", t => {
  const { home, opts } = fixture(t);
  const vault = new IrisVault(path.join(home, "draft"));
  const { uploadId } = beginUpload(vault, { originalName: "draft.png", bytes: 100, via: "app-picker" });
  cancelUpload(vault, { uploadId });
  recordOperation(vault, "ingest.cancel");
  assert.equal(previewVault(vault.root, opts).kind, "existing");
  assert.equal(fs.existsSync(vault.indexPath), false);
});

test("switch requires creation consent, probes hard links, and persists an epoch distinct from preference edits", t => {
  const { home, opts, file } = fixture(t);
  const a = path.join(home, "a"), b = path.join(home, "b");
  assert.throws(() => updateConfig({ expectedRevision: 0, vaultDir: a }, opts), { code: "VAULT_INVALID" });
  assert.equal(fs.existsSync(a), false);
  const link = t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error(), { code: "ENOTSUP" }); });
  assert.throws(() => updateConfig({ expectedRevision: 0, vaultDir: a, createIfMissing: true }, opts),
    { code: "VAULT_UNWRITABLE" });
  assert.equal(link.mock.callCount(), 1);
  link.mock.restore();
  assert.deepEqual(fs.readdirSync(a), []);
  assert.equal(fs.existsSync(file), false);
  const first = updateConfig({ expectedRevision: 0, vaultDir: a }, opts);
  assert.equal(first.reloadRequired, true);
  assert.equal(first.vaultEpoch, 2);
  assert.equal(updateConfig({ expectedRevision: 1, locale: "en" }, opts).vaultEpoch, 2);
  const same = updateConfig({ expectedRevision: 2, vaultDir: a }, opts);
  assert.equal(same.reloadRequired, false);
  assert.equal(same.vaultEpoch, 2);
  assert.equal(updateConfig({ expectedRevision: 3, vaultDir: b, createIfMissing: true }, opts).vaultEpoch, 3);
  const back = updateConfig({ expectedRevision: 4, vaultDir: a }, opts);
  assert.equal(back.vaultEpoch, 4);
  assert.equal(back.revision, 5);
  assert.equal(resolveConfig(opts).vaultEpoch, 4);
  assert.deepEqual(fs.readdirSync(a), []);
  assert.deepEqual(fs.readdirSync(b), []);
});

test("config write flushes before rename; interrupted publishes preserve original bytes and epoch", t => {
  const { home, opts, file, write, read } = fixture(t);
  write();
  const rename = fs.renameSync;
  const sync = t.mock.method(fs, "fsyncSync");
  const publish = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) {
      assert.ok(sync.mock.callCount() >= 2);
      assert.deepEqual(read(), prefs);
      assert.equal(resolveConfig(opts).vaultEpoch, 1);
      throw Object.assign(new Error("interrupted"), { code: "ENOSPC" });
    }
    rename(from, to);
  });
  assert.throws(() => updateConfig({ expectedRevision: 1, vaultDir: path.join(home, "a"), createIfMissing: true }, opts),
    { code: "CONFIG_INVALID" });
  publish.mock.restore();
  assert.deepEqual(read(), prefs);
  assert.equal(resolveConfig(opts).vaultEpoch, 1);
  assert.equal(updateConfig({ expectedRevision: 1, locale: "en" }, opts).vaultEpoch, 1);
  assert.equal(resolveConfig(opts).vaultEpoch, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["prefs.json", "prefs.json.vault-epoch"]);
});

test("a read spanning two publications cannot pair the original root with the middle epoch", t => {
  const { home, opts, file, write } = fixture(t);
  const a = path.join(home, "a"), b = path.join(home, "b");
  fs.mkdirSync(a);
  write({ ...prefs, vaultDir: a });
  const stat = fs.lstatSync;
  let stage = 0;
  t.mock.method(fs, "lstatSync", (p, ...args) => {
    if (stage === 0 && p === file + ".vault-epoch") {
      stage = -1;
      updateConfig({ expectedRevision: 1, vaultDir: b, createIfMissing: true }, opts);
      stage = 1;
    } else if (stage === 1 && p === file) {
      stage = 2;
      updateConfig({ expectedRevision: 2, vaultDir: a }, opts);
    }
    return stat(p, ...args);
  });
  const current = resolveConfig(opts);
  assert.equal(stage, 2);
  assert.equal(current.root, a);
  assert.equal(current.revision, 3);
  assert.equal(current.vaultEpoch, 3);
});

test("missing configured archive fails closed until explicitly replaced", t => {
  const { home, opts, write, read } = fixture(t);
  const unavailable = path.join(home, "unavailable"), replacement = path.join(home, "replacement");
  write({ ...prefs, vaultDir: unavailable });
  assert.throws(() => resolveConfig(opts), { code: "VAULT_INVALID" });
  assert.equal(resolveConfig({ ...opts, recover: true }).root, unavailable);
  assert.equal(read().vaultDir, unavailable);
  const next = updateConfig({ expectedRevision: 1, vaultDir: replacement, createIfMissing: true }, opts);
  assert.equal(next.root, replacement);
  assert.equal(next.reloadRequired, true);
  assert.equal(fs.existsSync(unavailable), false);
});

test("P1-07: empty blobs/notes without index.json or with unrelated files are never accepted as an existing vault", t => {
  const { home, candidate, opts } = fixture(t);
  const decoy = path.join(home, "decoy");
  fs.mkdirSync(path.join(decoy, "blobs"), { recursive: true });
  fs.mkdirSync(path.join(decoy, "notes"), { recursive: true });
  fs.writeFileSync(path.join(decoy, "work.json"), '{"unrelated":true}');
  assert.throws(() => previewVault(decoy, opts), { code: "VAULT_INVALID" });
  fs.unlinkSync(path.join(decoy, "work.json"));
  assert.throws(() => previewVault(decoy, opts), { code: "VAULT_INVALID" });
  fs.mkdirSync(path.join(candidate, "blobs"), { recursive: true });
  fs.mkdirSync(path.join(candidate, "notes"), { recursive: true });
  fs.writeFileSync(path.join(candidate, "work.json"), "{}");
  const current = resolveConfig(opts);
  assert.equal(current.source, "default");
  assert.equal(current.root, path.join(home, ".iris-vault"));
});

test("P2-01 & P2-02: corrupt managed child reports VAULT_INVALID; overlapping config path is rejected before lock creation", t => {
  const { home, opts, write } = fixture(t);
  const broken = path.join(home, "broken");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, ".uploads"), "not a dir");
  write({ ...prefs, vaultDir: broken });
  assert.throws(() => resolveConfig(opts), { code: "VAULT_INVALID" });
  assert.equal(resolveConfig({ ...opts, recover: true }).vaultError.code, "VAULT_INVALID");

  const defaultVaultDir = path.join(home, ".iris-vault");
  const vault = new IrisVault(defaultVaultDir);
  vault.saveIndex({ items: {} });
  const beforeIndex = fs.readFileSync(vault.indexPath, "utf8");
  const overlapOpts = { home, platform: "linux", env: { IRIS_CONFIG: vault.indexPath } };
  assert.throws(() => resolveConfig(overlapOpts), { code: "CONFIG_INVALID" });
  assert.throws(() => updateConfig({ expectedRevision: 0, locale: "en" }, overlapOpts), { code: "CONFIG_INVALID" });
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), beforeIndex);
  assert.equal(fs.existsSync(vault.indexPath + ".lock"), false);
});

test("P1-04: config lock release failure preserves committed settings receipt and reports offline recovery", t => {
  const { home, opts, file, write, read } = fixture(t);
  const a = path.join(home, "a"), b = path.join(home, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  write({ ...prefs, vaultDir: a });
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", p => {
    if (p === file + ".lock") throw Object.assign(new Error("lock unlock failed"), { code: "EIO" });
    return rmdir(p);
  });
  const res = updateConfig({ expectedRevision: 1, vaultDir: b }, opts);
  assert.equal(res.root, b);
  assert.equal(res.revision, 2);
  assert.equal(res.vaultEpoch, 2);
  assert.equal(res.reloadRequired, true);
  assert.equal(res.lockReleased, false);
  assert.equal(res.lockRecovery, "offline-lock-recovery");
  assert.equal(res.retryable, false);
  assert.equal(read().vaultDir, b);
  rmdir(file + ".lock");
});

test("P1-R03: empty .uploads or zero-byte iris.jsonl without index.json never pass as an existing vault", t => {
  const { home, candidate, opts } = fixture(t);
  for (const variant of ["empty-uploads", "zero-log"]) {
    const dir = path.join(home, variant);
    fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    if (variant === "empty-uploads") fs.mkdirSync(path.join(dir, ".uploads"), { recursive: true });
    else {
      fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
      fs.writeFileSync(path.join(dir, "logs", "iris.jsonl"), "");
    }
    assert.throws(() => previewVault(dir, opts), { code: "VAULT_INVALID" });
    assert.throws(() => updateConfig({ expectedRevision: 0, vaultDir: dir }, opts), { code: "VAULT_INVALID" });
  }
  fs.mkdirSync(path.join(candidate, ".uploads"), { recursive: true });
  fs.mkdirSync(path.join(candidate, "logs"), { recursive: true });
  fs.writeFileSync(path.join(candidate, "logs", "iris.jsonl"), "");
  const current = resolveConfig(opts);
  assert.equal(current.source, "default");
  assert.equal(current.root, path.join(home, ".iris-vault"));
});

test("P2-R02: physical alias override is canonicalized before any mkdirSync so vault stays untouched", t => {
  const { home } = fixture(t);
  const realVault = path.join(home, "real-vault");
  const aliasVault = path.join(home, "alias-vault");
  fs.mkdirSync(realVault);
  fs.symlinkSync(realVault, aliasVault, "junction");
  const nestedConfig = path.join(realVault, "nested", "config.json");
  const aliasOpts = { home, vaultDir: aliasVault, env: { IRIS_CONFIG: nestedConfig } };
  assert.throws(() => updateConfig({ expectedRevision: 0, locale: "en" }, aliasOpts), { code: "CONFIG_INVALID" });
  assert.equal(fs.existsSync(path.join(realVault, "nested")), false);
});

function writeLogOnlyVault(dir, rotated, details) {
  const vault = new IrisVault(dir);
  fs.mkdirSync(vault.blobsDir, { recursive: true });
  recordOperation(vault, "inspect", details);
  fs.rmdirSync(vault.blobsDir);
  if (rotated) fs.renameSync(path.join(dir, "logs", "iris.jsonl"), path.join(dir, "logs", "iris.1.jsonl"));
}

test("a rotated log alone identifies an existing vault for explicit selection", t => {
  const { candidate, opts } = fixture(t);
  writeLogOnlyVault(candidate, true, { started: performance.now(), ok: true, bytes: 100 });
  assert.equal(fs.existsSync(path.join(candidate, "index.json")), false);
  assert.equal(fs.existsSync(path.join(candidate, "logs", "iris.jsonl")), false);
  assert.equal(previewVault(candidate, opts).kind, "existing");
});

for (const fault of ["corrupt", "EACCES", "EIO"]) {
  test("P2-R4-01: damaged default staging protects nested config before either lock attempt: " + fault, t => {
    const { defaultDir, opts, env } = fixture(t);
    const vault = new IrisVault(defaultDir);
    const { uploadId } = beginUpload(vault, { originalName: "a.png", bytes: 12, via: "app-drop" });
    const session = path.join(vault.uploadsDir, uploadId, "session.json");
    if (fault === "corrupt") fs.writeFileSync(session, "{");
    else {
      const read = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (file, ...rest) => {
        if (file === session) throw Object.assign(new Error(fault), { code: fault });
        return read(file, ...rest);
      });
    }
    const nested = path.join(defaultDir, "nested");
    env.IRIS_CONFIG = path.join(nested, "config.json");
    assert.throws(() => resolveConfig(opts), { code: "CONFIG_INVALID" });
    assert.equal(fs.existsSync(nested), false);
    assert.throws(() => updateConfig({ expectedRevision: 0, locale: "en" }, opts), { code: "CONFIG_INVALID" });
    assert.equal(fs.existsSync(nested), false);
  });
}

for (const kind of ["application.log", "empty", "zero", "iris.jsonl", "iris.1.jsonl", "corrupt",
  "mixed", ".writer.lock", "directory", "junction", "EACCES"]) {
  test("logs-only selection is strict about IRIS and unsafe entries: " + kind, t => {
    const { home, candidate, opts, file } = fixture(t);
    const logs = path.join(candidate, "logs");
    fs.mkdirSync(logs, { recursive: true });
    if (kind === "application.log" || kind === "mixed") fs.writeFileSync(path.join(logs, "application.log"), "other");
    if (["iris.jsonl", "iris.1.jsonl", "mixed"].includes(kind)) {
      writeLogOnlyVault(candidate, kind === "iris.1.jsonl");
    }
    if (kind === "zero" || kind === "corrupt") fs.writeFileSync(path.join(logs, "iris.jsonl"), kind === "zero" ? "" : "{");
    if (kind === ".writer.lock" || kind === "directory") fs.mkdirSync(path.join(logs, kind));
    if (kind === "junction") {
      const target = path.join(home, "target");
      fs.mkdirSync(target);
      fs.symlinkSync(target, path.join(logs, "application.log"), "junction");
    }
    if (kind === "EACCES") {
      const read = fs.readdirSync;
      t.mock.method(fs, "readdirSync", (dir, ...rest) => {
        if (dir === logs) throw Object.assign(new Error(kind), { code: kind });
        return read(dir, ...rest);
      });
    }
    if (kind.startsWith("iris.")) assert.equal(previewVault(candidate, opts).kind, "existing");
    else assert.throws(() => previewVault(candidate, opts), { code: "VAULT_INVALID" });
    assert.equal(fs.existsSync(file), false);
  });
}

for (const [kind, prepare, fromEnv] of [
  ["valid index", ({ defaultDir, home }) => {
    const sample = path.join(home, "sample.png");
    fs.writeFileSync(sample, PNG.sync.write(new PNG({ width: 1, height: 1 })));
    new IrisVault(defaultDir).ingestFile(sample);
  }, true],
  ["upload without index", ({ defaultDir }) => {
    fs.mkdirSync(defaultDir);
    beginUpload(new IrisVault(defaultDir), { originalName: "a.png", bytes: 16, via: "app-picker" }, "conv-1");
  }, true],
  ["desktop.ini and corrupt upload", ({ defaultDir }) => {
    const sessionDir = path.join(defaultDir, ".uploads", "11111111-1111-4111-8111-111111111111");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(defaultDir, "desktop.ini"), "[.ShellClassInfo]\r\n");
    fs.writeFileSync(path.join(sessionDir, "session.json"), "{");
  }],
  ["upload lock alone", ({ defaultDir }) => {
    fs.mkdirSync(path.join(defaultDir, ".uploads", ".upload.lock"), { recursive: true });
  }],
  ["desktop.ini and log writer lock", ({ defaultDir }) => {
    fs.mkdirSync(path.join(defaultDir, "logs", ".writer.lock"), { recursive: true });
    fs.writeFileSync(path.join(defaultDir, "desktop.ini"), "[.ShellClassInfo]\r\n");
  }],
]) {
  test("default directory blocks nested config before any mkdir: " + kind, t => {
    const f = fixture(t);
    prepare(f);
    const nested = path.join(f.defaultDir, "nested");
    const configPath = path.join(nested, "config.json");
    const opts = fromEnv ? { ...f.opts, env: { IRIS_CONFIG: configPath } } : { ...f.opts, configPath };
    assert.throws(() => resolveConfig(opts), { code: "CONFIG_INVALID" });
    assert.equal(fs.existsSync(nested), false);
    assert.throws(() => updateConfig({ expectedRevision: 0, locale: "en" }, opts), { code: "CONFIG_INVALID" });
    assert.equal(fs.existsSync(nested), false);
  });
}

test("R8-P2-01: read-only resolveConfig checks only selected root while writes keep full boundary precheck", t => {
  const { home, opts } = fixture(t);
  const defaultDir = path.join(home, ".iris-vault");
  const vaultA = path.join(home, "vault-a");
  const nestedInDefault = path.join(defaultDir, "nested");
  const nestedConfig = path.join(nestedInDefault, "config.json");
  const overrideOpts = { ...opts, configPath: nestedConfig, vaultDir: vaultA };

  const resolved = resolveConfig(overrideOpts);
  assert.equal(resolved.root, path.resolve(vaultA));
  assert.equal(resolved.overridden, true);
  assert.equal(fs.existsSync(nestedInDefault), false);

  // Selected root overlapping configPath must still be rejected on read-only path.
  assert.throws(() => resolveConfig({ ...opts, configPath: path.join(vaultA, "config.json"), vaultDir: vaultA }),
    { code: "CONFIG_INVALID" });
  // Write paths must still enforce full boundary precheck (defaultDir overlap) before mkdir.
  assert.throws(() => updateConfig({ expectedRevision: 0, locale: "en" }, overrideOpts), { code: "CONFIG_INVALID" });
  assert.equal(fs.existsSync(nestedInDefault), false);
});

test("P2-05: saved vaultDir pointing directly at existing config file reports CONFIG_INVALID on read-only resolve", t => {
  const { file, opts, write } = fixture(t);
  write({ schemaVersion: 1, revision: 1, vaultDir: file, locale: "auto", hoverDwellMs: 400 });
  assert.throws(() => resolveConfig({ ...opts }), { code: "CONFIG_INVALID" });
  assert.throws(() => resolveConfig({ ...opts, recover: true }), { code: "CONFIG_INVALID" });
});
