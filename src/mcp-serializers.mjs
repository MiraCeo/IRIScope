// UTF-8 bounded model projections. Delivery keeps the original rows, never
// a compact manifest, for output review and exact-pixel evidence.
import path from "node:path";
import { computeHeaderPlan } from "./canvas-pack.mjs";
import { IndexQueries, scanIndex } from "./index-query.mjs";
import { cleanUnicode, truncateUtf8Safe } from "./shared.mjs";
import { SHEET_HEADER_HEIGHT } from "./sheet.mjs";
import { releaseStatus } from "./vault.mjs";

export const MAX_INLINE_BYTES = 8000;
const DEFAULT_INDEX_SCAN = new IndexQueries().scan;

// Never turn a valid filesystem address into a different one by stripping
// characters. Preserve clean addresses verbatim; withhold unusable ones.
const PATH_FIELDS = new Set(["vaultDir", "indexPath", "blobPath", "notePath", "fullPath",
  "overviewPath", "outputPath", "cropsDir", "path"]);

export function modelJson(payload) {
  return JSON.stringify(payload, (key, value) => {
    // Unknown extension keys must not overwrite valid ones after cleanup.
    // Known dynamic keys (byClient) are normalized at aggregation time.
    if (cleanUnicode(key) !== key) return undefined;
    if (typeof value !== "string") return value;
    const cleaned = cleanUnicode(value);
    return cleaned !== value && PATH_FIELDS.has(key) ? null : cleaned;
  });
}

// Always measure the serialized form: escaping can expand even an ASCII string.
function fit(value, maxBytes) {
  try {
    const text = modelJson(value);
    return text && Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  } catch {
    return null; // e.g. excessive nesting
  }
}

function largestPage(length, build, maxBytes) {
  let lo = 0;
  let hi = Math.min(length, maxBytes); // even a one-byte item needs space
  let best = null;
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2);
    const text = fit(build(n), maxBytes);
    if (text) {
      best = text;
      lo = n + 1;
    } else {
      hi = n - 1;
    }
  }
  return best;
}

function includeField(payload, object, key, value, cap = MAX_INLINE_BYTES) {
  if (value === undefined) return false;
  const previous = object[key];
  object[key] = value;
  if (fit(payload, cap)) return true;
  if (previous === undefined) delete object[key];
  else object[key] = previous;
  return false;
}

const SCOPE_DETAILS = ["verifiedAreaRatio", "verifiedScopeSource"];

// Preserve a suffix of complete observations before metadata. Only shorten
// a body when even the latest observation on its own would exceed the budget.
function serializeNoteRead(payload, cap, fullPath) {
  const { note, sha256, shortId, noteStatus } = payload;
  const rows = note.observations;
  const frame = {
    truncated: true, sha256, shortId, noteStatus, notePath: fullPath,
    ...(payload.verifiedScope !== undefined && { verifiedScope: payload.verifiedScope }),
    ...(payload.lockReleased === false && {
      lockReleased: false, lockRecovery: payload.lockRecovery, retryable: false,
    }),
  };
  const includeScopeDetails = target => {
    for (const key of SCOPE_DETAILS) includeField(target, target, key, payload[key], cap);
  };
  const build = n => ({
    ...frame, omittedObservations: rows.length - n,
    note: { observations: rows.slice(rows.length - n) },
  });
  const latest = rows.at(-1);
  const minimal = latest && { id: latest.id, level: latest.level, region: latest.region, cropEvidence: latest.cropEvidence, text: "",
    textTruncated: true, originalTextBytes: Buffer.byteLength(latest.text ?? "") };
  if (!fit({ ...build(0), note: { observations: latest ? [minimal] : [] } }, cap) && typeof sha256 === "string") {
    frame.notePath = "notes/" + sha256.slice(0, 2) + "/" + sha256 + ".json";
    frame.relativeToVault = true;
  }
  const page = largestPage(rows.length, build, cap);
  if (!page) return null;
  const result = JSON.parse(page);
  if (rows.length && !result.note.observations.length) {
    const { id, level, region, cropEvidence, text } = latest;
    if (typeof text === "string") {
      const row = { id, level, region, cropEvidence, text };
      const one = build(0);
      one.omittedObservations--;
      one.note.observations = [row];
      const whole = fit(one, cap);
      if (!whole) Object.assign(row, minimal);
      includeScopeDetails(one);
      if (whole) return modelJson(one);
      if (fullPath && !one.relativeToVault) includeField(one, one, "fullPath", fullPath, Math.floor(cap / 2));
      const shortened = largestPage(Math.min(row.originalTextBytes, cap), n => {
        row.text = truncateUtf8Safe(text, n);
        return one;
      }, cap);
      if (shortened) return shortened;
    }
  }
  includeScopeDetails(result);
  if (!result.relativeToVault && fullPath) includeField(result, result, "fullPath", fullPath, cap);
  if (note.sources?.length) {
    const sourcePage = largestPage(note.sources.length, n => ({
      ...result, omittedSources: note.sources.length - n,
      note: { ...result.note, sources: note.sources.slice(note.sources.length - n) },
    }), cap);
    if (sourcePage) Object.assign(result, JSON.parse(sourcePage));
  }
  for (const [key, value] of Object.entries(note)) {
    if (key !== "sources" && key !== "observations") includeField(result, result.note, key, value, cap);
  }
  return modelJson(result);
}

