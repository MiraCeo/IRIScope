import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { extractHistoricalFiles, hasHistoricalObject, historicalGit } from "./fixtures/historical-deployment.mjs";
import { temp } from "./fixtures/upgrade-stratification.mjs";
import { allUpgradeCases, release070Rev } from "./upgrade-vault.mjs";

test("batched files match git show byte for byte at the last shipped revision", t => {
  const dest = temp(t);
  const git = historicalGit();
  if (!hasHistoricalObject(git, release070Rev + ":package.json")) return t.skip("Local source export without history");
  const files = ["package.json", "src/diff.mjs", "src/clipboard.mjs", "src/host-adapter.mjs",
    "src/model-profiles.mjs", "assets/app.html"];
  extractHistoricalFiles(git, release070Rev, files, dest);
  for (const file of files) {
    const result = git(["show", release070Rev + ":" + file], { encoding: null });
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

const fast = ["a.test.mjs", "z.test.mjs"];
const integration = ["b.integration.mjs", "y.integration.mjs"];
const upgrade = ["deployment", "governance", "recovery", "rollback"].map(axis => "upgrade/" + axis + ".upgrade.mjs");
const ignored = ["helper.mjs", "upgrade/other.upgrade.mjs", "upgrade/nested.test.mjs", "upgrade/nested.integration.mjs"];

function runnerFixture(t) {
  // Run the real CLI in a miniature project, not recursively on this suite.
  const dir = temp(t);
  const runner = path.join(dir, "scripts/run-tests.mjs");
  fs.mkdirSync(path.dirname(runner));
  fs.copyFileSync(new URL("../scripts/run-tests.mjs", import.meta.url), runner);
  const tests = path.join(dir, "test");
  fs.mkdirSync(path.join(tests, "upgrade"), { recursive: true });
  for (const name of ["dir.test.mjs", "dir.integration.mjs"]) fs.mkdirSync(path.join(tests, name));
  const files = [...fast, ...integration, ...upgrade, ...ignored];
  for (const name of [...files].reverse()) {
    fs.writeFileSync(path.join(tests, name), `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      const env = process.env;
      assert.deepEqual(Object.keys(env).filter(key => /^iris_upgrade_matrix$/i.test(key)), ["IRIS_UPGRADE_MATRIX"]);
      assert.equal(env.IRIS_UPGRADE_MATRIX, "${upgrade.includes(name) ? "full" : "core"}");
      assert.ok(!Object.keys(env).some(key => /^agy_iris_/i.test(key)));
      assert.ok(!Object.keys(env).some(key => /^iris_(?:app_html|max_crops|max_crop_bytes|max_thumbs|max_thumb_bytes|overview_max_side|prewarm)$/i.test(key)));
      assert.equal(env.IRIS_PLAYWRIGHT, "fixture-playwright");
      assert.equal(env.IRIS_CHROMIUM, "fixture-edge");
      assert.equal(env.HOME, env.USERPROFILE);
      assert.equal(env.IRIS_CONFIG, path.join(env.HOME, "settings", "config.json"));
      assert.equal(env.IRIS_VAULT, path.join(env.HOME, "vault"));
      assert.ok(fs.statSync(env.HOME).isDirectory());
      fs.writeFileSync(new URL(import.meta.url + ".ran"), env.HOME, { flag: "wx" });
    `);
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:NODE_TEST_CONTEXT$|IRIS_|AGY_IRIS_)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    agy_iris_unexpected: "inherited", Iris_Upgrade_Matrix: "invalid", Iris_App_Html: "external",
    IRIS_CONFIG: "external", IRIS_VAULT: "external", Iris_Max_Crops: "1", IRIS_MAX_CROP_BYTES: "2",
    IRIS_MAX_THUMBS: "3", IRIS_MAX_THUMB_BYTES: "4", IRIS_OVERVIEW_MAX_SIDE: "5", IRIS_PREWARM: "0",
    IRIS_PLAYWRIGHT: "fixture-playwright", IRIS_CHROMIUM: "fixture-edge",
  });
  function run(args, preload = "") {
    const flags = [];
    if (preload) {
      const file = path.join(dir, "preload.mjs");
      fs.writeFileSync(file, preload);
      flags.push("--import", pathToFileURL(file).href);
    }
    const result = spawnSync(process.execPath, [...flags, runner, ...args], {
      env, cwd: dir, encoding: "utf8", windowsHide: true, timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  return { dir, tests, files, run };
}

test("runner rejects unknown, duplicate and conflicting flags with exit 1 and usage", t => {
  const { run } = runnerFixture(t);
  const flags = ["--integration", "--upgrade", "--all"];
  for (const args of [["--unknown"], [""], ...flags.flatMap(a => flags.map(b => [a, b]))]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stderr.trim(), "Usage: node scripts/run-tests.mjs [--integration | --upgrade | --all]");
  }
});

for (const [args, groups] of [
  [[], [fast]], [["--integration"], [integration]], [["--upgrade"], [upgrade]], [["--all"], [fast, integration, upgrade]],
]) {
  test(`runner ${args[0] ?? "default"} selects only its entrypoints and isolates each tier`, t => {
    const { tests, files, run } = runnerFixture(t);
    const result = run(args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const marker = name => path.join(tests, name + ".ran");
    assert.deepEqual(files.filter(name => fs.existsSync(marker(name))), groups.flat());
    const roots = groups.map(group => {
      const homes = new Set(group.map(name => fs.readFileSync(marker(name), "utf8")));
      assert.equal(homes.size, 1);
      const [home] = homes;
      assert.equal(fs.existsSync(home), false);
      return home;
    });
    assert.equal(new Set(roots).size, groups.length);
  });
}

test("upgrade rejects a missing or non-file entrypoint before starting any tests", t => {
  const { tests, run } = runnerFixture(t);
  const missing = path.join(tests, upgrade.at(-1));
  fs.unlinkSync(missing);
  for (const invalid of ["missing", "directory"]) {
    if (invalid === "directory") fs.mkdirSync(missing);
    const result = run(["--upgrade"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rollback\.upgrade\.mjs/);
    assert.equal(fs.existsSync(path.join(tests, upgrade[0] + ".ran")), false);
  }
});

test("--all reports earlier failures even when the final tier passes", t => {
  const { tests, run } = runnerFixture(t);
  for (const name of [fast[0], integration[0]]) fs.appendFileSync(path.join(tests, name), 'throw new Error("failed tier");');
  const result = run(["--all"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[fast\] exit status 1/);
  assert.match(result.stderr, /\[integration\] exit status 1/);
  for (const name of [...fast, ...integration, ...upgrade]) {
    const home = fs.readFileSync(path.join(tests, name + ".ran"), "utf8");
    assert.equal(fs.existsSync(home), false);
  }
});

test("cleanup failure alone fails an otherwise successful tier", t => {
  const { run } = runnerFixture(t);
  const result = run([], `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const remove = fs.rmSync;
    fs.rmSync = (...args) => {
      remove(...args);
      throw new Error("injected cleanup error");
    };
    syncBuiltinESMExports();
  `);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[fast\] sandbox cleanup failed: injected cleanup error/);
  assert.doesNotMatch(result.stderr, /exit status/);
});

test("--all accumulates spawn, signal and cleanup errors, without reusing a tier environment", t => {
  const { dir, run } = runnerFixture(t);
  const result = run(["--all"], `
    import cp from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const remove = fs.rmSync;
    let calls = 0;
    cp.spawnSync = (_, args, { env }) => {
      fs.appendFileSync("calls", JSON.stringify({ args, root: env.HOME, reused: env.IRIS_RUNNER_FIXTURE_SENTINEL }) + "\\n");
      env.IRIS_RUNNER_FIXTURE_SENTINEL = "yes";
      if (++calls === 1) return { error: new Error("spawn unavailable"), status: null };
      if (calls === 2) return { signal: "SIGTERM", status: null };
      return { status: 0 };
    };
    fs.rmSync = (...args) => {
      remove(...args);
      if (calls === 1) throw new Error("injected cleanup error");
    };
    syncBuiltinESMExports();
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[fast\].*spawn unavailable/);
  assert.match(result.stderr, /\[fast\].*injected cleanup error/);
  assert.match(result.stderr, /\[integration\].*SIGTERM/);
  const calls = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const names = files => files.map(name => "test/" + name);
  assert.deepEqual(calls.map(call => call.args), [
    ["--test", ...names(fast)], ["--test", ...names(integration)], ["--test", "--test-concurrency=4", ...names(upgrade)],
  ]);
  for (const { root, reused } of calls) {
    assert.equal(reused, undefined);
    assert.equal(fs.existsSync(root), false);
  }
});
