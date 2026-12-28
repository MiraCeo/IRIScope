// Read-only virtual directories. No filesystem paths are accepted from the App.
// The index projection is immutable here; links retain only ids and timestamps.
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { aliasIdentity, getAlias, readAliases } from "./conversation-aliases.mjs";
import { folderIdentity, getFolderAssignment, readFolders } from "./conversation-folders.mjs";
import { governanceError, readGenerations } from "./governance.mjs";
import { nativePreviewEligible, needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { classifyMetadata, fold, matchObservations, queryTokens, skippableNoteError, timestamp } from "./index-query.mjs";
import { resolvePillName } from "./pill-source.mjs";
import { InvalidParamsError, sha256Buffer, truncateUtf8Safe } from "./shared.mjs";
import { indexVersion, indexWrites } from "./vault.mjs";
import { clientDisplayLabel, normalizeClient, sessionKey } from "./vault-schema.mjs";

export const imageSorts = ["firstSeenAt", "lastSeenAt", "fileMtime", "bytes", "name", "pixels", "conversationActivity"];
export const folderSorts = ["activity", "count", "name"];
const albumSorts = {
  date: ["firstSeenAt", "fileMtime"], project: ["project"], size: ["bytes"],
  none: imageSorts.filter(key => key !== "conversationActivity"),
};
export const albumGroups = Object.keys(albumSorts);
const collator = new Intl.Collator("zh-CN", { numeric: true });
const invalid = message => { throw new InvalidParamsError(message); };
const fail = code => { throw Object.assign(new Error(code), { code }); };
const key = () => randomBytes(18).toString("base64url");
const root = { kind: "root", nodeId: "root", nameKey: "library", name: "Image library" };
const libraries = new Map();
const snapshots = new Map();

export const MAX_CATALOG_LIBRARIES = 8;
export const MAX_CATALOG_LIBRARY_BYTES = 32 * 1024 * 1024;
export const MAX_LIBRARY_NODES = 4096;
export const MAX_CATALOG_SNAPSHOTS = 32;
export const MAX_CATALOG_SNAPSHOT_BYTES = 24 * 1024 * 1024;
export const SNAPSHOT_TTL_MS = 300_000;
const defaults = {
  monotonicNow: () => performance.now(),
  maxLibraries: MAX_CATALOG_LIBRARIES, maxLibraryBytes: MAX_CATALOG_LIBRARY_BYTES, maxLibraryNodes: MAX_LIBRARY_NODES,
  maxSnapshots: MAX_CATALOG_SNAPSHOTS, maxSnapshotBytes: MAX_CATALOG_SNAPSHOT_BYTES, snapshotTtlMs: SNAPSHOT_TTL_MS,
};
let limits = defaults;

export function configureCatalogForTest(overrides = {}) {
  function reset(options) {
    limits = options;
    libraries.clear();
    snapshots.clear();
  }
  reset({ ...defaults, ...overrides });
  return () => reset(defaults);
}

// Estimates, not wire lengths or V8 heap measurements. Charge two bytes per
// UTF-16 code unit, container/entry overhead and retained typed arrays. Count
// shared objects (notably project album items) only once within a projection.
function estimate(value, seen = new Set(), depth = 0) {
  if (typeof value === "string") return 16 + 2 * value.length;
  if (!value || typeof value !== "object" || seen.has(value)) return 8;
  if (depth > 64) return 1 << 30; // deeply nested unknown index extensions
  seen.add(value);
  if (ArrayBuffer.isView(value)) return 64 + value.byteLength;
  let bytes = 48;
  if (value instanceof Map) {
    for (const [key, entry] of value) bytes += 32 + estimate(key, seen, depth + 1) + estimate(entry, seen, depth + 1);
  } else if (value instanceof Set) {
    for (const entry of value) bytes += 24 + estimate(entry, seen, depth + 1);
  } else if (Array.isArray(value)) {
    for (const entry of value) bytes += 8 + estimate(entry, seen, depth + 1);
  } else {
    for (const key of Object.keys(value)) bytes += 8 + 2 * key.length + estimate(value[key], seen, depth + 1);
  }
  return bytes;
}

// Raw projections and association maps are immutable. Charge them once at
// publication, not once per cache lookup (including every thumbnail).
function estimateLibraryBytes(state) {
  const oldIndex = state.catalog && state.index !== state.catalog.index ? state.catalog.indexBytes : 0;
  return 256 + (state.indexBytes ?? 0) + oldIndex + (state.catalog?.linkBytes ?? 0) +
    (state.aliasBytes ?? 0) + (state.folderBytes ?? 0) + state.dirty.size * 176 + state.nodeBytes;
}

function estimateSnapshotBytes(page) {
  // Include the frozen items even if their index is later replaced. Never
  // follow the reference to the library or an in-progress scan.
  const { state, flight, bytes, touched, ...projection } = page;
  return estimate(projection);
}

function enforceLibraryBudget(activeId) {
  let bytes = 0;
  for (const state of libraries.values()) bytes += estimateLibraryBytes(state);
  // A single traversal also terminates when every potential victim is busy.
  for (const [id, state] of libraries) {
    if (libraries.size <= limits.maxLibraries && bytes <= limits.maxLibraryBytes) break;
    if (id === activeId || state.flight || state.active.size) continue;
    bytes -= estimateLibraryBytes(state);
    invalidateCatalog(id);
  }
}

function newLibrary({ nodes = new Map(), ids = new Map(), nodeBytes = 0 } = {}) {
  return { nodes, ids, nodeBytes, dirty: new Set(), active: new Set(), catalogRev: 0 };
}

export function invalidateCatalog(id, { keepNodes = false } = {}) {
  const previous = libraries.get(id);
  // A deletion retires all data and snapshots. Keep only issued navigation
  // addresses so the next unfiltered membership check can report nodeMissing.
  if (keepNodes && previous) libraries.set(id, newLibrary(previous));
  else libraries.delete(id);
  for (const [key, page] of snapshots) if (page.vault === id) snapshots.delete(key);
}

function library(vault) {
  const id = vault.physicalKey;
  const { deleteGen } = readGenerations(vault.root);
  if (libraries.has(id) && libraries.get(id).deleteGen !== deleteGen) invalidateCatalog(id, { keepNodes: true });
  const state = libraries.get(id) ?? newLibrary();
  state.deleteGen = deleteGen;
  libraries.delete(id);
  libraries.set(id, state);
  enforceLibraryBudget(id);
  return state;
}

// Only reuse association maps across a continuous chain of known local
// commits. An intervening external replacement forces a full rescan.
indexWrites.on("commit", (id, before, after, sha) => {
  const state = libraries.get(id);
  if (state?.generation !== before) return;
  state.dirty.add(sha);
  state.generation = after;
});

function raw(vault, state, version, force) {
  if (!force && version !== "missing" && state.rawVersion === version) return state.index;
  const index = vault.loadIndexRaw({ forApp: true });
  if (indexVersion(vault) !== version) fail("CATALOG_CHANGED");
  state.index = index;
  state.indexBytes = estimate(index);
  state.rawVersion = version;
  enforceLibraryBudget(vault.physicalKey);
  return index;
}

export function appIndex(vault) {
  const state = library(vault);
  vault.assertNoDeletePending();
  const index = raw(vault, state, indexVersion(vault), false);
  if (readGenerations(vault.root).deleteGen !== state.deleteGen) fail("CATALOG_CHANGED");
  return index;
}

function revision(vault, state) {
  if (libraries.get(vault.physicalKey) !== state || readGenerations(vault.root).deleteGen !== state.deleteGen) fail("SNAPSHOT_EXPIRED");
  const files = vault.pendingFiles();
  vault.assertNoDeletePending(files);
  const pending = files.map(file => path.basename(file, ".json")).sort();
  const version = indexVersion(vault);
  const aliases = aliasIdentity(vault.root);
  const folders = folderIdentity(vault.root);
  return { pending, version, aliases, folders, stamp: [version, aliases, folders, ...pending].join("/") };
}

// Keep one parsed Map per physical vault, not per snapshot. An alias change
// affects titles, ordering and search, never membership, node IDs or covers.
export function appAliases(vault, identity = aliasIdentity(vault.root)) {
  const state = library(vault);
  if (state.aliases?.identity !== identity) {
    const aliases = readAliases(vault.root);
    if (aliases.identity !== identity) fail("CATALOG_CHANGED");
    state.aliases = aliases;
    state.aliasBytes = estimate(aliases);
    enforceLibraryBudget(vault.physicalKey);
  }
  return state.aliases;
}

// Index host exceptions once per companion revision, not once per image.
// The association map remains a projection of the original notes only.
export function appFolders(vault, identity = folderIdentity(vault.root)) {
  const state = library(vault);
  if (state.folders?.identity !== identity) {
    const folders = readFolders(vault.root);
    if (folders.identity !== identity) fail("CATALOG_CHANGED");
    folders.rootMoved = new Set();
    for (const { client, folderId } of folders.assignments.values()) {
      if (folders.folders.get(folderId).parentClient === null) folders.rootMoved.add(client);
    }
    state.folders = folders;
    state.folderBytes = estimate(folders);
    enforceLibraryBudget(vault.physicalKey);
  }
  return state.folders;
}

const maxBytes = 4 * 1024 * 1024, maxNotes = 128;
const defer = Symbol("next slice");
const slice = () => ({ bytes: 0, notes: 0, deadline: limits.monotonicNow() + 100 });
const full = b => b.notes >= maxNotes || b.bytes >= maxBytes || (b.notes > 0 && limits.monotonicNow() >= b.deadline);

// As in bindHeader, never accept a contradiction. Unlike the write path,
// neither v1 projection needs to supply missing legacy fields to the other.
const requiredHeader = ["format", "mimeType", "bytes", "width", "height"];
const optionalHeader = ["bitDepth", "exifOrientation", "interlace", "supportedJPEG", "estimatedDecoderBytes"];
export function matchesAppHeader(note, item) {
  const { image } = note;
  return note.blobRelPath === item.blobRelPath &&
    requiredHeader.every(k => image[k] === item[k]) &&
    optionalHeader.every(k => image[k] === undefined || item[k] === undefined || image[k] === item[k]);
}

// Pin a single version by handle. Refuse an oversized note before allocating,
// and parse only the bytes charged to this slice, using the v1 validator.
async function readNote(vault, item, budget, signal, preserveCompleted = false) {
  signal?.throwIfAborted();
  if (full(budget)) return defer;
  budget.notes++;
  let handle;
  try {
    handle = await open(vault.absPath(item.noteRelPath), "r");
    const { size } = await handle.stat();
    if (size > maxBytes) return null;
    if (size + budget.bytes > maxBytes) return defer;
    budget.bytes += size;
    const buf = Buffer.allocUnsafe(size);
    for (let pos = 0; pos < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, pos, Math.min(65536, size - pos), pos);
      if (!bytesRead) return null;
      pos += bytesRead;
    }
    // Project scans must finish a fully read note even if the last await
    // raced cancellation. Partial reads still stop before the next chunk.
    if (!preserveCompleted) signal?.throwIfAborted();
    const note = vault.loadNoteDoc(item.sha256, { forApp: true, readBytes: () => buf });
    return matchesAppHeader(note, item) ? note : null;
  } catch (err) {
    if (!skippableNoteError(err)) throw err;
    return null;
  } finally {
    await handle?.close();
  }
}

