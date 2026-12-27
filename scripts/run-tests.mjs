// Node 20 on Windows does not expand globs passed by npm's command shell.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !["--upgrade", "--all"].includes(args[0]))) {
  console.error("Usage: node scripts/run-tests.mjs [--upgrade | --all]");
  process.exit(1);
}
const upgradeOnly = args[0] === "--upgrade";
const files = upgradeOnly ? [
  "test/upgrade/deployment.upgrade.mjs",
  "test/upgrade/governance.upgrade.mjs",
  "test/upgrade/recovery.upgrade.mjs",
  "test/upgrade/rollback.upgrade.mjs",
] : readdirSync(new URL("../test/", import.meta.url), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map(entry => "test/" + entry.name).sort();
if (!files.length) throw new Error("No test files found");
// Even an unconfigured CLI/stdio subprocess must never discover a real
// legacy archive or a developer's preferences. Adoption tests inject probes.
const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "iris-suite-")));
try {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^AGY_IRIS_/i.test(key) || key.toUpperCase() === "IRIS_UPGRADE_MATRIX") delete env[key];
  }
  Object.assign(env, { HOME: sandbox, USERPROFILE: sandbox,
    IRIS_UPGRADE_MATRIX: args.length ? "full" : "core",
    AGY_IRIS_CONFIG: join(sandbox, "settings", "config.json"),
    AGY_IRIS_VAULT: join(sandbox, "vault") });
  const flags = upgradeOnly ? ["--test", "--test-concurrency=4"] : ["--test"];
  const result = spawnSync(process.execPath, [...flags, ...files], { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
}
