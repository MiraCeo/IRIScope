// Schema-v1 validation and projection. No vault construction, configuration or I/O.
import path from "node:path";
import { MIME_BY_FORMAT } from "./headers.mjs";
import { fitsDirect } from "./imaging.mjs";
import { InvalidParamsError, cleanUnicode } from "./shared.mjs";
import { timestamp } from "./timestamp.mjs";

export const INDEX_SCHEMA_VERSION = 1;
export const NOTE_SCHEMA_VERSION = 1;

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
export const isShaRef = ref => typeof ref === "string" && HEX_PREFIX_RE.test(ref.trim().toLowerCase());
const VALID_LEVELS = new Set(["overview", "verified-1:1"]);
const VALID_NOTE_STATUSES = new Set(["none", "overview", "verified-1:1"]);

export const PROBE_KEYS = Object.freeze(["interlace", "supportedJPEG", "estimatedDecoderBytes"]);

export function validProbe(data) {
  return (data.interlace === undefined || (data.format === "png" && [0, 1].includes(data.interlace))) &&
    (data.supportedJPEG === undefined || (data.format === "jpeg" && typeof data.supportedJPEG === "boolean")) &&
    (data.estimatedDecoderBytes === undefined || (data.format === "jpeg" &&
      Number.isSafeInteger(data.estimatedDecoderBytes) && data.estimatedDecoderBytes > 0));
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function dedupePush(arr, value) {
  if (!value || typeof value !== "string") return arr;
  const trimmed = value.trim();
  if (!trimmed) return arr;
  if (!arr.includes(trimmed)) {
    arr.push(trimmed);
  }
  return arr;
}

export function normalizeClient(client) {
  if (!client || typeof client !== "string") return "agy";
  const cleaned = client.trim().toLowerCase();
  return cleaned || "agy";
}

export function validClientId(client) {
  return typeof client === "string" && client === normalizeClient(client) && client.length > 0 &&
    Buffer.byteLength(client) <= 64 && !/[\x00-\x1f\x7f\uD800-\uDFFF\uFFFD]/u.test(client);
}

export function sessionKey(client, conversationId) {
  return JSON.stringify([normalizeClient(client), conversationId]);
}

export function clientDisplayLabel(client) {
  switch (normalizeClient(client)) {
    case "agy": return "Antigravity";
    case "codex": return "Codex";
    case "cli": return "CLI";
    default: return client.trim();
  }
}

export function normalizeVia(via) {
  if (!via || typeof via !== "string") return "local-path";
  const cleaned = via.trim().toLowerCase();
  return cleaned || "local-path";
}

export function normalizeConversationId(conversationId) {
  if (!conversationId || typeof conversationId !== "string") return null;
  const trimmed = conversationId.trim();
  return trimmed || null;
}

export function toPosixRel(relPath) {
  return relPath.replace(/\\/g, "/");
}

export function shorten(text, maxPoints) {
  // Bound the prefix first: a Unicode code point takes at most two UTF-16 units.
  const prefix = cleanUnicode(text.trim().slice(0, 2 * maxPoints));
  return Array.from(prefix).slice(0, maxPoints).join("");
}

export function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Validate a region against optional image bounds (imgW, imgH).
 * Enforces integer non-negative x/y, positive w/h, and x+w <= imgW, y+h <= imgH.
 */
export function validateRegion(region, imgW = null, imgH = null) {
  if (region === "full") return "full";
  if (!isPlainObject(region)) return null;
  const { x, y, w, h } = region;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    x < 0 ||
    y < 0 ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  if (Number.isInteger(imgW) && Number.isInteger(imgH)) {
    if (x + w > imgW || y + h > imgH) return null;
  }
  return { x, y, w, h };
}

export function addSourceRecord(sources, candidate) {
  const existing = sources.find((s) =>
    s.client === candidate.client && s.via === candidate.via &&
    (s.conversationId ?? null) === candidate.conversationId && (s.path ?? null) === candidate.path &&
    (s.originalName ?? null) === (candidate.originalName ?? null)
  );
  if (existing) {
    existing.recordedAt = candidate.recordedAt;
    return false;
  }
  // Keep complete provenance history inside notes/<aa>/<sha256>.json (no silent truncation)
  sources.push(candidate);
  return true;
}

export function computeNoteStatus(observations) {
  if (!Array.isArray(observations) || observations.length === 0) return "none";
  if (observations.some((o) => o && o.level === "verified-1:1")) return "verified-1:1";
  if (observations.some((o) => o && o.level === "overview")) return "overview";
  return "none";
}

const OBSERVATION_FIELDS = ["level", "content", "region", "full"];

export function prepareObservations(entry, image) {
  const { width, height } = image;
  const batch = Object.hasOwn(entry, "observations");
  if (batch && OBSERVATION_FIELDS.some(key => Object.hasOwn(entry, key))) {
    throw new InvalidParamsError("observations and flat observation fields are mutually exclusive");
  }
  const rows = batch ? entry.observations : [entry];
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32) {
    throw new InvalidParamsError("observations must contain 1..32 items");
  }
  const requiresRegion = !fitsDirect(image);
  return Array.from(rows, (row, i) => {
    const fail = message => { throw new InvalidParamsError(`observations[${i}]: ${message}`); };
    if (!isPlainObject(row) || (batch && Object.keys(row).some(k => !OBSERVATION_FIELDS.includes(k)))) {
      fail("Expected { level, content, region?, full? }");
    }
    if (!VALID_LEVELS.has(row.level)) fail("Invalid note level");
    if (typeof row.content !== "string" || !row.content.trim()) fail("Note content must not be empty");
    if (row.full !== undefined && typeof row.full !== "boolean") fail("full must be a boolean");
    if (row.full && row.region !== undefined) fail("full and region are mutually exclusive");
    if (batch && row.region === "full") fail("Use full: true in a batch");
    const explicit = row.full ? "full" : row.region;
    if (explicit === undefined && row.level === "verified-1:1" && requiresRegion) {
      fail("Large or uncalibrated verified-1:1 notes require an explicit pixel region or full=true after reading all tiles");
    }
    const region = explicit === undefined ? "full" : validateRegion(explicit, width, height);
    if (!region) fail(`Invalid or out-of-bounds region for ${width}x${height} image`);
    return { level: row.level, region, text: row.content.replace(/\r\n/g, "\n").trim() };
  });
}