const indexedClients = item => item.clients?.length ? item.clients.map(normalizeClient) : ["agy"];

export function associations(note, item) {
  if (!note) return null;
  const clients = new Set(item.clients?.map(normalizeClient)), conversations = new Map();
  for (const records of [note.sources, note.observations]) {
    for (const { client: raw, conversationId, recordedAt } of records) {
      const client = normalizeClient(raw);
      clients.add(client);
      if (!conversationId?.trim()) continue;
      const key = sessionKey(client, conversationId);
      const ms = timestamp(recordedAt);
      if (!conversations.has(key) || (ms ?? -Infinity) > (timestamp(conversations.get(key).activity) ?? -Infinity)) {
        conversations.set(key, { client, conversationId, activity: ms === null ? null : recordedAt });
      }
    }
  }
  if (!clients.size) clients.add("agy");
  const unlinkedClients = new Set(clients);
  for (const { client } of conversations.values()) unlinkedClients.delete(client);
  return { clients, conversations, unlinkedClients };
}

function shortenIds(ids) {
  const sorted = [...ids].sort();
  return new Map(sorted.map((id, i) => {
    let n = 8;
    for (const other of [sorted[i - 1], sorted[i + 1]]) {
      if (!other) continue;
      let length = 0;
      while (length < id.length && id[length] === other[length]) length++;
      n = Math.max(n, length + 1);
    }
    if (/[\uD800-\uDBFF]/.test(id[n - 1] ?? "")) n++;
    return [id, id.slice(0, n)];
  }));
}

