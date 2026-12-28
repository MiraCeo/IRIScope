import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import {
  CLIP_FORMATS, CLIPBOARD_ERROR_CODES, CLIPBOARD_MESSAGES, ClipboardError, MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_META_BYTES, formatClipOutput, formatMarkdownCard, isLocalFilePath, parseFileUriList,
  readClipboard, writeClipboardText,
} from "../src/clipboard.mjs";
import { MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS } from "../src/headers.mjs";
import { sample } from "./fixtures/vault-fixtures.mjs";

const ok = (stdout = "") => ({ status: 0, stdout: Buffer.from(stdout) });
const json = data => ok(JSON.stringify(data));
const missing = { error: { code: "ENOENT" } };
const failure = code => ({ name: "ClipboardError", code, message: CLIPBOARD_MESSAGES[code],
  details: { code, retryable: false } });

function fixture(t, platform, ...responses) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-clip-test-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args, options });
    const response = responses.shift();
    return typeof response === "function" ? response(options.env, args.at(-1)) : response;
  };
  const env = { WAYLAND_DISPLAY: "test", DISPLAY: ":0" };
  return { platform, tempDir, calls, env, run };
}

function checkCall({ file, args, options }, name, prefix) {
  assert.equal(file, name);
  assert.deepEqual(args.slice(0, prefix.length), prefix);
  assert.equal(options.shell, undefined);
  assert.equal(options.windowsHide, true);
  assert.equal(options.timeout, 15_000);
  assert.equal(options.maxBuffer, MAX_CLIPBOARD_META_BYTES);
  return args.at(-1);
}

test("clipboard contracts are bounded and only expose fixed error summaries", () => {
  assert.deepEqual(CLIP_FORMATS, ["json", "ref", "path", "markdown"]);
  assert.equal(MAX_CLIPBOARD_IMAGE_BYTES, MAX_DECODE_FILE_BYTES);
  assert.equal(MAX_CLIPBOARD_META_BYTES, 1024 ** 2);
  for (const obj of [CLIP_FORMATS, CLIPBOARD_MESSAGES, CLIPBOARD_ERROR_CODES]) assert.ok(Object.isFrozen(obj));
  for (const platform of ["aix", "freebsd"]) {
    assert.throws(() => readClipboard({ platform }), failure("CLIPBOARD_UNSUPPORTED"));
    assert.throws(() => writeClipboardText("x", { platform }), failure("CLIPBOARD_UNSUPPORTED"));
  }
  for (const text of [undefined, 42, null, "", "a\0b"]) {
    let ran = false;
    assert.throws(() => writeClipboardText(text, { run() { ran = true; } }), ClipboardError);
    assert.equal(ran, false);
  }
});

test("local file validation and URI decoding reject nonlocal paths before filesystem access", () => {
  for (const name of ["", "file", "a\0b", "//server/share", "\\\\server\\share", "\\\\?\\C:\\x", "\\\\.\\D:\\x"]) {
    for (const platform of ["win32", "linux", "darwin"]) assert.equal(isLocalFilePath(name, platform), false, name);
  }
  for (const name of ["C:", "C:relative", "\\rooted", "/rooted", "C:/nul.png", "C:/file:stream", "C:/CON .png", "D:/COM¹"]) {
    assert.equal(isLocalFilePath(name, "win32"), false, name);
  }
  assert.equal(isLocalFilePath("C:/local.png", "win32"), true);
  assert.deepEqual(parseFileUriList("file:///C:/%E7%8C%AB%20%2523.png", "win32").paths, ["C:\\猫 %23.png"]);
  assert.throws(() => parseFileUriList(Buffer.from([0xff])), failure("CLIPBOARD_FAILED"));
  const invalid = ["https://bad", "file://host/a", "file://user@localhost/a", "file://localhost:9/a",
    "file:////server/share", "file:relative", "file:///a?", "file:///b#frag", "file:///x%00",
    "file:///bad%2Fname", "file:///bad%5cname", "file:///bad%2", "file:///%FF", "file:///a\\b"];
  const lines = ["# comment", "", "file://localhost/tmp/a+b%23%25%252F", ...invalid, "file:/ok"];
  const { paths, rejected } = parseFileUriList(lines.join("\r\n"), "linux");
  assert.deepEqual(paths, ["/tmp/a+b#%%2F", "/ok"]);
  assert.deepEqual(rejected.map(r => r.input), invalid);
  for (const [i, row] of rejected.entries()) {
    assert.equal(row.index, i + 1);
    assert.deepEqual(Object.keys(row), ["input", "code", "error"]);
    assert.ok(row.code === "INVALID_CLIPBOARD_URI" && row.error);
  }
});

