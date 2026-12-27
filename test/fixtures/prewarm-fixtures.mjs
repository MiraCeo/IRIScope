import fs from "node:fs";
import path from "node:path";

// Exhaust the initial synchronous attempts. The barrier's continuation runs
// after the prewarm flight has registered its asynchronous unlock retry.
export function injectUnlockFailure(t, lockPath, retries, barrier) {
  const target = path.resolve(lockPath);
  const rmdir = fs.rmdirSync;
  let remaining = retries;
  const mock = t.mock.method(fs, "rmdirSync", (dir, ...rest) => {
    if (remaining > 0 && path.resolve(String(dir)) === target) {
      if (--remaining === 0) barrier?.release();
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return rmdir(dir, ...rest);
  });
  return {
    get remaining() { return remaining; },
    restore: () => mock.mock.restore(),
  };
}
