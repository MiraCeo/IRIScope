import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { IrisVault } from "../../src/vault.mjs";

export function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-vault-"));
}

export function writeTestPng(filePath, w, h, seed = 42) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = seed & 0xff;
    png.data[i + 1] = (seed + 50) & 0xff;
    png.data[i + 2] = (seed + 100) & 0xff;
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

export function sample(t) {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, "sample.png");
  writeTestPng(img, 3, 2);
  return { vault: new IrisVault(path.join(tmp, "vault")), img };
}
