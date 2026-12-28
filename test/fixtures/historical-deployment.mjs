// Materialize historical runtime files byte-for-byte without a checkout,
// npm install, network or any access to a real deployment directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const appRuntime = ["assets/app.html", "src/app-router.mjs", "src/app-upload.mjs", "src/app-images.mjs",
  "src/image-worker.mjs", "src/operation-log.mjs"];
export const catalogRuntime = [...appRuntime, "src/index-query.mjs", "src/consumption.mjs", "src/app-catalog.mjs"];
export const release032Rev = "d63c6031f39d6b87b614599de4ac459bc8e41ec3";
export const release032Files = [...catalogRuntime, "src/config.mjs", "src/prewarm.mjs"];

// Only a local source export may skip a release or use the schema-v1 fallback.
export function hasHistoricalObject(git, object) {
  const probe = git(["cat-file", "-e", object], "ignore");
  if (probe.status === 0) return true;
  if (process.env.CI !== undefined || fs.existsSync(path.join(root, ".git")) ||
      git(["rev-parse", "--git-dir"], "ignore").status === 0) {
    throw new Error(`Required historical Git object unavailable: ${object}. Check Git and fetch full history (fetch-depth: 0).`,
      { cause: probe.error });
  }
  return false;
}

export function historicalGit() {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
  return (args, options) => spawnSync("git", args, {
    cwd: root, windowsHide: true, timeout: 30_000, env, ...(typeof options === "string" ? { stdio: options } : options),
  });
}

function readGit(git, args, input) {
  const result = git(args, {
    encoding: null, shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], input,
  });
  assert.ifError(result.error);
  assert.ok(result.signal == null, `git ${args[0]} terminated by ${result.signal}`);
  assert.equal(result.status, 0, `git ${args[0]} exited with status ${result.status}`);
  assert.ok(Buffer.isBuffer(result.stdout), `git ${args[0]} did not return a Buffer`);
  return result.stdout;
}

export function parseLsTreeZ(stdout) {
  assert.ok(Buffer.isBuffer(stdout), "Invalid ls-tree output");
  const entries = new Map();
  for (let offset = 0; offset < stdout.length;) {
    const end = stdout.indexOf(0, offset);
    const tab = stdout.indexOf(0x09, offset);
    assert.ok(tab > offset && tab + 1 < end, "Invalid ls-tree record");
    const header = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})$/.exec(stdout.toString("utf8", offset, tab));
    assert.ok(header, "Invalid ls-tree header");
    const [, mode, type, oid] = header;
    const rel = stdout.toString("utf8", tab + 1, end);
    assert.ok(!entries.has(rel), `Invalid ls-tree duplicate: ${rel}`);
    entries.set(rel, { mode, type, oid });
    offset = end + 1;
  }
  return entries;
}

export function parseBatchBlobs(stdout, expectedOids) {
  assert.ok(Buffer.isBuffer(stdout), "Invalid cat-file output");
  let offset = 0;
  const blobs = expectedOids.map(expectedOid => {
    const end = stdout.indexOf(0x0a, offset);
    assert.ok(end !== -1, "Invalid cat-file header: missing LF");
    const header = /^([0-9a-f]{40,64}) blob (0|[1-9]\d*)$/.exec(stdout.toString("utf8", offset, end));
    assert.ok(header, `Invalid cat-file header for ${expectedOid}`);
    assert.equal(header[1], expectedOid, "Unexpected blob oid");
    const size = Number(header[2]);
    assert.ok(Number.isSafeInteger(size) && size >= 0, "Invalid blob size");
    // Only the header is text. The payload may contain any bytes, including LF.
    const start = end + 1;
    const stop = start + size;
    assert.ok(stop < stdout.length && stdout[stop] === 0x0a, "Invalid blob payload or terminator");
    offset = stop + 1;
    return stdout.subarray(start, stop);
  });
  assert.equal(offset, stdout.length, "Unexpected trailing bytes in cat-file output");
  return blobs;
}

export function extractHistoricalFiles(git, rev, files, destDir, { flag = "wx" } = {}) {
  const paths = new Set();
  for (const rel of files) {
    assert.ok(typeof rel === "string" && !/[\0\r\n\\:]/.test(rel) &&
      rel.split("/").every(part => part && part !== "." && part !== ".."), `Invalid historical path: ${rel}`);
    const key = rel.toLowerCase();
    assert.ok(!paths.has(key), `Duplicate historical path: ${rel}`);
    paths.add(key);
  }
  if (!files.length) return;
  const entries = parseLsTreeZ(readGit(git, ["ls-tree", "-r", "-z", rev]));
  const oids = files.map(rel => {
    const entry = entries.get(rel);
    assert.ok(entry, `Missing historical file: ${rev}:${rel}`);
    assert.ok(entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"),
      `Unsupported historical entry: ${entry.mode} ${entry.type} ${rel}`);
    return entry.oid;
  });
  const input = Buffer.from(oids.join("\n") + "\n");
  const blobs = parseBatchBlobs(readGit(git, ["cat-file", "--batch"], input), oids);
  for (const [i, rel] of files.entries()) {
    const dest = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, blobs[i], { flag });
  }
}

export async function historicalInstaller(t, tmp, vault, rev, extraFiles = [], { skipMissing = true } = {}) {
  const git = historicalGit();
  const object = rev + ":scripts/deployment.mjs";
  if (!hasHistoricalObject(git, object)) {
    if (skipMissing) t.skip("Local source export without historical Git object: " + object);
    return;
  }
  const source = path.join(tmp, rev);
  extractHistoricalFiles(git, rev, [
    "scripts/deployment.mjs", "package.json", "package-lock.json", "plugin.json", "mcp_config.json", "assets/logo.svg",
    "rules/AGENTS.md", "src/cli.mjs", "src/headers.mjs", "src/imaging.mjs", "src/mcp-entry.mjs",
    "src/mcp-server.mjs", "src/shared.mjs", "src/vault.mjs", ...extraFiles,
  ], source, { flag: "wx" });
  for (const dep of ["jpeg-js", "pngjs"]) {
    fs.cpSync(path.join(root, "node_modules", dep), path.join(source, "node_modules", dep), { recursive: true });
  }
  // npm's installed-tree lock was included by the old recursive copier.
  const hiddenLock = "node_modules/.package-lock.json";
  if (rev.startsWith("7e41dea")) {
    fs.copyFileSync(new URL("./npm-0.1.2-installed.json", import.meta.url), path.join(source, hiddenLock));
  } else {
    const installed = JSON.parse(fs.readFileSync(path.join(source, "package-lock.json"), "utf8"));
    delete installed.packages[""];
    fs.writeFileSync(path.join(source, hiddenLock), JSON.stringify(installed, null, 2) + "\n");
  }
  const old = await import(pathToFileURL(path.join(source, "scripts", "deployment.mjs")));
  // The prefix changed in 0.7.0. Bind both generations to the same fixture,
  // even on direct runs outside scripts/run-tests.mjs.
  const config = path.join(tmp, "old-prefs", "config.json");
  const install = (target, archive = vault) => old.deployRuntime(source, target, archive, {
    AGY_IRIS_VAULT: archive, AGY_IRIS_CONFIG: config, IRIS_VAULT: archive, IRIS_CONFIG: config,
  });
  return { source, hiddenLock, old, install };
}
