import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROTOCOL_VERSION, MODERN_UI_PROTOCOL_VERSIONS, SUPPORTED_PROTOCOL_VERSIONS,
  clientDisplayLabel, extractConversation, extractSurface, negotiateHost,
} from "../src/host-adapter.mjs";
import { DEFAULT_MODEL_PROFILE_ID, MODEL_PROFILES, resolveModelProfile, resolveOverviewMaxSide } from "../src/model-profiles.mjs";
import { ANTIGRAVITY_LOSSLESS_MAX_SIDE, DEFAULT_LOSSLESS_MAX_SIDE } from "../src/shared.mjs";
import { sessionKey, validClientId } from "../src/vault-schema.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { ConsumptionTracker } from "../src/consumption.mjs";

const ui = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
const host = (name, extensions = {}, version = "2026-07-28") =>
  negotiateHost({ clientInfo: { name }, capabilities: { extensions } }, version);

test("model limits are immutable, preserve explicit empty inputs and do not depend on the host", () => {
  const profile = resolveModelProfile();
  assert.equal(DEFAULT_MODEL_PROFILE_ID, "default");
  assert.deepEqual(profile, { id: "default", maxSide: 2000, minSide: 256, maxCropTileSide: 1800,
    maxPackCanvasSide: 2000, defaultOverlapFold: 120, defaultOverlapCrop: 60, tokenBudgetHint: 1120 });
  assert.ok(Object.isFrozen(profile) && Object.isFrozen(MODEL_PROFILES));
  for (const id of ["unknown", "constructor", "__proto__", null]) assert.equal(resolveModelProfile(id), profile);
  assert.equal(DEFAULT_LOSSLESS_MAX_SIDE, profile.maxSide);
  assert.equal(ANTIGRAVITY_LOSSLESS_MAX_SIDE, profile.maxSide);
  const options = { env: { IRIS_OVERVIEW_MAX_SIDE: "900.5" } };
  assert.equal(resolveOverviewMaxSide(undefined, options), 900);
  for (const raw of ["", " ", null, NaN, Infinity, 9999]) assert.equal(resolveOverviewMaxSide(raw, options), 2000);
  assert.equal(resolveOverviewMaxSide(0, options), 256);
  assert.equal(resolveOverviewMaxSide(undefined, { env: { AGY_IRIS_OVERVIEW_MAX_SIDE: 500 } }), 2000);
});

test("negotiation gives explicit Antigravity precedence and does not conflate Apps and host identity", () => {
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, ["2026-07-28", "2025-11-25", "2025-03-26", "2024-11-05"]);
  assert.equal(DEFAULT_PROTOCOL_VERSION, "2025-03-26");
  assert.deepEqual([...MODERN_UI_PROTOCOL_VERSIONS], SUPPORTED_PROTOCOL_VERSIONS.slice(0, 2));
  const agy = host("Codex", { ...ui, "com.google.antigravity/ui": {}, "openai/ui": {} });
  assert.equal(agy.id, "agy");
  assert.equal(agy.antigravity, true);
  assert.deepEqual(agy.surfaceHints, ["aux_pane", "global"]);
  assert.deepEqual(agy.features, { fileView: true, prewarm: true });
  for (const codex of [host("CODEX CLI", ui), host("other", { ...ui, "openai/ui": {} }),
    host("other", { ...ui, "com.openai.codex/ui": {}, "com.google.antigravity/ui": [] })]) {
    assert.equal(codex.id, "codex");
    assert.equal(codex.antigravity, false);
    assert.deepEqual(codex.surfaceHints, ["aux_pane", "global"]);
    assert.deepEqual(codex.features, { fileView: false, prewarm: true });
  }
  assert.deepEqual(host("codex", ui, "2025-03-26").surfaceHints, []);
  const generic = host("NotCodex", { ...ui, "openai/ui": true });
  assert.equal(generic.id, "agy");
  assert.equal(generic.antigravity, false);
  assert.deepEqual(generic.surfaceHints, []);
  assert.deepEqual(["agy", "codex", "cli", " Custom "].map(clientDisplayLabel), ["Antigravity", "Codex", "CLI", "Custom"]);
});

test("conversation ambiguity fails closed and display modes are never surfaces", () => {
  const codex = host("Codex"), agy = host("other");
  const mixed = { "antigravity.google/conversation_id": "A", "codex/thread_id": "B", "openai/conversation_id": " B ",
    "antigravity.google/surface": "global", "codex/surface": "thread" };
  assert.equal(extractConversation(agy, mixed).conversationId, "A");
  assert.deepEqual(extractConversation(codex, mixed), { present: true, malformed: false, conflicting: false, conversationId: "B" });
  assert.deepEqual(extractConversation(codex, { "antigravity.google/conversation_id": "A" }),
    { present: false, malformed: false, conflicting: false, conversationId: null });
  assert.deepEqual(extractConversation(codex, { ...mixed, "iris/conversation_id": "other" }),
    { present: true, malformed: false, conflicting: true, conversationId: null });
  assert.deepEqual(extractConversation(codex, { ...mixed, "iris/conversation_id": "" }),
    { present: true, malformed: true, conflicting: false, conversationId: null });
  assert.equal(extractSurface(agy, mixed), "global");
  assert.equal(extractSurface(codex, mixed), "aux_pane");
  assert.equal(extractSurface(codex, { "openai/surface": "fullscreen", displayMode: "global" }), null);
  assert.equal(extractSurface(agy, { "openai/surface": "global", "iris/surface": "thread" }), "aux_pane");
});

test("session keys, delayed delivery fences and pixel proof distinguish equal IDs on different clients", () => {
  for (const raw of ["", " a", "A", "a\0b", "\ufffd", "\ud800", "中".repeat(22), 1]) assert.equal(validClientId(raw), false);
  assert.ok(validClientId("x".repeat(64)));
  assert.equal(sessionKey(" AGY ", "x"), sessionKey(undefined, "x"));
  assert.notEqual(sessionKey("a:b", "c"), sessionKey("a", "b:c"));
  const tracker = new ConsumptionTracker(), pixels = new CropEvidenceTracker();
  const region = { x: 0, y: 0, w: 4, h: 3 }, sha256 = "a".repeat(64);
  const binding = { sessionKey: "server", physicalVaultKey: "v", conversationId: "x", sha256, sourceIdentity: "s" };
  const peer = { ...binding, client: "codex" };
  const items = [{ sha256, region }], start = tracker.start();
  tracker.clearHistory("v", "x");
  for (const session of [peer, "x"]) tracker.record("v", session, start, items);
  assert.equal(tracker.history("v", binding).length, 0);
  assert.equal(tracker.history("v", peer).length, 1);
  tracker.clearHistory("v", peer);
  assert.equal(tracker.history("v", peer).length, 0);
  pixels.record(binding, [region], pixels.start());
  assert.equal(pixels.coverage({ ...binding, client: "AGY" }, region), "covered");
  assert.notEqual(pixels.coverage(peer, region), "covered");
});