export function appendPrepared(note, pending, provenance) {
  let maxId = 0;
  for (const existing of note.observations) {
    const match = /^obs_(\d+)$/.exec(existing.id);
    if (match) maxId = Math.max(maxId, Number(match[1]));
  }
  if (!Number.isSafeInteger(maxId + pending.length)) throw new Error("Invalid observation sequence");
  for (const row of pending) {
    row.id = `obs_${++maxId}`;
    note.observations.push({ ...row, ...provenance });
  }
}

export function noteReceipt({ item, notePath, pending, verifiedScope, indexUpdated, deduplicated, archiveCommitted, sourcesCount, ...status }) {
  const { sha256, noteStatus, userTitle, aiTitle, summary, tags, clients } = item;
  const cropEvidenceByRow = pending.map(row => row.cropEvidence ?? null);
  return {
    shortId: sha256.slice(0, 12), sha256, appended: pending.length,
    firstId: pending[0]?.id ?? null, lastId: pending.at(-1)?.id ?? null,
    noteStatus, ...verifiedScope, noteCommitted: true, indexUpdated,
    ...(cropEvidenceByRow.some(Boolean) && {
      cropEvidence: cropEvidenceByRow.includes("unverified") ? "unverified" : "covered", cropEvidenceByRow,
    }),
    ...status,
    userTitle, aiTitle, summary, tags, clients, notePath,
  };
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function validateNoteDocument(doc, expectedSha256 = null, { forApp = false } = {}) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return ["Note document is not a JSON object"];
  }
  if (doc.schemaVersion !== NOTE_SCHEMA_VERSION) {
    errors.push("Invalid note schemaVersion");
  }
  if (typeof doc.sha256 !== "string" || !SHA256_RE.test(doc.sha256)) {
    errors.push("Invalid note sha256");
  } else if (expectedSha256 && doc.sha256 !== expectedSha256) {
    errors.push(`Note sha256 mismatch: expected=${expectedSha256}, actual=${doc.sha256}`);
  }
  if (!isPlainObject(doc.image)) {
    errors.push("Missing or invalid note.image object");
  } else {
    const { width, height, bytes, format, mimeType, bitDepth, exifOrientation } = doc.image;
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      errors.push("note.image.width and height must be positive integers");
    }
    if (!Number.isInteger(bytes) || bytes <= 0) {
      errors.push("note.image.bytes must be a positive integer");
    }
    if (typeof format !== "string" || !format || typeof mimeType !== "string" || !mimeType) {
      errors.push("note.image.format and mimeType must be non-empty strings");
    }
    if (bitDepth !== undefined && (!Number.isInteger(bitDepth) || bitDepth <= 0)) {
      errors.push("note.image.bitDepth must be a positive integer when present");
    }
    if (exifOrientation !== undefined && (!Number.isInteger(exifOrientation) || exifOrientation < 1 || exifOrientation > 8)) {
      errors.push("note.image.exifOrientation must be integer 1..8 when present");
    }
  }

  const spec = typeof doc.image?.format === "string" && Object.hasOwn(MIME_BY_FORMAT, doc.image.format)
    && MIME_BY_FORMAT[doc.image.format];
  if (!spec || !validProbe(doc.image) || spec.mimeType !== doc.image?.mimeType || typeof doc.sha256 !== "string" ||
      doc.blobRelPath !== `blobs/${doc.sha256.slice(0, 2)}/${doc.sha256}.${spec.ext}`) {
    errors.push("Invalid note format, mimeType or blobRelPath");
  }
  if (!validStats(doc, { legacy: true, forApp }) || (doc.image?.fileMtime != null && !validDate(doc.image.fileMtime))) {
    errors.push("Invalid note timestamps or statistics");
  }

  if (typeof doc.userTitle !== "string" || typeof doc.aiTitle !== "string" || typeof doc.summary !== "string") {
    errors.push("userTitle, aiTitle, and summary must be strings");
  }
  if (Object.hasOwn(doc, "summaryOwner") && doc.summaryOwner !== "user") {
    errors.push("Invalid summaryOwner");
  }
  if (
    !isStringArray(doc.tags) ||
    !isStringArray(doc.projects) ||
    !isStringArray(doc.clients) ||
    !isStringArray(doc.originalNames)
  ) {
    errors.push("tags, projects, clients, and originalNames must be string arrays");
  }

  if (!Array.isArray(doc.sources)) {
    errors.push("note.sources must be an array");
  } else {
    for (let i = 0; i < doc.sources.length; i++) {
      const s = doc.sources[i];
      if (!isPlainObject(s) || typeof s.client !== "string" || typeof s.via !== "string" || !validDate(s.recordedAt)
          || (s.path != null && typeof s.path !== "string")
          || (s.originalName != null && typeof s.originalName !== "string")
          || (s.conversationId != null && typeof s.conversationId !== "string")) {
        errors.push(`Invalid source record at sources[${i}]`);
      }
    }
  }

  // Optional v1 transaction witnesses belong only to the authoritative note.
  // IDs are independent of upload credentials and survive source de-duplication.
  if (doc.uploadCommits !== undefined && (!isPlainObject(doc.uploadCommits) ||
      Object.entries(doc.uploadCommits).some(([id, count]) =>
        !OPERATION_ID_RE.test(id) ||
        !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(doc.seenCount) || count > doc.seenCount))) {
    errors.push("Invalid upload commit witnesses");
  }

  const imgW = Number.isInteger(doc.image?.width) ? doc.image.width : null;
  const imgH = Number.isInteger(doc.image?.height) ? doc.image.height : null;
  if (!Array.isArray(doc.observations)) {
    errors.push("note.observations must be an array");
  } else {
    const ids = new Set();
    for (let i = 0; i < doc.observations.length; i++) {
      const o = doc.observations[i];
      if (!isPlainObject(o) || typeof o.id !== "string" || !o.id || ids.has(o.id) || !validDate(o.recordedAt)
          || typeof o.client !== "string" || (o.conversationId != null && typeof o.conversationId !== "string")
          || !VALID_LEVELS.has(o.level) || typeof o.text !== "string" || !o.text.trim()) {
        errors.push(`Invalid observation at observations[${i}]`);
        continue;
      }
      ids.add(o.id);
      if (Object.hasOwn(o, "cropEvidence") && (o.level !== "verified-1:1" || !isPlainObject(doc.image) ||
          fitsDirect(doc.image) || !["covered", "unverified"].includes(o.cropEvidence))) {
        errors.push(`Invalid cropEvidence at observations[${i}]`);
      }
      if (o.region === undefined || o.region === null) {
        if (o.level === "verified-1:1") {
          errors.push(`Missing region on verified-1:1 observation at observations[${i}]`);
        }
      } else if (validateRegion(o.region, imgW, imgH) === null) {
        errors.push(`Out-of-bounds or invalid region at observations[${i}]`);
      }
    }
  }
  return errors;
}

