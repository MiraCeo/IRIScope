import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { PNG } from "../src/vendor-codecs.mjs";
import {
  addOuterPixelRuler, encodePng, overviewRef, planIntervals, planOverviewArtifact,
  planOverviewLayout, prepareOverviewRef, renderAreaWindow,
} from "../src/imaging.mjs";
import { bestFold, shouldAutoFold } from "../src/pack-grouping.mjs";
import { InvalidParamsError } from "../src/vault.mjs";
import { pattern, fixture, evidence } from "./fixtures/layouts-fixtures.mjs";

test("focus validation precedes direct transport, folding and fallback, which reuse ordinary cache keys", () => {
  const clipped = { x: -0.5, y: 1.1, w: 10, h: 8, label: "corner" };
  for (const format of ["webp", "gif", "bmp"]) {
    const item = { width: 64, height: 64, format, bitDepth: 8 };
    const direct = planOverviewArtifact(item, { ruler: false, focusBoxes: [clipped] });
    assert.equal(direct.name, null);
    assert.equal(direct.plan.focusFallbackReason, "DIRECT_ORIGINAL");
    assert.throws(() => planOverviewArtifact(item, { ruler: false, focusBoxes: [{ ...clipped, x: 64 }] }), InvalidParamsError);
  }
  for (const [width, height, reason, box] of [
    [640, 90, "FOLD_LAYOUT", clipped], [140, 90, "NATIVE_OVERVIEW", clipped],
    [640, 400, "INSUFFICIENT_SPACE", { x: 0, y: 0, w: 500, h: 100 }],
  ]) {
    const item = { width, height }, opts = { maxSide: 256 };
    const { plan, name } = planOverviewArtifact(item, { ...opts, focusBoxes: [box] });
    assert.equal(plan.focusFallback, true);
    assert.equal(plan.focusFallbackReason, reason);
    assert.equal(name, planOverviewArtifact(item, opts).name);
    assert.equal(plan.focusRegions, undefined);
    assert.deepEqual(plan.unpackedFocusBoxes, [box === clipped
      ? { readId: "#1", label: "corner", region: { x: 0, y: 1, w: 10, h: 9 } }
      : { readId: "#1", region: box }]);
    for (const invalid of [null, { ...clipped, w: Infinity }, { ...clipped, x: width }, { ...clipped, y: height }]) {
      assert.throws(() => planOverviewArtifact(item, { ...opts, focusBoxes: [box, invalid] }), InvalidParamsError);
    }
  }
});

test("direct and paginated overviews expose no joinable single-PNG artifacts", t => {
  const { vault, file } = fixture(t, 100, 300);
  const direct = prepareOverviewRef(vault, file, { ruler: false, maxSide: 400 });
  const pages = prepareOverviewRef(vault, direct.item.sha256, { layout: "pages", maxSide: 256 });
  assert.deepEqual(direct.artifacts, []);
  assert.deepEqual(pages.artifacts, []);
  assert.equal(direct.render().strategy, "direct-blob");
  assert.equal(pages.render().pages.length, 2);
});

test("Paeth PNG preserves RGBA bytes, including hidden RGB, noise and one-pixel axes", (t) => {
  const encode = t.mock.method(PNG.sync, "write");
  const noise = pattern(193, 83);
  let seed = 1234;
  for (let i = 0; i < noise.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    noise.data[i] = seed >>> 24;
  }
  for (const src of [pattern(256, 33), noise, pattern(100, 1), pattern(1, 100)]) {
    const png = PNG.sync.read(encodePng(src));
    assert.deepEqual([png.width, png.height], [src.width, src.height]);
    assert.deepEqual(png.data, src.data);
  }
  assert.equal(encode.mock.callCount(), 4);
  for (const call of encode.mock.calls) {
    const { colorType, filterType, deflateStrategy } = call.arguments[1]; // pngjs adds its other defaults in place
    assert.deepEqual([colorType, filterType, deflateStrategy], [6, 4, 3]);
  }
});