async function build(vault, state, rev, force, signal) {
  const { catalogRev } = state;
  function checkRevision() {
    if (revision(vault, state).stamp !== rev.stamp || state.catalogRev !== catalogRev) fail("CATALOG_CHANGED");
  }
  await yieldTurn(undefined, { signal });
  checkRevision();
  const index = raw(vault, state, rev.version, force);
  const indexBytes = state.indexBytes;
  const previous = !force && !rev.pending.length && state.generation === rev.version ? state.catalog : null;
  const links = new Map(), counts = new Map(), ids = new Set(), pending = new Set(rev.pending);
  let unresolvedCount = 0, budget = slice();
  for (const item of Object.values(index.items)) {
    const sha = item.sha256;
    let link = !state.dirty.has(sha) ? previous?.links.get(sha) : undefined;
    if (pending.has(sha)) link = null; // never combine an intent's note with the old projection
    if (link === undefined) {
      let note = await readNote(vault, item, budget, signal);
      if (note === defer) {
        await yieldTurn(undefined, { signal });
        checkRevision();
        budget = slice();
        note = await readNote(vault, item, budget, signal);
      }
      link = associations(note, item);
    }
    links.set(sha, link);
    if (!link) unresolvedCount++;
    else for (const [key, { conversationId }] of link.conversations) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      ids.add(conversationId);
    }
  }
  signal.throwIfAborted();
  checkRevision();
  const catalog = { index, links, counts, shortIds: shortenIds(ids), unresolvedCount,
    stamp: rev.stamp, aliasIdentity: rev.aliases, folderIdentity: rev.folders, catalogRev };
  // An older incremental build must not supersede a forced recheck.
  if (state.flight?.controller.signal !== signal) return catalog;
  catalog.indexBytes = indexBytes;
  catalog.linkBytes = estimate([links, counts, catalog.shortIds]);
  state.catalog = catalog;
  state.generation = pending.size ? null : rev.version;
  state.dirty.clear();
  enforceLibraryBudget(vault.physicalKey);
  return catalog;
}

// Each consumer has its own cancellation. A cancelled last subscriber must
// detach the flight synchronously so a rapid A -> B -> A can start afresh.
function subscribe(flight, signal) {
  signal?.throwIfAborted();
  flight.users++;
  if (!signal) return flight.promise;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (!--flight.users) flight.controller.abort();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    flight.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

// A note-only repair need not change the disk stamp. Fence older scans
// before yielding, once per shared refresh (even if aborted).
function invalidate(state) {
  state.catalogRev++;
  state.catalog = state.generation = state.rawVersion = null;
}

async function catalogFor(vault, state, force, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const rev = revision(vault, state);
    let flight = state.flight;
    if (!flight || flight.controller.signal.aborted || flight.stamp !== rev.stamp || (force && !flight.force)) {
      if (!force && state.catalog?.stamp === rev.stamp && rev.version !== "missing") return state.catalog;
      if (force) invalidate(state);
      const controller = new AbortController();
      state.flight = flight = { controller, stamp: rev.stamp, users: 0, force };
      flight.promise = build(vault, state, rev, force, controller.signal).finally(() => {
        if (state.flight === flight) state.flight = null;
      });
    }
    try { return await subscribe(flight, signal); }
    catch (err) {
      if (attempt >= 2 || err.code !== "CATALOG_CHANGED") throw err;
    }
  }
}

function expireSnapshots(now) {
  for (const [id, page] of snapshots) if (now >= page.touched + limits.snapshotTtlMs) snapshots.delete(id);
}

function touchNode(state, id) {
  const node = state?.nodes.get(id);
  if (node) {
    state.nodes.delete(id);
    state.nodes.set(id, node);
  }
  return node;
}

// Charge both Map entries, including membership proof space even if the
// opaque token was issued before its first membership check.
const nodeBytes = node => 448 + 2 * (node.identity.length + (node.client?.length ?? 0) + (node.conversationId?.length ?? 0) +
  (node.folderId?.length ?? 0) + (node.parentClient?.length ?? 0));

// Never prune inside folders(): even rows beyond the wire page may be
// requested again. Protect in-flight navigations across asynchronous reads.
function pruneNodes(state, activeNodeId, output, issued) {
  if (state.nodes.size <= limits.maxLibraryNodes) return;
  const keep = new Set(issued);
  keep.add(activeNodeId);
  function protect(data) {
    for (const crumb of data?.breadcrumbs ?? []) keep.add(crumb.nodeId);
  }
  function protectEntry(entry) {
    if (entry.nodeId) keep.add(entry.nodeId);
    if (entry.parentFolderNodeId) keep.add(entry.parentFolderNodeId);
  }
  function protectPage(page) {
    keep.add(page.nodeId);
    protect(page.data);
    if (page.folder) for (const row of page.rows) protectEntry(row.entry);
  }
  protect(output);
  for (const item of output?.items ?? []) protectEntry(item);
  for (const { page } of state.active) protectPage(page);
  for (const page of snapshots.values()) if (page.state === state) protectPage(page);
  for (const [id, node] of state.nodes) {
    if (state.nodes.size <= limits.maxLibraryNodes) break;
    if (keep.has(id)) continue;
    state.nodes.delete(id);
    state.ids.delete(node.identity);
    state.nodeBytes -= nodeBytes(node);
  }
}

// Tokens carry membership only. Display titles and facets never change the
// address shared by search results, breadcrumbs and provenance shortcuts.
function nodeIdentity({ kind, client, conversationId, folderId }) {
  return JSON.stringify(kind === "custom" ? [kind, folderId] : [kind, client, conversationId]);
}

function issue(state, descriptor, memberSha) {
  const { kind, client, conversationId, folderId, parentClient } = descriptor;
  const identity = nodeIdentity(descriptor);
  let nodeId = state.ids.get(identity);
  if (!nodeId) {
    nodeId = key();
    state.ids.set(identity, nodeId);
    const node = { kind, client, conversationId, folderId, parentClient, nodeId, identity };
    state.nodes.set(nodeId, node);
    state.nodeBytes += nodeBytes(node);
  } else {
    const node = touchNode(state, nodeId);
    if (kind === "custom" && node.parentClient !== parentClient) {
      state.nodeBytes -= nodeBytes(node);
      node.parentClient = parentClient;
      state.nodeBytes += nodeBytes(node);
    }
  }
  if (kind === "conversation" && memberSha) state.nodes.get(nodeId).memberSha = memberSha;
  return nodeId;
}

const customDescriptor = folder => ({ kind: "custom", folderId: folder.id, parentClient: folder.parentClient });

export function issueCustomFolderNodes(vault, folders) {
  const state = library(vault);
  const ids = Array.from(folders, folder => issue(state, customDescriptor(folder)));
  expireSnapshots(limits.monotonicNow());
  pruneNodes(state, undefined, undefined, new Set(ids));
  enforceLibraryBudget(vault.physicalKey);
  return ids;
}

// A detail can be the first request. Issue addresses without a catalog scan;
// opening a conversation will prove membership before any alias edits.
export function detailNodeIssuer(vault) {
  const state = library(vault);
  // One issuer serves one bounded detail response. Issuing a later source
  // must not retire an address already included in the same response.
  const issued = new Set();
  const address = descriptor => {
    const id = issue(state, descriptor);
    issued.add(id);
    expireSnapshots(limits.monotonicNow());
    pruneNodes(state, id, undefined, issued);
    enforceLibraryBudget(vault.physicalKey);
    return id;
  };
  return {
    client: client => address({ kind: "client", client }),
    conversation: (client, conversationId) => address({ kind: "conversation", client, conversationId }),
    unlinked: client => address({ kind: "unlinked", client }),
  };
}