const ps = ["-NoProfile", "-NonInteractive", "-STA", "-Command"];
test("Windows captures one FileDrop snapshot, including singleton UTF-8 and rejected device paths", t => {
  const local = "D:\\样本\\🌱.png";
  const rejected = ["\\\\server\\share\\file", "\\\\?\\D:\\file", "\\\\.\\X", "relative"];
  const opts = fixture(t, "win32", json({ kind: "files", revision: 0, paths: local }),
    json({ kind: "files", revision: 33, paths: ["", local, ...rejected, "C:/x.jpg"] }));
  const first = readClipboard(opts);
  assert.deepEqual(first.paths, [local]);
  assert.equal(first.revision, 0);
  const script = checkCall(opts.calls[0], "powershell.exe", ps);
  assert.equal(script.match(/::GetDataObject\(\)/g).length, 1);
  assert.match(script, /UTF8Encoding\]::new\(\$false\)/);
  assert.match(script, /GetClipboardSequenceNumber/);
  assert.match(script, /@\(\$data\.GetData\(.*::FileDrop\)/);
  assert.ok(script.indexOf("::FileDrop") < script.indexOf('"PNG"'));
  const second = readClipboard(opts);
  assert.deepEqual(second.paths, [local, "C:/x.jpg"]);
  assert.deepEqual(second.rejected.map(r => r.input), rejected);
  assert.deepEqual(second.rejected.map(r => r.index), [1, 2, 3, 4]);
  assert.deepEqual(fs.readdirSync(opts.tempDir), []);
  first.cleanup();
  second.cleanup();
});

test("Windows preserves raw PNG before Bitmap, bounds both paths and cleans private output", t => {
  const image = size => env => {
    fs.writeFileSync(env.IRIS_CLIP_OUT, "PNG");
    fs.truncateSync(env.IRIS_CLIP_OUT, size);
    return json({ kind: "image", mime: "image/png", revision: 7 });
  };
  const opts = fixture(t, "win32", image(MAX_CLIPBOARD_IMAGE_BYTES), image(MAX_CLIPBOARD_IMAGE_BYTES + 1),
    image(0), json({ kind: "empty" }), json({ kind: "too_large" }), json({ kind: "image", revision: 5, mime: "image/png" }));
  const capture = readClipboard(opts);
  const { args, options } = opts.calls[0], script = args.at(-1);
  assert.equal(capture.revision, 7);
  assert.equal(capture.mime, "image/png");
  assert.equal(fs.statSync(capture.filePath).size, MAX_CLIPBOARD_IMAGE_BYTES);
  assert.equal(Number(options.env.IRIS_CLIP_MAX_BYTES), MAX_CLIPBOARD_IMAGE_BYTES);
  assert.equal(Number(options.env.IRIS_CLIP_MAX_PIXELS), MAX_DECODE_PIXELS);
  assert.ok(!script.includes(opts.tempDir));
  assert.match(script, /GetData\("PNG", \$false\)[\s\S]*MemoryStream[\s\S]*\$raw\.ToArray\(\)[\s\S]*\$raw\.Dispose\(\)[\s\S]*\[byte\[\]\]/);
  assert.match(script, /::Bitmap[\s\S]*\$img\.Width \* \$img\.Height[\s\S]*::Png[\s\S]*\$ms\.Dispose\(\)[\s\S]*\$img\.Dispose\(\)/);
  capture.cleanup();
  capture.cleanup();
  for (const code of ["TOO_LARGE", "EMPTY", "EMPTY", "TOO_LARGE", "FAILED"]) {
    assert.throws(() => readClipboard(opts), failure("CLIPBOARD_" + code));
    assert.deepEqual(fs.readdirSync(opts.tempDir), []);
  }
});

