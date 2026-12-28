import { readFileSync } from "node:fs";

export const RELEASE_VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

// Independent wire contracts: do not build expectations from the server's tool definitions.
export const EXPECTED_MODEL_TOOLS = Object.freeze([
  "iris_inspect", "iris_overview", "iris_crop", "iris_note", "iris_index", "iris_sheet",
]);
export const EXPECTED_APP_TOOLS = Object.freeze([
  "iris_app_open", "iris_app_settings", "iris_app_consumption", "iris_app_list", "iris_app_detail",
  "iris_app_image", "iris_app_ingest_begin", "iris_app_ingest_chunk", "iris_app_ingest_commit",
  "iris_app_ingest_cancel", "iris_app_reveal", "iris_app_health", "iris_app_logs", "iris_app_prewarm",
  "iris_app_manage",
]);

// Each call owns its nested data. Legacy mocks opt into newer capabilities explicitly.
export function makeCurrentOpenReply(overrides = {}) {
  return {
    version: RELEASE_VERSION, appProtocol: 1, hostClient: "agy", surfaceHints: ["aux_pane", "global"], conversationId: "A",
    vaultEpoch: 1, settingsRevision: 0, capabilities: { settings: true, fileView: true }, ...overrides,
  };
}

export function makeLegacyOpenReply(version, overrides = {}) {
  return { version, conversationId: "A", ...overrides };
}

export function makeConsumptionReply(overrides = {}) {
  return { epoch: "epoch", seq: 11, consumed: [], ...overrides };
}

// The bridge merges conversation and vault metadata into the wire payload.
export function makeConsumptionWatermark(items = [], overrides = {}) {
  return makeConsumptionReply({
    conversationId: "A", vaultKey: "V", epoch: "E", seq: 1, consumed: items.map(() => null), ...overrides,
  });
}

export function makeGovernanceCapabilities(overrides = {}) {
  return { aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1, folders: 1, ...overrides };
}
