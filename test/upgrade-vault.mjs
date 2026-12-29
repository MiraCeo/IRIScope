import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import { APP_TOOLS } from "../src/app-router.mjs";
import { conversationField } from "../src/consumption.mjs";
import { readGenerations } from "../src/governance.mjs";
import { createMcpHandler, MODEL_TOOLS } from "../src/mcp-server.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { RELEASE_VERSION } from "./fixtures/app-protocol-fixtures.mjs";
import { appRuntime, catalogRuntime, historicalInstaller, release032Files, release032Rev } from "./fixtures/historical-deployment.mjs";

export const release012Rev = "7e41dea2018bda4e0ccb672fdbe76ac23f1ec9a7";
export const release040Files = [...release032Files, "src/governance.mjs", "src/conversation-aliases.mjs",
  "src/crop-evidence.mjs", "src/cache-maintenance.mjs"];
// 0.4.2 through 0.4.8 changed the shipped bytes, not the 0.4.1 runtime file set.
export const release041Files = [...release040Files, "src/pill-source.mjs", "src/timestamp.mjs"];
export const release042Rev = "00f6112a0e74d0b0b38fd175ec5968948c8f0a16";
export const release043Rev = "31f0475f24927c71ad24915f139a7ddde5295bd5";
export const release044Rev = "af70dbd4d8e22a859ce0b5402b71d03115e4cbf8";
export const release045Rev = "7b45d5e47695625b677560a274df9cec75f3d10c";
export const release046Rev = "bcd4a721cbabd19104ed26c86ed2b045ab794aa6";
export const release047Rev = "a50d89c65db46259b6a7ae2a560775a0fb23740d";
export const release048Rev = "f1d1c8a846368be21e9f29c460d9fefedb12c943";
export const release050Rev = "388657c42ece691e9e8d5adae604ac2472d5d7df";
export const release051Rev = "6a71f77ba35d5f6823c2eeb464f8367bcf8caa80";
export const release052Rev = "c702ec2055ee4d291ac17a949d21ec46a6e4d8a1";
export const release053Rev = "1dcc75d503daf81305d1f30d54f09a25a3526502";
export const release054Rev = "043594bc49ce7f9a6703597a74d89abfa52fb968";
export const release055Rev = "5815971013f460a801cdc6006e8126f3f2a2dbc9";
export const release056Rev = "ee336bdff25c26f5d19c4eb54681683a0cccbea9";
export const release057Rev = "37c318d8cf1e268e096def65a8bd2085d43c2c67";
export const release058Rev = "78c44c5ae8590d06b50ac8c592e5e3a1d56c2aba";
export const release059Rev = "29b53d04d8a31f6dd74d81ac894d285c268eee89";
export const release060Rev = "3f6aa606d5df695603525064e21d1728396c65bf";
export const release061Rev = "ecc32333e677a1d2ca123c1647f6406838b01c89";
export const release062Rev = "d8cc3cfb61b3bf1d62e65bd399f6f51eb76b635f";
export const release063Rev = "048cc1332b389937c069b14e5900996d25ad5e09";
export const release064Rev = "a3a1a8f31a2b3c93ff7a1e510a9ba97b3ec67f71";
export const release065Rev = "23541c47b1a032e6ca6717187daa913d31d2d321";
export const release070Rev = "39fd90a00fad68729ffe3f9e68f3aecd5fae6cb2";
export const release071Rev = "b02e10861eb20327d4606c32268d0dbeb9309c58";
export const release072Rev = "11034c3d0b1ba403bfc90051386421265dbae0da";
export const release050Files = [...release041Files, "src/canvas-pack.mjs"];
export const release052Files = [...release050Files, "src/conversation-history.mjs"];
export const release053Files = [...release052Files, "src/verified-scope.mjs"];
export const release054Files = [...release053Files, "src/sheet.mjs"];
export const release055Files = [...release054Files, "src/pack-grouping.mjs"]; // Also shipped in 0.5.6.
export const release057Modules = ["diff", "mcp-serializers", "vault-schema"];
export const release057Files = [...release055Files, ...release057Modules.map(mod => "src/" + mod + ".mjs")];
export const release063Modules = ["clipboard"];
export const release063Files = [...release057Files, ...release063Modules.map(mod => "src/" + mod + ".mjs")];
export const release070Modules = ["host-adapter", "model-profiles"];
export const release070Files = [...release063Files, ...release070Modules.map(mod => "src/" + mod + ".mjs")];
export const release071Modules = ["conversation-folders"];
export const release071Files = [...release070Files, "src/conversation-folders.mjs"];
export const release073Modules = ["vendor-codecs"];
export const release073Files = [...release071Files, "src/vendor-codecs.mjs"];
export const upgradeModules = ["canvas-pack", "conversation-history", "verified-scope", "sheet", "pack-grouping",
  ...release057Modules, ...release063Modules, ...release070Modules, ...release071Modules, ...release073Modules];