test("shared intervals and automatic layout honor exact 1.25× gain, ruler and tie-breaking", () => {
  assert.deepEqual(planIntervals(5, 1, 120), [[0, 5]]);
  assert.deepEqual(planIntervals(13, 3, 2), [[0, 5], [3, 9], [7, 13]]);
  const plan = (width, height, opts = {}) => planOverviewLayout({ width, height }, { maxSide: 400, ...opts });
  assert.equal(plan(74, 420).layout, "single"); // 7/8 -> native: < 1.25×
  assert.equal(plan(74, 465).layout, "fold");   // 4/5 -> native: exactly 1.25×
  assert.equal(plan(74, 465).foldCount, 2);    // k=2 and k=3 both fit natively
  assert.equal(plan(74, 465, { ruler: false }).layout, "single");
  assert.equal(plan(74, 465, { layout: "single" }).layout, "single");
  assert.equal(plan(1440, 2880, { maxSide: 2000 }).layout, "single"); // R=2, not enough gain
  assert.equal(plan(300, 300, { layout: "fold" }).layout, "fold");
  assert.equal(plan(40, 400).layout, "single"); // long axis must strictly exceed T
});

test("wide auto-fold uses the fill gate, including the exact 3/8 to 3/7 boundary", () => {
  for (const [w, h, p, q] of [[3440, 1440, 2, 3], [3840, 1600, 3, 5], [5120, 2160, 3, 7], [6880, 2880, 1, 3]]) {
    const size = [w, h], opts = { maxSide: 2000 };
    const plan = planOverviewLayout(size, opts);
    assert.equal(plan.layout, "fold");
    assert.equal(plan.foldCount, 2);
    assert.deepEqual(plan.scale, { p, q });
    evidence(plan, false);
    assert.equal(planOverviewLayout(size, { ...opts, layout: "single" }).layout, "single");
    assert.equal(planOverviewLayout(size, { ...opts, ruler: false }).layout, "single");
  }
  for (const size of [[2560, 1080], [3840, 2160]]) {
    assert.equal(planOverviewLayout(size, { maxSide: 2000 }).layout, "single");
  }
  const bounds = { axis: "x", maxSide: 2000, long: 5120 };
  const m = 1e15;
  const one = { finalWidth: 2000, finalHeight: 1099, ratio: { p: 3 * m, q: 8 * m } };
  const fold = { scale: { p: 3 * m, q: 7 * m } };
  assert.equal(shouldAutoFold(one, fold, bounds), true);
  assert.equal(shouldAutoFold(one, { scale: { p: 3 * m - 1, q: 7 * m } }, bounds), false);
  assert.equal(shouldAutoFold({ ...one, finalHeight: 1100 }, fold, bounds), false);
  assert.equal(shouldAutoFold({ ...one, ratio: { p: 13, q: 20 } }, { scale: { p: 3, q: 4 } }, bounds), false);
});

test("k=5,6 need 120px after charging each strip's ruler and gutters on both axes", () => {
  for (const axis of ["x", "y"]) {
    const size = axis === "y" ? [512, 21600] : [21600, 512];
    const min = k => k * (120 + (axis === "y" ? 52 : 28)) + (k - 1) * 4;
    for (const [maxSide, k] of [[min(5) - 1, 4], [min(5), 5], [min(6) - 1, 5], [min(6), 6], [2000, 6]]) {
      const plan = planOverviewLayout(size, { maxSide });
      assert.equal(plan.foldCount, k, axis + " at " + maxSide);
      assert.ok(plan.finalWidth <= maxSide && plan.finalHeight <= maxSide);
      assert.equal(plan.strips.length, k);
      evidence(plan, false);
    }
  }
  const tiny = { short: 1, long: 1, maxSide: 2000, axis: "x" };
  assert.equal(bestFold({ ...tiny, overlap: 0 }), null);
  assert.equal(bestFold({ ...tiny, overlap: 1 }), null);
});

