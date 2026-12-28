// One synchronous capture per command. OS helpers never see a user-supplied
// script, and their stderr is used only to classify failures.
import { spawnSync as defaultRun } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS } from "./headers.mjs";

export const CLIP_FORMATS = Object.freeze(["json", "ref", "path", "markdown"]);
export const MAX_CLIPBOARD_IMAGE_BYTES = MAX_DECODE_FILE_BYTES;
export const MAX_CLIPBOARD_META_BYTES = 1024 * 1024;
export const CLIPBOARD_MESSAGES = Object.freeze({
  CLIPBOARD_EMPTY: "Clipboard contains no image or local file selection",
  CLIPBOARD_UNAVAILABLE: "Clipboard is unavailable in this session",
  CLIPBOARD_TOOL_MISSING: "Required clipboard tool is not installed",
  CLIPBOARD_UNSUPPORTED: "Clipboard is not supported on this platform",
  CLIPBOARD_TOO_LARGE: "Clipboard data exceeds the size limit",
  CLIPBOARD_CHANGED: "Clipboard changed since capture; nothing was copied",
  CLIPBOARD_FAILED: "Clipboard operation failed",
});
export const CLIPBOARD_ERROR_CODES = Object.freeze(Object.keys(CLIPBOARD_MESSAGES));

export class ClipboardError extends Error {
  constructor(code, message = CLIPBOARD_MESSAGES[code]) {
    super(message);
    this.name = "ClipboardError";
    this.code = code;
    this.details = { code, retryable: false };
  }
}

export function isLocalFilePath(p, platform = process.platform) {
  if (typeof p !== "string" || !p || p.includes("\0")) return false;
  // Drive-relative paths, UNC shares and both Win32 device namespaces
  // are not local drive paths. Don't stat them to find out.
  if (platform === "win32") return /^[a-z]:[\\/]/i.test(p) && !p.slice(2).includes(":") &&
    !p.split(/[\\/]/).some(s => /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(s));
  return /^\/(?![\\/])/.test(p);
}

function localSelection(entries, platform, decode = p => p) {
  const paths = [], rejected = [];
  for (const input of entries) {
    const p = decode(input);
    if (isLocalFilePath(p, platform)) paths.push(p);
    else {
      const row = { input, code: "INVALID_CLIPBOARD_URI", error: "Expected a local absolute file path" };
      // Keep original positions for the CLI merge without extending public error receipts.
      Object.defineProperty(row, "index", { value: paths.length + rejected.length });
      rejected.push(row);
    }
  }
  return { paths, rejected };
}

// Never substitute U+FFFD into a path or a MIME target on decoding failure.
function metadataText(raw) {
  if (typeof raw === "string") return raw;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(raw); }
  catch { throw new ClipboardError("CLIPBOARD_FAILED"); }
}

export function parseFileUriList(raw, platform = process.platform) {
  if (Buffer.byteLength(raw) > MAX_CLIPBOARD_META_BYTES) throw new ClipboardError("CLIPBOARD_TOO_LARGE");
  const lines = metadataText(raw).split(/\r\n?|\n/).filter(line => line.trim() && !line.startsWith("#"));
  return localSelection(lines, platform, line => {
    // Match before decoding: URL normalization would discard dot segments,
    // empty queries/fragments and some malformed authorities.
    if (/[?#\\\x00-\x1f]|%(?:00|2f|5c)/i.test(line)) return;
    const match = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/).*)$/i.exec(line);
    if (!match) return;
    let p;
    try { p = decodeURIComponent(match[1]); } catch { return; }
    return platform === "win32" ? p.slice(1).replaceAll("/", "\\") : p;
  });
}

export function formatMarkdownCard(item) {
  const caption = [item.userTitle, item.aiTitle, item.originalNames?.[0], item.shortId]
    .map(s => typeof s === "string" ? s.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim() : "")
    .find(Boolean) ?? "";
  const label = caption.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const url = pathToFileURL(item.blobPath).href.replaceAll("(", "%28").replaceAll(")", "%29");
  return "![" + label + "](" + url + ")";
}

