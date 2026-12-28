// App-only virtual membership. A folder edit never writes the index or notes.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fold } from "./index-query.mjs";
import { atomicWriteFile, InvalidParamsError, managedPath, physicalKey, requireVaultLock } from "./shared.mjs";
import { isPlainObject, normalizeClient, sessionKey, validClientId } from "./vault-schema.mjs";

export const FOLDERS_FILE = "conversation-folders.json";
const maxBytes = 4 * 1024 * 1024, maxFolders = 256, maxAssignments = 8192;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const error = (code, details = {}) => Object.assign(new Error(code), { code, details: { code, ...details } });
const revisionOk = n => Number.isSafeInteger(n) && n >= 0;
const idOk = id => typeof id === "string" && !!id.trim();
const validParent = client => client === null || validClientId(client);
const nameKey = (parent, name) => JSON.stringify([parent ?? "", fold(name)]);
export const getFolderAssignment = (doc, conversationId, client = "agy") =>
  doc.assignments.get(sessionKey(client, conversationId))?.folderId;

export function normalizeFolderName(name) {
  if (typeof name !== "string" || /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u.test(name)) {
    throw new InvalidParamsError("Invalid folder name");
  }
  const trimmed = name.trim();
  if (!trimmed || /^(?:[a-zA-Z]:[\\/]|(?:\.{1,2})?[\\/]|[?*]+$)/.test(trimmed) ||
      Buffer.byteLength(trimmed) > 320 || Array.from(trimmed).length > 80) {
    throw new InvalidParamsError("Invalid folder name");
  }
  return trimmed;
}

const fingerprint = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
function inspect(vaultDir) {
  const root = path.resolve(vaultDir), file = path.join(root, FOLDERS_FILE);
  try {
    managedPath(root, file);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { file, identity: null };
    if (!stat.isFile() || stat.nlink !== 1n || physicalKey(fs.realpathSync.native(file)) !== physicalKey(file)) {
      throw error("UNSAFE_VAULT_ENTRY");
    }
    return { file, identity: fingerprint(stat), stat };
  } catch (err) {
    if (err.code && !["ELOOP", "ENOTDIR"].includes(err.code)) throw err;
    throw error("UNSAFE_VAULT_ENTRY");
  }
}

export const folderIdentity = vaultDir => inspect(vaultDir).identity;

// JSON.parse collapses duplicate keys. Count only separators outside strings.
function fieldCount(text) {
  let quoted = false, count = 0;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") count++;
  }
  return count;
}

function invalid(identity) {
  return { ok: false, invalid: true, code: "FOLDERS_INVALID", revision: 0, folders: new Map(), assignments: new Map(), identity };
}

function parse(bytes, identity) {
  try {
    const text = decoder.decode(bytes), doc = JSON.parse(text);
    if (!isPlainObject(doc) || Object.keys(doc).length !== 4 || doc.schemaVersion !== 1 || !revisionOk(doc.revision) ||
        !Array.isArray(doc.folders) || doc.folders.length > maxFolders ||
        !Array.isArray(doc.assignments) || doc.assignments.length > maxAssignments ||
        fieldCount(text) !== 4 + doc.folders.length * 4 + doc.assignments.length * 3) return invalid(identity);
    const folders = new Map(), assignments = new Map(), names = new Set();
    for (const row of doc.folders) {
      if (!isPlainObject(row) || Object.keys(row).length !== 4) return invalid(identity);
      const { id, parentClient, createdAt } = row;
      if (typeof id !== "string" || !/^fld_[A-Za-z0-9_-]{16}$/.test(id) || folders.has(id) ||
          !validParent(parentClient) || typeof createdAt !== "string" || createdAt.length > 64 ||
          !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) return invalid(identity);
      const name = normalizeFolderName(row.name), key = nameKey(parentClient, name);
      if (names.has(key)) return invalid(identity);
      names.add(key);
      folders.set(id, { id, name, parentClient, createdAt });
    }
    for (const row of doc.assignments) {
      if (!isPlainObject(row) || Object.keys(row).length !== 3) return invalid(identity);
      const { client, conversationId, folderId } = row, folder = folders.get(folderId);
      if (!validClientId(client) || !idOk(conversationId) || !folder ||
          (folder.parentClient !== null && folder.parentClient !== client)) return invalid(identity);
      const key = sessionKey(client, conversationId);
      if (assignments.has(key)) return invalid(identity);
      assignments.set(key, row);
    }
    return { ok: true, exists: true, revision: doc.revision, folders, assignments, identity };
  } catch {
    return invalid(identity);
  }
}

