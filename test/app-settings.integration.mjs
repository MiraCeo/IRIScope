import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runNode } from "./run-node.mjs";
import { upload, change, connect, fixture } from "./fixtures/app-settings-fixtures.mjs";

test("a peer process can neither bypass active upload admission nor hide a round trip", async t => {
  const { a, b, opts, home, call, expect } = fixture(t);
  const child = async body => {
    const module = pathToFileURL(path.resolve("src/app-router.mjs")).href;
    const source = "import { executeAppTool } from " + JSON.stringify(module) +
      "; const call = (name,args) => executeAppTool('iris_app_' + name,args,{configOptions:" +
      JSON.stringify(opts) + "}).then(r=>r.structuredContent); " + body;
    const env = { ...process.env, HOME: home, USERPROFILE: home, ...opts.env, AGY_IRIS_VAULT: a };
    return JSON.parse(await runNode(home, ["--input-type=module", "-e", source], undefined, env));
  };
  const { data: session } = await child("console.log(JSON.stringify(await call('ingest_begin'," +
    JSON.stringify(upload) + ")));");
  await expect("settings", change(b), "VAULT_BUSY");
  assert.equal(fs.existsSync(b), false);
  await call("ingest_cancel", { uploadId: session.uploadId, vaultEpoch: 1 });
  const lock = path.join(a, ".uploads", ".upload.lock");
  fs.mkdirSync(lock);
  await expect("settings", change(b), "VAULT_BUSY");
  fs.rmdirSync(lock);
  const busy = path.join(opts.env.AGY_IRIS_CONFIG + ".lock");
  fs.mkdirSync(busy);
  await connect({ ...opts, lockTimeoutMs: 0 }).expect("ingest_begin", upload, "CONFIG_CONFLICT");
  fs.rmdirSync(busy);
  const result = await child("await call('settings'," + JSON.stringify(change(b)) +
    ");console.log(JSON.stringify(await call('settings'," + JSON.stringify(change(a, 2)) + ")));");
  assert.equal(result.data.vaultEpoch, 3);
  await expect("ingest_cancel", { uploadId: session.uploadId, vaultEpoch: 1 }, "VAULT_CHANGED");
  assert.equal((await call("open", {})).vaultEpoch, 3);
});