test("Windows writes BOM-free stdin, checks revision before each bounded busy retry, never clears", t => {
  const opts = fixture(t, "win32", json({ status: "ok" }), json({ status: "changed" }),
    { status: 1, stderr: "private helper error" });
  opts.expectedRevision = 0;
  const text = "中文 $value 'quoted'\r\n🌱";
  writeClipboardText(text, opts);
  const script = checkCall(opts.calls[0], "powershell.exe", ps);
  const { input, env } = opts.calls[0].options;
  assert.deepEqual(input, Buffer.from(text));
  assert.equal(env.IRIS_CLIP_EXPECTED_REV, "0");
  assert.ok(!script.includes(text));
  assert.match(script, /InputEncoding.*UTF8Encoding\]::new\(\$false\)/);
  assert.match(script, /-le 4[\s\S]*GetClipboardSequenceNumber\(\)[\s\S]*::SetText\(\$text\)[\s\S]*ExternalException[\s\S]*Milliseconds 40/);
  assert.doesNotMatch(script, /::Clear\(/);
  assert.throws(() => writeClipboardText(text, opts), failure("CLIPBOARD_CHANGED"));
  assert.throws(() => writeClipboardText(text, opts), failure("CLIPBOARD_FAILED"));
});

// Run the PowerShell branches with real WinForms objects but no desktop
// clipboard access. In particular, a stream positioned at EOF must not
// produce an empty image, and the fourth write attempt must still succeed.
if (process.platform === "win32") test("Windows helper executes PNG, Bitmap and transient retry branches", t => {
  const { tempDir } = fixture(t, "win32");
  const text = "中文 🏁";
  function native(seed) {
    return (exe, args, options) => {
      const script = args.at(-1)
        .replaceAll("[Iris.ClipboardNative]::GetClipboardSequenceNumber()", "17")
        .replace("$data = [System.Windows.Forms.Clipboard]::GetDataObject()", [
          "$data = [System.Windows.Forms.DataObject]::new()",
          "$bitmap = [System.Drawing.Bitmap]::new(9, 7)", seed,
        ].join("\n"))
        .replace("[System.Windows.Forms.Clipboard]::SetText($text)", [
          "if ($attempt -lt 4) { throw [System.Runtime.InteropServices.ExternalException]::new() }",
          "if ($text -cne $env:IRIS_TEST_TEXT) { throw 'bad UTF-8' }",
        ].join("\n"));
      assert.doesNotMatch(script, /\[System\.Windows\.Forms\.Clipboard\]/i);
      // Cold PowerShell + Add-Type compilation under parallel CI CPU load can exceed 15 s.
      return spawnSync(exe, [...args.slice(0, -1), script], { ...options, timeout: 60_000 });
    };
  }
  const stream = "$s = [System.IO.MemoryStream]::new(); $bitmap.Save($s, [System.Drawing.Imaging.ImageFormat]::Png); ";
  for (const seed of [stream + '$data.SetData("PNG", $false, $s)', stream + '$data.SetData("PNG", $false, $s.ToArray())',
    "$data.SetImage($bitmap)"]) {
    const capture = readClipboard({ tempDir, run: native(seed) });
    const bytes = fs.readFileSync(capture.filePath);
    assert.equal(bytes.toString("ascii", 1, 4), "PNG");
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [9, 7]);
    capture.cleanup();
  }
  const opts = { run: native(), env: { ...process.env, IRIS_TEST_TEXT: text } };
  writeClipboardText(text, { ...opts, expectedRevision: 17 });
  assert.throws(() => writeClipboardText(text, { ...opts, expectedRevision: 16 }), failure("CLIPBOARD_CHANGED"));
});