export function readFolders(vaultDir) {
  const { file, identity, stat } = inspect(vaultDir);
  if (!stat) return { ok: true, exists: false, revision: 0, folders: new Map(), assignments: new Map(), identity: null };
  if (stat.size > maxBytes) return invalid(identity);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw error("UNSAFE_VAULT_ENTRY");
    }
    const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== bytes.length - 1 || fingerprint(fs.fstatSync(fd, { bigint: true })) !== identity) return invalid(identity);
    return parse(bytes.subarray(0, used), identity);
  } catch (err) {
    if (err.code === "ELOOP" || err.code === "EISDIR") throw error("UNSAFE_VAULT_ENTRY");
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Each edit works on a fresh, private document. Never mutate the cached catalog.
function edit(vaultDir, expectedFolderRevision, change) {
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  if (!revisionOk(expectedFolderRevision)) throw new InvalidParamsError("Invalid folder revision");
  const current = readFolders(root);
  if (!current.ok) throw error("FOLDERS_INVALID");
  const { folders, assignments, revision } = current;
  if (expectedFolderRevision !== revision) throw error("FOLDER_CONFLICT", { folderRevision: revision });
  if (revision === Number.MAX_SAFE_INTEGER) throw error("FOLDERS_INVALID");
  const receipt = change(folders, assignments);
  if (!receipt.changed) return { ...receipt, folderRevision: revision };
  if (folders.size > maxFolders || assignments.size > maxAssignments) throw error("FOLDERS_LIMIT");
  const folderRevision = revision + 1;
  const raw = JSON.stringify({ schemaVersion: 1, revision: folderRevision,
    folders: [...folders.values()], assignments: [...assignments.values()] }) + "\n";
  if (Buffer.byteLength(raw) > maxBytes) throw error("FOLDERS_LIMIT");
  // An external editor need not participate in the vault lock.
  const { file, identity } = inspect(root);
  if (identity !== current.identity) {
    const latest = readFolders(root);
    if (!latest.ok) throw error("FOLDERS_INVALID");
    throw error("FOLDER_CONFLICT", { folderRevision: latest.revision });
  }
  try {
    atomicWriteFile(file, raw, { durable: true });
  } catch (err) {
    throw error("FOLDERS_WRITE_FAILED", err.directorySyncFailed
      ? { folderCommitted: true, folderRevision, dirSyncFailed: true, retryable: false } : {});
  }
  return { ...receipt, folderRevision };
}

function uniqueName(folders, parentClient, input, except) {
  const name = normalizeFolderName(input), key = nameKey(parentClient, name);
  for (const folder of folders.values()) {
    if (folder.id !== except && nameKey(folder.parentClient, folder.name) === key) throw error("FOLDER_NAME_EXISTS");
  }
  return name;
}

export function createCustomFolderLocked(vaultDir, { name, parentClient = null, expectedFolderRevision }) {
  return edit(vaultDir, expectedFolderRevision, folders => {
    if (!validParent(parentClient)) throw new InvalidParamsError("Invalid parent client");
    if (folders.size >= maxFolders) throw error("FOLDERS_LIMIT");
    name = uniqueName(folders, parentClient, name);
    let folderId;
    do { folderId = "fld_" + randomBytes(12).toString("base64url"); } while (folders.has(folderId));
    folders.set(folderId, { id: folderId, name, parentClient, createdAt: new Date().toISOString() });
    return { changed: true, folderId, name, parentClient };
  });
}

export function renameCustomFolderLocked(vaultDir, { folderId, name, expectedFolderRevision }) {
  return edit(vaultDir, expectedFolderRevision, folders => {
    const folder = folders.get(folderId);
    if (!folder) throw error("INVALID_FOLDER_NODE");
    name = uniqueName(folders, folder.parentClient, name, folderId);
    const changed = name !== folder.name;
    folder.name = name;
    return { changed, folderId, name };
  });
}

export function deleteCustomFolderLocked(vaultDir, { folderId, expectedFolderRevision }) {
  return edit(vaultDir, expectedFolderRevision, (folders, assignments) => {
    if (!folders.delete(folderId)) throw error("INVALID_FOLDER_NODE");
    const before = assignments.size;
    for (const [key, row] of assignments) if (row.folderId === folderId) assignments.delete(key);
    return { changed: true, folderId, releasedConversations: before - assignments.size };
  });
}

export function moveConversationsLocked(vaultDir, { conversations, targetFolderId, expectedFolderRevision }) {
  return edit(vaultDir, expectedFolderRevision, (folders, assignments) => {
    const target = folders.get(targetFolderId);
    if (targetFolderId !== null && !target) throw error("INVALID_FOLDER_NODE");
    if (!Array.isArray(conversations) || !conversations.length || conversations.length > 64) {
      throw new InvalidParamsError("Invalid conversations");
    }
    let movedConversations = 0;
    for (const row of conversations) {
      if (!isPlainObject(row) || typeof row.client !== "string" || !row.client.trim() || !idOk(row.conversationId)) {
        throw new InvalidParamsError("Invalid conversation");
      }
      const client = normalizeClient(row.client), { conversationId } = row;
      if (!validClientId(client)) throw new InvalidParamsError("Invalid client");
      if (target?.parentClient && target.parentClient !== client) throw error("FOLDER_SCOPE_MISMATCH");
      const key = sessionKey(client, conversationId);
      if ((assignments.get(key)?.folderId ?? null) === targetFolderId) continue;
      if (target) assignments.set(key, { client, conversationId, folderId: targetFolderId });
      else assignments.delete(key);
      movedConversations++;
    }
    return { changed: movedConversations > 0, movedConversations };
  });
}
