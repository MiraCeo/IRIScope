import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolveVaultDir } from "../src/vault.mjs";

// Keep the wire response bounded, even for multi-page and high-entropy inputs.
// Retain the text receipt and original file routes if the whole set cannot fit.
const maxBytes = 6 * 1024 * 1024, maxImages = 8;
const png = Buffer.from("89504e470d0a1a0a", "hex");
const reject = () => { throw new Error("Non-inlineable IRIS image"); };

function routes(name, data) {
  if (name === "iris_overview" && !data.pages) return [data.outputPath];
  const list = data.pages ?? data.crops ?? data.sheets;
  if (!Array.isArray(list) || !list.length || list.length > maxImages) reject();
  return list.map(row => {
    if (row.outputPath || row.blobPath) return row.outputPath ?? row.blobPath;
    if (typeof data.cropsDir !== "string") reject();
    if (typeof row.file === "string") return path.join(data.cropsDir, row.file);
    if (typeof data.filePrefix !== "string" || typeof row.suffix !== "string") reject();
    return path.join(data.cropsDir, data.filePrefix + row.suffix);
  });
}

function image(root, route, remaining) {
  if (typeof route !== "string" || !route) reject();
  const file = path.resolve(root, route);
  const rel = path.relative(root, file).split(path.sep).join("/");
  const blob = /^blobs\/([a-f0-9]{2})\/([a-f0-9]{64})\.(png|jpe?g)$/.exec(rel);
  if (blob ? !blob[2].startsWith(blob[1]) : !/^crops\/(?:[a-f0-9]{64}|sheet)_[a-z0-9_.-]+\.png$/i.test(rel)) reject();
  // The receipt is not a general file reader. Never follow redirected paths.
  if (!fs.lstatSync(root).isDirectory()) reject();
  const expected = path.join(fs.realpathSync.native(root), rel);
  for (let dir = path.dirname(file); dir !== root; dir = path.dirname(dir)) {
    if (dir === path.dirname(dir) || fs.lstatSync(dir).isSymbolicLink()) reject();
  }
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > remaining ||
      fs.realpathSync.native(file) !== expected) reject();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let bytes;
  try {
    const same = stat => ["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"].every(k => stat[k] === before[k]);
    if (!same(fs.fstatSync(fd, { bigint: true }))) reject();
    bytes = Buffer.alloc(Number(before.size));
    let n = 0;
    while (n < bytes.length) {
      const count = fs.readSync(fd, bytes, n, bytes.length - n, n);
      if (!count) reject();
      n += count;
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(file, { bigint: true })) ||
        fs.realpathSync.native(file) !== expected) reject();
  } finally { fs.closeSync(fd); }
  if (blob && createHash("sha256").update(bytes).digest("hex") !== blob[2]) reject();
  const jpeg = blob && blob[3] !== "png";
  if (jpeg ? bytes[0] !== 255 || bytes[1] !== 216 : !bytes.subarray(0, 8).equals(png)) reject();
  return { length: bytes.length, block: { type: "image", mimeType: jpeg ? "image/jpeg" : "image/png",
    data: bytes.toString("base64"), _meta: { "codex/imageDetail": "original" } } };
}

export function appendImages(name, result, vaultDir) {
  if (!["iris_overview", "iris_crop", "iris_sheet"].includes(name) || result.isError ||
      result.content?.length !== 1 || result.content[0].type !== "text") return;
  try {
    const files = routes(name, JSON.parse(result.content[0].text));
    const root = path.resolve(resolveVaultDir(vaultDir));
    let remaining = maxBytes;
    const images = files.map(route => {
      const { length, block } = image(root, route, remaining);
      remaining -= length;
      return block;
    });
    result.content.push(...images);
  } catch {
    // Unavailable, unsupported or over-budget: the unmodified Core receipt
    // remains the authority for file-based delivery. No partial inline set.
    result._meta = { ...result._meta, "iris/inline": "file-only" };
  }
}