export function validDate(s) {
  return typeof s === "string" && Number.isFinite(Date.parse(s));
}

// Only on freshly parsed App projections, before sharing them with readers.
// Provenance times, counters, headers and paths still require v1 validation.
export function normalizeAppDates(row, image) {
  if (!isPlainObject(row)) return;
  if (timestamp(row.firstSeenAt) === null) row.firstSeenAt = null;
  if (timestamp(row.lastSeenAt) === null) row.lastSeenAt = null;
  if (isPlainObject(image) && timestamp(image.fileMtime) === null) image.fileMtime = null;
}

// Only read-only directory queries tolerate missing or malformed sort
// timestamps. They still validate the rest of the v1 record, including paths.
export function validSortTime(value, forQuery) {
  return forQuery ? value == null || typeof value === "string" : validDate(value);
}

export function validStats(obj, { legacy = false, forQuery = false, forApp = false } = {}) {
  return ((legacy && obj.seenCount === undefined) || (Number.isSafeInteger(obj.seenCount) && obj.seenCount > 0)) &&
    ((legacy && obj.firstSeenAt === undefined) || validSortTime(obj.firstSeenAt, forApp)) &&
    ((legacy && obj.lastSeenAt === undefined) || validSortTime(obj.lastSeenAt, forQuery || forApp));
}