// Recheck an actual member under the write lock. A stale token alone (or
// the host's current conversation) cannot create an orphan alias or filing.
export function resolveConversationNode(vault, nodeId, errorCode = "INVALID_ALIAS_NODE") {
  const node = touchNode(libraries.get(vault.physicalKey), nodeId);
  if (node?.kind !== "conversation" || !node.memberSha) throw governanceError(errorCode);
  const item = appIndex(vault).items[node.memberSha];
  if (!item || vault.pendingFiles().some(file => path.basename(file, ".json") === node.memberSha)) throw governanceError(errorCode);
  try {
    const note = vault.loadNoteDoc(node.memberSha, { forApp: true });
    if (matchesAppHeader(note, item) && inNode(node, item, associations(note, item))) {
      return { client: node.client, conversationId: node.conversationId };
    }
  } catch (err) {
    if (!skippableNoteError(err)) throw err;
  }
  throw governanceError(errorCode);
}

export function resolveFolderParentNode(vault, nodeId) {
  if (nodeId === "root") return null;
  const node = touchNode(libraries.get(vault.physicalKey), nodeId);
  if (node?.kind !== "client") throw governanceError("INVALID_FOLDER_NODE");
  return node.client;
}

export function resolveCustomFolderNode(vault, nodeId) {
  const node = touchNode(libraries.get(vault.physicalKey), nodeId);
  if (node?.kind !== "custom") throw governanceError("INVALID_FOLDER_NODE");
  return node.folderId;
}

export function resolveMoveTargetNode(vault, nodeId) {
  if (nodeId === "inbox") return { kind: "inbox" };
  const node = touchNode(libraries.get(vault.physicalKey), nodeId);
  if (node?.kind === "client") return { kind: "client", client: node.client };
  if (node?.kind === "custom") return { kind: "custom", folderId: node.folderId };
  throw governanceError("INVALID_FOLDER_NODE");
}

function clientNode(state, client) {
  const node = { kind: "client", client };
  return { ...node, ...nodeName(node), nodeId: issue(state, node) };
}

function customNode(state, folder) {
  return { kind: "custom", parentClient: folder.parentClient, name: label(folder.name),
    nodeId: issue(state, customDescriptor(folder)) };
}

function folderPath(state, client, folder) {
  const path = [root];
  if (client) path.push(clientNode(state, client));
  if (folder) path.push(customNode(state, folder));
  return path;
}

function conversationPath(state, foldersDoc, client, conversationId) {
  const folder = conversationId && assignedFolder(foldersDoc, client, conversationId);
  return folderPath(state, folder ? folder.parentClient : client, folder);
}

function breadcrumbs(state, node, foldersDoc, best, resolveTitle) {
  if (node === root) return [root];
  // A deleted folder keeps its original parent hint on the opaque token.
  if (node.kind === "custom") {
    const live = foldersDoc.folders.get(node.folderId);
    return folderPath(state, live ? live.parentClient : node.parentClient, live);
  }
  const path = conversationPath(state, foldersDoc, node.client, node.conversationId);
  if (node.kind !== "client") path.push({
    kind: node.kind, client: node.client, ...nodeName(node, best, resolveTitle), nodeId: node.nodeId,
  });
  return path;
}

const label = text => truncateUtf8Safe(text, 512, "…");
const title = item => item.userTitle.trim() || item.aiTitle.trim() || item.originalNames[0]?.trim() || item.sha256.slice(0, 12);
// Even the compact fallback can carry all 160 Unicode scalars of a manual
// title. A huge, unrelated metadata field must not replace it with the SHA.
const compactTitle = text => truncateUtf8Safe(text, 640, "…");
const orderKey = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const groupRank = { custom: 0, clients: 1, conversations: 2, unlinked: 3 };
const sizeBuckets = [["small", "Small"], ["medium", "Medium"], ["large", "Large"]];
const sizeRank = bytes => bytes >= 2_000_000 ? 2 : bytes >= 500_000 ? 1 : 0;
function sortRows(rows, { sortBy, order, folder, tokens, groupBy }) {
  const sign = order === "asc" ? 1 : -1;
  const grouped = folder && !tokens.length;
  for (const row of rows) {
    const it = row.item ?? row;
    switch (sortBy) {
      case "name": row.value = row.name ?? title(it); break;
      case "bytes": case "count": row.value = it[sortBy]; break;
      case "pixels": row.value = it.width * it.height; break;
      case "conversationActivity": row.value = timestamp(row.conversationActivity); break;
      default: row.value = timestamp(it[sortBy]);
    }
  }
  rows.sort((a, b) => {
    if (grouped && a.entry.group !== b.entry.group) return groupRank[a.entry.group] - groupRank[b.entry.group];
    if (groupBy === "size") {
      const bucket = sizeRank(a.value) - sizeRank(b.value);
      if (bucket) return sign * bucket;
    }
    // Only the browser knows the local day. Never move a match across
    // distinct timestamps in date albums, or across size buckets above.
    const relevance = folder ? 0 : a.tier - b.tier;
    if (groupBy !== "date" && relevance) return relevance;
    if ((a.value === null) !== (b.value === null)) return a.value === null ? 1 : -1;
    const diff = sortBy === "name" ? collator.compare(a.value, b.value) : orderKey(a.value, b.value);
    return sign * diff || relevance || (folder ? collator.compare(a.name ?? "", b.name ?? "") : 0) ||
      orderKey(a.sha256 ?? "", b.sha256 ?? "") || orderKey(a.identity ?? "", b.identity ?? "");
  });
}

function cover(item) {
  const { sha256, format, width, height, bytes, exifOrientation = 1 } = item;
  return { sha256, format, width, height, bytes, exifOrientation,
    pixelOpsSupported: needsImageProbe(item) ? null : pixelOpsSupported(item),
    nativePreviewEligible: nativePreviewEligible(item) };
}

