import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { beginUpload } from "../../src/app-upload.mjs";
import { IrisVault, sha256Buffer } from "../../src/vault.mjs";

const MiB = 1024 * 1024;
const source = { originalName: "样本.png", via: "app-picker" };
const image = PNG.sync.write(new PNG({ width: 5, height: 3 }));
const begin = (vault, data = image, id = "A", options = {}) =>
  beginUpload(vault, { ...source, bytes: data.length, ...options }, id).uploadId;
const chunk = (uploadId, data = image, offset = 0) =>
  ({ uploadId, offset, chunkSha256: sha256Buffer(data), base64: data.toString("base64") });
const dir = (vault, id) => path.join(vault.uploadsDir, id);
const part = (vault, id) => path.join(dir(vault, id), "payload.part");
const session = (vault, id) => path.join(dir(vault, id), "session.json");

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-app-upload-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return new IrisVault(path.join(tmp, "vault"));
}

function age(vault, id, key, minutes) {
  const file = session(vault, id);
  const state = JSON.parse(fs.readFileSync(file));
  state[key] -= minutes * 60_000;
  fs.writeFileSync(file, JSON.stringify(state));
}

function failReceipts(t, vault, uploadId, count) {
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (count && to === session(vault, uploadId) && JSON.parse(fs.readFileSync(from)).state === "completed") {
      count--;
      throw Object.assign(new Error("receipt write failed"), { code: "EIO" });
    }
    rename(from, to);
  });
}

export { MiB, source, image, begin, chunk, dir, part, session, fixture, age, failReceipts };