// Exercise the actual JXA control flow against a small pasteboard double,
// not just the JSON produced at the subprocess boundary.
function appKit({ urls = [], names = [], images = {}, pixels = 1, written = true }) {
  return (env, script) => {
    const wrap = object => Object.assign({ isNil: () => false }, object);
    const array = values => wrap({ count: values.length, objectAtIndex: i => values[i] });
    const data = value => value && wrap({ length: value.length, writeToFileAtomically(file, atomic) {
      if (!atomic || !written) return false;
      fs.writeFileSync(file, value);
      return true;
    } });
    const pb = wrap({
      changeCount: 23,
      readObjectsForClassesOptions: (_, opts) => array(opts.NSPasteboardURLReadingFileURLsOnlyKey
        ? urls.filter(url => url.isFileURL) : urls),
      propertyListForType: key => key === "NSFilenamesPboardType" && array(names),
      dataForType: key => data(images[key]),
    });
    const $ = Object.assign(value => value, {
      NSPasteboard: { generalPasteboard: pb },
      NSProcessInfo: { processInfo: { environment: { objectForKey: key => env[key] } } },
      NSBitmapImageRep: { imageRepWithData: () => wrap({ pixelsWide: pixels, pixelsHigh: 1,
        representationUsingTypeProperties: type => type === 4 && data("converted PNG") }) },
    });
    return ok(runInNewContext(script, { $, ObjC: { import() {}, unwrap: value => value } }));
  };
}

test("macOS resolves Finder references to local paths, rejects remote authorities and falls back to filenames", t => {
  const filePathURL = { isNil: () => false, path: "/tmp/猫.jpg" };
  const urls = [{ isFileURL: true, host: "localhost", absoluteString: "file:///.file/id=123", filePathURL },
    { isFileURL: true, host: "other", absoluteString: "file://other/remote", filePathURL },
    { isFileURL: false, absoluteString: "https://remote/file" },
    { isFileURL: true, absoluteString: "file:///tmp/x?bad", filePathURL },
    { isFileURL: true, absoluteString: "file:///tmp/x%2fy", filePathURL }];
  const opts = fixture(t, "darwin", appKit({ urls, names: ["/wrong"], images: { "public.png": "wrong" } }),
    appKit({ names: ["/tmp/图.png", "/tmp/file.png"] }));
  opts.env.SSH_CONNECTION = "test";
  const capture = readClipboard(opts);
  checkCall(opts.calls[0], "osascript", ["-l", "JavaScript", "-e"]);
  assert.deepEqual(capture.paths, [filePathURL.path]);
  assert.deepEqual(capture.rejected.map(row => row.input), urls.slice(1).map(url => url.absoluteString));
  assert.equal(capture.revision, 23);
  assert.deepEqual(readClipboard(opts).paths, ["/tmp/图.png", "/tmp/file.png"]);
});

test("macOS prefers raw PNG, then bounded TIFF conversion, then original JPEG; write failures fail closed", t => {
  const images = { "public.png": "raw PNG", "public.tiff": "TIFF", "public.jpeg": "raw JPEG" };
  const opts = fixture(t, "darwin", appKit({ images }), appKit({ images: { ...images, "public.png": null } }),
    appKit({ images: { "public.jpeg": "raw JPEG" } }), appKit({ images, written: false }),
    appKit({ images: { "public.tiff": "x" }, pixels: MAX_DECODE_PIXELS + 1 }),
    appKit({ images: { "public.jpeg": { length: MAX_CLIPBOARD_IMAGE_BYTES + 1 } } }), appKit({}));
  for (const [type, contents] of [["png", "raw PNG"], ["png", "converted PNG"], ["jpeg", "raw JPEG"]]) {
    const c = readClipboard(opts);
    assert.equal(c.mime, "image/" + type);
    assert.equal(fs.readFileSync(c.filePath, "utf8"), contents);
    c.cleanup();
  }
  for (const code of ["FAILED", "TOO_LARGE", "TOO_LARGE", "EMPTY"]) {
    assert.throws(() => readClipboard(opts), failure("CLIPBOARD_" + code));
  }
  assert.deepEqual(fs.readdirSync(opts.tempDir), []);
});

