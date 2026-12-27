import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearCache } from "../../src/cache-maintenance.mjs";
import { IrisVault } from "../../src/vault.mjs";

export const nowMs = 1_700_000_005_000;
export const crop = n => "a".repeat(64) + "_c_v4_x0_y0_" + n + "x1.png";
export const overview = "b".repeat(64) + "_ov_v17_f1_m2000_o120_a_k2.png";
export const thumb = n => n.toString(16).padStart(64, "0") + "_th_t1_m320.png";
export const empty = { cleared: 0, bytesCleared: 0, skippedProtected: 0, skippedActive: 0, skippedUnsafe: 0, failed: 0 };
export const generations = (cropGen, thumbGen) => ({ schemaVersion: 1, deleteGen: 0, cropGen, thumbGen });

export function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-cache-clear-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(home, "vault"));
  vault.ensureLayout();
  vault.directory(vault.thumbsDir, true);
  const clear = target => clearCache(vault, { target }, { nowMs });
  function put(dir, name, age = 5000, content = "abc") {
    const file = path.join(dir, name);
    const time = new Date(nowMs - age);
    fs.writeFileSync(file, content);
    fs.utimesSync(file, time, time);
    return file;
  }
  function pair(dir, name, age, hashAge = age) {
    const png = put(dir, name, age);
    put(dir, name + ".sha256", hashAge, "hash");
    return png;
  }
  return { home, vault, clear, put, pair, crops: vault.cropsDir, thumbs: vault.thumbsDir };
}
