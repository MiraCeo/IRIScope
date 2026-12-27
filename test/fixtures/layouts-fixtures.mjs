import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePng } from "../../src/imaging.mjs";
import { IrisVault } from "../../src/vault.mjs";

export function pattern(width, height) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    const y = Math.floor(i / width);
    data[i * 4] = x;
    data[i * 4 + 1] = y;
    data[i * 4 + 2] = 37 * x + 83 * y;
    data[i * 4 + 3] = (x + 3 * y) % 17 * 15;
  }
  return { width, height, data };
}

export function fixture(t, width, height, maxCrops = 120) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-layout-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "input.png");
  const src = pattern(width, height);
  fs.writeFileSync(file, encodePng(src));
  const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops });
  return { vault, file, src };
}

export const pageFile = (result, page) => path.join(result.cropsDir, result.filePrefix + page.suffix);

export function evidence(result, exact) {
  assert.equal(result.pixelExact, exact);
  assert.equal(result.maxNoteLevel, exact ? "verified-1:1" : "overview");
}
