import fs from "node:fs";
import path from "node:path";
import { ref, seen } from "../index-fixture.mjs";

export const deep = { includeObservations: true, query: "Needle" };
export const rows = n => Array.from({ length: n }, () => ({}));
export const noTimeout = { scan: { now: () => 0 } };

// Write v1 documents directly so count/byte budgets can be exercised with
// exact file sizes without 129 rounds of CAS publishing and fsync.
export function note({ vault, items }, n, texts = ["miss"], conversationId = "C") {
  const sha256 = ref(n).padEnd(64, "a");
  const { blobRelPath, width, height, format, mimeType, bytes, summary } = items[sha256];
  const src = { client: "agy", recordedAt: seen, conversationId };
  const doc = {
    schemaVersion: 1, sha256, blobRelPath, image: { width, height, format, mimeType, bytes },
    firstSeenAt: seen, lastSeenAt: seen, seenCount: 1, userTitle: "", aiTitle: "", summary,
    tags: [], projects: [], originalNames: [], clients: ["agy"], sources: [{ ...src, via: "test" }],
    observations: texts.map((text, i) => ({ ...src, conversationId: "obs", level: "overview", id: "obs_" + i, text })),
  };
  const file = vault.absPath(vault.noteRelPath(sha256));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}
