#!/usr/bin/env node
/**
 * IRIScope command-line interface (agy-iris).
 * Shares core vault/imaging/action-resolution logic with the Stdio MCP server.
 */

import { cropRef, overviewRef, layoutOptions } from "./imaging.mjs";
import { generateSheet, gridMaxLimit, SHEET_GRIDS } from "./sheet.mjs";
import {
  CLIP_FORMATS, CLIPBOARD_ERROR_CODES, CLIPBOARD_MESSAGES, ClipboardError,
  formatClipOutput, formatMarkdownCard, readClipboard, writeClipboardText,
} from "./clipboard.mjs";
import { resolveConfig } from "./config.mjs";
import { SERVER_INFO, inspectReport, isDirectExecution, needsRecovery, resolveNoteAction, startStdioServer, toolError } from "./mcp-server.mjs";
import { COMMIT_FIELDS, fields } from "./mcp-serializers.mjs";
import { InvalidParamsError, IrisVault } from "./vault.mjs";
import { recordResult, resultDiagnostics } from "./operation-log.mjs";

function printHelp() {
  console.log(`agy-iris v${SERVER_INFO.version} — IRIScope (Immutable Raw Image Store for Coordinate-based Observation and Pixel Extraction)

Usage:
  agy-iris inspect <path-or-ref...> [--overview|--no-overview] [--client agy] [--via local-path] [--conversation-id <cid>] [--project <name>] [--tag <t>] [--user-title "..."] [--vault <dir>]
  agy-iris clip [--format ${CLIP_FORMATS.join("|")}] [--copy] [--overview|--no-overview] [--client <c>] [--conversation-id <cid>] [--project <p>] [--tag <t>] [--user-title "..."] [--vault <dir>]
  agy-iris overview <ref> [--layout auto|single|fold|pages] [--focus-box x,y,w,h ...] [--overlap 120] [--ruler|--no-ruler] [--mode auto|integer] [--max-side 2000] [--vault <dir>]
  agy-iris crop <ref> --box x,y,w,h [--box ...] [--overlap 60] [--no-auto-tile] [--pack|--no-pack] [--vault <dir>]
  agy-iris crop <ref> --grid COLSxROWS [--overlap 60] [--no-auto-tile] [--pack|--no-pack] [--vault <dir>]
  agy-iris sheet --refs <r1,r2,...> [--grid ${SHEET_GRIDS.join("|")}] [--vault <dir>]
  agy-iris sheet --grid diff --refs <before,after> [--threshold <0..255>] [--vault <dir>]
  agy-iris sheet [--query <q>] [--include-observations] [--project <p>] [--tag <t>] [--client <c>] [--conversation-id <cid>] [--status none|overview|verified-1:1] [--since <date>] [--until <date>] [--sort-by lastSeenAt|fileMtime] [--limit <n>] [--grid ${SHEET_GRIDS.filter(grid => grid !== "diff").join("|")}] [--vault <dir>]
  agy-iris note <ref> [--read] [--vault <dir>]
  agy-iris note <ref> --level overview|verified-1:1 --text "..." [--region x,y,w,h|--full] [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>] [--client agy] [--model <m>] [--conversation-id <cid>]
  agy-iris note <ref> --meta [--ai-title "..."] [--user-title "..."] [--summary "..."] [--tag <t>] [--project <p>]
  agy-iris index [--client <c>] [--project <p>] [--tag <t>] [--status none|overview|verified-1:1] [--conversation-id <cid>] [--query <q>] [--sort-by lastSeenAt|fileMtime] [--limit 30] [--vault <dir>]
  agy-iris verify [--vault <dir>]
  agy-iris rebuild-index [--repair-links] [--vault <dir>]
  agy-iris mcp [--vault <dir>]

Options with values also accept --name=value. Use -- to end options.
Clip reads an image or 1..20 local files and defaults to no overview for speed (--overview: up to 3 items).
Clip prints JSON by default. --copy copies the selected format (paths for JSON) only on full success.
Overview accepts 1..8 repeated --focus-box values with auto or single layout.
Stop all writers before using --repair-links to remove verified publication temp hardlinks.
Crop overlap always defaults to 60 px (120 suggested for long strips).
Crop grids extend each internal edge by overlap, sharing 2×overlap.
Sheet accepts existing vault refs only, or browses one page (auto defaults to 12); pack preserves 1:1 reading order.
Diff compares two ordered refs in raw RGBA; threshold is the tolerated per-channel delta (default 8, exact 0).
Sheet browse reports hasMore instead of a cursor. Narrow the filters or use iris_sheet for pagination.
CLI notes have no MCP delivery history: when 1:1 evidence is required, cropEvidence is "unverified".

Environment:
  IRIS_CONFIG     Absolute preferences file (default: ~/.iris/config.json)
  IRIS_VAULT      Override saved vault directory (default: ~/.iris-vault)
  IRIS_MAX_CROPS  LRU limit for managed derived files in crops/ (default: 120)
  IRIS_MAX_CROP_BYTES  LRU byte limit for managed derived files in crops/ (default: 268435456 / 256 MiB)
  IRIS_MAX_THUMBS     Thumbnail cache count (default: 500)
  IRIS_MAX_THUMB_BYTES  Thumbnail byte limit (default: 134217728 / 128 MiB)
  IRIS_PREWARM        Set to 0 to disable speculative rendering
  IRIS_OVERVIEW_MAX_SIDE  Overview budget in pixels (256..2000, default: 2000)
`);
}