test("macOS changeCount drift prevents pbcopy; matching revisions copy UTF-8 text", t => {
  const opts = fixture(t, "darwin", ok("19\n"), ok("18\n"), ok());
  opts.expectedRevision = 18;
  assert.throws(() => writeClipboardText("x", opts), failure("CLIPBOARD_CHANGED"));
  assert.equal(opts.calls.length, 1);
  assert.match(opts.calls[0].args.at(-1), /changeCount/);
  writeClipboardText("猫", opts);
  checkCall(opts.calls[2], "pbcopy", []);
  assert.equal(opts.calls[2].options.env.LC_ALL, "en_US.UTF-8");
  assert.deepEqual(opts.calls[2].options.input, Buffer.from("猫"));
});

test("Wayland prefers URI lists with exact parameters, including rejected-only selections", t => {
  const target = "Text/URI-List;charset=UTF-8";
  const opts = fixture(t, "linux", ok("image/png\n" + target + "\n"), ok("file://server/missing\n"),
    ok(target), ok("# Files\r\nfile:///tmp/f%20%23+%25\r\n"));
  const c = readClipboard(opts);
  assert.equal(c.backend, "wayland");
  assert.equal(c.revision, null);
  assert.equal(c.rejected.length, 1);
  assert.deepEqual(c.paths, []);
  checkCall(opts.calls[0], "wl-paste", ["--list-types"]);
  checkCall(opts.calls[1], "wl-paste", ["--no-newline", "--type", target]);
  assert.deepEqual(readClipboard(opts).paths, ["/tmp/f #+%"]);
  assert.deepEqual(fs.readdirSync(opts.tempDir), []);
});

test("Linux selects exact advertised image MIME in priority order and preserves binary bytes", t => {
  const png = "IMAGE/Png; profile=srgb", webp = "Image/WebP;quality=100";
  const buf = Buffer.from([0, 255, 128, 10, 0]);
  const opts = fixture(t, "linux", ok("image/gif\n" + webp + "\n" + png + "\n"), ok(buf),
    missing, ok("image/bmp\nimage/jpeg\n" + webp + "\n"), ok(buf));
  for (const [backend, target, type] of [["wayland", png, "png"], ["x11", webp, "webp"]]) {
    const c = readClipboard(opts);
    const { args, options } = opts.calls.at(-1);
    assert.equal(c.backend, backend);
    assert.equal(c.mime, "image/" + type);
    assert.equal(options.encoding, null);
    assert.equal(options.maxBuffer, MAX_CLIPBOARD_IMAGE_BYTES + 1);
    assert.deepEqual(args, backend === "wayland" ? ["--no-newline", "--type", target] :
      ["-selection", "clipboard", "-t", target, "-o"]);
    assert.deepEqual(fs.readFileSync(c.filePath), buf);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(c.filePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(c.filePath)).mode & 0o777, 0o700);
    }
    c.cleanup();
    c.cleanup();
    assert.deepEqual(fs.readdirSync(opts.tempDir), []);
  }
  checkCall(opts.calls[3], "xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]);
});

