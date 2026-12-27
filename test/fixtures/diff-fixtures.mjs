import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { generateSheet } from "../../src/sheet.mjs";
import { IrisVault } from "../../src/vault.mjs";

export function diffVault(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-diff-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, vault };
}

export function source(width, height, sha = "a") {
  return { width, height, sha256: sha.repeat(64), data: Buffer.alloc(width * height * 4), exifOrientation: 1 };
}

export function changed(a, points) {
  const b = { ...a, sha256: "b".repeat(64), data: Buffer.from(a.data) };
  for (const [x, y, value = 255, channel = 0] of points) b.data[(y * a.width + x) * 4 + channel] = value;
  return b;
}

export function fixtures(t, w = 64, h = 24, points = [[5, 7]]) {
  const { vault, dir } = diffVault(t);
  const ingest = (src, name) => {
    const file = path.join(dir, name + ".png");
    fs.writeFileSync(file, PNG.sync.write(src));
    return vault.ingestFile(file);
  };
  const original = source(w, h);
  const a = ingest(original, "A"), b = ingest(changed(original, points), "B");
  const args = { grid: "diff", refs: [a.sha256, b.sha256] };
  const run = (opts = {}) => generateSheet(vault, { ...args, ...opts }).sheets[0];
  return { vault, dir, a, b, args, run };
}