export function formatClipOutput(report, format = "json") {
  if (format === "json") return JSON.stringify(report, null, 2);
  const items = report.items.filter(item => item && item.ok !== false && !item.error &&
    item.noteCommitted !== false && item.blobPath);
  if (format === "ref") return items.map(it => it.shortId).join("\n");
  if (format === "markdown") return items.map(formatMarkdownCard).join("\n");
  if (format === "path" && !items.some(it => /[\r\n]/.test(it.blobPath))) {
    return items.map(it => it.blobPath).join("\n");
  }
  throw new ClipboardError("CLIPBOARD_FAILED");
}

const windowsInit = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Name ClipboardNative -Namespace Iris -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetClipboardSequenceNumber();
'@
`;

const windowsRead = windowsInit + String.raw`
$maxBytes = [long]$env:IRIS_CLIP_MAX_BYTES
$revision = [Iris.ClipboardNative]::GetClipboardSequenceNumber()
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
if ($null -eq $data) { '{"kind":"empty"}'; return }

if ($data.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) {
  $paths = @($data.GetData([System.Windows.Forms.DataFormats]::FileDrop) | Where-Object { $_ })
  if ($paths.Count) {
    @{kind='files'; paths=$paths; revision=$revision} | ConvertTo-Json -Compress -Depth 3
    return
  }
}

function Save-Png([byte[]]$bytes) {
  $part = $env:IRIS_CLIP_OUT + '.part'
  [System.IO.File]::WriteAllBytes($part, $bytes)
  [System.IO.File]::Move($part, $env:IRIS_CLIP_OUT)
  @{kind='image'; mime='image/png'; revision=$revision} | ConvertTo-Json -Compress
}