function parseBoxString(raw) {
  const parts = raw.split(",").map(s => s.trim() ? Number(s) : NaN);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    throw new Error(`Invalid box "${raw}" — expected "x,y,w,h"`);
  }
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function parseGridString(raw) {
  const m = /^(\d+)[xX](\d+)$/.exec(String(raw).trim());
  if (!m) throw new Error(`Invalid grid "${raw}" — expected "COLSxROWS" (e.g., 2x2)`);
  return { cols: Number(m[1]), rows: Number(m[2]) };
}

// Every accepted flag has one spelling, scope and conversion rule. Repeated
// options are permitted only for lists; aliases share the same destination.
const sourceCommands = "inspect overview crop note clip";
const definitions = {
  "--help": ["help", "*", true], "-h": ["help", "*", true],
  "--vault": ["vault", "*"],
  "--client": ["client", sourceCommands + " index sheet"],
  "--conversation-id": ["conversationId", sourceCommands + " index sheet"],
  "--project": ["project", sourceCommands + " index sheet"],
  "--via": ["via", "inspect"],
  "--tag": ["tags", "inspect note clip index sheet", String, true],
  "--user-title": ["userTitle", "inspect note clip"],
  "--overview": ["overview", "inspect clip", true], "--no-overview": ["overview", "inspect clip", false],
  "--format": ["format", "clip"], "--copy": ["copy", "clip", true],
  "--ruler": ["ruler", "overview", true], "--no-ruler": ["ruler", "overview", false],
  "--layout": ["layout", "overview"], "--mode": ["mode", "overview"],
  "--max-side": ["maxSide", "overview", integer],
  "--focus-box": ["focusBoxes", "overview", parseBoxString, true],
  "--overlap": ["overlap", "overview crop", integer],
  "--box": ["boxes", "crop", parseBoxString, true], "--grid": ["grid", "crop sheet", String],
  "--refs": ["refs", "sheet", raw => raw.split(",").map(ref => ref.trim())],
  "--threshold": ["threshold", "sheet", integer],
  "--no-auto-tile": ["autoTile", "crop", false],
  "--pack": ["pack", "crop", true], "--no-pack": ["pack", "crop", false],
  "--read": ["read", "note", true], "--meta": ["meta", "note", true],
  "--full": ["region", "note", "full"],
  "--region": ["region", "note", raw => raw === "full" ? raw : parseBoxString(raw)],
  "--text": ["text", "note"], "--level": ["level", "note"], "--model": ["model", "note"],
  "--ai-title": ["aiTitle", "note"], "--summary": ["summary", "note"],
  "--status": ["status", "index sheet"], "--sort-by": ["sortBy", "index sheet"],
  "--limit": ["limit", "index sheet", integer], "--query": ["query", "index sheet"],
  "--since": ["since", "sheet"], "--until": ["until", "sheet"],
  "--include-observations": ["includeObservations", "sheet", true],
  "--repair-links": ["repairLinks", "rebuild-index", true],
};