export const releaseAtLeast = (version, minimum) => version.localeCompare(minimum, "en", { numeric: true }) >= 0;

// Register each installer once. The other three axes share the last pre-governance
// writer and every release from the first eligible post-split writer onward.
export const allDeploymentUpgradeCases = [
  ["0.1.3", "1a9d9dc70cf0ddc34628ba05502309028675a194", []],
  ["0.2.0", "ef8de66c1bb7fad31113d5ee9d5bdd5737c5f055", appRuntime],
  ["0.2.1", "a56de7480619cef54b9825b328a4420d961c3b83", [...appRuntime, "src/index-query.mjs"]],
  ["0.2.2", "c97ec44fa9b372cc85d5148f743d988a2ca5809e", [...appRuntime, "src/index-query.mjs", "src/consumption.mjs"]],
  ["0.2.3", "f35172d423127afefb18ffbbd23ae667d5468784", catalogRuntime],
  ["0.2.4", "cc846f338289a2ba421356c4ee764408da9b6831", catalogRuntime],
  ["0.2.5", "25c1c50988de15d5cd5aaa64a4487d2481bd4636", catalogRuntime],
  ["0.3.0", "1fd3685ddcbd1cadc67a0f1432637c09d5fb7f8b", [...catalogRuntime, "src/config.mjs"]],
  ["0.3.1", "3fab1da65a3d3910eb7c1fe81d71865dd362f7e9", release032Files],
  ["0.3.2", release032Rev, release032Files],
  ["0.4.0", "4239c633b441a7e216a71cedd7b5a97d4d0761e4", release040Files],
  ["0.4.1", "fb0b77c5164908e45752a4776dcab69f21283ea1", release041Files],
  ["0.4.2", release042Rev, release041Files],
  ["0.4.3", release043Rev, release041Files],
  ["0.4.4", release044Rev, release041Files],
  ["0.4.5", release045Rev, release041Files],
  ["0.4.6", release046Rev, release041Files],
  ["0.4.7", release047Rev, release041Files],
  ["0.4.8", release048Rev, release041Files],
  ["0.5.0", release050Rev, release050Files],
  ["0.5.1", release051Rev, release050Files],
  ["0.5.2", release052Rev, release052Files],
  ["0.5.3", release053Rev, release053Files],
  ["0.5.4", release054Rev, release054Files],
  ["0.5.5", release055Rev, release055Files],
  ["0.5.6", release056Rev, release055Files],
  ["0.5.7", release057Rev, release057Files],
  ["0.5.8", release058Rev, release057Files],
  ["0.5.9", release059Rev, release057Files],
  ["0.6.0", release060Rev, release057Files],
  ["0.6.1", release061Rev, release057Files],
  ["0.6.2", release062Rev, release057Files],
  ["0.6.3", release063Rev, release063Files],
  ["0.6.4", release064Rev, release063Files],
  ["0.6.5", release065Rev, release063Files],
  ["0.7.0", release070Rev, release070Files],
  ["0.7.1", release071Rev, release071Files],
  ["0.7.2", release072Rev, release071Files],
].map(([version, rev, extras]) => ({ version, rev, extras }));

