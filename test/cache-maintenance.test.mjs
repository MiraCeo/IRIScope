import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tryThumbLock } from "../src/app-images.mjs";
import { cacheEvents, clearCache, resolveCachePolicy } from "../src/cache-maintenance.mjs";
import { GENERATIONS_FILE, readGenerations } from "../src/governance.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";
import { crop, overview, thumb, empty, generations, fixture } from "./fixtures/cache-maintenance-fixtures.mjs";

test("cache policy: explicit and env precedence is per limit, zero disables thumbnails but not crops", () => {
  const defaults = {
    crops: { limit: 120, source: "default" }, cropBytes: { limit: 268435456, source: "default" },
    thumbs: { limit: 500, source: "default" },
    thumbBytes: { limit: 134217728, source: "default" },
  };
  assert.deepEqual(resolveCachePolicy({}, {}), defaults);
  for (const value of [null, true, false, "", " ", "-1", "3.5", "never", Infinity, 2 ** 53]) {
    assert.deepEqual(resolveCachePolicy({ maxCrops: value, maxCropBytes: value, maxThumbs: value, maxThumbBytes: value }, {
      AGY_IRIS_MAX_CROPS: value, AGY_IRIS_MAX_CROP_BYTES: value, AGY_IRIS_MAX_THUMBS: value, AGY_IRIS_MAX_THUMB_BYTES: value,
    }), defaults);
  }
  const env = { AGY_IRIS_MAX_CROPS: " 1 ", AGY_IRIS_MAX_THUMBS: "3", AGY_IRIS_MAX_THUMB_BYTES: "0" };
  assert.deepEqual(resolveCachePolicy({}, env), {
    cropBytes: defaults.cropBytes,
    crops: { limit: 1, source: "env" }, thumbs: { limit: 3, source: "env" }, thumbBytes: { limit: 0, source: "env" },
  });
  assert.deepEqual(resolveCachePolicy({ maxCrops: 0, maxThumbs: 0, maxThumbBytes: 27 }, env), {
    cropBytes: defaults.cropBytes,
    crops: { limit: 1, source: "env" }, thumbs: { limit: 0, source: "explicit" }, thumbBytes: { limit: 27, source: "explicit" },
  });
  assert.deepEqual(resolveCachePolicy({ maxCrops: 23 }, env).crops, { limit: 23, source: "explicit" });
  assert.deepEqual(resolveCachePolicy({}, { AGY_IRIS_MAX_CROPS: "0" }), defaults);
});

test("clear counts logical pairs and orphan digests, deleting PNG first under vault and target locks", t => {
  const { vault, crops, thumbs, clear, put, pair } = fixture(t);
  const png = pair(crops, crop(1)), orphan = put(crops, overview + ".sha256");
  const single = put(crops, crop(2)), thumbPng = pair(thumbs, thumb(1)), thumbOrphan = put(thumbs, thumb(2) + ".sha256");
  const order = [];
  const unlink = fs.unlinkSync;
  const mockUnlink = t.mock.method(fs, "unlinkSync", file => {
    const target = String(file);
    const dir = path.dirname(target);
    if (dir === crops || dir === thumbs) {
      assert.equal(vault._lockDepth, 1);
      assert.ok(fs.existsSync(vault.lockPath));
      if (dir === thumbs) assert.ok(fs.existsSync(path.join(thumbs, ".cache.lock")));
      assert.deepEqual(readGenerations(vault.root), generations(1, dir === thumbs ? 1 : 0));
      order.push(target);
    }
    return unlink(file);
  });
  try {
    assert.deepEqual(clear("crops"), {
      ok: true, action: "clearCache", target: "crops", partial: false,
      crops: { ...empty, cleared: 3, bytesCleared: 13 }, thumbs: empty,
    });
    assert.deepEqual(new Set(order), new Set([png, png + ".sha256", single, orphan]));
    assert.ok(order.indexOf(png) < order.indexOf(png + ".sha256"));
    assert.ok(fs.existsSync(thumbPng));
    const revoke = t.mock.fn();
    cacheEvents.on("beforeCropClear", revoke);
    t.after(() => cacheEvents.off("beforeCropClear", revoke));
    assert.deepEqual(clear("thumbs"), {
      ok: true, action: "clearCache", target: "thumbs", partial: false,
      crops: empty, thumbs: { ...empty, cleared: 2, bytesCleared: 10 },
    });
    assert.equal(revoke.mock.callCount(), 0);
    assert.equal(order.length, 7);
    assert.ok(order.indexOf(thumbPng) < order.indexOf(thumbPng + ".sha256"));
    assert.ok(order.includes(thumbOrphan));
    assert.deepEqual(fs.readdirSync(crops), []);
    assert.deepEqual(fs.readdirSync(thumbs), []);
    assert.equal(clear("both").partial, false);
    assert.deepEqual(readGenerations(vault.root), generations(2, 2)); // fence even a still-empty cache
  } finally {
    mockUnlink.mock.restore();
  }
});

