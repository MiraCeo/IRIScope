import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  MAX_DECODE_FILE_BYTES, STREAM_HASH_THRESHOLD, parseImageHeader, probeImageFile, readDecodeBuffer,
} from "../src/headers.mjs";
import { IrisVault } from "../src/vault.mjs";
import { makeJpeg, makePng, segment, soi, tmpInput } from "./fixtures/headers-fixtures.mjs";

test("4 MiB is inclusive for buffered hashing; larger and forced probes stream and finish short writes", t => {
  const input = tmpInput(t);
  const stage = input + ".stage";
  const stagePath = () => stage;
  const limit = 4 * 1024 * 1024;
  assert.equal(STREAM_HASH_THRESHOLD, limit);
  const write = fs.writeSync;
  t.mock.method(fs, "writeSync", (fd, data, offset, size, pos) =>
    write(fd, data, offset, Math.min(size, 32 * 1024), pos));
  for (const [size, forceStream] of [[limit - 1, false], [limit, false], [limit + 1, false], [1024, true]]) {
    fs.truncateSync(input, size);
    const data = fs.readFileSync(input);
    const chunks = [];
    const result = probeImageFile(input, {
      decode: true, forceStream, stagePath, onStreamChunk: chunk => chunks.push(chunk.length),
    });
    assert.equal(result.bytes, size);
    assert.equal(result.sha256, crypto.createHash("sha256").update(data).digest("hex"));
    assert.deepEqual(result.header, parseImageHeader(data));
    if (size <= limit && !forceStream) {
      assert.deepEqual(result.buf, data);
      assert.deepEqual(chunks, []);
      assert.equal(result.stagedPath, undefined);
      assert.equal(fs.existsSync(stage), false);
    } else {
      assert.equal(result.buf, undefined);
      assert.equal(result.stagedPath, stage);
      assert.deepEqual(chunks, forceStream ? [size] : [...Array(16).fill(256 * 1024), 1]);
      assert.deepEqual(fs.readFileSync(stage), data);
      fs.unlinkSync(stage);
      const readOnly = probeImageFile(input, { forceStream });
      assert.equal(readOnly.sha256, result.sha256);
      assert.equal(readOnly.buf, undefined);
      assert.equal(readOnly.stagedPath, undefined);
    }
  }
});

test("vault edits claim the streamed stage and release it after commit, dedupe and pre-lock rejection", t => {
  const input = tmpInput(t);
  const vault = new IrisVault(path.join(path.dirname(input), "vault"));
  const app = segment(0xe2, Buffer.alloc(65533));
  fs.writeFileSync(input, Buffer.concat([soi, ...Array(64).fill(app), makeJpeg(4, 3).subarray(2)]));
  // The successful publisher clears stagedPath as soon as it unlinks the stage.
  const stages = [];
  const probeFile = vault.probeLocalFile.bind(vault);
  const probe = t.mock.method(vault, "probeLocalFile", (...args) => {
    const snapshot = probeFile(...args);
    stages.push(snapshot.stagedPath);
    return snapshot;
  }).mock;
  const rmdir = fs.rmdirSync;
  const stagedAtRelease = [];
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    const stage = stages.at(-1);
    if (dir === vault.lockPath && stage) stagedAtRelease.push(fs.existsSync(stage));
    return rmdir(dir, ...args);
  });
  const first = vault.ingestFile(input);
  assert.equal(first.archiveCommitted, true);
  const again = vault.ingestFile(input);
  assert.equal(again.sha256, first.sha256);
  assert.equal(again.deduplicated, true);
  assert.throws(() => vault.ingestFile(input, { beforeIngest() { throw new Error("reject snapshot"); } }),
    /reject snapshot/);
  assert.equal(probe.callCount(), 3);
  assert.equal(probe.calls[0].result.stagedPath, null);
  assert.deepEqual(stagedAtRelease, [false, false], "no staging hardlink survives writer unlock");
  for (const [i, stage] of stages.entries()) {
    assert.equal(probe.calls[i].result.buf, undefined);
    assert.equal(path.dirname(stage), vault.blobsDir);
    assert.equal(fs.existsSync(stage), false);
  }
  assert.equal(fs.statSync(first.blobPath).nlink, 1);
  assert.equal(vault.verify().ok, true);
});

test("large input: reject decode before reading, spool or hash in bounded chunks, flush and clean failures", t => {
  const input = tmpInput(t);
  const staged = input + ".tmp";
  const size = MAX_DECODE_FILE_BYTES + 1;
  fs.truncateSync(input, size);
  const read = fs.readSync;
  let reads = 0;
  t.mock.method(fs, "readSync", (fd, buf, pos, n, off) => {
    reads++;
    assert.ok(buf.length <= 256 * 1024);
    return read(fd, buf, pos, n, off);
  });
  const readFile = t.mock.method(fs, "readFileSync", () => { throw new Error("unbounded read"); });
  const stagePath = () => staged;
  assert.throws(() => probeImageFile(input, { decode: true, stagePath }), /100 MiB/);
  assert.throws(() => readDecodeBuffer(input), /100 MiB/);
  assert.equal(reads, 0);
  assert.throws(() => probeImageFile(input, { decode: h => h.width === 1, stagePath }), /100 MiB/);
  assert.equal(reads, 1);
  assert.equal(fs.existsSync(staged), false);
  const sync = t.mock.method(fs, "fsyncSync");
  const snapshot = probeImageFile(input, { decode: () => false, stagePath });
  assert.equal(snapshot.buf, undefined);
  assert.equal(snapshot.stagedPath, staged);
  assert.equal(snapshot.bytes, size);
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(fs.statSync(staged).size, size);
  const readOnly = probeImageFile(staged);
  assert.equal(readOnly.sha256, snapshot.sha256);
  assert.equal(readOnly.stagedPath, undefined);
  const hash = crypto.createHash("sha256");
  const png = makePng(1, 1);
  hash.update(png);
  const zeros = Buffer.alloc(256 * 1024);
  for (let left = size - png.length; left > 0; left -= zeros.length) hash.update(zeros.subarray(0, left));
  assert.equal(snapshot.sha256, hash.digest("hex"));
  assert.throws(() => probeImageFile(input, { stagePath }), /EEXIST/);
  assert.equal(fs.statSync(staged).size, size, "open failure must not remove an existing file");
  fs.unlinkSync(staged);
  sync.mock.mockImplementation(() => { throw new Error("injected fsync failure"); });
  assert.throws(() => probeImageFile(input, { stagePath }), /injected fsync/);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(readFile.mock.callCount(), 0);
});
