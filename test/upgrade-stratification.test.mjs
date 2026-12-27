import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { extractHistoricalFiles, hasHistoricalObject, historicalGit, parseBatchBlobs, parseLsTreeZ }
  from "./fixtures/historical-deployment.mjs";
import { allDeploymentUpgradeCases, allUpgradeCases, CORE_DEPLOYMENT_ANCHORS, CORE_UPGRADE_ANCHORS,
  deploymentUpgradeCases, release057Rev, resolveUpgradeMatrixMode, selectCoreCases, upgradeCases } from "./upgrade-vault.mjs";

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-matrix-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const a = "a".repeat(40), b = "b".repeat(40);
const entry = (name, oid = a, mode = "100644", type = "blob") => mode + " " + type + " " + oid + "\t" + name + "\0";
const blob = (oid, bytes) => Buffer.concat([Buffer.from(oid + " blob " + bytes.length + "\n"), bytes, Buffer.from("\n")]);
const binary = Buffer.concat([Buffer.from([0, 255, 13, 10, 10]), Buffer.from(b + " blob 0\n\n")]);
const ok = stdout => ({ status: 0, signal: null, stdout });

test("ls-tree -z keeps unquoted filenames and rejects truncated, malformed or duplicate records", () => {
  const file = "some dir/图\tname\n";
  assert.deepEqual(parseLsTreeZ(Buffer.from(entry(file) + entry("tool", b, "100755"))), new Map([
    [file, { mode: "100644", type: "blob", oid: a }],
    ["tool", { mode: "100755", type: "blob", oid: b }],
  ]));
  for (const invalid of [entry("f").slice(0, -1), entry("f").replace("\t", " "), entry(""), entry("f", "bad"),
    entry("f") + entry("f", b), entry("f") + "\0"]) {
    assert.throws(() => parseLsTreeZ(Buffer.from(invalid)), /Invalid ls-tree/);
  }
});

test("cat-file preserves adjacent empty, binary and header-like blobs, including repeated OIDs", () => {
  const longOid = "d".repeat(64);
  const bytes = [Buffer.alloc(0), binary, Buffer.from("no final newline"), binary];
  const ids = [a, b, longOid, b];
  const stream = Buffer.concat(bytes.map((data, i) => blob(ids[i], data)));
  assert.deepEqual(parseBatchBlobs(stream, ids), bytes);
  assert.deepEqual(parseBatchBlobs(Buffer.alloc(0), []), []);
});

test("cat-file validates headers, byte lengths, terminators, identity, order and end of stream", () => {
  for (const header of ["missing", "ambiguous", "tree 0", "commit 0", "blob -1", "blob +1", "blob 1.5",
    "blob 00", "blob 1e3", "blob 0\r", "blob 0 ", "blob 9007199254740992"]) {
    assert.throws(() => parseBatchBlobs(Buffer.from(a + " " + header + "\n\n"), [a]), /Invalid (cat-file header|blob size)/);
  }
  for (const invalid of [a + " blob 0", a + " blob 1\nx", a + " blob 1\nx!", a + " blob 3\nx\n",
    a + " blob 0\n\n!", a + " blob 0\n\n" + b + " blob 0\n\n"]) {
    assert.throws(() => parseBatchBlobs(Buffer.from(invalid), [a]), /header|payload|trailing bytes/);
  }
  const first = blob(a, binary);
  assert.throws(() => parseBatchBlobs(first, [a, b]), /header/);
  assert.throws(() => parseBatchBlobs(Buffer.concat([blob(b, binary), first]), [a, b]), /Unexpected blob oid/);
});

test("extraction rejects unsafe paths and case collisions before invoking Git", t => {
  const dest = temp(t);
  const git = () => assert.fail("Git must not run for invalid requests");
  for (const rel of ["", ".", "..", "../f", "a/../b", "a/..", "/root", "C:/root", "..\\f", "x\0y", "x\ry", "x\ny"]) {
    assert.throws(() => extractHistoricalFiles(git, a, [rel], dest), /Invalid historical path/);
  }
  for (const other of ["src/File", "src/file", "SRC/FILE"]) {
    assert.throws(() => extractHistoricalFiles(git, a, ["src/File", other], dest), /Duplicate historical path/);
  }
  assert.deepEqual(fs.readdirSync(dest), []);
});