export function serializeBoundedJson(payload, maxBytes = MAX_INLINE_BYTES, fallbackPath = null) {
  const cap = Number.isInteger(maxBytes) ? Math.min(maxBytes, MAX_INLINE_BYTES) : MAX_INLINE_BYTES;
  const complete = fit(payload, cap);
  if (complete) return complete;

  const summary = { truncated: true, ...fields(payload, COMMIT_FIELDS) };
  const fullPath = fallbackPath || payload?.notePath || payload?.indexPath;
  if (typeof fullPath === "string" && fit({ ...summary, fullPath }, cap)) summary.fullPath = fullPath;

  if (Array.isArray(payload?.items)) {
    const items = payload.items;
    const page = largestPage(items.length, (n) => ({
      ...payload, ...summary, showing: n, omittedCount: items.length - n, items: items.slice(0, n),
    }), cap);
    if (page) return page;
    summary.omittedCount = items.length;
  }

  if (Array.isArray(payload?.note?.observations)) {
    const read = serializeNoteRead(payload, cap, fullPath);
    if (read) return read;
    summary.omittedObservations = payload.note.observations.length;
  }

  // Prefer exact omission counts over a path that no longer fits. Never return a partial path.
  const small = fit(summary, cap);
  if (small) return small;
  delete summary.fullPath;
  return fit(summary, cap) ?? fit(fields(payload, COMMIT_FIELDS), cap) ?? (cap >= 2 ? "{}" : "0");
}

// Keep every file and original region, including slot ownership on packed sheets.
export function serializeCrops(result, cropsDir) {
  if (result.count === 1) {
    const single = fit(result, MAX_INLINE_BYTES);
    if (single) return single;
  }
  const crops = result.crops.map(entry => {
    const file = path.basename(entry.outputPath);
    if (entry.packed && Array.isArray(entry.packedRegions)) {
      return {
        file, packed: true, pixelExact: entry.pixelExact, size: entry.size,
        packedRegions: entry.packedRegions.map(({ slot, readId, label, region, dst }) => ({
          slot, ...(readId ? { readId } : {}), ...(label ? { label } : {}), region, ...(dst ? { dst } : {}),
        })),
      };
    }
    const { readId, region, label } = entry;
    return { file, ...(readId ? { readId } : {}), region, ...(label ? { label } : {}) };
  });
  const { idMode, ...metadata } = result;
  const compact = { ...metadata, ...(idMode ? { idMode } : {}), cropsDir, crops };
  let text = fit(compact, MAX_INLINE_BYTES);
  if (text) return text;
  const regions = crops.flatMap(c => c.packedRegions ?? [c]);
  if (regions.some(r => r.label)) {
    for (const r of regions) delete r.label;
    compact.labelsOmitted = true;
    text = fit(compact, MAX_INLINE_BYTES);
    if (text) return text;
  }
  compact.cropsDir = "crops";
  compact.relativeToVault = true;
  text = fit(compact, MAX_INLINE_BYTES);
  if (text) return text;
  if (regions.some(r => r.dst)) {
    // Preserve the only locator for tiles too narrow for even a 1x ID
    // (4px padding per side, 5px glyphs with a 1px gap).
    const headerless = [];
    for (const r of regions) {
      if (r.dst && r.readId && r.dst.w - 8 < String(r.readId).length * 6 - 1) headerless.push(r);
      else delete r.dst;
    }
    compact.dstOmitted = true;
    if (headerless.length) {
      text = fit(compact, MAX_INLINE_BYTES);
      if (text) return text;
      for (const r of headerless) delete r.dst;
    }
    text = fit(compact, MAX_INLINE_BYTES);
    if (text) return text;
  }
  return finishManifest({
    ...fields(compact, ["idMode", "count", "packed", "regionCount", "crops", "cropsDir", "relativeToVault",
      "labelsOmitted", "dstOmitted", ...COMMIT_FIELDS, "sha256", "shortId", "originalSize"]),
    truncated: true,
  }, result);
}