export function validateIndexItem(sha256, item, { forQuery = false, forApp = false } = {}) {
  const errors = [];
  if (!SHA256_RE.test(sha256) || !isPlainObject(item) || item.sha256 !== sha256) {
    return [`Invalid index entry key or mismatched sha256: ${sha256}`];
  }
  if (!Number.isInteger(item.width) || item.width <= 0 || !Number.isInteger(item.height) || item.height <= 0) {
    errors.push(`Invalid dimensions for ${sha256.slice(0, 12)}`);
  }
  if (!Number.isInteger(item.bytes) || item.bytes <= 0) {
    errors.push(`Invalid bytes for ${sha256.slice(0, 12)}`);
  }
  if (!VALID_NOTE_STATUSES.has(item.noteStatus)) {
    errors.push(`Invalid noteStatus for ${sha256.slice(0, 12)}: ${item.noteStatus}`);
  }
  const format = typeof item.format === "string" && Object.hasOwn(MIME_BY_FORMAT, item.format) && MIME_BY_FORMAT[item.format];
  if (!format || !validProbe(item) || format.ext !== item.ext || format.mimeType !== item.mimeType || !validStats(item, { forQuery, forApp }) ||
      (item.fileMtime != null && !validSortTime(item.fileMtime, forQuery || forApp)) ||
      (item.bitDepth !== undefined && (!Number.isInteger(item.bitDepth) || item.bitDepth <= 0)) ||
      (item.exifOrientation !== undefined && (!Number.isInteger(item.exifOrientation) ||
        item.exifOrientation < 1 || item.exifOrientation > 8))) {
    errors.push(`Invalid image metadata or statistics for ${sha256.slice(0, 12)}`);
  }
  const expectedBlob = `blobs/${sha256.slice(0, 2)}/${sha256}.${item.ext}`;
  const expectedNote = `notes/${sha256.slice(0, 2)}/${sha256}.json`;
  if (item.blobRelPath !== expectedBlob) {
    errors.push(`Non-canonical blobRelPath for ${sha256.slice(0, 12)}: ${item.blobRelPath}`);
  }
  if (item.noteRelPath !== expectedNote) {
    errors.push(`Non-canonical noteRelPath for ${sha256.slice(0, 12)}: ${item.noteRelPath}`);
  }
  if (typeof item.userTitle !== "string" || typeof item.aiTitle !== "string" || typeof item.summary !== "string") {
    errors.push(`Titles/summary must be strings for ${sha256.slice(0, 12)}`);
  }
  if (
    !isStringArray(item.tags) ||
    !isStringArray(item.projects) ||
    !isStringArray(item.clients) ||
    !isStringArray(item.originalNames)
  ) {
    errors.push(`Metadata arrays must be string arrays for ${sha256.slice(0, 12)}`);
  }
  return errors;
}

// Only missing legacy fields can be inferred. Never normalize a contradictory header.
export function bindHeader(doc, image) {
  for (const key of ["format", "mimeType", "width", "height", "bytes", "bitDepth", "exifOrientation"]) {
    if (doc.image[key] === undefined && (key === "bitDepth" || key === "exifOrientation")) {
      doc.image[key] = image[key];
    }
    if (doc.image[key] !== image[key]) throw new Error(`Image ${key} mismatch for ${doc.sha256}`);
  }
  for (const key of PROBE_KEYS) {
    if (image[key] === undefined) continue;
    if (doc.image[key] !== undefined && doc.image[key] !== image[key]) throw new Error(`Image ${key} mismatch for ${doc.sha256}`);
    doc.image[key] = image[key];
  }
}

