import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export const soi = Buffer.from([255, 216]);

export function segment(marker, data) {
  const b = Buffer.alloc(4 + data.length);
  b[0] = 0xff;
  b[1] = marker;
  b.writeUInt16BE(data.length + 2, 2);
  b.set(data, 4);
  return b;
}

export function makeJpeg(w, h) {
  const data = Buffer.alloc(w * h * 4, 200);
  return Buffer.from(jpeg.encode({ width: w, height: h, data }, 85).data);
}

export function makePng(w, h) {
  const png = new PNG({ width: w, height: h });
  png.data.fill(128);
  return PNG.sync.write(png);
}

export function tmpInput(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-headers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.png");
  fs.writeFileSync(input, makePng(1, 1));
  return input;
}