test("overviewRef rejects invalid combinations, over-budget images and page counts before ingest", (t) => {
  const { file, vault } = fixture(t, 12, 4473);
  for (const bad of [
    { layout: "other" }, { layout: "fold", ruler: false }, { layout: "pages", ruler: true },
    { layout: "auto", overlap: 0 }, { layout: "single", overlap: 120 }, { overlap: 0 },
    { layout: "pages", overlap: -1 }, { layout: "fold", overlap: 129 },
    { layout: "pages", overlap: 1.5 }, { layout: "fold", overlap: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => overviewRef(vault, file, { maxSide: 256, ...bad }), InvalidParamsError);
  }
  assert.throws(() => planOverviewLayout({ width: 120, height: 12 }, { layout: "fold" }), InvalidParamsError);
  const opts = { layout: "pages", maxSide: 256 };
  assert.throws(() => overviewRef(vault, file, opts), err =>
    err instanceof InvalidParamsError && err.details?.error === "PAGE_LIMIT_EXCEEDED" &&
    err.details.requiredPages === 33 && err.details.limit === 32 && !!err.details.recommendation);
  const bad = fs.readFileSync(file);
  bad.writeUInt32BE(64_000_001, 20);
  fs.writeFileSync(file, bad);
  assert.throws(() => overviewRef(vault, file, opts), err =>
    err.details?.error !== "PAGE_LIMIT_EXCEEDED" && /budget|64 MP|limit/i.test(err.message));
  assert.equal(fs.existsSync(vault.blobsDir), false);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(fs.existsSync(vault.root), false);
});

test("pages derive exact short-side scale, source coverage and midpoint ownership on both axes", () => {
  for (const [width, height, p, q, overlap, mode] of [
    [1440, 12438, 1, 1, 120, "auto"], [7001, 2101, 2000, 2101, 121, "auto"],
    [2880, 9001, 2, 3, 0, "auto"], [7101, 2999, 1, 2, 1000, "integer"],
    [2000, 2000, 1, 1, 120, "auto"],
  ]) {
    const r = planOverviewLayout({ width, height }, { layout: "pages", maxSide: 2000, overlap, mode });
    const y = height >= width, S = Math.min(width, height), L = Math.max(width, height);
    const U = Math.ceil(S * p / q), V = Math.ceil(L * p / q);
    const n = V <= 2000 ? 1 : Math.ceil((V - overlap) / (2000 - overlap));
    assert.equal(r.axis, y ? "y" : "x");
    assert.deepEqual(r.scale, { p, q });
    assert.deepEqual(r.virtualSize, y ? [U, V] : [V, U]);
    assert.equal(r.pages.length, n);
    evidence(r, p === q);
    const rect = (a, b) => y ? { x: 0, y: a, w: S, h: b - a } : { x: a, y: 0, w: b - a, h: S };
    const t = i => Math.floor(i * (V - overlap) / n);
    const start = i => Math.floor(t(i) * q / p);
    const end = i => Math.min(L, Math.ceil((t(i + 1) + overlap) * q / p));
    let k = 0;
    for (const [i, page] of r.pages.entries()) {
      const next = i === n - 1 ? L : Math.floor((end(i) + start(i + 1)) / 2);
      assert.equal(page.u, t(i));
      assert.deepEqual(page.readRegion, rect(start(i), end(i)));
      assert.deepEqual(page.coreRegion, rect(k, next));
      assert.ok(start(i) <= k && k < next && next <= end(i));
      k = next;
    }
    assert.equal(k, L);
  }
});

test("global area windows use exact numerator weights, premultiplied alpha and clipped tails", () => {
  const src = pattern(5, 3);
  for (let i = 0; i < 15; i++) {
    const x = i % 5, y = Math.floor(i / 5);
    src.data.set(x === 1 ? [0, 0, 255, 0] : [x * 40, y * 40, 0, 255], i * 4);
  }
  const result = renderAreaWindow(src, { p: 2, q: 3, dstX: 1, dstY: 1, dstW: 3, dstH: 1 });
  assert.deepEqual([...result.data], [80, 67, 0, 170, 133, 67, 0, 255, 160, 67, 0, 255]);
});

test("million-pixel fold rulers space absolute ticks across all four strips at 256px", () => {
  for (const vertical of [true, false]) {
    const size = vertical ? [16, 1_000_000] : [1_000_000, 16];
    const plan = planOverviewLayout(size, { layout: "fold", maxSide: 256 });
    assert.equal(plan.foldCount, 4);
    for (const { src: [x, y, w, h], dst: [, , width, height], id } of plan.strips) {
      const label = (vertical ? "C" : "R") + id;
      const frame = addOuterPixelRuler(pattern(width, height), w, h, plan.scale, { x, y, label });
      const ticks = [];
      for (let i = 0; i < (vertical ? height : width); i++) {
        const px = vertical ? 48 : 52 + i;
        const py = vertical ? 28 + i : 24;
        if (frame.data[(py * frame.width + px) * 4] === 55) ticks.push(i);
      }
      const start = vertical ? y : x;
      const end = start + (vertical ? h : w);
      const expected = [];
      for (let v = Math.ceil(start / 100_000) * 100_000; v < end; v += 100_000) {
        expected.push(Math.floor((v - start) * plan.scale.p / plan.scale.q));
      }
      assert.deepEqual(ticks, expected);
      assert.ok(ticks.every((p, i) => !i || p - ticks[i - 1] >= 76));
    }
  }
});