export const allUpgradeCases = allDeploymentUpgradeCases
  .filter(({ version }) => version === "0.3.2" || releaseAtLeast(version, "0.4.2"))
  .map(({ version, rev, extras }) => ({
    version, rev, load: (t, tmp, vault, options) => historicalInstaller(t, tmp, vault, rev, extras, options),
  }));

// The pre-manifest copier participates only in migration and rollback.
const copier = { version: "0.1.2", rev: release012Rev };
export const historicalMatrix = {
  deployment: [copier, ...allDeploymentUpgradeCases],
  governance: allUpgradeCases,
  recovery: allUpgradeCases,
  rollback: [copier, ...allUpgradeCases],
};

export const CORE_UPGRADE_ANCHORS = ["0.3.2", "0.4.2"];
export const CORE_DEPLOYMENT_ANCHORS = ["0.1.3", "0.2.0", "0.3.2", "0.4.0"];

export function selectCoreCases(allCases, permanentAnchors, recentCount = 3) {
  if (!Number.isSafeInteger(recentCount) || recentCount < 0) throw new Error("Invalid recentCount");
  const versions = new Map();
  for (const { version } of allCases) {
    const parts = typeof version === "string" ? version.split(".") : [];
    if (parts.length !== 3 || !parts.every(n => /^(0|[1-9]\d*)$/.test(n) && Number.isSafeInteger(Number(n)))) {
      throw new Error("Invalid release version: " + version);
    }
    if (versions.has(version)) throw new Error("Duplicate release version: " + version);
    versions.set(version, parts.map(Number));
  }
  const selected = new Set();
  for (const version of permanentAnchors) {
    if (!versions.has(version)) throw new Error("Missing upgrade anchor: " + version);
    if (selected.has(version)) throw new Error("Duplicate upgrade anchor: " + version);
    selected.add(version);
  }
  const newest = [...versions].sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  for (const [version] of newest.slice(0, recentCount)) selected.add(version);
  return allCases.filter(({ version }) => selected.has(version));
}

export function resolveUpgradeMatrixMode(env = process.env) {
  const name = "IRIS_UPGRADE_MATRIX";
  const keys = process.platform === "win32" ? Object.keys(env).filter(k => k.toUpperCase() === name) : [name];
  if (keys.length > 1) throw new Error("Duplicate IRIS_UPGRADE_MATRIX keys");
  const mode = env[keys[0] ?? name];
  if (mode === undefined) return "core";
  if (mode === "core" || mode === "full") return mode;
  throw new Error(`Invalid IRIS_UPGRADE_MATRIX: ${JSON.stringify(mode)} (expected core or full)`);
}

const full = resolveUpgradeMatrixMode() === "full";
export const upgradeCases = full ? allUpgradeCases : selectCoreCases(allUpgradeCases, CORE_UPGRADE_ANCHORS);
export const deploymentUpgradeCases = full ? allDeploymentUpgradeCases
  : selectCoreCases(allDeploymentUpgradeCases, CORE_DEPLOYMENT_ANCHORS);

const read = file => fs.readFileSync(file);
const snapshot = dir => fs.readdirSync(dir, { recursive: true }).sort().map(name => {
  const file = path.join(dir, name), stat = fs.lstatSync(file, { bigint: true });
  return [name, stat.ino, stat.mtimeNs, stat.isFile() && sha256Buffer(read(file))];
});