test("4999 ms, future mtimes and a recently updated half protect the whole entry; 5000 ms is clearable", t => {
  const { clear, pair, put, crops, thumbs, vault } = fixture(t);
  const keep = [], remove = [];
  for (const [dir, name] of [[crops, crop], [thumbs, thumb]]) {
    keep.push(pair(dir, name(1), 4999, 5000), pair(dir, name(2), -2000), pair(dir, name(3), 9000, 4999));
    keep.push(put(dir, name(4) + ".sha256", 4999));
    remove.push(pair(dir, name(5), 5000));
  }
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.equal(result.code, "CACHE_CLEAR_PARTIAL");
  for (const stats of [result.crops, result.thumbs]) {
    assert.deepEqual(stats, { ...empty, skippedProtected: 4, cleared: 1, bytesCleared: 7 });
  }
  for (const file of keep) {
    assert.ok(fs.existsSync(file));
    if (file.endsWith(".png")) assert.ok(fs.existsSync(file + ".sha256"));
  }
  for (const file of remove) assert.ok(!fs.existsSync(file) && !fs.existsSync(file + ".sha256"));
  assert.throws(() => clearCache(vault, { target: "both", force: true }), InvalidParamsError);
  assert.throws(() => clear("*"), InvalidParamsError);
});

test("managed names only: preserve links, nested folders, temp files, locks, uploads, intents and logs", t => {
  const { home, vault, crops, thumbs, put, pair, clear } = fixture(t);
  const unrelated = [put(vault.pendingDir, "e".repeat(64) + ".json"), put(vault.directory(vault.logsDir, true), "iris.jsonl"),
    put(vault.directory(vault.uploadsDir, true), "upload.tmp"), put(vault.notesDir, crop(10)), put(vault.blobsDir, thumb(10))];
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const sentry = put(outside, crop(3));
  const invalid = [thumb(2), crop(1).toUpperCase(), crop(2).slice(1), crop(1) + ".sha256.sha256",
    crop(1).replace("_v4_", "_v_"), crop(1).replace("_c_", "_cc_"), crop(1).replace("x0", "x-0"),
    "." + crop(1) + ".tmp", ".vault.lock", "foreign.png"];
  for (const name of invalid) unrelated.push(put(crops, name));
  for (const name of [crop(9), thumb(1).replace("_m320", "_m321"), ".pending"]) unrelated.push(put(thumbs, name));
  const nested = path.join(crops, crop(4));
  fs.mkdirSync(nested);
  unrelated.push(put(nested, crop(1)));
  fs.symlinkSync(outside, path.join(crops, crop(5)), "junction");
  unrelated.push(put(crops, crop(5) + ".sha256"));
  fs.linkSync(sentry, path.join(crops, crop(6)));
  unrelated.push(put(crops, crop(6) + ".sha256"));
  fs.linkSync(sentry, path.join(thumbs, thumb(3) + ".sha256"));
  unrelated.push(put(thumbs, thumb(3)));
  const good = pair(thumbs, thumb(4));
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, skippedUnsafe: invalid.length + 3 });
  assert.deepEqual(result.thumbs, { ...empty, skippedUnsafe: 4, cleared: 1, bytesCleared: 7 });
  assert.ok(!fs.existsSync(good));
  assert.ok(fs.lstatSync(path.join(crops, crop(5))).isSymbolicLink());
  assert.equal(fs.statSync(sentry).nlink, 3);
  for (const file of unrelated) assert.equal(fs.readFileSync(file, "utf8"), "abc");
});