function integer(raw, name) {
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("Invalid " + name);
  return Number(raw);
}

function takeValue(name, inline, next) {
  // A leading minus is valid for crop coordinates. A literal option-like
  // string must be attached with "=", never consumed from another switch.
  if (inline === undefined && (next === undefined || next.startsWith("--") || next === "-h")) {
    throw new Error("Missing value for " + name);
  }
  const value = inline ?? next;
  if (!value.trim() && name !== "--user-title") throw new Error("Empty value for " + name);
  return value;
}

const arity = { clip: 0, overview: 1, crop: 1, note: 1, index: 0, sheet: 0, verify: 0, "rebuild-index": 0, mcp: 0, help: 0 };

export function parseArgs(argv) {
  const positionals = [], used = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq < 0 ? token : token.slice(0, eq);
    if (!Object.hasOwn(definitions, name)) throw new Error("Unknown option: " + name);
    const [key, scope, convert = String, repeat] = definitions[name];
    used.push([name, scope]);
    if (!repeat && Object.hasOwn(flags, key)) throw new Error("Duplicate or conflicting option: " + name);
    let value = convert;
    if (typeof convert === "function") {
      const raw = takeValue(name, eq < 0 ? undefined : token.slice(eq + 1), argv[i + 1]);
      if (eq < 0) i++;
      value = convert(raw, name);
    } else if (eq >= 0) throw new Error("Unexpected value for " + name);
    if (repeat) (flags[key] ??= []).push(value);
    else flags[key] = value;
  }
  const [command = "", ...rest] = positionals;
  for (const [name, scope] of used) {
    if (scope !== "*" && !scope.split(" ").includes(command)) {
      throw new Error(name + " only applies to " + scope.replaceAll(" ", " and "));
    }
  }
  if (!flags.help && command) {
    if (command === "inspect") {
      if (!rest.length || rest.length > 20 || (flags.overview && rest.length > 3)) {
        throw new Error("inspect requires 1..20 refs (at most 3 with --overview)");
      }
    } else {
      if (!Object.hasOwn(arity, command)) throw new Error("Unknown command: " + command);
      if (rest.length !== arity[command]) throw new Error(command + " expects " + arity[command] + " positional arguments");
    }
    if (rest.some(ref => !ref.trim())) throw new Error("Expected a non-empty image reference");
    if (command === "clip") {
      flags.format ??= "json";
      flags.overview ??= false;
      if (!CLIP_FORMATS.includes(flags.format)) throw new InvalidParamsError("Invalid --format: expected " + CLIP_FORMATS.join("|"));
    }
    if (command === "overview") layoutOptions(flags);
    if (command === "crop") {
      if (flags.grid) flags.grid = parseGridString(flags.grid);
      const { boxes, grid, overlap } = flags;
      if (!!boxes === !!grid || boxes?.length > 32) throw new Error("Provide 1..32 --box values or one --grid");
      if (overlap < 0) throw new Error("Invalid --overlap");
      if (grid && (grid.cols < 1 || grid.cols > 8 || grid.rows < 1 || grid.rows > 8 || grid.cols * grid.rows > 32)) {
        throw new Error("Invalid --grid");
      }
    }
    if (command === "note") {
      const action = resolveNoteAction(flags);
      if (action === "append") {
        if (flags.meta || !["overview", "verified-1:1"].includes(flags.level)) {
          throw new Error("--text requires --level overview|verified-1:1 and excludes --meta");
        }
        const region = flags.region;
        if (region && region !== "full" && (region.x < 0 || region.y < 0 || !Object.values(region).every(Number.isSafeInteger))) {
          throw new Error("Invalid --region");
        }
      } else if (flags.level || flags.region || flags.model) {
        throw new Error("--level, --region, --full and --model require --text");
      }
    }
    if (command === "sheet") {
      if (flags.grid && !SHEET_GRIDS.includes(flags.grid)) throw new Error("Invalid --grid");
      const diff = flags.grid === "diff";
      if (flags.threshold !== undefined && (!diff || !flags.refs || flags.threshold < 0 || flags.threshold > 255)) {
        throw new Error("--threshold requires --grid diff with --refs and a value in 0..255");
      }
      if (diff && (flags.refs?.length !== 2 || flags.refs.some(ref => !/^[0-9a-f]{8,64}$/i.test(ref)))) {
        throw new Error("--grid diff requires two hexadecimal vault references in --refs");
      }
      const allowed = diff ? ["refs", "grid", "threshold", "vault"] : ["refs", "grid", "vault"];
      if (flags.refs && Object.keys(flags).some(key => !allowed.includes(key))) {
        throw new Error("--refs cannot be combined with browse filters or --limit");
      }
    }
    if (command === "index" || command === "sheet") {
      if (flags.status && !["none", "overview", "verified-1:1"].includes(flags.status)) throw new Error("Invalid --status");
      if (flags.sortBy && !["lastSeenAt", "fileMtime"].includes(flags.sortBy)) throw new Error("Invalid --sort-by");
      const max = command === "sheet" ? gridMaxLimit(flags.grid) : 100;
      if (flags.tags?.length > 1 || flags.limit < 1 || flags.limit > max) throw new Error("Expected one --tag and --limit 1.." + max);
    }
  }
  return { command, rest, flags };
}