test("only requested regular files can enter the batch, never links, submodules, trees or absent files", t => {
  const dest = temp(t);
  for (const bad of ["", entry("f", b, "120000"), entry("f", b, "160000", "commit"), entry("f", b, "040000", "tree"),
    entry("f", b, "100644", "tree"), entry("f", b, "100600")]) {
    const git = ([cmd]) => {
      assert.equal(cmd, "ls-tree");
      return ok(Buffer.from(entry("good") + bad));
    };
    assert.throws(() => extractHistoricalFiles(git, a, ["good", "f"], dest), /Missing historical|Unsupported historical/);
  }
  assert.deepEqual(fs.readdirSync(dest), []);
});

test("one raw tree and one ordered batch serve the entire extraction; replacement is opt-in", t => {
  const dest = temp(t);
  const calls = [];
  const git = (args, options) => {
    calls.push(args);
    const batch = args[0] === "cat-file";
    assert.equal(options.encoding, null);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.maxBuffer, 64 * 1024 * 1024);
    assert.deepEqual(options.stdio, [batch ? "pipe" : "ignore", "pipe", "pipe"]);
    if (batch) {
      assert.deepEqual(options.input, Buffer.from(b + "\n" + a + "\n"));
      return ok(Buffer.concat([blob(b, binary), blob(a, Buffer.alloc(0))]));
    }
    return ok(Buffer.from(entry("empty") + entry("bin/run", b, "100755") + entry("unused", a, "120000")));
  };
  const files = ["bin/run", "empty"];
  const run = path.join(dest, files[0]);
  extractHistoricalFiles(git, a, files, dest);
  assert.deepEqual(calls, [["ls-tree", "-r", "-z", a], ["cat-file", "--batch"]]);
  assert.deepEqual(fs.readFileSync(run), binary);
  assert.equal(fs.statSync(path.join(dest, "empty")).size, 0);
  fs.writeFileSync(run, "sentinel");
  assert.throws(() => extractHistoricalFiles(git, a, files, dest), { code: "EEXIST" });
  assert.equal(fs.readFileSync(run, "utf8"), "sentinel");
  extractHistoricalFiles(git, a, files, dest, { flag: "w" });
  assert.deepEqual(fs.readFileSync(run), binary);
});