test("Linux target errors distinguish missing tools, displays and empty selections; no cross-read on other errors", t => {
  const opts = fixture(t, "linux", missing, missing, { status: 1, stderr: "Can't open display" },
    { status: 1, stderr: "failed to connect to a Wayland compositor" },
    { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("Compositor doesn't seem to implement wlr-data-control\n") },
    { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("Failed to connect to a compositor\n") },
    { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("Error: unexpected xclip failure\n") },
    { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
    { status: 1, stderr: "Nothing is copied" },
    { status: 1, stderr: "target TARGETS not available", stdout: "bad" }, ok("text/plain"), ok(""));
  assert.throws(() => readClipboard({ ...opts, env: {} }), failure("CLIPBOARD_UNAVAILABLE"));
  assert.equal(opts.calls.length, 0);
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_TOOL_MISSING"));
  delete opts.env.WAYLAND_DISPLAY;
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_UNAVAILABLE"));
  assert.equal(opts.calls.at(-1).file, "xclip");
  opts.env.WAYLAND_DISPLAY = "again";
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_UNAVAILABLE"));
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_UNAVAILABLE"));
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_UNAVAILABLE"));
  assert.throws(() => readClipboard(opts), failure("CLIPBOARD_FAILED"));
  for (let i = 0; i < 5; i++) assert.throws(() => readClipboard(opts), failure("CLIPBOARD_EMPTY"));
  assert.equal(opts.calls.length, 12);
});

test("oversize metadata, ENOBUFS, interrupted and zero-byte Linux transfers leave no temporary output", t => {
  const oversized = ok(Buffer.alloc(MAX_CLIPBOARD_META_BYTES + 1));
  const opts = fixture(t, "linux", oversized, ok("text/uri-list"), oversized, ok("image/png"),
    { error: { code: "ENOBUFS" }, signal: "SIGTERM" }, ok("image/png"), { status: 0, signal: "SIGTERM" },
    ok("image/jpeg"), { status: 1, stdout: "partial" }, ok("image/png"), ok());
  for (const code of ["TOO_LARGE", "TOO_LARGE", "TOO_LARGE", "FAILED", "FAILED", "EMPTY"]) {
    assert.throws(() => readClipboard(opts), failure("CLIPBOARD_" + code));
    assert.deepEqual(fs.readdirSync(opts.tempDir), []);
  }
});

test("Linux copy-back is pinned, with an xsel fallback only for missing xclip and no open output pipes", t => {
  const opts = fixture(t, "linux", ok(), missing, ok(), missing, ok(), { status: 1, stderr: "secret" });
  const copy = backend => writeClipboardText("文本", { ...opts, backend });
  copy("wayland");
  assert.throws(() => copy("wayland"), failure("CLIPBOARD_TOOL_MISSING"));
  copy("x11");
  copy("x11");
  assert.throws(() => copy("x11"), failure("CLIPBOARD_FAILED"));
  assert.throws(() => copy(undefined), failure("CLIPBOARD_UNAVAILABLE"));
  assert.deepEqual(opts.calls.map(c => c.file), ["wl-copy", "wl-copy", "xclip", "xclip", "xsel", "xclip"]);
  assert.deepEqual(opts.calls[0].args, ["--type", "text/plain;charset=utf-8"]);
  assert.deepEqual(opts.calls[2].args, ["-selection", "clipboard", "-in"]);
  assert.deepEqual(opts.calls[4].args, ["--clipboard", "--input", "--logfile", "/dev/null"]);
  for (const { options } of opts.calls) {
    assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
    assert.deepEqual(options.input, Buffer.from("文本"));
  }
});

test("failed and unsafe native captures remove private output and never leak raw errors", t => {
  const opts = fixture(t, "win32", env => {
    fs.writeFileSync(env.IRIS_CLIP_OUT, "partial");
    throw new Error("secret");
  }, env => {
    fs.mkdirSync(env.IRIS_CLIP_OUT);
    return json({ kind: "image", mime: "image/png", revision: 10 });
  }, ok("bad json"), { status: 1, stderr: "private" });
  for (let i = 0; i < 4; i++) {
    assert.throws(() => readClipboard(opts), failure("CLIPBOARD_FAILED"));
    assert.deepEqual(fs.readdirSync(opts.tempDir), []);
  }
});

test("clipboard cleanup never masks the primary result on I/O errors", t => {
  const opts = fixture(t, "linux", ok("image/gif"), ok("raw"));
  const capture = readClipboard(opts);
  const remove = t.mock.method(fs, "rmSync", () => { throw new Error("busy"); });
  try { assert.doesNotThrow(() => capture.cleanup()); } finally { remove.mock.restore(); }
  capture.cleanup();
  assert.deepEqual(fs.readdirSync(opts.tempDir), []);
});

test("cards escape CommonMark labels before brackets and encode file URL punctuation", () => {
  const blobPath = path.resolve("中文 #%(a).png");
  const url = pathToFileURL(blobPath).href.replace("(a)", "%28a%29");
  assert.match(url, /^file:\/\/\/.*%20%23%25%28a%29\.png$/);
  const item = { blobPath, userTitle: " \0\t", aiTitle: "  a\\[b]\r\n\tc\x7f ", originalNames: ["original"], shortId: "short" };
  assert.equal(formatMarkdownCard(item), "![a\\\\\\[b\\] c](" + url + ")");
  assert.equal(formatMarkdownCard({ ...item, userTitle: " user " }), "![user](" + url + ")");
  assert.equal(formatMarkdownCard({ ...item, aiTitle: "" }), "![original](" + url + ")");
  assert.equal(formatMarkdownCard({ blobPath, shortId: "short" }), "![short](" + url + ")");
});

test("line formats include committed successes only; paths with CR or LF fail closed", () => {
  const item = { blobPath: path.resolve("file"), shortId: "abc" };
  const report = { items: [null, item, { ...item, error: "no" }, { ...item, ok: false },
    { ...item, noteCommitted: false }, { shortId: "missing" }, { ...item, overviewError: "preview" }] };
  assert.equal(formatClipOutput(report, "json"), JSON.stringify(report, null, 2));
  for (const [format, value] of [["ref", "abc"], ["markdown", formatMarkdownCard(item)], ["path", item.blobPath]]) {
    assert.equal(formatClipOutput(report, format), value + "\n" + value);
  }
  for (const blobPath of ["bad\npath", "bad\rpath"]) {
    assert.throws(() => formatClipOutput({ items: [item, { blobPath }] }, "path"), failure("CLIPBOARD_FAILED"));
  }
});

test("ingestClipboard commits once, uses the detected extension and a null source, deduplicates and renders on demand", t => {
  const { vault, img } = sample(t);
  const file = img + ".private.jpg";
  fs.renameSync(img, file);
  fs.utimesSync(file, 0, 0);
  const start = Date.now();
  const first = vault.ingestClipboard(file, { via: "not-allowed", userTitle: "sample" });
  assert.ok(first.archiveCommitted && first.noteCommitted && !first.deduplicated && !first.overviewPath);
  assert.equal(first.seenCount, 1);
  assert.match(first.originalNames[0], /^clipboard-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);
  assert.ok(Date.parse(first.fileMtime) >= start && Date.parse(first.fileMtime) <= Date.now());
  const raw = fs.readFileSync(first.notePath, "utf8");
  assert.ok(!raw.includes(".private.jpg"));
  const note = JSON.parse(raw);
  assert.equal(note.sources[0].path, null);
  assert.equal(note.sources[0].via, "clipboard");
  const next = vault.ingestClipboard(file, { overview: true });
  assert.equal(next.sha256, first.sha256);
  assert.equal(next.seenCount, 2);
  assert.ok(next.deduplicated && fs.existsSync(next.overviewPath));
  assert.equal(next.overviewLayout, "single");
  assert.ok(vault.verify().ok);
});

test("ingestClipboard preserves commits on preview failure and releases streamed stages before and after handoff", t => {
  const { vault, img } = sample(t);
  fs.truncateSync(img, 33);
  const receipt = vault.ingestClipboard(img, { overview: true });
  assert.ok(receipt.archiveCommitted && receipt.noteCommitted && receipt.overviewError);
  assert.equal(receipt.renderCompleted, false);
  assert.equal(receipt.retryBy, "sha256");
  const probe = vault.probeLocalFile.bind(vault);
  t.mock.method(vault, "probeLocalFile", (file, options) => probe(file, { ...options, forceStream: true }));
  for (const meta of [
    { get userTitle() { throw new Error("pre-handoff"); } },
    { beforeIngest() { throw new Error("post-handoff"); } },
  ]) {
    assert.throws(() => vault.ingestClipboard(img, meta), /handoff/);
    assert.ok(!fs.readdirSync(vault.blobsDir).some(file => file.endsWith(".tmp")));
  }
});
