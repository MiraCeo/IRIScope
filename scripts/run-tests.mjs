// Node 20 on Windows does not expand globs passed by npm's command shell.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const plans = new Map([
  ["", ["fast"]],
  ["--integration", ["integration"]],
  ["--upgrade", ["upgrade"]],
  ["--all", ["fast", "integration", "upgrade"]],
]);
const plan = plans.get(args[0] ?? "");
if (!plan || args.length > 1 || args[0] === "") {
  console.error("Usage: node scripts/run-tests.mjs [--integration | --upgrade | --all]");
  process.exit(1);
}

function filesFor(tier) {
  if (tier === "upgrade") {
    const files = ["deployment", "governance", "recovery", "rollback"]
      .map(axis => `test/upgrade/${axis}.upgrade.mjs`);
    for (const file of files) {
      if (!statSync(join(cwd, file)).isFile()) throw new Error("Not a test file: " + file);
    }
    return files;
  }
  const suffix = tier === "fast" ? ".test.mjs" : ".integration.mjs";
  const files = readdirSync(join(cwd, "test"), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
    .map(entry => "test/" + entry.name).sort();
  if (!files.length) throw new Error("No test files found for " + tier);
  return files;
}

// Isolate CLI/stdio subprocesses, including historical releases. Keep browser tool paths.
function environment(tier, sandbox) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:AGY_IRIS_|IRIS_(?:VAULT|CONFIG|MAX_CROPS|MAX_CROP_BYTES|MAX_THUMBS|MAX_THUMB_BYTES|OVERVIEW_MAX_SIDE|PREWARM|UPGRADE_MATRIX|APP_HTML)$|HOME$|USERPROFILE$)/i.test(key)) delete env[key];
  }
  return Object.assign(env, { HOME: sandbox, USERPROFILE: sandbox,
    IRIS_UPGRADE_MATRIX: tier === "upgrade" ? "full" : "core",
    IRIS_CONFIG: join(sandbox, "settings", "config.json"),
    IRIS_VAULT: join(sandbox, "vault") });
}

for (const tier of plan) {
  const fail = reason => {
    console.error(`[${tier}]`, reason);
    process.exitCode = 1;
  };
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "iris-suite-"));
    const env = environment(tier, realpathSync.native(root));
    const flags = tier === "upgrade" ? ["--test", "--test-concurrency=4"] : ["--test"];
    const result = spawnSync(process.execPath, [...flags, ...filesFor(tier)], {
      cwd, env, stdio: "inherit", windowsHide: true,
    });
    if (result.error) fail(result.error);
    if (result.signal) fail("terminated by " + result.signal);
    if (result.status !== 0 && !result.signal && !result.error) fail("exit status " + result.status);
  } catch (error) {
    fail(error);
  } finally {
    if (root) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      } catch (error) {
        fail("sandbox cleanup failed: " + error.message);
      }
    }
  }
}