function dispatch(argv, deps) {
  const { command, rest, flags } = parseArgs(argv);
  if (!command || flags.help || command === "help") return printHelp();
  if (command === "mcp") return startStdioServer({ vaultDir: flags.vault });
  const started = performance.now();
  let captured, vault, result, output, shouldLog = false;
  if (command === "clip") {
    // Don't initialize a vault just to report an empty clipboard.
    try {
      captured = (deps.readClipboard ?? readClipboard)();
    } catch (err) {
      try {
        const config = resolveConfig({ vaultDir: flags.vault });
        recordResult(new IrisVault(config.root), command, started, null, err, { source: "cli" });
      } catch { /* A config or logging error must not hide the capture error. */ }
      throw err;
    }
  }
  try {
    if (command === "clip" && captured.kind === "files") {
      const total = captured.paths.length + (captured.rejected?.length ?? 0);
      if (total < 1 || total > 20) throw new InvalidParamsError("Clipboard contains too many files (max 20)");
      if (flags.overview === true && total > 3) throw new InvalidParamsError("--overview accepts at most 3 items");
    }
    const readOnly = command === "verify" || command === "index" ||
      (command === "note" && resolveNoteAction(flags) === "read");
    vault = new IrisVault(resolveConfig({ vaultDir: flags.vault, forVerify: command === "verify" }).root);
    shouldLog = !readOnly;
    if (command === "clip") {
      result = runClip(vault, captured, flags, deps);
      try {
        output = formatClipOutput(result, flags.format);
      } catch (err) {
        // An ambiguous line-delimited path may have already failed the copy
        // gate. Keep the committed receipt and emit its single diagnostic.
        if (!result.copyError || !(err instanceof ClipboardError)) throw err;
      }
    } else {
      result = runCommand(vault, command, rest, flags);
      output = JSON.stringify(result, null, 2);
    }
  } catch (err) {
    if (shouldLog) recordResult(vault, command, started, result, err, { source: "cli" });
    throw err;
  } finally {
    captured?.cleanup();
  }
  if (shouldLog) recordResult(vault, command, started, result, undefined, {
    source: "cli", ...resultDiagnostics(command, result),
  });
  if (output) console.log(output);
  if (command === "clip" && !result.ok && flags.format !== "json") {
    console.error(JSON.stringify(result.copyError
      ? { ok: false, code: result.copyCode, error: result.copyError }
      : result));
  }
  if (result.ok === false || result.failed || result.partial || needsRecovery(result)) process.exitCode = 1;
}

function sourceMeta(flags) {
  return {
    client: flags.client || "cli", conversationId: flags.conversationId, project: flags.project,
    tags: flags.tags, via: flags.via, aiTitle: flags.aiTitle, summary: flags.summary,
    userTitle: flags.userTitle, allowOverwriteUserTitle: flags.userTitle !== undefined,
  };
}

