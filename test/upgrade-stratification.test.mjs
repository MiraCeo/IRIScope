import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { extractHistoricalFiles, parseBatchBlobs, parseLsTreeZ } from "./fixtures/historical-deployment.mjs";
import { temp } from "./fixtures/upgrade-stratification.mjs";
import { allDeploymentUpgradeCases, allUpgradeCases, CORE_DEPLOYMENT_ANCHORS, CORE_UPGRADE_ANCHORS,
  deploymentUpgradeCases, historicalMatrix, release070Rev, release071Rev, release072Rev, resolveUpgradeMatrixMode,
  selectCoreCases, upgradeCases } from "./upgrade-vault.mjs";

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

test("independent release oracle covers exactly 38 manifest releases, 27 writers and all 121 axis/version pairs", () => {
  const patches = (minor, first, last) => Array.from({ length: last - first + 1 }, (_, i) => "0." + minor + "." + (first + i));
  const writers = ["0.3.2", ...patches(4, 2, 8), ...patches(5, 0, 9), ...patches(6, 0, 5), ...patches(7, 0, 2)];
  const installers = ["0.1.3", ...patches(2, 0, 5), ...patches(3, 0, 2), ...patches(4, 0, 8),
    ...patches(5, 0, 9), ...patches(6, 0, 5), ...patches(7, 0, 2)];
  const recent = ["0.7.0", "0.7.1", "0.7.2"];
  const coreWriters = ["0.3.2", "0.4.2", ...recent];
  const coreInstallers = ["0.1.3", "0.2.0", "0.3.2", "0.4.0", ...recent];
  assert.equal(installers.length, 38);
  assert.equal(writers.length, 27);
  const expected = [
    ...["0.1.2", ...installers].map(version => ["deployment", version]),
    ...["governance", "recovery", "rollback"].flatMap(axis => writers.map(version => [axis, version])),
    ["rollback", "0.1.2"],
  ];
  const actual = Object.entries(historicalMatrix).flatMap(([axis, cases]) =>
    cases.map(({ version }) => [axis, version]));
  assert.equal(actual.length, 121);
  assert.deepEqual(actual.sort(), expected.sort());
  assert.deepEqual(versions(allUpgradeCases), writers);
  assert.deepEqual(versions(allDeploymentUpgradeCases), installers);
  assert.deepEqual(versions(selectCoreCases(allUpgradeCases, CORE_UPGRADE_ANCHORS)), coreWriters);
  assert.deepEqual(versions(selectCoreCases(allDeploymentUpgradeCases, CORE_DEPLOYMENT_ANCHORS)), coreInstallers);
  const full = resolveUpgradeMatrixMode() === "full";
  assert.deepEqual(versions(upgradeCases), full ? writers : coreWriters);
  assert.deepEqual(versions(deploymentUpgradeCases), full ? installers : coreInstallers);
  const revs = new Map(allDeploymentUpgradeCases.map(({ version, rev }) => [version, rev]));
  assert.equal(new Set(revs.values()).size, 38);
  assert.equal(release072Rev, "11034c3d0b1ba403bfc90051386421265dbae0da");
  assert.equal(revs.get("0.7.2"), release072Rev);
  assert.equal(release071Rev, "b02e10861eb20327d4606c32268d0dbeb9309c58");
  assert.equal(revs.get("0.7.1"), release071Rev);
  assert.equal(release070Rev, "39fd90a00fad68729ffe3f9e68f3aecd5fae6cb2");
  assert.equal(revs.get("0.7.0"), release070Rev);
  assert.equal(revs.get("0.6.5"), "23541c47b1a032e6ca6717187daa913d31d2d321");
  assert.equal(revs.get("0.6.4"), "a3a1a8f31a2b3c93ff7a1e510a9ba97b3ec67f71");
  assert.equal(revs.get("0.6.3"), "048cc1332b389937c069b14e5900996d25ad5e09");
  assert.equal(revs.get("0.6.2"), "d8cc3cfb61b3bf1d62e65bd399f6f51eb76b635f");
  assert.equal(revs.get("0.6.1"), "ecc32333e677a1d2ca123c1647f6406838b01c89");
  assert.equal(revs.get("0.6.0"), "3f6aa606d5df695603525064e21d1728396c65bf");
  assert.equal(revs.get("0.5.9"), "29b53d04d8a31f6dd74d81ac894d285c268eee89");
  assert.equal(revs.get("0.5.8"), "78c44c5ae8590d06b50ac8c592e5e3a1d56c2aba");
  assert.equal(revs.get("0.5.7"), "37c318d8cf1e268e096def65a8bd2085d43c2c67");
  for (const { version, rev, load } of allUpgradeCases) {
    assert.equal(rev, revs.get(version));
    assert.equal(typeof load, "function");
  }
});

test("only the four upgrade entrypoints register historical cases", () => {
  const dir = new URL("./", import.meta.url);
  const axes = ["deployment", "governance", "recovery", "rollback"];
  const entries = fs.readdirSync(new URL("upgrade/", dir)).filter(name => name.endsWith(".upgrade.mjs"));
  assert.deepEqual(entries.sort(), axes.map(axis => axis + ".upgrade.mjs"));
  for (const axis of axes) {
    const source = fs.readFileSync(new URL("upgrade/" + axis + ".upgrade.mjs", dir), "utf8");
    assert.deepEqual(source.match(/historicalMatrix\.\w+/g), ["historicalMatrix." + axis]);
  }
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || !/\.(?:test|integration)\.mjs$/.test(file.name)) continue;
    const source = fs.readFileSync(new URL(file.name, dir), "utf8");
    assert.doesNotMatch(source, /\bof\s+(?:deploymentUpgradeCases|upgradeCases)\b/, file.name);
    assert.doesNotMatch(source, /(?:from\s*|import\s*\(?\s*)["'][^"']+\.upgrade\.mjs["']/, file.name);
    if (file.name === "upgrade-stratification.test.mjs") continue; // selector assertions above
    assert.doesNotMatch(source, /\b(?:deploymentUpgradeCases|upgradeCases|historicalMatrix|assertLegacy012\w+|assertManifestUpgrade|upgradeVault|interruptedUpgrade|rollbackUpgrade)\b/, file.name);
    assert.doesNotMatch(source, /\bof\s+all(?:Deployment)?UpgradeCases\b/, file.name);
  }
});