export function bindImage(doc, image, previous = null) {
  bindHeader(doc, image);
  if (!validStats(doc)) {
    const old = previous?.sha256 === doc.sha256 && validStats(previous) ? previous : null;
    const dates = [...doc.sources, ...doc.observations].map(e => e.recordedAt).filter(validDate).sort();
    doc.firstSeenAt ??= old?.firstSeenAt ?? dates[0] ?? doc.image.fileMtime;
    doc.lastSeenAt ??= old?.lastSeenAt ?? dates.at(-1) ?? doc.firstSeenAt;
    doc.seenCount ??= old?.seenCount ?? Math.max(1, doc.sources.length);
    if (!validStats(doc)) throw new Error(`Cannot infer statistics for ${doc.sha256}`);
  }
}

export function projectIndexItemFromNote(noteDoc) {
  const ext = MIME_BY_FORMAT[noteDoc.image.format].ext;
  return {
    sha256: noteDoc.sha256,
    ext,
    format: noteDoc.image.format,
    mimeType: noteDoc.image.mimeType,
    width: noteDoc.image.width,
    height: noteDoc.image.height,
    bytes: noteDoc.image.bytes,
    bitDepth: noteDoc.image.bitDepth,
    exifOrientation: noteDoc.image.exifOrientation,
    ...Object.fromEntries(PROBE_KEYS.filter(k => noteDoc.image[k] !== undefined).map(k => [k, noteDoc.image[k]])),
    blobRelPath: noteDoc.blobRelPath,
    noteRelPath: toPosixRel(path.join("notes", noteDoc.sha256.slice(0, 2), `${noteDoc.sha256}.json`)),
    noteStatus: computeNoteStatus(noteDoc.observations),
    userTitle: noteDoc.userTitle,
    aiTitle: noteDoc.aiTitle,
    summary: noteDoc.summary,
    tags: [...noteDoc.tags],
    projects: [...noteDoc.projects],
    clients: [...noteDoc.clients],
    originalNames: [...noteDoc.originalNames],
    fileMtime: noteDoc.image.fileMtime ?? null,
    firstSeenAt: noteDoc.firstSeenAt,
    lastSeenAt: noteDoc.lastSeenAt,
    seenCount: noteDoc.seenCount,
  };
}

export function recommend(item) {
  if (item.overviewError) return "Archive saved. Check overviewError before attempting pixel reads.";
  if (item.noteStatus === "verified-1:1" && item.notePath) {
    if (item.verifiedScope === "full" || item.verifiedScope === undefined) {
      return "Read notePath first. Load pixels only for uncovered details.";
    }
    if (item.verifiedScope === "partial") {
      const r = item.verifiedAreaRatio ?? 0;
      if (r >= 0.995) {
        return "Partial verified-1:1 notes (near-full, gaps remain). Read notePath first; for uncovered regions call iris_overview or iris_inspect with overview=true.";
      }
      const percent = r < 0.0001 ? "<0.01" : `~${(r * 100).toFixed(r < 0.01 ? 2 : 1)}`;
      return `Partial verified-1:1 notes (${percent}% covered; uncovered regions remain). Read notePath first; for other regions call iris_overview or iris_inspect with overview=true.`;
    }
    return "Verified-1:1 note scope is unknown. Read notePath first; do not assume full-image verification—call iris_overview or iris_inspect with overview=true for other areas.";
  }
  if (item.fitsLosslessReadFile) return "Read blobPath directly.";
  if (item.fitsReadFileSize) return "Size fits read_file, but this format is uncalibrated. Do not infer verified 1:1 evidence.";
  if (!item.pixelOpsSupported) return "No local pixel operations. Use blobPath for orientation only, not verbatim text.";
  if (item.overviewLayout === "fold") {
    const reading = item.bandsOmitted
      ? "Page limit exceeded."
      : `For full reading: iris_overview(layout:"pages") (${item.pagesPixelExact ? "1:1" : "scaled"}).`;
    return `Read overviewPath (absolute original ticks). Stop if legible for the task. Fold is overview only, never verified-1:1. ${reading} Use iris_crop only for unclear details or required 1:1 checks.`;
  }
  const first = item.overviewPath ? "Read overviewPath" : "Use iris_overview";
  if (item.isLongStrip) {
    return `${first} for navigation. Stop if legible for the task. For full reading: iris_overview(layout:"pages"). Use iris_crop only for unclear details or required 1:1 checks.`;
  }
  return `${first}. Stop if legible; crop 1:1 only for unclear text or fine detail.`;
}
