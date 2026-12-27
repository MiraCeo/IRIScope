import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import {
  HISTORY_FILE, appendConversationHistoryLocked, clearConversationHistoryLocked,
  purgeShaFromHistoryLocked, readConversationHistory,
} from "../../src/conversation-history.mjs";
import { IrisVault } from "../../src/vault.mjs";

export const sha = i => i.toString(16).padStart(64, "0");
export const roi = { x: 0, y: 1, w: 3, h: 4 };
export const item = (i, consumedAt = i, region = null) => ({ sha256: sha(i), consumedAt, region });
export const batch = (conversationId, items, capturedClearEpoch = 0) => ({ conversationId, items, capturedClearEpoch });
export const doc = (fields = {}) => JSON.stringify({
  schemaVersion: 1, revision: 1, clearAllEpoch: 0, clearedConversations: [], conversations: [], ...fields,
});
export const empty = { revision: 0, clearAllEpoch: 0, clearedConversations: new Map(), conversations: new Map() };
export const io = () => Object.assign(new Error("private storage failure"), { code: "EIO" });

export function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-history-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(home, ".agy-iris-vault"), file = path.join(root, HISTORY_FILE);
  const vault = new IrisVault(root);
  const append = (batches, opts) => vault.withLock(() => appendConversationHistoryLocked(root, batches, opts));
  const clear = (scope, conversationId) => vault.withLock(() => clearConversationHistoryLocked(root, { scope, conversationId }));
  const purge = id => vault.withLock(() => purgeShaFromHistoryLocked(root, id));
  const read = () => readConversationHistory(root);
  const ingest = () => {
    const input = path.join(home, "private.png");
    fs.writeFileSync(input, PNG.sync.write(new PNG({ width: 5, height: 5 })));
    return vault.ingestFile(input).sha256;
  };
  return { home, root, vault, file, read, append, clear, purge, ingest };
}