test("active P0 basenames count once even before publication; a busy thumbnail lock only blocks that bucket", t => {
  const { vault, clear, pair, crops, thumbs } = fixture(t);
  const held = pair(crops, crop(1)), cold = pair(crops, crop(2)), png = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock");
  fs.mkdirSync(lock);
  assert.throws(() => clear("thumbs"), { code: "CACHE_BUSY" });
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
  cacheEvents.once("beforeCropClear", (key, active) => {
    assert.equal(key, vault.physicalKey);
    assert.ok(fs.existsSync(cold));
    active.add(crop(1)).add(overview);
  });
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, skippedActive: 2, cleared: 1, bytesCleared: 7 });
  assert.deepEqual(result.thumbs, { ...empty, failed: 1 });
  assert.ok(fs.existsSync(held) && fs.existsSync(held + ".sha256") && !fs.existsSync(cold));
  assert.ok(fs.existsSync(lock) && fs.existsSync(png));
  assert.deepEqual(readGenerations(vault.root), generations(1, 0));
  fs.mkdirSync(vault.lockPath);
  assert.throws(() => clear("both"), { code: "CACHE_BUSY" });
  assert.ok(fs.existsSync(vault.lockPath));
});

test("a failed PNG unlink preserves its sidecar; a replaced sidecar is not unlinked after a successful PNG removal", t => {
  const { home, clear, pair, put, crops } = fixture(t);
  const blocked = pair(crops, crop(1)), replaced = pair(crops, crop(2));
  const outside = put(home, "outside");
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (file === blocked) throw Object.assign(new Error("PRIVATE-ERROR"), { code: "EIO" });
    unlink(file);
    if (file === replaced) {
      unlink(file + ".sha256");
      fs.linkSync(outside, file + ".sha256");
    }
  });
  const result = clear("crops");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, bytesCleared: 3, skippedUnsafe: 1, failed: 1 });
  assert.ok(fs.existsSync(blocked) && fs.existsSync(blocked + ".sha256"));
  assert.ok(!fs.existsSync(replaced) && fs.existsSync(replaced + ".sha256"));
  assert.equal(fs.statSync(outside).nlink, 2);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});

test("unsafe cache roots and corrupt generation journals fail closed, without repairing or following them", t => {
  const { home, vault, clear, put, thumbs, crops } = fixture(t);
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const external = put(outside, crop(1)), png = put(thumbs, thumb(1));
  fs.rmdirSync(crops);
  fs.symlinkSync(outside, crops, "junction");
  assert.throws(() => clear("crops"), { code: "CACHE_UNSAFE" });
  assert.ok(fs.existsSync(external));
  const file = put(vault.root, GENERATIONS_FILE, 5000, "corrupt");
  assert.throws(() => clear("thumbs"), { code: "GENERATIONS_INVALID" });
  assert.equal(fs.readFileSync(file, "utf8"), "corrupt");
  assert.ok(fs.existsSync(png));
  assert.ok(!fs.existsSync(vault.lockPath) && !fs.existsSync(path.join(thumbs, ".cache.lock")));
});

test("maintenance never initializes a missing vault or follows an unsafe thumbnail lock", t => {
  const { home, vault, thumbs, clear, pair } = fixture(t);
  const missing = new IrisVault(path.join(home, "missing"));
  assert.throws(() => missing.clearCache({ target: "thumbs" }), { code: "VAULT_NOT_FOUND" });
  assert.equal(fs.existsSync(missing.root), false);
  const file = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock");
  fs.symlinkSync(vault.notesDir, lock, "junction");
  assert.throws(() => clear("thumbs"), { code: "CACHE_UNSAFE" });
  assert.ok(fs.lstatSync(lock).isSymbolicLink());
  assert.ok(fs.existsSync(file) && fs.existsSync(file + ".sha256"));
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
});

test("synchronous thumbnail lock refuses contention and never removes a replacement directory", t => {
  const { vault, thumbs } = fixture(t);
  const lock = path.join(thumbs, ".cache.lock");
  assert.throws(() => tryThumbLock(vault, dir => {
    assert.equal(dir, thumbs);
    assert.throws(() => tryThumbLock(vault, () => assert.fail("concurrent writer")), { code: "CACHE_BUSY" });
    fs.renameSync(lock, lock + ".previous");
    fs.mkdirSync(lock);
  }), { code: "CACHE_UNSAFE" });
  assert.ok(fs.existsSync(lock));
});

test("clearCache distinguishes replaced cache inodes even when their Number representations collide", t => {
  const { clear, put, crops } = fixture(t);
  const file = put(crops, crop(1)), lstat = fs.lstatSync;
  let ino = 2n ** 55n;
  t.mock.method(fs, "lstatSync", (name, options) => {
    const stat = lstat(name, options);
    if (name === file) stat.ino = options?.bigint ? ino++ : Number(ino++);
    return stat;
  });
  assert.deepEqual(clear("crops").crops, { ...empty, skippedUnsafe: 1 });
  assert.ok(fs.existsSync(file));
});