// Reverse only known additions and explicitly checked wording changes.
// All other schema bytes, including required arrays and property order, must match.
function assertAdditiveInputs(current, historical, previous) {
  const inputs = tools => tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
  const compatible = structuredClone(inputs(current));
  for (const { name, inputSchema } of compatible) {
    const { properties, required = [] } = inputSchema;
    if (name === "iris_note" && !releaseAtLeast(previous, "0.7.2")) {
      // v0.7.2 changed guidance, not validation. Pin both sides of the change.
      assert.equal(properties.aiTitle.description, "Short, searchable title in the requested or conversation language.");
      assert.equal(properties.summary.description, "Concise summary in the requested or conversation language; key identifiers first.");
      properties.aiTitle.description = "8–16 Chinese characters.";
      properties.summary.description = "32–48 Chinese characters; identifiers first.";
    }
    if ((name === "iris_overview" || name === "iris_app_image") && !releaseAtLeast(previous, "0.5.6")) {
      assert.equal(properties.focusBoxes.type, "array");
      assert.equal(properties.focusBoxes.minItems, 1);
      assert.equal(properties.focusBoxes.maxItems, 8);
      assert.ok(!required.includes("focusBoxes"));
      delete properties.focusBoxes;
    }
    // Only tools shared with the historical release are in compatible.
    if (name === "iris_sheet" && !releaseAtLeast(previous, "0.5.7")) {
      const { threshold, grid } = properties;
      assert.equal(threshold.type, "integer");
      assert.equal(threshold.minimum, 0);
      assert.equal(threshold.maximum, 255);
      assert.ok(!required.includes("threshold"));
      delete properties.threshold;
      assert.equal(grid.enum.at(-1), "diff");
      grid.enum.pop();
    }
    if (name === "iris_app_settings" && !releaseAtLeast(previous, "0.6.2")) {
      const sizes = properties.gridSizeAux.enum;
      assert.equal(sizes[2], "auto-4l");
      sizes.splice(2, 1);
    }
    if (name === "iris_app_manage" && !releaseAtLeast(previous, "0.7.1")) {
      const { nodeId, vaultEpoch, expectedAliasRevision: expectedFolderRevision, label } = properties;
      const parentNodeId = { type: "string", pattern: "^(?:root|[A-Za-z0-9_-]{24})$" };
      const targetNodeId = { type: "string", pattern: "^(?:inbox|[A-Za-z0-9_-]{24})$" };
      const nodeIds = { type: "array", minItems: 1, maxItems: 64, items: nodeId };
      const added = { parentNodeId, expectedFolderRevision, name: label, nodeIds, targetNodeId };
      const fields = {
        listFolders: {},
        createFolder: { parentNodeId, expectedFolderRevision, name: label },
        renameFolder: { nodeId, expectedFolderRevision, name: label },
        deleteFolder: { nodeId, expectedFolderRevision },
        moveConversations: { nodeIds, targetNodeId, expectedFolderRevision },
      };
      const actions = Object.keys(fields), keys = Object.keys(added);
      assert.deepEqual(properties.action.enum.slice(-actions.length), actions);
      assert.deepEqual(Object.keys(properties).slice(-keys.length), keys);
      for (const key of keys) assert.deepEqual(properties[key], added[key]);
      assert.deepEqual(inputSchema.oneOf.slice(-actions.length), actions.map(action => {
        const props = { action: { type: "string", enum: [action] }, vaultEpoch, ...fields[action] };
        return { type: "object", properties: props, required: Object.keys(props), additionalProperties: false };
      }));
      properties.action.enum.splice(-actions.length);
      inputSchema.oneOf.splice(-actions.length);
      for (const key of keys) delete properties[key];
    }
  }
  assert.equal(JSON.stringify(compatible), JSON.stringify(inputs(historical)));
}