// One diff canvas, with two ordered source identities. Clone everything we
// edit: evidence is checked against the full manifest after stdout succeeds.
function compactDiffSheet(result) {
  if (result.sheets?.length !== 1) throw new Error("Invalid sheet manifest");
  const original = result.sheets[0];
  const sheet = {
    ...original, before: { ...original.before }, after: { ...original.after },
    packedDiffRegions: original.packedDiffRegions.map(row => ({ ...row })),
    diffBoxes: original.diffBoxes.map(box => ({ ...box })),
  };
  const out = { ...result, sheets: [sheet], titlesOmitted: true };
  const entries = [sheet.before, sheet.after, ...sheet.packedDiffRegions];
  for (const entry of entries) delete entry.title;
  let text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.cropsDir = "crops";
  out.relativeToVault = true;
  sheet.file = path.basename(sheet.outputPath);
  delete sheet.outputPath;
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.detailsOmitted = true;
  delete sheet.orientationNote;
  for (const entry of entries) {
    for (const key of ["date", "size", "noteStatus"]) delete entry[key];
  }
  for (const entry of sheet.packedDiffRegions) {
    if (!entry.dst) continue;
    const header = computeHeaderPlan(entry.slot, entry.region, entry.dst.w, SHEET_HEADER_HEIGHT, { showOrigin: false });
    if (header.mode !== "none") delete entry.dst;
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  // The side still resolves to the original source. Never elide an ID or
  // a matching box for any patch that the model can see on the canvas.
  for (const entry of sheet.packedDiffRegions) {
    delete entry.sha256;
    delete entry.ref;
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  const packed = new Set(sheet.packedDiffRegions.map(row => row.diffId));
  for (let i = sheet.diffBoxes.length - 1; i >= 0; i--) {
    if (packed.has(sheet.diffBoxes[i].id)) continue;
    sheet.diffBoxes.splice(i, 1);
    out.diffBoxesOmitted = true;
    text = fit(out, MAX_INLINE_BYTES);
    if (text) return text;
  }

  for (const entry of sheet.packedDiffRegions) delete entry.dst;
  delete sheet.before.sha256;
  delete sheet.after.sha256;
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  const compact = {
    ...fields(out, ["mode", "grid", "count", "sheets", "cropsDir", "relativeToVault", "titlesOmitted",
      "detailsOmitted", "diffBoxesOmitted", ...COMMIT_FIELDS]),
    truncated: true,
  };
  if (!fit(compact, MAX_INLINE_BYTES)) throw new Error("Invalid sheet manifest");
  return finishManifest(compact, result);
}

// Never truncate a sheet by dropping images: read IDs, refs and paths must
// still identify every occurrence. Keep the original rows for delivery review.
export function serializeSheet(result, vaultDir, cropsDir) {
  let text = fit(result, MAX_INLINE_BYTES);
  if (text) return text;
  if (result.grid === "diff") return compactDiffSheet(result);

  const entries = [];
  function withoutTitle({ title, ...entry }) {
    entries.push(entry);
    return entry;
  }
  const sheets = result.sheets.map(sheet => {
    if (sheet.standalone) return withoutTitle(sheet);
    const key = sheet.packedRegions ? "packedRegions" : "slots";
    return { ...sheet, [key]: sheet[key].map(withoutTitle) };
  });
  const out = { ...result, sheets, titlesOmitted: true };
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.relativeToVault = true;
  out.cropsDir = path.relative(vaultDir, cropsDir);
  for (const sheet of sheets) {
    if (sheet.standalone) {
      const blob = path.isAbsolute(sheet.blobPath) ? path.relative(vaultDir, sheet.blobPath) : sheet.blobPath;
      sheet.blobPath = blob.split(path.sep).join("/");
    } else {
      sheet.file = path.basename(sheet.outputPath);
      delete sheet.outputPath;
    }
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.detailsOmitted = true;
  const headerless = [];
  for (const entry of entries) {
    for (const key of ["date", "size", "noteStatus", "reason"]) delete entry[key];
    if (!entry.dst) continue;
    const header = computeHeaderPlan(entry.readId, entry.region, entry.dst.w, SHEET_HEADER_HEIGHT, { showOrigin: false });
    if (header.mode === "none") headerless.push(entry);
    else delete entry.dst;
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  // The unique ref already identifies the image, even for a 64-digit
  // collision. Prefer the only locator for a narrow tile to a second digest.
  for (const entry of entries) delete entry.sha256;
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;
  if (headerless.length) {
    for (const entry of headerless) delete entry.dst;
    text = fit(out, MAX_INLINE_BYTES);
    if (text) return text;
  }

  // A direct blob is intrinsically cached and never packed. Omitting those
  // redundant flags leaves room for all 25 full-length refs plus recovery.
  for (const sheet of sheets) {
    if (!sheet.standalone) continue;
    delete sheet.cached;
    delete sheet.packed;
  }
  const compact = {
    ...fields(out, ["mode", "grid", "idMode", "count", "matched", "scanned", "skipped", "sheets",
      "cropsDir", "relativeToVault", "titlesOmitted", "detailsOmitted", "nextCursor", ...COMMIT_FIELDS]),
    truncated: true,
  };
  if (!fit(compact, MAX_INLINE_BYTES)) throw new Error("Invalid sheet manifest");
  return finishManifest(compact, result);
}

// A page manifest is indivisible: generic list truncation would lose reading order
// and the ownership boundary between neighboring pages.
export function serializePages(result, vaultDir) {
  const cropsDir = result.cropsDir ?? path.join(vaultDir, "crops");
  const absolute = fit({ ...result, cropsDir }, MAX_INLINE_BYTES);
  if (absolute) return absolute;
  const relative = fit({ ...result, cropsDir: "crops", relativeToVault: true }, MAX_INLINE_BYTES);
  if (relative) return relative;

  // At most 32 generated rows, with bounded integer coordinates and fixed
  // suffixes. Reserve the complete table and recovery flags before adding
  // metadata. Error messages are not bounded by their Unicode point count.
  const compact = {
    layout: "pages", count: result.count, pages: result.pages,
    ...fields(result, COMMIT_FIELDS), truncated: true, cropsDir: "crops", relativeToVault: true,
  };
  for (const key of ["sha256", "pixelExact", "maxNoteLevel", "filePrefix", "scale", "axis", "originalSize",
    "virtualSize", "overlap", "exifOrientation", "strategy", "shortId", "orientationNote"]) {
    includeField(compact, compact, key, result[key]);
  }
  return finishManifest(compact, result);
}

// Never paginate a manifest to fit optional diagnostics. Measure each
// shortened field after JSON escaping, which may expand control characters.
function finishManifest(compact, result) {
  for (const key of ["pendingError", "lockError", "indexError"]) {
    if (result[key]) includeField(compact, compact, key, truncateUtf8Safe(result[key], 160));
  }
  return modelJson(compact);
}

export function serializeOverview(result, vaultDir) {
  if (result.layout === "pages") return serializePages(result, vaultDir);
  let text = fit(result, MAX_INLINE_BYTES);
  if (text) return text;
  const out = { ...result, outputPath: path.relative(vaultDir, result.outputPath), relativeToVault: true };
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  // Preserve the complete ordered manifest, including duplicates and destinations.
  for (const key of ["focusRegions", "unpackedFocusBoxes"]) {
    if (!out[key]?.some(r => r.label !== undefined)) continue;
    out[key] = out[key].map(({ label, ...row }) => row);
    out.labelsOmitted = true;
  }
  if (out.labelsOmitted) {
    text = fit(out, MAX_INLINE_BYTES);
    if (text) return text;
  }
  const compact = {
    ...fields(out, ["sha256", "shortId", "outputPath", "relativeToVault", "layout", "strategy", "composite",
      "focusBand", "focusFallback", "focusFallbackReason", "pixelExact", "maxNoteLevel", "idMode", "originalSize",
      "outputSize", "cached", "overviewRegion", "focusRegions", "unpackedFocusBoxes", "labelsOmitted", ...COMMIT_FIELDS]),
    truncated: true,
  };
  return finishManifest(compact, result);
}

export const COMMIT_FIELDS = Object.freeze([
  "blobPublished", "archiveCommitted", "noteCommitted", "indexUpdated", "pendingRecovery",
  "recovery", "recoveryRequired", "lockReleased", "lockRecovery", "retryable", "deduplicated",
  "renderCompleted", "retryBy", "retryAfterMs",
]);

export function fields(data, keys) {
  return Object.fromEntries(keys.filter(key => data?.[key] !== undefined).map(key => [key, data[key]]));
}

export function needsRecovery(item) {
  return item.indexUpdated === false || item.pendingRecovery || item.lockReleased === false || !!item.recovery;
}

export function inspectReport(vault, results) {
  const items = results.map((item, i) => {
    const ok = !item.error && item.noteCommitted !== false;
    const status = { i, ok, shortId: item.shortId ?? item.sha256?.slice(0, 12) ?? null };
    if (!ok || item.overviewError) status.code = item.code ?? (ok ? "OVERVIEW_FAILED" : "INSPECT_FAILED");
    return { ...item, ...status };
  });
  const count = items.length;
  const failed = items.filter(item => !item.ok).length;
  const succeeded = count - failed;
  const overviewFailed = items.filter(item => item.overviewError).length;
  const partial = succeeded > 0 && (failed > 0 || overviewFailed > 0 || items.some(needsRecovery));
  return { vaultDir: vault.root, count, succeeded, failed, overviewFailed, partial, truncated: false, items };
}

const INSPECT_FACTS = [...COMMIT_FIELDS, "code", "overviewCode"];
const INSPECT_ROUTING = ["noteStatus", "verifiedScope", "fitsLosslessReadFile", "pixelOpsSupported", "maxNoteLevel"];
const INSPECT_PATHS = ["overviewPath", "notePath", "blobPath"];
const INSPECT_PREVIEW = ["overviewLayout", "foldAxis", "foldCount", "pageCount", "bandsOmitted",
  "overviewSize", "overviewStrategy", "overviewCached"];

function inspectSummary(message, code, budget) {
  // A single control character can cost six bytes after JSON escaping.
  const line = cleanUnicode(message ?? "").replace(/[\s\x00-\x1f]+/gu, " ").trim();
  return truncateUtf8Safe(line || code, budget);
}

// No generic pagination: reserve all slots and their routing decisions before
// spending a single byte on paths, extended diagnostics or user metadata.
export function serializeInspect(report) {
  const complete = fit(report, MAX_INLINE_BYTES);
  if (complete) return complete;
  const { vaultDir, items, ...stats } = report;
  // P0: totals and identities are bounded by the 20-slot input limit.
  const out = { ...stats, truncated: true, items: items.map(({ i, ok, shortId }) => ({ i, ok, shortId })) };
  const add = (key, get = item => item[key]) => {
    for (const item of items) includeField(out, out.items[item.i], key, get(item));
  };

  // P1 + P2: shorten summaries together, never at the expense of a later
  // slot's recovery facts or a false-valued routing flag.
  const core = items.map(item => ({
    ...out.items[item.i], ...fields(item, INSPECT_FACTS), ...(item.ok && fields(item, INSPECT_ROUTING)),
  }));
  for (const budget of [64, 16, 4]) {
    for (const item of items) {
      if (!item.ok) core[item.i].error = inspectSummary(item.error, item.code, budget);
      if (item.overviewError) core[item.i].overviewError = inspectSummary(item.overviewError, item.code, budget);
    }
    if (fit({ ...out, items: core }, MAX_INLINE_BYTES)) {
      out.items = core;
      break;
    }
  }
  if (out.items !== core) {
    // Out-of-contract codes or metadata: keep the cap even if the mandatory
    // fields alone cannot fit. Do not spend anything on lower tiers.
    for (const key of [...INSPECT_FACTS, "error", ...INSPECT_ROUTING, "overviewError"]) {
      add(key, item => core[item.i][key]);
    }
    return modelJson(out);
  }

  // P3: retry references and precision first. Never infer preview fields
  // from the original image's dimensions or format.
  add("sha256", item => item.retryBy === "sha256" ? item.sha256 : undefined);
  for (const key of ["pixelExact", "pagesPixelExact"]) add(key);
  add("sha256", item => item.retryBy !== "sha256" ? item.sha256 : undefined);
  const absolute = {
    ...out, vaultDir,
    items: items.map(item => ({ ...core[item.i], ...fields(item, [...INSPECT_PATHS, ...INSPECT_PREVIEW]) })),
  };
  if (fit(absolute, MAX_INLINE_BYTES)) {
    Object.assign(out, absolute);
  } else {
    // Use one path convention across the batch, prioritizing the path
    // indicated by each reading decision over secondary paths.
    const relative = includeField(out, out, "relativeToVault", true);
    const addPath = (key, when) => {
      if (relative) add(key, item => item[key] && when(item) ? path.relative(vaultDir, item[key]) : undefined);
    };
    addPath("overviewPath", () => true);
    addPath("notePath", item => item.noteStatus === "verified-1:1");
    addPath("blobPath", item => item.fitsLosslessReadFile);
    for (const key of INSPECT_PREVIEW) add(key);
    addPath("blobPath", item => !item.fitsLosslessReadFile);
    addPath("notePath", item => item.noteStatus !== "verified-1:1");
    if (!out.items.some(row => INSPECT_PATHS.some(key => row[key]))) delete out.relativeToVault;
  }

  // P4: original image facts and detailed navigation tables.
  for (const key of [
    "bytes", "width", "height", "format", "exifOrientation", "fitsReadFileSize", "isLongStrip",
    "bitDepth", ...SCOPE_DETAILS, "strips", "readingBands", "bandsOmittedReason", "pixelOpsReason", "orientationNote",
  ]) add(key);

  // P5: expand diagnostics only after the entire batch has had a chance.
  for (const key of ["error", "overviewError"]) {
    add(key, item => item[key] ? inspectSummary(item[key], item.code, 240) : undefined);
  }
  for (const key of ["indexError", "lockError", "pendingError", "input"]) {
    add(key, item => item[key] ? truncateUtf8Safe(item[key], 240) : undefined);
  }
  for (const key of [
    "recommendation", "mimeType", "seenCount", "sourcesCount", "fileMtime", "userTitle",
    "aiTitle", "summary", "tags", "projects", "clients", "originalNames", "sources",
  ]) add(key);
  return modelJson(out);
}

export function serializeIndexStats(stats) {
  const text = fit(stats, MAX_INLINE_BYTES);
  if (text) return text;
  // Client names and paths are arbitrary strings. Never show a partial path
  // or silently present a subset of the client counts as the whole vault.
  const { vaultDir, indexPath, byClient, ...totals } = stats;
  const entries = Object.entries(byClient);
  const compact = { ...totals, byClient: {}, omittedClients: entries.length, truncated: true };
  includeField(compact, compact, "vaultDir", vaultDir);
  includeField(compact, compact, "indexPath", indexPath);
  return largestPage(entries.length, n => ({
    ...compact, byClient: Object.fromEntries(entries.slice(0, n)), omittedClients: entries.length - n,
  }), MAX_INLINE_BYTES);
}

// Called only for a row that cannot fit on an otherwise empty page. Keep
// short fields first, then the longest complete list prefixes / summary.
function compactIndexItem(frame, item) {
  const row = { ref: item.ref, truncated: true };
  const payload = { ...frame, items: [row] };
  const long = [];
  for (const [key, value] of Object.entries(item)) {
    if (key === "summary" || Array.isArray(value)) long.push([key, value]);
    else includeField(payload, row, key, value);
  }
  for (const [key, value] of long) {
    if (includeField(payload, row, key, value)) continue;
    const list = Array.isArray(value);
    const partial = largestPage(list ? value.length : Buffer.byteLength(value), n => ({
      ...payload, items: [{ ...row, [key]: list ? value.slice(0, n) : truncateUtf8Safe(value, n, "…") }],
    }), MAX_INLINE_BYTES);
    if (partial) row[key] = JSON.parse(partial).items[0][key];
  }
  return { ...fields(row, Object.keys(item)), truncated: true };
}

export function encodeIndexItem(item) {
  // Don't retain a multi-megabyte summary or list in a snapshot when even
  // the bare row already exceeds the entire allowance for a page.
  const text = fit(item, MAX_INLINE_BYTES) ?? modelJson(compactIndexItem({}, item));
  // Each cached row owns exactly its UTF-8 storage, never a shared pool slab.
  const data = Buffer.allocUnsafeSlow(Buffer.byteLength(text, "utf8"));
  data.write(text, "utf8");
  return data;
}

// Only the serializer commits progress. A hit rejected by the byte frame
// keeps its decision on the cursor, not the note or a slice of its body.
export function serializeIndexPage(page, vault, limits = DEFAULT_INDEX_SCAN) {
  const items = [];
  const total = page.rows.length;
  // Even direct callers get a bounded, canonical warning. The diagnostic
  // is capped at 240 code points (at most 1440 bytes after JSON escaping).
  const recovery = releaseStatus(page.recovery ?? {});
  const frame = (scanned, count, skipped) => ({
    ...(!page.deep || scanned === total ? { matched: page.deep ? count : total } : {}),
    ...(page.deep && { scanned }), ...(skipped && { skipped }),
    items, nextCursor: scanned === total ? null : page.nextCursor, ...recovery,
  });
  // Non-matches after an accepted hit can still increase the counters.
  const reserve = { ...frame(total, total, page.deep ? total : 0), nextCursor: page.nextCursor };
  for (const { item, decision } of scanIndex(page, vault, limits)) {
    const skipped = page.skipped + (decision.skipped ? 1 : 0);
    if (item) {
      const trial = frame(page.scanned + 1, page.matched + 1, skipped);
      items.push(item);
      if (!fit(trial, MAX_INLINE_BYTES)) {
        items.pop();
        if (items.length) {
          const saved = fit(decision, MAX_INLINE_BYTES);
          page.pending = saved ? JSON.parse(saved) : { match: true, truncated: true };
          break;
        }
        items.push(compactIndexItem(trial, item));
      }
      page.matched++;
    }
    page.pending = null;
    page.skipped = skipped;
    page.scanned++;
    if (items.length === page.limit || (item && !fit(reserve, MAX_INLINE_BYTES - 1))) break;
  }
  const text = fit(frame(page.scanned, page.matched, page.skipped), MAX_INLINE_BYTES);
  // Never commit a page if even its mandatory envelope cannot be represented.
  if (!text) throw Object.assign(new Error("Invalid index page envelope"), { code: "INDEX_PAGE_TOO_LARGE", details: recovery });
  return text;
}

// A truncation must never hide that a note is already committed.
export function serializeReceipt(receipt) {
  const text = fit(receipt, MAX_INLINE_BYTES);
  if (text) return text;
  const compact = { truncated: true };
  const fields = ["sha256", "shortId", ...COMMIT_FIELDS, "summaryApplied", "cropEvidence", "cropEvidenceByRow", "code", "appended", "firstId",
    "lastId", "noteStatus", "verifiedScope", ...SCOPE_DETAILS, "observationId", "levelRecorded", "region", "error", "notePath"];
  for (const key of new Set([...fields, ...Object.keys(receipt)])) includeField(compact, compact, key, receipt[key]);
  return modelJson(compact);
}
