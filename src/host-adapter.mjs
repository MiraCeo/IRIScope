// Host identity is fixed at initialize. Tool arguments describe provenance only.
import { conversationField, conversationKey } from "./consumption.mjs";
import { clientDisplayLabel, isPlainObject, normalizeClient } from "./vault-schema.mjs";

export { clientDisplayLabel };
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(["2026-07-28", "2025-11-25", "2025-03-26", "2024-11-05"]);
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const MODERN_UI_PROTOCOL_VERSIONS = new Set(["2026-07-28", "2025-11-25"]);
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const AGY_EXTENSION = "com.google.antigravity/ui";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

export function negotiateHost({ capabilities, clientInfo } = {}, negotiatedVersion) {
  const extensions = capabilities?.extensions;
  const mimes = extensions?.[UI_EXTENSION]?.mimeTypes;
  const ui = MODERN_UI_PROTOCOL_VERSIONS.has(negotiatedVersion) && Array.isArray(mimes) && mimes.includes(APP_MIME_TYPE);
  const antigravity = isPlainObject(extensions?.[AGY_EXTENSION]);
  const codex = !antigravity && (isPlainObject(extensions?.["openai/ui"]) ||
    isPlainObject(extensions?.["com.openai.codex/ui"]) || /\bcodex\b/i.test(clientInfo?.name ?? ""));
  const id = normalizeClient(codex ? "codex" : "agy");
  return {
    id, label: clientDisplayLabel(id), antigravity, ui,
    conversationFields: codex ? ["openai/conversation_id", "codex/thread_id", "iris/conversation_id"]
      : [conversationField, "iris/conversation_id"],
    surfaceFields: codex ? ["openai/surface", "codex/surface", "iris/surface"]
      : ["antigravity.google/surface", "iris/surface"],
    features: { fileView: !codex, prewarm: true },
    surfaceHints: (codex ? ui : antigravity) ? ["aux_pane", "global"] : [],
  };
}

export function extractConversation(adapter, meta) {
  const ids = new Set();
  let present = false, malformed = false;
  for (const field of adapter.conversationFields) {
    if (!isPlainObject(meta) || !Object.hasOwn(meta, field)) continue;
    present = true;
    const id = conversationKey(meta[field]);
    if (id) ids.add(id);
    else malformed = true;
  }
  const conflicting = ids.size > 1;
  const conversationId = !malformed && ids.size === 1 ? ids.values().next().value : null;
  return { conversationId, present, malformed, conflicting };
}

export function extractSurface(adapter, meta) {
  for (const field of adapter.surfaceFields) {
    if (!isPlainObject(meta) || !Object.hasOwn(meta, field)) continue;
    const value = meta[field];
    if (value === "aux_pane" || value === "thread") return "aux_pane";
    if (value === "global") return "global";
  }
  return null;
}