function representative(item) {
  for (const [rank, names] of [[0, [item.userTitle]], [1, [item.aiTitle]], [2, item.originalNames]]) {
    for (const raw of names) {
      const name = (rank === 2 ? raw.split(/[\\/]/).at(-1) : raw).trim();
      const stem = name.replace(/\.(?:png|jpe?g|gif|bmp|webp)$/i, "").trim();
      if (!stem || /^(?:img|media|screen[ _-]?shot)(?:$|[\d _.(（-])/i.test(stem) ||
          /^(?:image|clipboard|截图|屏幕截图|截屏|图片|粘贴|未命名|untitled)?[\d\s_.:()（）年月日时分秒+-]*$/i.test(stem) ||
          /^\d{4}[-_]?\d\d[-_]?\d\dT[\d:.+-]+Z?$/i.test(stem) || /^[a-f\d]{24,}$/i.test(stem)) continue;
      return { rank, text: label(name) };
    }
  }
  return { rank: 3 };
}

const recentFirst = (a, b) => b.ms - a.ms || orderKey(a.item.sha256, b.item.sha256);
function candidate(item, activity) {
  return { item, activity, ms: timestamp(activity) ?? -Infinity, ...representative(item) };
}

function prefer(best, member) {
  if (!best || member.rank < best.rank || (member.rank === best.rank && recentFirst(member, best) < 0)) return member;
  return best;
}

// Rank on the complete membership, independent of the current search and
// filters. If no meaningful title exists, the latest member wins the tie.
// Generated labels use stable English fallbacks for search and sorting, not
// the App's transient language. Never interpret a project/title as a key.
function searchNames(descriptor, client) {
  if (descriptor.nameKey === "client") return [client, clientDisplayLabel(client)];
  const out = [descriptor.name];
  if (descriptor.nameKey === "unlinked") out.push("未关联对话的本地图片");
  else if (descriptor.nameKey === "untitled") out.push("未命名对话");
  else if (descriptor.nameKey === "dated" && Number.isFinite(descriptor.nameMs)) {
    const date = new Date(descriptor.nameMs);
    out.push(
      `${date.getMonth() + 1}月${date.getDate()}日的对话`,
      `${date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}的对话`,
      `Conversation on ${date.toLocaleDateString("en", { month: "long", day: "numeric" })}`,
    );
  }
  return out;
}

function nodeName({ kind, client, conversationId, name }, best, resolveTitle) {
  if (kind === "custom") return { name: label(name) };
  if (kind === "client") return { nameKey: "client", name: label(clientDisplayLabel(client)) };
  if (kind === "unlinked") return { nameKey: "unlinked", name: "Unlinked local images" };
  const alias = resolveTitle?.(conversationId, client);
  if (alias) return { name: alias, alias };
  if (best?.text) return { name: best.text };
  if (!Number.isFinite(best?.ms)) return { nameKey: "untitled", name: "Untitled conversation" };
  const date = new Date(best.ms);
  return { nameKey: "dated", nameMs: best.ms, name: "Conversation " + (date.getMonth() + 1) + "/" + date.getDate() };
}

function facets(item, args) {
  return (!args.project || item.projects.some(p => p.trim() && p === args.project)) &&
    (!args.tag || item.tags.some(t => fold(t) === fold(args.tag))) &&
    (!args.noteStatus || item.noteStatus === args.noteStatus);
}

function assignedFolder(doc, client, conversationId) {
  return doc.folders.get(getFolderAssignment(doc, conversationId, client)) ?? null;
}

const hasRootMovedForClient = (doc, client) => doc.rootMoved.has(client);

function hasHostCustomFolders(doc, client) {
  for (const folder of doc.folders.values()) if (folder.parentClient === client) return true;
  return false;
}

function hostPresent(catalog, doc, client, hostClient) {
  return client === hostClient || hasHostCustomFolders(doc, client) ||
    Object.values(catalog.index.items).some(item => indexedClients(item).includes(client));
}

// One corresponding test for a host rollup and a search inside that host.
// Incomplete notes cannot prove that their images were moved out.
function inClientTree(client, item, links, foldersDoc) {
  if (!links) return indexedClients(item).includes(client);
  if (links.unlinkedClients.has(client)) return true;
  for (const conversation of links.conversations.values()) {
    if (conversation.client !== client) continue;
    const folder = assignedFolder(foldersDoc, client, conversation.conversationId);
    if (!folder || folder.parentClient === client) return true;
  }
  return false;
}

function inNode(node, item, links, foldersDoc) {
  if (node.kind === "root") return true;
  if (node.kind === "client") return hasRootMovedForClient(foldersDoc, node.client)
    ? inClientTree(node.client, item, links, foldersDoc) : indexedClients(item).includes(node.client);
  if (node.kind === "custom") {
    if (links) for (const { client, conversationId } of links.conversations.values()) {
      if (getFolderAssignment(foldersDoc, conversationId, client) === node.folderId) return true;
    }
    return false;
  }
  if (node.kind === "conversation") return links?.conversations.has(sessionKey(node.client, node.conversationId));
  return links?.unlinkedClients.has(node.client);
}

function folders(state, catalog, node, args, { hostClient, hostConversationId, tokens }, resolveTitle, foldersDoc) {
  if (node.kind === "custom" && !foldersDoc.folders.has(node.folderId)) return { rows: [], present: false };
  const present = node.kind !== "client" || hostPresent(catalog, foldersDoc, node.client, hostClient);
  const buckets = new Map(), custom = new Map();
  const hasImageFacets = Boolean(args.project || args.tag || args.noteStatus || args.client);
  const clientFacet = args.client && fold(args.client.trim());
  const accepts = client => (!node.client || node.client === client) && (!args.client || clientFacet === fold(client));
  const searching = tokens.length > 0;
  function bucket(descriptor) {
    const identity = nodeIdentity(descriptor);
    let row = buckets.get(identity);
    if (!row) {
      row = { identity, ...descriptor, members: new Map() };
      buckets.set(identity, row);
    }
    return row;
  }
  // Folders exist independently of their images. Host folders also keep
  // otherwise empty host inboxes reachable from the root.
  for (const folder of foldersDoc.folders.values()) {
    const { parentClient } = folder;
    if (node === root && parentClient) bucket({ kind: "client", client: parentClient });
    if (node === root ? parentClient === null || searching : node.client === parentClient) {
      custom.set(folder.id, bucket({ ...customDescriptor(folder), name: folder.name, conversations: new Set() }));
    }
  }
  function add(row, item, activity, visible, session) {
    // A SHA can belong to many conversations in one folder. Its latest
    // membership supplies the activity, but it gets only one cover and vote.
    if (visible && session) row.conversations.add(session);
    const member = candidate(item, activity);
    row.best = prefer(row.best, member);
    if (!visible) return;
    const previous = row.members.get(item.sha256);
    if (previous && previous.ms >= member.ms) return;
    if (!row.sha256 || row.sha256 > item.sha256) row.sha256 = item.sha256;
    row.lead = prefer(row.lead, member);
    row.members.set(item.sha256, member);
  }
  for (const item of Object.values(catalog.index.items)) {
    const links = catalog.links.get(item.sha256);
    const visible = facets(item, args);
    if (node === root) {
      for (const client of links?.clients ?? indexedClients(item)) {
        if (!accepts(client)) continue;
        const row = bucket({ kind: "client", client });
        if (inClientTree(client, item, links, foldersDoc)) add(row, item, item.lastSeenAt, visible);
      }
      if (!searching && !custom.size) continue;
    }
    if (!links) continue;
    if (node.kind === "client" || (node === root && searching)) {
      for (const client of links.unlinkedClients) {
        if (accepts(client)) add(bucket({ kind: "unlinked", client }), item, item.lastSeenAt, visible);
      }
    }
    for (const [session, { client, conversationId, activity }] of links.conversations) {
      if (!accepts(client)) continue;
      const assigned = assignedFolder(foldersDoc, client, conversationId);
      if (node.kind === "custom") {
        if (assigned?.id !== node.folderId) continue;
      } else {
        if (node.kind === "client" && assigned?.parentClient === null) continue;
        const folder = custom.get(assigned?.id);
        if (folder) add(folder, item, activity, visible, session);
        if (!searching && (node === root || assigned)) continue;
      }
      add(bucket({ kind: "conversation", client, conversationId, assigned }), item, activity, visible);
    }
  }
  const rows = [];
  for (const row of buckets.values()) {
    const { kind, client, conversationId, assigned } = row;
    if (!row.members.size && (hasImageFacets || !(kind === "custom" || (kind === "client" && !searching)))) continue;
    const members = [...row.members.values()].sort(recentFirst);
    const activity = members.length && members[0].ms !== -Infinity ? members[0].activity : null;
    const descriptor = nodeName(row, row.best, resolveTitle);
    const { name } = descriptor;
    if (tokens.length) {
      const names = searchNames(descriptor, client);
      if (conversationId) names.push(conversationId);
      const fields = names.map(fold);
      if (!tokens.every(token => fields.some(field => field.includes(token)))) continue;
    }
    const chosen = row.lead ? [row.lead.item] : [];
    for (const { item } of members) {
      if (chosen.length === 4) break;
      if (item !== row.lead.item) chosen.push(item);
    }
    const entry = {
      kind, client, ...descriptor, group: kind === "unlinked" || kind === "custom" ? kind : kind + "s", activity, count: members.length,
      nodeId: issue(state, row, row.lead?.item.sha256), covers: chosen.map(cover),
      ...(kind === "custom" && { parentClient: row.parentClient, conversationCount: row.conversations.size }),
      ...(kind === "client" && { current: client === hostClient }),
      ...(conversationId && { conversationId, shortId: catalog.shortIds.get(conversationId),
        inCustomFolder: Boolean(assigned),
        ...(assigned && { parentFolderNodeId: issue(state, customDescriptor(assigned)) }),
        current: client === hostClient && conversationId === hostConversationId }),
    };
    rows.push({ name, count: entry.count, activity, identity: row.identity, sha256: row.sha256, entry });
  }
  return { rows, present };
}

function images(catalog, node, args, { conversationId, conversationClient, tokens, deep }, foldersDoc) {
  const rows = [];
  const clientFacet = args.client && fold(args.client.trim());
  const key = conversationId && sessionKey(conversationClient, conversationId);
  let intersection = 0, best;
  if (key && !catalog.counts.has(key)) return { rows, intersection, best };
  for (const item of Object.values(catalog.index.items)) {
    const links = catalog.links?.get(item.sha256);
    // CURRENT and a conversation node both select exactly one session.
    // Do not rebuild a potentially large legacy session key per image.
    const conversation = key && links?.conversations.get(key);
    if (key ? !conversation : !inNode(node, item, links, foldersDoc)) continue;
    intersection++;
    if (node.kind === "conversation") best = prefer(best, candidate(item, conversation.activity));
    if (!facets(item, args) || (args.client && !indexedClients(item).some(c => fold(c) === clientFacet))) continue;
    const { tier, missing } = classifyMetadata(item, tokens);
    if (tier === 4 && !deep) continue;
    rows.push({ sha256: item.sha256, item, tier, missing, conversationActivity: conversation?.activity });
  }
  return { rows, intersection, best };
}

function brief({ item, conversationActivity, hit }) {
  const header = cover(item);
  return { ...header, browserPreviewEligible: header.nativePreviewEligible, noteStatus: item.noteStatus,
    firstSeenAt: item.firstSeenAt, lastSeenAt: item.lastSeenAt, fileMtime: item.fileMtime, seenCount: item.seenCount,
    ...(conversationActivity !== undefined && { conversationActivity }), ...(hit && { hit }) };
}

function imageRow(row) {
  const { item } = row;
  const { userTitle, aiTitle, summary, tags, projects, clients, originalNames } = item;
  return { ...brief(row), title: title(item), userTitle, aiTitle, summary, tags, projects, clients, originalNames };
}

// Overview and compact rows omit the source fields. Rank before truncation:
// "image.png" can be a literal title, and a later filename may be meaningful.
export function pillNameHint({ sha256, userTitle, aiTitle, originalNames }) {
  const hint = resolvePillName({ sha256, userTitle, aiTitle, originalNames });
  return { nameKind: hint.nameKind, title: compactTitle(hint.title),
    ...(hint.filenameTitle === true && { filenameTitle: true }) };
}

function terseImageRow(row, compact) {
  const fields = brief(row);
  fields.title = title(row.item);
  fields.pillNameHint = pillNameHint(row.item);
  if (compact) {
    fields.title = compactTitle(fields.title);
    // Even otherwise valid v1 timestamps can have unbounded fractional digits.
    for (const key of ["firstSeenAt", "lastSeenAt", "fileMtime", "conversationActivity"]) {
      if (fields[key]?.length > 64) {
        const ms = timestamp(fields[key]);
        fields[key] = ms === null ? null : new Date(ms).toISOString();
      }
    }
  }
  return fields;
}

// Sort unique images once; inserting in that order sorts every bucket.
// Only immutable index and query data are shared. Each occurrence owns its scan
// position, slice boundary and selection as a distinct display row.
function projectRows(rows) {
  sortRows(rows, { sortBy: "firstSeenAt", order: "desc" });
  const buckets = new Map();
  for (const row of rows) {
    const names = new Set(row.item.projects.filter(p => p.trim()));
    if (!names.size) names.add(null);
    for (const name of names) {
      let bucket = buckets.get(name);
      if (!bucket) {
        // A truncated label (including the literal "Unassigned") is not an ID.
        bucket = {
          groupKey: name === null ? "unassigned" : sha256Buffer(JSON.stringify(name)),
          groupLabel: name === null ? "Unassigned" : label(name), rows: [],
        };
        buckets.set(name, bucket);
      }
      bucket.rows.push({ ...row, groupKey: bucket.groupKey, groupLabel: bucket.groupLabel });
    }
  }
  const names = [...buckets.keys()].sort((a, b) => {
    if (a === null || b === null) return a === null ? 1 : -1;
    return collator.compare(a, b) || orderKey(a, b);
  });
  return names.flatMap(name => buckets.get(name).rows);
}

function albumRow(page, row, compact = false) {
  const { item, value, hit } = row;
  let { groupKey = null, groupLabel = null } = row;
  if (page.groupBy === "size") [groupKey, groupLabel] = sizeBuckets[sizeRank(item.bytes)];
  // Days are local to the browser, not the server. No UTC day grouping.
  const sortMs = ["firstSeenAt", "lastSeenAt", "fileMtime", "project"].includes(page.sortBy) ? value : null;
  return { ...terseImageRow(row, compact), groupKey, groupLabel, sortMs,
    ...(hit && { hit: { ...hit } }) };
}

function options(args, { client: hostClient, conversationId: hostConversationId }) {
  const { view = "images", scope = "conversation", nodeId = "root", groupBy,
    order = groupBy === "project" ? "asc" : "desc" } = args;
  const folder = view === "folders";
  if (groupBy && (scope !== "all" || view !== "images" || args.nodeId !== undefined)) invalid("Groups require all images without a node");
  if (groupBy === "project" && order !== "asc") invalid("Project groups are ascending");
  const sorts = groupBy ? albumSorts[groupBy] : folder ? folderSorts : imageSorts;
  const sortBy = args.sortBy ?? (groupBy ? sorts[0] : folder ? "activity" : "lastSeenAt");
  // Clearing the App search also disables deep scanning, even if the
  // selected search mode is still "all".
  const tokens = queryTokens(args.query), deep = args.searchIn === "all" && tokens.length > 0;
  if (!sorts.includes(sortBy)) invalid("sortBy does not apply to view");
  if (scope !== "all" && (folder || args.nodeId !== undefined)) invalid("Browsing nodes requires scope: all");
  if (folder && args.searchIn === "all") invalid("Detailed search requires an image query");
  if (args.refresh && args.snapshotId) invalid("Start refresh without a snapshot");
  const identity = JSON.stringify([hostClient, hostConversationId, view, scope, nodeId, groupBy, order, sortBy, tokens, deep,
    args.project, args.client, args.tag, args.noteStatus]);
  return { scope, nodeId, folder, groupBy, sortBy, order, tokens, deep, identity, hostClient, hostConversationId };
}

async function freeze(vault, args, page, signal) {
  const { state, scope, nodeId, folder, groupBy, sortBy, deep, hostClient, hostConversationId } = page;
  const node = nodeId === "root" ? root : touchNode(state, nodeId);
  if (!node || (folder && !["root", "client", "custom"].includes(node.kind))) invalid("Unknown or incompatible node");
  const scoped = scope === "conversation";
  page.conversationClient = scoped ? hostClient : node.client;
  page.conversationId = scoped ? hostConversationId : node.conversationId;
  if (sortBy === "conversationActivity" && !scoped && !page.conversationId) invalid("Requires a conversation");
  const data = page.data = { conversationScoped: scoped && !!hostConversationId };
  const folderSensitive = folder || scoped || ["client", "conversation", "custom"].includes(node.kind);
  const foldersDoc = folderSensitive && appFolders(vault);
  if (folderSensitive) {
    page.folderIdentity = foldersDoc.identity;
    data.folderRevision = foldersDoc.invalid ? null : foldersDoc.revision;
    if (foldersDoc.invalid) data.foldersInvalid = true;
  }
  if (scoped) {
    data.breadcrumbs = conversationPath(state, foldersDoc, hostClient, hostConversationId);
    if (!hostConversationId) return;
  }

  // Plain all/client image lists must not open thousands of unrelated notes
  // before the first deep-search slice. Only membership queries need links.
  let catalog;
  if (folder || page.conversationId || node.kind === "unlinked" || node.kind === "custom" ||
      (node.kind === "client" && hasRootMovedForClient(foldersDoc, node.client)) || (args.refresh && !groupBy && node === root)) {
    catalog = await catalogFor(vault, state, args.refresh, signal);
  } else {
    // An album refresh must not do an association scan and then read each
    // note again for search. Invalidate cached links; rebuild them on demand.
    if (args.refresh) invalidate(state);
    const rev = revision(vault, state);
    catalog = rev.version !== "missing" && state.catalog?.stamp === rev.stamp ? state.catalog :
      { index: raw(vault, state, rev.version, false), stamp: rev.stamp, aliasIdentity: rev.aliases,
        folderIdentity: rev.folders, catalogRev: state.catalogRev };
  }
  signal?.throwIfAborted();
  page.stamp = catalog.stamp;
  page.catalogRev = catalog.catalogRev;
  page.aliasIdentity = catalog.aliasIdentity;
  if (folderSensitive) {
    // A retried async scan may have observed a different companion than
    // the one that selected the membership strategy and CURRENT path.
    if (catalog.folderIdentity !== foldersDoc.identity) fail("SNAPSHOT_EXPIRED");
    page.folderIdentity = catalog.folderIdentity;
  }
  let resolveTitle;
  if (folder || node.kind === "conversation") {
    const aliases = appAliases(vault, catalog.aliasIdentity);
    data.aliasRevision = aliases.revision;
    resolveTitle = (id, client) => getAlias(aliases, id, client);
  }
  if (catalog.links) data.unresolvedCount = catalog.unresolvedCount;
  // An issued node outlives an edit. Only unfiltered membership may
  // invalidate a breadcrumb; an empty facet/search result is not proof.
  if (folder) {
    data.breadcrumbs = breadcrumbs(state, node, foldersDoc);
    const { rows, present } = folders(state, catalog, node, args, page, resolveTitle, foldersDoc);
    page.rows = rows;
    if (!present) data.nodeMissing = true;
  } else {
    const { rows, intersection, best } = images(catalog, node, args, page, foldersDoc);
    page.rows = rows;
    if (node.kind === "custom") {
      if (!foldersDoc.folders.has(node.folderId)) data.nodeMissing = true;
    } else if (node !== root && !intersection &&
        !(node.kind === "client" && hostPresent(catalog, foldersDoc, node.client, hostClient))) data.nodeMissing = true;
    // Refresh the membership proof even when filters hide the current lead.
    if (best) node.memberSha = best.item.sha256;
    if (!scoped) data.breadcrumbs = breadcrumbs(state, node, foldersDoc, best, resolveTitle);
  }
  // Both root and host pages render group headers. Mixed search renders
  // a single sorted folder stream, never one stream per group.
  if (groupBy === "project") {
    page.rows = projectRows(page.rows);
    if (deep) page.decisions = new Map();
  } else sortRows(page.rows, page);
  if (folder) {
    data.groupCounts = { custom: 0, clients: 0, conversations: 0, unlinked: 0 };
    for (const { entry } of page.rows) data.groupCounts[entry.group]++;
  }
  if (!deep) page.scanned = page.matched = page.rows.length;
}

// Even a bounded string can be a V8 slice of the entire observation (notably
// an exact 120-byte match). Copy only the final, bounded values we retain.
const detached = s => Buffer.from(s, "utf8").toString("utf8");
function findHit(note, page, row) {
  const { match, hit } = matchObservations(note.observations, page.tokens, row.missing,
    { client: page.conversationClient, conversationId: page.conversationId });
  if (!hit) return { match };
  const { obs, text } = hit;
  return { match, hit: { id: detached(label(obs.id)), text: detached(text),
    ...(obs.cropEvidence && { cropEvidence: obs.cropEvidence }) } };
}

function scanRevision(vault, page) {
  const rev = revision(vault, page.state);
  if (page.stamp !== rev.stamp || page.catalogRev !== page.state.catalogRev) fail("SNAPSHOT_EXPIRED");
  return rev;
}

// Deep offsets address candidates, not matches. Retain bounded decisions,
// never document bodies. A previously completed slice is replayable without
// touching disk. Commit only after cancellation and generation checks.
async function scan(vault, page, offset, limit, signal) {
  if (offset > page.scanned) invalid("Follow nextOffset when scanning notes");
  const rows = page.rows;
  if (offset === rows.length) return [];
  if (offset === page.scanned) {
    const pending = new Set(scanRevision(vault, page).pending);
    const budget = slice(), decisions = [];
    let matched = 0, skipped = 0;
    for (let i = offset; i < rows.length && i - offset < maxNotes && matched < limit && !full(budget); i++) {
      const row = rows[i];
      let decision = page.decisions?.get(row.sha256);
      if (!decision) {
        let note;
        if (pending.has(row.sha256)) budget.notes++;
        else note = await readNote(vault, row.item, budget, signal, !!page.decisions);
        if (note === defer) break;
        // Preserve completed reads across a cancelled slice without advancing
        // its frontier or counters. Charge an unreadable SHA at its first row.
        decision = note ? findHit(note, page, row) : { match: row.tier !== 4, skippedAt: i };
        page.decisions?.set(row.sha256, decision);
        signal?.throwIfAborted();
      }
      if (decision.skippedAt === i) skipped++;
      if (decision.match) matched++;
      decisions.push({ match: decision.match, hit: decision.hit, index: i });
    }
    signal?.throwIfAborted();
    scanRevision(vault, page);
    // Concurrent reads of the same snapshot can race. Reuse the winner.
    if (page.scanned === offset) {
      const end = offset + decisions.length;
      for (const d of decisions) Object.assign(rows[d.index], d, { end });
      page.scanned = end;
      page.matched += matched;
      page.skipped += skipped;
    }
  }
  return rows.slice(offset, rows[offset].end).filter(row => row.match);
}

// Concurrent continuations at the project scan frontier must share actual
// reads, not just reuse the winner's rows. Each caller paginates separately.
async function searchRows(vault, page, offset, limit, signal) {
  if (!page.decisions || offset !== page.scanned) return scan(vault, page, offset, limit, signal);
  signal?.throwIfAborted();
  let flight = page.flight;
  if (flight?.controller.signal.aborted) {
    // A full read may be awaiting its final bytes or handle.close(). Let
    // it cache the decision before a retry touches the same frontier.
    try { await flight.promise; } catch { /* cancelled request */ }
    return searchRows(vault, page, offset, limit, signal);
  }
  if (!flight || flight.offset !== offset) {
    const controller = new AbortController();
    page.flight = flight = { offset, controller, users: 0 };
    flight.promise = scan(vault, page, offset, limit, controller.signal).finally(() => {
      if (page.flight === flight) page.flight = null;
      // A cancelled project scan can finish a decision after its last
      // subscriber has gone. Account for it without extending the TTL.
      if (controller.signal.aborted && snapshots.get(page.snapshotId) === page) retain(page, false);
    });
  }
  return subscribe(flight, signal);
}

function retain(page, renew = true) {
  const id = page.snapshotId, now = limits.monotonicNow();
  expireSnapshots(now);
  // Never resurrect an evicted library or a stalled continuation, even
  // if the same library has since been reopened.
  if (libraries.get(page.vault) !== page.state || (page.touched !== undefined && snapshots.get(id) !== page)) {
    if (renew) fail("SNAPSHOT_EXPIRED");
    return;
  }
  // Deep scans can grow a snapshot on each page. Check the new estimate
  // *before* sacrificing any healthy snapshots for this candidate.
  const bytes = !page.deep && page.bytes !== undefined ? page.bytes : estimateSnapshotBytes(page);
  if (!renew && bytes === page.bytes) return;
  snapshots.delete(id);
  if (limits.maxSnapshots < 1 || bytes > limits.maxSnapshotBytes) return;
  let total = bytes;
  for (const other of snapshots.values()) total += other.bytes;
  for (const [key, other] of snapshots) {
    if (snapshots.size < limits.maxSnapshots && total <= limits.maxSnapshotBytes) break;
    snapshots.delete(key);
    total -= other.bytes;
  }
  page.bytes = bytes;
  if (renew) page.touched = now;
  snapshots.set(id, page);
}

// paginate owns the wire budget, including the actual escaped JSON-RPC id.
export async function listCatalog(vault, args, host, signal, paginate) {
  signal?.throwIfAborted();
  const opts = options(args, host);
  const { offset = 0, limit = opts.folder ? 24 : 48 } = args;
  expireSnapshots(limits.monotonicNow());
  const snapshotId = args.snapshotId ?? key();
  let page = snapshots.get(snapshotId);
  if (args.snapshotId) {
    if (!page) fail("SNAPSHOT_EXPIRED");
    if (page.vault !== vault.physicalKey || opts.identity !== page.identity) invalid("Snapshot context mismatch");
    if (library(vault) !== page.state) fail("SNAPSHOT_EXPIRED");
  } else {
    page = { ...opts, snapshotId, vault: vault.physicalKey, state: library(vault), rows: [], scanned: 0, matched: 0, skipped: 0 };
  }
  // Pin each caller separately: two continuations can share the same page
  // and one can finish or be cancelled while the other is still reading.
  const request = { page };
  page.state.active.add(request);
  let output;
  try {
    if (!args.snapshotId) await freeze(vault, args, page, signal);
    output = await deliver(vault, page, offset, limit, signal, paginate);
    return output;
  } finally {
    const { state } = page;
    state.active.delete(request);
    if (libraries.get(page.vault) === state) {
      if (!output && page.deep && snapshots.get(snapshotId) === page) retain(page, false);
      pruneNodes(state, page.nodeId, output);
      enforceLibraryBudget(page.vault);
    }
  }
}

async function deliver(vault, page, offset, limit, signal, paginate) {
  const { snapshotId } = page;
  const rows = page.deep ? await searchRows(vault, page, offset, limit, signal) : page.rows;
  signal?.throwIfAborted();
  vault.assertNoDeletePending();
  if (readGenerations(vault.root).deleteGen !== page.state.deleteGen) fail("SNAPSHOT_EXPIRED");
  // Ordinary pages intentionally freeze index membership, but must never
  // replay an obsolete title, folder assignment or its CAS revision.
  if (page.aliasIdentity !== undefined && page.aliasIdentity !== aliasIdentity(vault.root)) fail("SNAPSHOT_EXPIRED");
  if (page.folderIdentity !== undefined && page.folderIdentity !== folderIdentity(vault.root)) fail("SNAPSHOT_EXPIRED");
  const data = { ...page.data, snapshotId, offset, total: page.matched, nextOffset: null,
    scanned: page.scanned, totalCandidates: page.rows.length, scanComplete: page.scanned === page.rows.length,
    skipped: page.skipped };
  const next = paginate(data, rows, page.deep ? 0 : offset, limit,
    page.folder ? row => row.entry : page.groupBy ? row => albumRow(page, row) : imageRow,
    page.folder ? ({ entry }) => ({ ...entry, covers: [], conversationId: undefined, shortId: undefined }) :
      page.groupBy ? row => albumRow(page, row, true) : row => terseImageRow(row, true));
  if (page.deep) {
    const end = next === null ? page.rows[offset]?.end : rows[next].index;
    data.nextOffset = end < page.rows.length ? end : null;
  } else data.nextOffset = next;
  // An external deletion can race projection of this page's record IDs.
  if (readGenerations(vault.root).deleteGen !== page.state.deleteGen) fail("SNAPSHOT_EXPIRED");
  retain(page);
  return data;
}