export function runClip(vault, captured, flags = {}, deps = {}) {
  const meta = { ...sourceMeta(flags), overview: flags.overview === true };
  let rows;
  if (captured.kind === "image") {
    try {
      rows = [vault.ingestClipboard(captured.filePath, meta)];
    } catch (err) {
      // Keep commit/recovery facts, not an ephemeral staging name from a probe error.
      rows = [{ ...fields(err.details, ["sha256", ...COMMIT_FIELDS]), code: err.details?.code ?? err.code ?? "INSPECT_FAILED",
        error: "Could not archive the clipboard image" }];
    }
  } else {
    const { paths, rejected = [] } = captured;
    const total = paths.length + rejected.length;
    if (total < 1 || total > 20) throw new InvalidParamsError("Clipboard contains too many files (max 20)");
    if (meta.overview && total > 3) throw new InvalidParamsError("--overview accepts at most 3 items");
    rows = paths.length ? vault.inspect(paths, { ...meta, via: "clipboard-file" }) : [];
    // Rejections are in input order and their offsets count both valid and rejected slots.
    for (const { index, input, code, error } of rejected) {
      rows.splice(index ?? rows.length, 0, { input, code, error });
    }
  }

  const report = { ok: true, source: captured.kind, ...inspectReport(vault, rows) };
  report.ok = report.failed === 0 && report.overviewFailed === 0 && !report.partial &&
    !report.items.some(needsRecovery) && report.succeeded > 0;
  const [item] = report.items;
  if (report.count === 1 && report.succeeded === 1 && !report.failed && !item.error && item.noteCommitted !== false) {
    Object.assign(report, fields(item, ["sha256", "shortId", "blobPath", "notePath", "width", "height",
      "format", "bytes", "deduplicated", "overviewPath"]), { markdown: formatMarkdownCard(item) });
  }
  report.copied = false;
  if (flags.copy === true && report.ok) {
    const format = flags.format ?? "json";
    const copyFormat = format === "json" ? "path" : format;
    try {
      const text = formatClipOutput(report, copyFormat);
      if (!text) throw new ClipboardError("CLIPBOARD_FAILED");
      (deps.writeClipboardText ?? writeClipboardText)(text, {
        backend: captured.backend, expectedRevision: captured.revision,
      });
      report.copied = true;
      report.copiedFormat = copyFormat;
    } catch (err) {
      report.copyCode = CLIPBOARD_ERROR_CODES.includes(err?.code) ? err.code : "CLIPBOARD_FAILED";
      report.copyError = CLIPBOARD_MESSAGES[report.copyCode];
      report.ok = false;
    }
  }
  return report;
}

function runCommand(vault, command, rest, flags) {
  const ref = rest[0];
  const meta = sourceMeta(flags);
  let result;
  if (command === "inspect") {
    result = inspectReport(vault, vault.inspect(rest, { ...meta, overview: flags.overview }));
  } else if (command === "overview") {
    result = overviewRef(vault, ref, flags, meta);
  } else if (command === "crop") {
    result = cropRef(vault, ref, flags, meta);
  } else if (command === "note") {
    const action = resolveNoteAction(flags);
    if (action === "read") result = vault.readNote(ref, { readOnly: true });
    else if (action === "meta") result = vault.updateMeta(ref, meta);
    else result = vault.appendNote(ref, {
      ...meta, level: flags.level, content: flags.text, region: flags.region, model: flags.model,
    });
  } else if (command === "index") {
    result = vault.queryIndex({ ...flags, tag: flags.tags?.[0], noteStatus: flags.status });
  } else if (command === "sheet") {
    const { vault: _vault, tags, status, ...args } = flags;
    if (tags) args.tag = tags[0];
    if (status) args.noteStatus = status;
    // A process-local cursor cannot be resumed by another CLI invocation.
    const { nextCursor, ...page } = generateSheet(vault, args);
    result = nextCursor === undefined ? page : { ...page, hasMore: nextCursor !== null };
  } else if (command === "verify") result = vault.verify();
  else if (command === "rebuild-index") result = vault.rebuildIndex({ repairLinks: flags.repairLinks });

  return result;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    await dispatch(argv, deps);
  } catch (err) {
    console.error(JSON.stringify(toolError(err)));
    process.exitCode = 1;
  }
}

if (isDirectExecution(import.meta.url)) await main();