test("either Git process failing or a partial batch leaves the destination untouched", t => {
  const dest = temp(t);
  const tree = Buffer.from(entry("f") + entry("g", b));
  const batch = Buffer.concat([blob(a, binary), blob(b, binary)]);
  for (const stage of ["ls-tree", "cat-file"]) {
    for (const failure of [{ status: 1 }, { signal: "SIGTERM" }, { stdout: "text" },
      { error: Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" }) }]) {
      const git = ([cmd]) => ({ ...ok(cmd === "ls-tree" ? tree : batch), ...(cmd === stage && failure) });
      assert.throws(() => extractHistoricalFiles(git, a, ["f", "g"], dest), /git |ENOBUFS/);
    }
  }
  const partial = ([cmd]) => ok(cmd === "ls-tree" ? tree : batch.subarray(0, -1));
  assert.throws(() => extractHistoricalFiles(partial, a, ["f", "g"], dest), /payload/);
  assert.deepEqual(fs.readdirSync(dest), []);
});

const versions = cases => cases.map(release => release.version);

test("core preserves registry order and rolls the latest three forward by numeric release version", () => {
  const anchors = ["0.3.2", "0.4.2"];
  const releases = [...anchors, "0.5.7", "0.5.8", "0.5.9", "0.5.10", "0.6.0", "1.0.0"].map(version => ({ version }));
  for (let n = 5; n <= releases.length; n++) {
    const cases = releases.slice(0, n);
    assert.deepEqual(versions(selectCoreCases(cases, anchors)), [...anchors, ...versions(cases.slice(-3))]);
  }
  const shuffled = [releases[7], releases[0], releases[4], releases[5], releases[1], releases[6]];
  assert.deepEqual(versions(selectCoreCases(shuffled, anchors)), ["1.0.0", "0.3.2", "0.5.10", "0.4.2", "0.6.0"]);
  assert.deepEqual(versions(selectCoreCases(releases, anchors, 0)), anchors);
  assert.deepEqual(selectCoreCases(releases.slice(0, 2), anchors), releases.slice(0, 2));
  assert.deepEqual(versions(selectCoreCases(releases, ["1.0.0"], 2)), ["0.6.0", "1.0.0"]);
});

test("core rejects malformed or duplicate versions and missing anchors", () => {
  const release = { version: "0.5.7" };
  for (const version of ["0.5", "0.5.01", "0.5.-1", "0.5.8-rc", "v0.5.8", "0.5.9007199254740992", null]) {
    assert.throws(() => selectCoreCases([{ version }], []), /Invalid release version/);
  }
  assert.throws(() => selectCoreCases([release, { ...release }], []), /Duplicate release/);
  assert.throws(() => selectCoreCases([release], ["0.3.2"]), /Missing upgrade anchor/);
  assert.throws(() => selectCoreCases([release], ["0.5.7", "0.5.7"]), /Duplicate upgrade anchor/);
  for (const n of [-1, 1.5, NaN]) assert.throws(() => selectCoreCases([release], [], n), /recentCount/);
});

test("only an unset matrix defaults to core; invalid settings fail closed", () => {
  const resolve = value => resolveUpgradeMatrixMode({ IRIS_UPGRADE_MATRIX: value });
  assert.equal(resolve(undefined), "core");
  assert.equal(resolve("core"), "core");
  assert.equal(resolve("full"), "full");
  for (const value of ["", " ", "full ", "FULL", "all", "extended", "upgrade-only", null, false]) {
    assert.throws(() => resolve(value), /IRIS_UPGRADE_MATRIX/);
  }
  assert.equal(resolveUpgradeMatrixMode({ IRIS_UPGRADE_MATRIX_EXTRA: "full" }), "core");
  if (process.platform === "win32") {
    assert.equal(resolveUpgradeMatrixMode({ iris_upgrade_matrix: "full" }), "full");
    assert.throws(() => resolveUpgradeMatrixMode({ Iris_Upgrade_Matrix: "" }), /IRIS_UPGRADE_MATRIX/);
    assert.throws(() => resolveUpgradeMatrixMode({ IRIS_UPGRADE_MATRIX: "core", iris_upgrade_matrix: "full" }), /Duplicate/);
  }
});

test("independent release oracle covers exactly 27 manifest and 16 writer releases, 7 and 5 in core", () => {
  const patches = (minor, first, last) => Array.from({ length: last - first + 1 }, (_, i) => "0." + minor + "." + (first + i));
  const writers = ["0.3.2", ...patches(4, 2, 8), ...patches(5, 0, 7)];
  const installers = ["0.1.3", ...patches(2, 0, 5), ...patches(3, 0, 2), ...patches(4, 0, 8), ...patches(5, 0, 7)];
  const coreWriters = ["0.3.2", "0.4.2", "0.5.5", "0.5.6", "0.5.7"];
  const coreInstallers = ["0.1.3", "0.2.0", "0.3.2", "0.4.0", "0.5.5", "0.5.6", "0.5.7"];
  assert.deepEqual(versions(allUpgradeCases), writers);
  assert.deepEqual(versions(allDeploymentUpgradeCases), installers);
  assert.deepEqual(versions(selectCoreCases(allUpgradeCases, CORE_UPGRADE_ANCHORS)), coreWriters);
  assert.deepEqual(versions(selectCoreCases(allDeploymentUpgradeCases, CORE_DEPLOYMENT_ANCHORS)), coreInstallers);
  const full = resolveUpgradeMatrixMode() === "full";
  assert.deepEqual(versions(upgradeCases), full ? writers : coreWriters);
  assert.deepEqual(versions(deploymentUpgradeCases), full ? installers : coreInstallers);
  const revs = new Map(allDeploymentUpgradeCases.map(({ version, rev }) => [version, rev]));
  assert.equal(new Set(revs.values()).size, 27);
  assert.equal(revs.get("0.5.7"), "37c318d8cf1e268e096def65a8bd2085d43c2c67");
  for (const { version, rev, load } of allUpgradeCases) {
    assert.equal(rev, revs.get(version));
    assert.equal(typeof load, "function");
  }
});

test("batched files match git show byte for byte at the last shipped revision", t => {
  const dest = temp(t);
  const git = historicalGit();
  if (!hasHistoricalObject(git, release057Rev + ":package.json")) return t.skip("Local source export without history");
  const files = ["package.json", "src/diff.mjs", "assets/app.html"];
  extractHistoricalFiles(git, release057Rev, files, dest);
  for (const file of files) {
    const result = git(["show", release057Rev + ":" + file], { encoding: null });
    assert.ifError(result.error);
    assert.equal(result.status, 0, file);
    assert.deepEqual(fs.readFileSync(path.join(dest, file)), result.stdout, file);
  }
});

test("A → B → A loads three physical historical ESM graphs, including transitive imports", async t => {
  const graphs = [];
  for (const version of ["0.5.7", "0.5.6", "0.5.7"]) {
    const tmp = temp(t);
    const release = allUpgradeCases.find(item => item.version === version);
    const history = await release.load(t, tmp, path.join(tmp, "vault"));
    if (!history) return;
    const { source, old } = history;
    assert.equal(source, path.join(tmp, release.rev));
    const server = await import(pathToFileURL(path.join(source, "src/mcp-server.mjs")));
    const { IrisVault } = await import(pathToFileURL(path.join(source, "src/vault.mjs")));
    assert.equal(server.SERVER_INFO.version, version);
    assert.equal(fs.existsSync(path.join(source, "src/diff.mjs")), version === "0.5.7");
    graphs.push({ source, old, server, IrisVault });
  }
  for (const key of ["source", "old", "server", "IrisVault"]) {
    assert.equal(new Set(graphs.map(graph => graph[key])).size, 3, key);
  }
});

function runnerFixture(t) {
  // A miniature project exercises the real CLI without nesting the repo's entire suite.
  const dir = temp(t);
  const runner = path.join(dir, "scripts/run-tests.mjs");
  fs.mkdirSync(path.dirname(runner));
  fs.copyFileSync(new URL("../scripts/run-tests.mjs", import.meta.url), runner);
  const env = { ...process.env, agy_iris_unexpected: "inherited", Iris_Upgrade_Matrix: "invalid" };
  delete env.NODE_TEST_CONTEXT;
  return { dir, run: args => spawnSync(process.execPath, [runner, ...args], { env, encoding: "utf8", windowsHide: true }) };
}

test("runner rejects unknown, duplicate and conflicting flags with exit 1 and usage", t => {
  const { run } = runnerFixture(t);
  for (const args of [["--unknown"], ["--upgrade", "--all"], ["--upgrade", "--upgrade"], ["--all", "--all"]]) {
    const result = run(args);
    assert.ifError(result.error);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /Usage:.*--upgrade.*--all/);
  }
});

test("runner forces the matrix, strips inherited overrides and selects only the intended entrypoints", t => {
  const suite = ["one.test.mjs", "two.test.mjs"];
  const upgrade = ["deployment", "governance", "recovery", "rollback"].map(name => "upgrade/" + name + ".upgrade.mjs");
  const files = [...suite, ...upgrade, "helper.mjs", "upgrade/other.upgrade.mjs", "upgrade/nested.test.mjs"];
  for (const [args, expected, mode] of [[[], suite, "core"], [["--all"], suite, "full"], [["--upgrade"], upgrade, "full"]]) {
    const { dir, run } = runnerFixture(t);
    const tests = path.join(dir, "test");
    fs.mkdirSync(path.join(tests, "upgrade"), { recursive: true });
    for (const name of files) {
      fs.writeFileSync(path.join(tests, name), `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        const env = process.env;
        assert.deepEqual(Object.keys(env).filter(key => /^iris_upgrade_matrix$/i.test(key)), ["IRIS_UPGRADE_MATRIX"]);
        assert.equal(env.IRIS_UPGRADE_MATRIX, "${mode}");
        assert.equal(env.agy_iris_unexpected, undefined);
        fs.writeFileSync(new URL(import.meta.url + ".ran"), "", { flag: "wx" });
      `);
    }
    const result = run(args);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(files.filter(name => fs.existsSync(path.join(tests, name + ".ran"))), expected);
  }
});