if ($data.GetDataPresent("PNG", $false)) {
  $raw = $data.GetData("PNG", $false)
  if ($raw -is [System.IO.MemoryStream]) {
    try {
      if ($raw.Length -gt $maxBytes) { '{"kind":"too_large"}'; return }
      if ($raw.Length -gt 0) {
        $bytes = $raw.ToArray()
        Save-Png $bytes
        return
      }
    } finally { $raw.Dispose() }
  } elseif ($raw -is [byte[]]) {
    if ($raw.Length -gt $maxBytes) { '{"kind":"too_large"}'; return }
    if ($raw.Length -gt 0) { Save-Png $raw; return }
  }
}
if ($data.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap)) {
  $img = $data.GetData([System.Windows.Forms.DataFormats]::Bitmap)
  if ($null -ne $img) {
    $ms = $null
    try {
      if ([long]$img.Width * $img.Height -gt [long]$env:IRIS_CLIP_MAX_PIXELS) { '{"kind":"too_large"}'; return }
      $ms = [System.IO.MemoryStream]::new()
      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      if ($ms.Length -gt $maxBytes) { '{"kind":"too_large"}'; return }
      Save-Png ($ms.ToArray())
      return
    } finally {
      if ($null -ne $ms) { $ms.Dispose() }
      $img.Dispose()
    }
  }
}
'{"kind":"empty"}'
`;

const windowsWrite = windowsInit + String.raw`
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$text = [Console]::In.ReadToEnd()
for ($attempt = 1; $attempt -le 4; $attempt++) {
  if ($env:IRIS_CLIP_EXPECTED_REV -and
      [Iris.ClipboardNative]::GetClipboardSequenceNumber() -ne [uint32]$env:IRIS_CLIP_EXPECTED_REV) {
    '{"status":"changed"}'
    return
  }
  try {
    [System.Windows.Forms.Clipboard]::SetText($text)
    '{"status":"ok"}'
    return
  } catch [System.Runtime.InteropServices.ExternalException] {
    if ($attempt -eq 4) { throw }
    Start-Sleep -Milliseconds 40
  }
}
`;

const macRead = String.raw`
ObjC.import("AppKit");
ObjC.import("Foundation");
(function () {
  function present(value) { return value != null && !value.isNil(); }
  function env(key) { return ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(key)); }
  const pb = $.NSPasteboard.generalPasteboard;
  if (!present(pb)) return JSON.stringify({kind: "unavailable"});
  const revision = Number(pb.changeCount);
  const paths = [];
  let urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
  if (present(urls) && urls.count) {
    // The file-only filter can omit a remote URL in a mixed selection.
    const all = pb.readObjectsForClassesOptions($([$.NSURL]), $({}));
    if (present(all) && all.count > urls.count) urls = all;
    for (let i = 0; i < urls.count; i++) {
      const url = urls.objectAtIndex(i);
      const raw = ObjC.unwrap(url.absoluteString);
      const host = ObjC.unwrap(url.host);
      // Check the original URL before .path loses authority, query or fragment.
      const local = url.isFileURL && (!host || host.toLowerCase() === "localhost") &&
        /^file:(?:\/\/(?:localhost)?)?\/(?!\/)/i.test(raw) && !/[?#\\]|%(?:00|2f|5c)|%(?![\da-f]{2})/i.test(raw);
      // A Finder file reference must resolve before we read its path.
      if (local && present(url.filePathURL)) paths.push(ObjC.unwrap(url.filePathURL.path));
      else paths.push(raw);
    }
  } else {
    const names = pb.propertyListForType("NSFilenamesPboardType");
    if (present(names)) {
      for (let i = 0; i < names.count; i++) paths.push(ObjC.unwrap(names.objectAtIndex(i)));
    }
  }
  if (paths.length) return JSON.stringify({kind: "files", paths, revision});

  const maxBytes = Number(env("IRIS_CLIP_MAX_BYTES")), outPath = env("IRIS_CLIP_OUT");
  for (const type of ["public.png", "public.tiff", "public.jpeg"]) {
    let data = pb.dataForType(type);
    if (!present(data) || !data.length) continue;
    if (data.length > maxBytes) return JSON.stringify({kind: "too_large"});
    if (type === "public.tiff") {
      const rep = $.NSBitmapImageRep.imageRepWithData(data);
      if (!present(rep)) continue;
      if (rep.pixelsWide * rep.pixelsHigh > Number(env("IRIS_CLIP_MAX_PIXELS"))) return JSON.stringify({kind: "too_large"});
      data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG ?? 4, $());
      if (!present(data) || !data.length) continue;
      if (data.length > maxBytes) return JSON.stringify({kind: "too_large"});
    }
    if (!data.writeToFileAtomically(outPath, true)) return JSON.stringify({kind: "failed"});
    return JSON.stringify({kind: "image", mime: type === "public.jpeg" ? "image/jpeg" : "image/png", revision});
  }
  return JSON.stringify({kind: "empty"});
})();
`;

function execute(run, env, command, args, { list = false, ...options } = {}) {
  let result;
  try {
    result = run(command, args, {
      env, windowsHide: true, timeout: 15_000, maxBuffer: MAX_CLIPBOARD_META_BYTES, encoding: null, ...options,
    });
  } catch (error) {
    result = { error };
  }
  if (result.error?.code === "ENOENT") throw new ClipboardError("CLIPBOARD_TOOL_MISSING");
  const stdout = result.stdout ?? Buffer.alloc(0), stderr = result.stderr ?? "";
  if (result.error?.code === "ENOBUFS" || Buffer.byteLength(stderr) > MAX_CLIPBOARD_META_BYTES ||
      Buffer.byteLength(stdout) > (options.maxBuffer ?? MAX_CLIPBOARD_META_BYTES)) {
    throw new ClipboardError("CLIPBOARD_TOO_LARGE");
  }
  if (result.error || result.signal) throw new ClipboardError("CLIPBOARD_FAILED");
  if (result.status !== 0) {
    const diagnostic = String(stderr);
    if (/can't open display|cannot open display|failed to connect to a (?:wayland|compositor)|wlr-data-control/i.test(diagnostic)) {
      throw new ClipboardError("CLIPBOARD_UNAVAILABLE");
    }
    if (list && ((!stdout.length && !diagnostic.trim()) ||
        /nothing is copied|no selection|target targets not available|cannot convert targets/i.test(diagnostic))) {
      throw new ClipboardError("CLIPBOARD_EMPTY");
    }
    throw new ClipboardError("CLIPBOARD_FAILED");
  }
  return stdout;
}

const powershell = script => ["-NoProfile", "-NonInteractive", "-STA", "-Command", script];
const jxa = script => ["-l", "JavaScript", "-e", script];

function readNative(platform, env, run, outFile) {
  const windows = platform === "win32";
  const helperEnv = {
    ...env, IRIS_CLIP_OUT: outFile, IRIS_CLIP_MAX_BYTES: String(MAX_CLIPBOARD_IMAGE_BYTES),
    IRIS_CLIP_MAX_PIXELS: String(MAX_DECODE_PIXELS),
  };
  const raw = windows
    ? execute(run, helperEnv, "powershell.exe", powershell(windowsRead))
    : execute(run, helperEnv, "osascript", jxa(macRead));
  const { kind, paths, mime, revision } = JSON.parse(metadataText(raw));
  if (kind === "empty") throw new ClipboardError("CLIPBOARD_EMPTY");
  if (kind === "unavailable") throw new ClipboardError("CLIPBOARD_UNAVAILABLE");
  if (kind === "too_large") throw new ClipboardError("CLIPBOARD_TOO_LARGE");
  if (revision == null || !/^\d+$/.test(String(revision))) throw new ClipboardError("CLIPBOARD_FAILED");
  const backend = platform;
  if (kind === "files") {
    const entries = (Array.isArray(paths) ? paths : [paths]).filter(p => p !== "");
    if (!entries.length) throw new ClipboardError("CLIPBOARD_EMPTY");
    return { kind, ...localSelection(entries, platform), backend, revision };
  }
  if (kind !== "image" || !["image/png", "image/jpeg"].includes(mime)) throw new ClipboardError("CLIPBOARD_FAILED");
  return { kind, filePath: outFile, mime, backend, revision };
}

const imageTypes = ["image/png", "image/webp", "image/jpeg", "image/gif", "image/bmp"];

function readLinux(env, run, output) {
  let backend = env.WAYLAND_DISPLAY ? "wayland" : "x11";
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) throw new ClipboardError("CLIPBOARD_UNAVAILABLE");
  let listed;
  if (backend === "wayland") {
    try {
      listed = execute(run, env, "wl-paste", ["--list-types"], { list: true });
    } catch (err) {
      if (err.code !== "CLIPBOARD_TOOL_MISSING" || !env.DISPLAY) throw err;
      backend = "x11";
    }
  }
  if (backend === "x11") {
    listed = execute(run, env, "xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], { list: true });
  }
  // MIME matching ignores parameters, but the transfer needs the *exact*
  // advertised string, including case and charset.
  const targets = new Map();
  for (const target of metadataText(listed).split(/\r?\n/)) {
    const base = target.split(";", 1)[0].trim().toLowerCase();
    if (!targets.has(base)) targets.set(base, target);
  }
  const read = (mime, options) => {
    const target = targets.get(mime);
    return backend === "wayland"
      ? execute(run, env, "wl-paste", ["--no-newline", "--type", target], options)
      : execute(run, env, "xclip", ["-selection", "clipboard", "-t", target, "-o"], options);
  };
  if (targets.has("text/uri-list")) {
    const selection = parseFileUriList(read("text/uri-list"), "linux");
    if (selection.paths.length || selection.rejected.length) {
      return { kind: "files", ...selection, backend, revision: null };
    }
  }
  const mime = imageTypes.find(type => targets.has(type));
  if (!mime) throw new ClipboardError("CLIPBOARD_EMPTY");
  const buf = read(mime, { maxBuffer: MAX_CLIPBOARD_IMAGE_BYTES + 1, stdio: ["ignore", "pipe", "ignore"] });
  checkSize(buf.length);
  const filePath = output();
  fs.writeFileSync(filePath, buf, { flag: "wx", mode: 0o600 });
  return { kind: "image", filePath, mime, backend, revision: null };
}

function checkSize(bytes) {
  if (!bytes) throw new ClipboardError("CLIPBOARD_EMPTY");
  if (bytes > MAX_CLIPBOARD_IMAGE_BYTES) throw new ClipboardError("CLIPBOARD_TOO_LARGE");
}

export function readClipboard({ platform = process.platform, env = process.env, run = defaultRun, tempDir = os.tmpdir() } = {}) {
  let dir;
  function output() {
    dir = fs.mkdtempSync(path.join(tempDir, "agy-iris-clip-"));
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
    return path.join(dir, "capture");
  }
  function cleanup() {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      dir = undefined;
    } catch { /* Never mask a committed result or the primary error. */ }
  }
  try {
    let capture;
    if (platform === "linux") capture = readLinux(env, run, output);
    else if (platform === "win32" || platform === "darwin") capture = readNative(platform, env, run, output());
    else throw new ClipboardError("CLIPBOARD_UNSUPPORTED");
    if (capture.kind === "image") {
      const stat = fs.lstatSync(capture.filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new ClipboardError("CLIPBOARD_FAILED");
      checkSize(stat.size);
    } else cleanup();
    return { ...capture, cleanup };
  } catch (err) {
    cleanup();
    throw err instanceof ClipboardError ? err : new ClipboardError("CLIPBOARD_FAILED");
  }
}

export function writeClipboardText(text, {
  platform = process.platform, env = process.env, run = defaultRun, backend, expectedRevision,
} = {}) {
  if (typeof text !== "string" || !text || text.includes("\0")) throw new ClipboardError("CLIPBOARD_FAILED");
  const input = Buffer.from(text, "utf8");
  if (platform === "win32") {
    const helperEnv = { ...env, IRIS_CLIP_EXPECTED_REV: expectedRevision == null ? "" : String(expectedRevision) };
    const raw = execute(run, helperEnv, "powershell.exe", powershell(windowsWrite), { input });
    let status;
    try { status = JSON.parse(raw.toString("utf8")).status; } catch { /* fail closed */ }
    if (status === "changed") throw new ClipboardError("CLIPBOARD_CHANGED");
    if (status !== "ok") throw new ClipboardError("CLIPBOARD_FAILED");
  } else if (platform === "darwin") {
    if (expectedRevision != null) {
      const probe = 'ObjC.import("AppKit"); Number($.NSPasteboard.generalPasteboard.changeCount);';
      const current = execute(run, env, "osascript", jxa(probe)).toString("utf8").trim();
      if (current !== String(expectedRevision)) throw new ClipboardError("CLIPBOARD_CHANGED");
    }
    execute(run, { ...env, LC_ALL: "en_US.UTF-8" }, "pbcopy", [], { input });
  } else if (platform === "linux") {
    // Native owner processes may fork. Do not leave any output pipes open.
    const options = { input, stdio: ["pipe", "ignore", "ignore"] };
    if (backend === "wayland") {
      execute(run, env, "wl-copy", ["--type", "text/plain;charset=utf-8"], options);
    } else if (backend === "x11") {
      try {
        execute(run, env, "xclip", ["-selection", "clipboard", "-in"], options);
      } catch (err) {
        if (err.code !== "CLIPBOARD_TOOL_MISSING") throw err;
        execute(run, env, "xsel", ["--clipboard", "--input", "--logfile", "/dev/null"], options);
      }
    } else throw new ClipboardError("CLIPBOARD_UNAVAILABLE");
  } else throw new ClipboardError("CLIPBOARD_UNSUPPORTED");
}