// Exercise the old writer and the new reader on the very same physical vault.
// Everything, including config and the old runtime, is local to this test.
export async function upgradeVault(t, { version: previous, rev, load }) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-v1-upgrade-")));
  const vaultDir = path.join(home, "archive"), configPath = path.join(home, "prefs", "config.json");
  const configOptions = { home, env: {}, vaultDir, configPath,
    maxThumbs: 10, maxThumbBytes: 1024 * 1024, maxCrops: 10 };
  const html = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (html !== undefined) process.env.IRIS_APP_HTML = html;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const release = await load(t, home, vaultDir, { skipMissing: previous !== "0.3.2" });
  if (!release && previous !== "0.3.2") return;
  let Writer = IrisVault, oldAliases, oldHistory;
  if (release) {
    const { source } = release;
    assert.equal(JSON.parse(read(path.join(source, "package.json"))).version, previous);
    Writer = (await import(pathToFileURL(path.join(source, "src/vault.mjs")))).IrisVault;
    assert.notEqual(Writer, IrisVault);
    const hasSheet = releaseAtLeast(previous, "0.5.4"), hasPackGrouping = releaseAtLeast(previous, "0.5.5");
    assert.equal(fs.existsSync(path.join(source, "src/sheet.mjs")), hasSheet);
    assert.equal(fs.existsSync(path.join(source, "src/pack-grouping.mjs")), hasPackGrouping);
    for (const mod of release057Modules) {
      assert.equal(fs.existsSync(path.join(source, "src", mod + ".mjs")), releaseAtLeast(previous, "0.5.7"), mod);
    }
    assert.equal(fs.existsSync(path.join(source, "src/clipboard.mjs")), releaseAtLeast(previous, "0.6.3"));
    for (const mod of release070Modules) {
      assert.equal(fs.existsSync(path.join(source, "src", mod + ".mjs")), releaseAtLeast(previous, "0.7.0"), mod);
    }
    assert.equal(fs.existsSync(path.join(source, "src/conversation-folders.mjs")), releaseAtLeast(previous, "0.7.1"));
    assert.equal(fs.existsSync(path.join(source, "src/vendor-codecs.mjs")), releaseAtLeast(previous, "0.7.3"));
    assert.deepEqual(JSON.parse(read(path.join(source, "mcp_config.json"))).mcpServers.iris.tools.iris_sheet,
      hasSheet ? { eager: true } : undefined);
    if (releaseAtLeast(previous, "0.4.0")) {
      oldAliases = await import(pathToFileURL(path.join(source, "src/conversation-aliases.mjs")));
    }
    if (releaseAtLeast(previous, "0.5.2")) {
      oldHistory = await import(pathToFileURL(path.join(source, "src/conversation-history.mjs")));
      const server = await import(pathToFileURL(path.join(source, "src/mcp-server.mjs")));
      const router = await import(pathToFileURL(path.join(source, "src/app-router.mjs")));
      assert.equal(MODEL_TOOLS.length, 6);
      assert.equal(APP_TOOLS.length, 15);
      assert.equal(server.MODEL_TOOLS.length, hasSheet ? 6 : 5);
      assert.equal(server.MODEL_TOOLS.some(t => t.name === "iris_sheet"), hasSheet);
      assert.equal(router.APP_TOOLS.length, 15);
      const sharedModels = hasSheet ? MODEL_TOOLS : MODEL_TOOLS.filter(t => t.name !== "iris_sheet");
      assertAdditiveInputs(sharedModels, server.MODEL_TOOLS, previous);
      assertAdditiveInputs(APP_TOOLS, router.APP_TOOLS, previous);
    }
    t.diagnostic(`Created the fixture using ${rev.slice(0, 7)}'s IrisVault`);
  } else t.diagnostic("No historical Git objects: exercising unextended schema-v1 records only");

  const old = new Writer(vaultDir);
  const conversationId = "upgrade-fixture";
  function archive(width, { manual = false, variant = false } = {}) {
    const png = new PNG({ width, height: 12 });
    png.data.fill(width % 256);
    if (variant) png.data[0]++; // One channel below the default diff threshold.
    const file = path.join(home, "sample-" + width + (variant ? "-after" : "") + ".png");
    fs.writeFileSync(file, PNG.sync.write(png));
    const item = old.ingestFile(file, { conversationId });
    old.appendNote(item.sha256, { level: "overview", content: "Original observation" });
    if (manual) old.patchMetadataManual({ sha256: item.sha256, expectedRev: sha256Buffer(read(item.notePath)),
      patch: { summary: "Preserved human summary" } });
    const note = read(item.notePath);
    assert.equal(JSON.parse(note).schemaVersion, 1);
    if (manual) assert.equal(JSON.parse(note).summaryOwner, "user");
    else assert.doesNotMatch(note.toString(), /"summaryOwner"|"cropEvidence"/);
    return { ...item, file, note, blob: read(item.blobPath) };
  }
  const edit = archive(2100), untouched = archive(23, { manual: previous !== "0.3.2" }), remove = archive(23, { variant: true });
  const vault = new IrisVault(vaultDir);
  for (const name of ["conversation-aliases.json", "conversation-history.json", "conversation-folders.json", ".iris-generations.json"]) {
    assert.equal(fs.existsSync(path.join(vaultDir, name)), false);
  }
  // Older codecs reject explicit client fields. From 0.7.0 the on-disk
  // default remains implicit but both decoded Maps use scoped keys.
  const legacyKey = releaseAtLeast(previous, "0.7.0") ? oldAliases.aliasKey("agy", conversationId) : conversationId;
  const originalLabel = "Imported collection";
  const prior = oldHistory ? [{ sha256: untouched.sha256, region: null }] : [];
  if (oldAliases) old.withLock(() => {
    oldAliases.setConversationAliasLocked(vaultDir, { conversationId, expectedAliasRevision: 0, label: originalLabel });
    oldHistory?.appendConversationHistoryLocked(vaultDir, [{ conversationId, items: prior }], { now: () => 1 });
  });
  const before = snapshot(vaultDir);
  const { handlePayload: run, close } = createMcpHandler({ configOptions });
  t.after(close);
  let id = 0;
  run({ jsonrpc: "2.0", method: "initialize", id: ++id, params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "upgrade", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const { tools } = run({ jsonrpc: "2.0", method: "tools/list", id: ++id }).result;
  assert.equal(tools.length, 21);
  assert.equal(tools.filter(t => t.name === "iris_sheet" && !t._meta?.ui).length, 1);
  const rpc = (name, args, options) => run({ jsonrpc: "2.0", method: "tools/call", id: ++id,
    params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: conversationId } } }, options);
  const app = async (name, args = {}) => {
    const frame = await rpc("app_" + name, args);
    assert.equal(frame.error, undefined);
    const body = frame.result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.data;
  };
  const { version, vaultEpoch, hostClient } = await app("open");
  assert.equal(version, RELEASE_VERSION);
  assert.equal(hostClient, "agy");
  const manage = (action, args) => app("manage", { vaultEpoch, action, ...args });
  const history = () => app("consumption", { items: [], includeHistory: true });
  const pointers = entries => entries.map(({ sha256, region }) => ({ sha256, region }));
  assert.deepEqual(pointers((await history()).history), prior);
  const root = await app("list", { scope: "all", view: "folders" });
  assert.equal(root.folderRevision, 0);
  assert.deepEqual(await manage("listFolders"), { ok: true, action: "listFolders", folderRevision: 0, folders: [] });
  assert.deepEqual(root.items.map(({ kind, client }) => [kind, client]), [["client", "agy"]]);
  const folders = await app("list", { scope: "all", view: "folders", nodeId: root.items[0].nodeId });
  const detail = await app("detail", { sha256: edit.sha256 });
  const proof = () => app("consumption", { checkRecords: true,
    items: [edit, remove].map(({ sha256 }) => ({ sha256, region: null })) });
  const baseline = await proof();
  assert.equal(baseline.deleteGen, 0);
  assert.match(detail.recordId, /^[0-9a-f]{64}$/);
  assert.equal(baseline.recordIds[0], detail.recordId);
  const page = await app("list", { scope: "all", view: "images" });
  assert.equal(page.items.find(row => row.sha256 === remove.sha256).recordId, baseline.recordIds[1]);
  assert.equal(detail.noteRev, sha256Buffer(edit.note));
  assert.equal((await app("health", { mode: "verify" })).ok, true);
  assert.equal(vault.verify().ok, true);
  assert.deepEqual(snapshot(vaultDir), before, "open, browse and verify must not rewrite the old archive");

  const { nodeId, alias } = folders.items.find(row =>
    row.kind === "conversation" && row.client === "agy" && row.conversationId === conversationId);
  if (oldAliases) assert.equal(alias, originalLabel);
  const label = "Reviewed collection";
  assert.equal((await manage("setAlias", { nodeId, label, expectedAliasRevision: folders.aliasRevision })).aliasRevision,
    oldAliases ? 2 : 1);
  if (oldAliases) assert.equal(oldAliases.readAliases(vaultDir).entries.get(legacyKey), label);
  const patch = { userTitle: "Human title", summary: "Human summary", tags: ["review"], projects: ["fixtures"] };
  const write = await manage("patchMetadata", { sha256: edit.sha256, expectedRev: detail.noteRev, patch });
  assert.ok(write.noteCommitted && write.indexUpdated);
  assert.deepEqual((await proof()).recordIds, baseline.recordIds);
  const region = { x: 2, y: 1, w: 80, h: 7 };
  const observation = async () => {
    const frame = await rpc("note", { ref: edit.sha256, region, level: "verified-1:1", content: "Checked",
      summary: "Model suggestion" });
    assert.equal(frame.result.isError, false);
    const receipt = JSON.parse(frame.result.content[0].text);
    assert.equal(receipt.summaryApplied, false);
    assert.equal(receipt.verifiedScope, "partial");
    return receipt.cropEvidence;
  };
  assert.equal(await observation(), "unverified");
  const batch = await rpc("crop", { ref: edit.sha256, boxes: [region] }, { deferBatch: true });
  const { result } = batch.finish();
  assert.equal(result.isError, false);
  const crop = JSON.parse(result.content[0].text);
  assert.equal(crop.idMode, "request-v1");
  assert.equal(crop.crops[0].readId, "#1");
  await batch.confirmDelivery();
  batch.log();
  const expectedHistory = [{ sha256: edit.sha256, region }, ...prior];
  assert.deepEqual(pointers((await history()).history), expectedHistory);
  if (oldHistory) {
    const disk = oldHistory.readConversationHistory(vaultDir);
    assert.equal(disk.ok, true);
    assert.deepEqual(pointers(disk.conversations.get(legacyKey).entries), expectedHistory);
  }
  assert.deepEqual(await manage("clearHistory", { scope: "current" }), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedConversations: 1,
    clearedEntries: expectedHistory.length, revision: oldHistory ? 3 : 2,
  });
  if (oldHistory) assert.equal(oldHistory.readConversationHistory(vaultDir).clearedConversations.get(legacyKey), 1);
  assert.deepEqual((await history()).history, []);
  assert.equal(await observation(), "covered");
  const changed = vault.loadNoteDoc(edit.sha256);
  assert.equal(changed.summary, patch.summary);
  assert.equal(changed.summaryOwner, "user");
  assert.deepEqual(changed.observations[0], JSON.parse(edit.note).observations[0]);
  assert.deepEqual(changed.observations.slice(1).map(row => row.cropEvidence), ["unverified", "covered"]);

  await app("image", { sha256: untouched.sha256, tier: "thumb" });
  for (const dir of [vault.cropsDir, vault.thumbsDir]) {
    for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), 10, 10);
  }
  const cache = await manage("clearCache", { target: "both" });
  assert.ok(!cache.partial && cache.crops.cleared === 1 && cache.thumbs.cleared === 1);
  // Render the original writer's records without re-ingestion or an index rebuild.
  const refs = [untouched.sha256, remove.sha256];
  const outputs = [];
  for (const grid of ["2x2", "diff", "pack"]) {
    const delivery = await rpc("sheet", { refs, grid, ...(grid === "diff" && { threshold: 0 }) }, { deferBatch: true });
    const { result } = delivery.finish();
    assert.equal(result.isError, false);
    const { sheets: [sheet] } = JSON.parse(result.content[0].text);
    assert.equal(sheet.pixelExact, grid === "pack");
    if (grid === "diff") {
      assert.deepEqual([sheet.before.sha256, sheet.after.sha256], refs);
      assert.equal(sheet.threshold, 0);
      assert.equal(sheet.changedPixels, 1);
      assert.equal(sheet.maxDelta, 1);
      const pair = sheet.packedDiffRegions;
      assert.deepEqual(pair.map(row => row.side), ["before", "after"]);
      assert.deepEqual(pair.map(row => row.sha256), refs);
      assert.equal(pair[0].diffId, pair[1].diffId);
      assert.deepEqual(pair[0].region, pair[1].region);
      for (const { region, dst } of pair) assert.deepEqual([dst.w, dst.h], [region.w, region.h]);
    } else {
      assert.deepEqual((sheet.slots ?? sheet.packedRegions).map(row => row.sha256), refs);
      if (sheet.slots) assert.ok(sheet.slots.every(row => row.rendered));
    }
    assert.ok(fs.existsSync(sheet.outputPath));
    outputs.push(sheet.outputPath);
    await delivery.confirmDelivery();
    delivery.log();
    const sent = pointers((await history()).history);
    assert.deepEqual(sent, grid === "pack" ? [...refs].sort().map(sha256 => ({ sha256, region: null })) : []);
  }
  const target = { paneId: randomUUID(), sha256: remove.sha256 };
  const preview = await manage("previewDelete", target);
  assert.equal(preview.recordId, baseline.recordIds[1]);
  assert.deepEqual(preview.conversationAliases, [label]);
  const receipt = await manage("confirmDelete", { ...target, expectedRev: preview.noteRev, confirmToken: preview.confirmToken });
  assert.ok(receipt.deleteCommitted && receipt.noteRemoved && !receipt.pendingRecovery);
  for (const file of outputs) {
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(file + ".sha256"), false);
  }
  assert.equal(receipt.deleteGen, baseline.deleteGen + 1);
  assert.deepEqual((await proof()).recordIds, [detail.recordId, null]);
  // Adding a project does not move the edited record out of its host session.
  const sessionImages = { scope: "all", view: "images", nodeId };
  const members = await app("list", sessionImages);
  assert.deepEqual(members.items.map(row => row.sha256).sort(), [edit.sha256, untouched.sha256].sort());
  const filtered = await app("list", { ...sessionImages, project: "fixtures" });
  assert.deepEqual(filtered.items.map(row => row.sha256), [edit.sha256]);
  assert.deepEqual(readGenerations(vaultDir), { schemaVersion: 1, cropGen: 1, thumbGen: 1, deleteGen: 1 });
  assert.equal(vault.verify().ok, true);
  assert.equal(vault.rebuildIndex().rebuiltItems, 2);
  assert.equal(vault.verify().ok, true);
  assert.equal(fs.existsSync(remove.blobPath), false);
  assert.equal(fs.existsSync(remove.notePath), false);
  assert.deepEqual(read(remove.file), remove.blob);
  assert.deepEqual(Object.keys(vault.loadIndex().items).sort(), [edit.sha256, untouched.sha256].sort());
  for (const row of [edit, untouched]) {
    assert.equal(sha256Buffer(read(row.blobPath)), row.sha256);
    assert.deepEqual(read(row.blobPath), row.blob);
  }
  assert.deepEqual(read(untouched.notePath), untouched.note);
  assert.deepEqual(vault.loadNoteDoc(edit.sha256), changed);
  assert.equal(vault.ingestFile(remove.file).sha256, remove.sha256);
  const imported = await proof();
  assert.equal(imported.deleteGen, 1);
  assert.match(imported.recordIds[1], /^[0-9a-f]{64}$/);
  assert.notEqual(imported.recordIds[1], baseline.recordIds[1]);
  assert.equal(vault.verify().ok, true);
}
