import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "../src/vendor-codecs.mjs";
import {
  cropRgba, downscaleIntegerBox, encodePng, generateCrops, generateOverview, overviewRef,
  cacheDigest, planCropArtifacts, planOverviewArtifact, planOverviewLayout, prepareCropRef,
  prepareOverviewRef, renderAreaWindow, renderCropPixels, renderOverviewPixels,
} from "../src/imaging.mjs";
import { InvalidParamsError } from "../src/vault.mjs";
import { pattern, fixture, pageFile, evidence } from "./fixtures/layouts-fixtures.mjs";

test("transferable v4 plans reproduce foreground filenames, pixels and name-bound checksums", t => {
  const { vault, file, src } = fixture(t, 2051, 79);
  const options = { layout: "auto", maxSide: 512, ruler: true };
  const prepared = prepareOverviewRef(vault, file, options);
  const { item } = prepared;
  const roi = { boxes: [{ x: 7, y: 3, w: 1900, h: 64 }] };
  const packed = prepareCropRef(vault, item.sha256, roi);
  const crops = prepareCropRef(vault, item.sha256, { ...roi, pack: false });
  fs.unlinkSync(file); // No re-resolution or replay of the ingest after a join.
  const fold = planOverviewArtifact(item, options);
  const sheets = planCropArtifacts(item, roi);
  const tiles = planCropArtifacts(item, { ...roi, pack: false });
  assert.deepEqual(prepared.artifacts, [fold]);
  assert.deepEqual(packed.artifacts, sheets);
  assert.deepEqual(crops.artifacts, tiles);
  assert.match(fold.name, /_ov_v4_f1_m512_o120_a_k4\.png$/);
  assert.equal(sheets.length, 1);
  assert.match(sheets[0].name, /_pk_v4_[0-9a-f]{16}\.png$/);
  assert.deepEqual(tiles.map(a => a.name), [
    `${item.sha256}_c_v4_7_3_980x64.png`,
    `${item.sha256}_c_v4_927_3_980x64.png`,
  ]);
  const singleOptions = { layout: "single", maxSide: 512 };
  const single = planOverviewArtifact(item, singleOptions);
  const outputs = [prepared.render(), generateOverview(vault, item, singleOptions),
    ...packed.render().crops, ...crops.render().crops];
  assert.equal(vault.resolveRef(item.sha256).seenCount, 1);
  for (const [i, a] of structuredClone([fold, single, ...sheets, ...tiles]).entries()) {
    const pixels = a.kind === "overview" ? renderOverviewPixels(src, a) : renderCropPixels(src, a);
    assert.deepEqual([pixels.width, pixels.height], [a.width, a.height]);
    const png = encodePng(pixels);
    const digest = createHash("sha256").update(a.name + "\0", "utf8").update(png).digest("hex");
    assert.equal(cacheDigest(a.name, png), digest);
    const { outputPath, cached } = outputs[i];
    assert.equal(cached, false);
    assert.equal(outputPath, path.join(vault.cropsDir, a.name));
    assert.deepEqual(fs.readFileSync(outputPath), png);
    assert.equal(fs.readFileSync(outputPath + ".sha256", "utf8"), digest);
  }
});

test("focus bands preserve the entire single view, the centered divider and every 1:1 RGBA byte", t => {
  for (const bottom of [true, false]) {
    const { vault, file, src } = fixture(t, bottom ? 960 : 580, bottom ? 580 : 960);
    const boxes = Array.from({ length: 8 }, (_, i) => ({ x: i * 43, y: i * 61, w: 80, h: 20 }));
    boxes[0].label = "focus";
    const opts = { maxSide: 512 };
    const item = vault.resolveRef(file);
    const single = renderOverviewPixels(src, planOverviewArtifact(item, opts));
    const { width: w, height: h } = single;
    for (let n = 1; n <= 8; n++) {
      const focusBoxes = boxes.slice(0, n);
      const artifact = planOverviewArtifact(item, { ...opts, focusBoxes });
      const { plan, width, height } = artifact;
      assert.equal(plan.focusBand, bottom ? "bottom" : "right");
      assert.ok(width <= opts.maxSide && height <= opts.maxSide);
      assert.equal(plan.focusPlacements.length, n);
      if (n !== 1 && n !== 8) continue;
      const receipt = generateOverview(vault, item, { ...opts, focusBoxes });
      evidence(receipt, false);
      assert.equal(receipt.composite, "overview-focus");
      assert.equal(receipt.layout, "single");
      assert.equal(receipt.idMode, "request-v1");
      assert.match(receipt.rulerNote, /scaled overview.*never verified-1:1.*focusRegions.*unscaled/);
      assert.deepEqual(receipt.overviewRegion, { mode: "overview", dst: { x: 0, y: 0, w, h } });
      assert.deepEqual(receipt.focusRegions, plan.focusRegions);
      assert.equal(receipt.focusRegions.length, n);
      assert.equal(receipt.focusPlacements, undefined);
      const png = PNG.sync.read(fs.readFileSync(receipt.outputPath));
      assert.deepEqual([png.width, png.height], [width, height]);
      assert.deepEqual(cropRgba(png, 0, 0, w, h).data, single.data);
      const pixel = (x, y) => [...png.data.subarray((y * width + x) * 4, (y * width + x + 1) * 4)];
      for (let d = 0; d < 12; d++) {
        const color = d === 5 || d === 6 ? [75, 85, 99, 255] : [209, 213, 219, 255];
        for (let u = 0; u < (bottom ? width : height); u++) {
          assert.deepEqual(bottom ? pixel(u, h + d) : pixel(w + d, u), color);
        }
      }
      for (const [i, region] of receipt.focusRegions.entries()) {
        const { label, ...box } = boxes[i], { dst } = region;
        assert.deepEqual(region, {
          slot: "#" + (i + 1), readId: "#" + (i + 1), ...(label && { label }),
          mode: "1:1", pixelExact: true, region: box, dst,
        });
        assert.deepEqual([dst.w, dst.h], [box.w, box.h]);
        assert.ok(bottom ? dst.y - 20 >= h + 12 : dst.x >= w + 12);
        assert.deepEqual(pixel(dst.x, dst.y - 20), [31, 41, 55, 255]);
        assert.deepEqual(pixel(dst.x, dst.y - 1), [107, 114, 128, 255]);
        assert.deepEqual(cropRgba(png, dst.x, dst.y, dst.w, dst.h).data, cropRgba(src, box.x, box.y, box.w, box.h).data);
      }
      const { x, y } = receipt.focusRegions[0].dst;
      assert.deepEqual(pixel(x + 17, y), [17, 0, 117, 0]); // hidden RGB is not composited onto gray
    }
  }
});

test("focus cache identity ignores labels but separates origins, duplicates, order, scale mode and ruler", t => {
  const { vault, file } = fixture(t, 900, 520);
  const item = vault.resolveRef(file);
  const a = { x: 1, y: 2, w: 80, h: 16 }, b = { ...a, x: 2 };
  const opts = { maxSide: 512 };
  const key = (focusBoxes, extra) => planOverviewArtifact(item, { ...opts, ...extra, focusBoxes }).name;
  assert.match(key([a]), /^[a-f0-9]{64}_ov_v4_of1_[a-f0-9]{16}\.png$/);
  assert.equal(new Set([key([a]), key([b]), key([a, a]), key([a, b]), key([b, a]),
    key([a], { mode: "integer" }), key([a], { ruler: false }), key([a], { maxSide: 513 })]).size, 8);
  const first = generateOverview(vault, item, { ...opts, focusBoxes: [a, a] });
  const second = generateOverview(vault, item, { ...opts, focusBoxes: [a, { ...a, label: "different" }] });
  assert.equal(second.outputPath, first.outputPath);
  assert.equal(second.cached, true);
  assert.deepEqual(second.focusRegions.map(r => [r.readId, r.label]), [["#1", undefined], ["#2", "different"]]);
  const alt = planOverviewLayout([520, 400], {
    ...opts, mode: "integer", focusBoxes: [{ ...a, h: 330 }],
  });
  assert.ok(alt.overviewWidth > alt.overviewHeight);
  assert.equal(alt.focusBand, "right"); // preferred bottom band is too short
});

test("decoded page PNGs overlap byte-for-byte on a single virtual grid (native, rational, fit, BOX)", (t) => {
  const overlap = 37;
  for (const [w, h, p, q, mode] of [
    [17, 655, 1, 1, "auto"], [373, 950, 2, 3, "auto"],
    [805, 263, 256, 263, "auto"], [1201, 333, 1, 2, "integer"],
  ]) {
    const { vault, file, src } = fixture(t, w, h);
    const r = overviewRef(vault, file, { layout: "pages", mode, maxSide: 256, overlap });
    assert.equal(r.layout, "pages");
    assert.deepEqual(r.scale, { p, q });
    assert.equal(r.exifOrientation, 1);
    assert.equal(r.orientationNote, undefined);
    assert.equal(r.overlap, overlap);
    evidence(r, p === q);
    const y = r.axis === "y";
    const [dstW, dstH] = r.virtualSize;
    const reference = p === 1 ? downscaleIntegerBox(src, q)
      : renderAreaWindow(src, { p, q, dstX: 0, dstY: 0, dstW, dstH });
    let previous;
    for (const [i, page] of r.pages.entries()) {
      assert.equal(page.page, i + 1);
      assert.equal(page.suffix, String(i + 1).padStart(2, "0") + ".png");
      const png = PNG.sync.read(fs.readFileSync(pageFile(r, page)));
      assert.deepEqual(page.size, [png.width, png.height]);
      assert.ok(Math.max(...page.size) <= 256);
      const full = cropRgba(reference, y ? 0 : page.u, y ? page.u : 0, ...page.size);
      assert.ok(png.data.equals(full.data), "page must use the same global origin and scale");
      const strip = (image, tail) => {
        const a = tail ? (y ? image.height : image.width) - overlap : 0;
        return cropRgba(image, y ? 0 : a, y ? a : 0, y ? image.width : overlap, y ? overlap : image.height).data;
      };
      if (previous) assert.ok(Buffer.from(previous).equals(strip(png, false)), "overlap must be identical");
      previous = strip(png, true);
    }
  }
});

test("EXIF changes neither page pixels nor persisted original-matrix core regions", t => {
  const { file, vault } = fixture(t, 61, 521);
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  const bytes = jpeg.encode({ ...pattern(61, 521), exifBuffer }).data;
  fs.writeFileSync(file, bytes);
  const src = jpeg.decode(bytes, { useTArray: true });
  const result = overviewRef(vault, file, { layout: "pages", maxSide: 256 });
  assert.deepEqual(result.originalSize, [61, 521]);
  assert.equal(result.axis, "y");
  assert.equal(result.exifOrientation, 6);
  assert.match(result.orientationNote, /raw decoded pixel matrix/);
  evidence(result, true);
  for (const page of result.pages) {
    const { x, y, w, h } = page.readRegion;
    const image = PNG.sync.read(fs.readFileSync(pageFile(result, page)));
    assert.ok(image.data.equals(cropRgba(src, x, y, w, h).data));
  }
  const observations = result.pages.map(p => ({
    level: result.maxNoteLevel, region: p.coreRegion, content: "page " + p.page,
  }));
  vault.appendNote(result.sha256, { observations });
  const saved = vault.readNote(result.sha256).note;
  assert.deepEqual(saved.observations.map(o => o.region), result.pages.map(p => p.coreRegion));
  assert.equal(vault.verify().ok, true);
});

test("32-page cap is inclusive; the vault quota also gates pages but not fold navigation", (t) => {
  const { vault, file } = fixture(t, 7, 4472, 32);
  const opts = { layout: "pages", maxSide: 256 };
  const r = overviewRef(vault, file, opts);
  assert.equal(r.count, 32);
  assert.equal(r.pages.length, 32);
  assert.ok(r.pages.every(page => fs.existsSync(pageFile(r, page))));
  const small = fixture(t, 7, 4472, 2);
  assert.throws(() => overviewRef(small.vault, small.file, opts), err =>
    err instanceof InvalidParamsError && err.details.requiredPages === 32 && err.details.limit === 2);
  assert.equal(fs.existsSync(small.vault.indexPath), false);
  const fold = overviewRef(small.vault, small.file, { layout: "fold", maxSide: 256, overlap: 128 });
  assert.equal(fold.pageCount, 32); // projected pages always use their own 120px default
  assert.equal(fold.pagesPixelExact, true);
  assert.equal(fold.bandsOmitted, true);
  assert.ok(fold.bandsOmittedReason);
  assert.equal(fold.readingBands, undefined);
  assert.ok(fs.existsSync(fold.outputPath));
  const png = PNG.sync.read(fs.readFileSync(fold.outputPath));
  assert.ok(Math.max(png.width, png.height) <= 256);
  const over = planOverviewLayout({ width: 7, height: 4473 }, { layout: "fold", maxSide: 256 });
  assert.equal(over.pageCount, 33);
  assert.equal(over.bandsOmitted, true);
  assert.equal(over.readingBands, undefined);
});

test("folds preserve axis and RGBA, expose only original reading bands and mark absolute ticks", (t) => {
  for (const axis of ["y", "x"]) {
    const y = axis === "y";
    const [width, height] = y ? [74, 541] : [541, 74];
    const { vault, file, src } = fixture(t, width, height);
    const r = overviewRef(vault, file, { maxSide: 400, layout: "fold", overlap: 40 });
    assert.equal(r.layout, "fold");
    assert.equal(r.axis, axis);
    assert.equal(r.foldCount, 2);
    assert.deepEqual(r.strips.map(s => s.id), [1, 2]);
    assert.match(r.rulerNote, /original|absolute/i);
    evidence(r, false); // a fold is not a verified image, even with 1:1 content
    const png = PNG.sync.read(fs.readFileSync(r.outputPath));
    assert.ok(Math.max(png.width, png.height) <= 400);
    const expected = planOverviewLayout({ width, height }, { layout: "pages", maxSide: 400 });
    assert.equal(r.pagesPixelExact, true);
    assert.deepEqual(r.readingBands,
      expected.pages.map(page => ({ id: page.page, region: page.readRegion, fitsSingleCrop: true })));
    for (const [i, s] of r.strips.entries()) {
      const a = i === 0 ? 0 : 250;
      const length = i === 0 ? 290 : 291;
      assert.deepEqual(s.src, y ? [0, a, width, length] : [a, 0, length, height]);
      assert.deepEqual(s.dst, y ? [52 + i * (52 + width + 4), 28, width, length]
        : [52, 28 + i * (28 + height + 4), length, height]);
      const actual = Buffer.from(cropRgba(png, ...s.dst).data);
      assert.ok(actual.equals(cropRgba(src, ...s.src).data), "no rotation or compositing onto the gutter");
    }
    const [x0, y0] = r.strips[1].dst;
    const corner = (x, y) => png.data[4 * ((y0 - 28 + 10 + y) * png.width + x0 - 52 + 16 + x)];
    assert.equal(corner(0, 0), y ? 229 : 55); // C vs R at the left of the 5×7 top row
    assert.equal(corner(4, 0), y ? 55 : 229);
    assert.equal(corner(7, 0), 55); // label "2", not PX or the previous strip's "1"
    const tick = u => png.data[4 * ((y ? y0 + u : y0 - 4) * png.width + (y ? x0 - 4 : x0 + u))];
    assert.equal(tick(0), 243);  // origin 250 is not a multiple of 100
    assert.equal(tick(50), 55);  // first tick is 300 in original coordinates
    assert.equal(tick(150), 55); // then 400
  }
  const large = planOverviewLayout({ width: 2101, height: 7001 }, { layout: "fold", maxSide: 2000 });
  assert.equal(large.pagesPixelExact, false);
  assert.ok(large.readingBands.length > 1);
  assert.ok(large.readingBands.every(b => b.region.w === 2101 && b.fitsSingleCrop === false));
});

test("reading bands over 1800px need autoTile:false for one contiguous lossless region", t => {
  const { vault, file } = fixture(t, 8, 12438);
  const fold = overviewRef(vault, file, { layout: "fold", maxSide: 2000 });
  const band = fold.readingBands[0];
  assert.equal(band.region.h, 1879);
  assert.equal(band.fitsSingleCrop, true);
  assert.match(fold.rulerNote, /autoTile:\s*false/);
  const item = vault.resolveRef(fold.sha256);
  const boxes = [band.region];
  const tiled = generateCrops(vault, item, { boxes, pack: false });
  assert.equal(tiled.count, 2);
  const packed = generateCrops(vault, item, { boxes });
  assert.deepEqual([packed.count, packed.regionCount, packed.packed], [1, 2, true]);
  assert.deepEqual(packed.crops[0].packedRegions.map(p => p.region).sort((a, b) => a.y - b.y),
    tiled.crops.map(c => c.region));
  const single = generateCrops(vault, item, { boxes, autoTile: false });
  assert.equal(single.count, 1);
  assert.deepEqual(single.crops[0].region, band.region);
  assert.equal(single.crops[0].fitsLosslessReadFile, true);
});

test("scaled fold picks the best actual ratio once for all strips, including the longer tail", (t) => {
  for (const [w, h, p, q] of [[100, 901, 3, 4], [901, 100, 7, 8]]) {
    const { vault, file, src } = fixture(t, w, h);
    const r = overviewRef(vault, file, { layout: "fold", maxSide: 400 });
    assert.equal(r.foldCount, 3);
    const out = PNG.sync.read(fs.readFileSync(r.outputPath));
    for (const s of r.strips) {
      const region = cropRgba(src, ...s.src);
      const dstW = Math.ceil(region.width * p / q), dstH = Math.ceil(region.height * p / q);
      assert.deepEqual(s.dst.slice(2), [dstW, dstH]);
      const expected = renderAreaWindow(region, { p, q, dstX: 0, dstY: 0, dstW, dstH });
      assert.ok(Buffer.from(cropRgba(out, ...s.dst).data).equals(expected.data));
    }
  }
});

test("single evidence, pages cache reuse, partial rerender and managed LRU keys", (t) => {
  const { vault, file } = fixture(t, 21, 300);
  const item = vault.resolveRef(file);
  const direct = generateOverview(vault, item, { layout: "single", ruler: false, maxSide: 400 });
  assert.equal(direct.layout, "single");
  assert.equal(direct.strategy, "direct-blob");
  evidence(direct, true);
  evidence(generateOverview(vault, item, { layout: "single", maxSide: 400 }), false);
  const fold = generateOverview(vault, item, { layout: "fold", maxSide: 256 });
  assert.match(path.basename(fold.outputPath), /_ov_v4_f1_m256_o120_a_k[234]\.png$/);
  const decode = t.mock.method(PNG.sync, "read");
  const encode = t.mock.method(PNG.sync, "write");
  const render = () => generateOverview(vault, item, { layout: "pages", maxSide: 256, mode: "integer" });
  const first = render();
  assert.equal(first.filePrefix, item.sha256 + "_ov_v4_pg1_m256_o120_i_");
  assert.deepEqual(first.pages.map(p => p.cached), [false, false]);
  assert.equal(decode.mock.callCount(), 1);
  assert.deepEqual(render().pages.map(p => p.cached), [true, true]);
  assert.equal(decode.mock.callCount(), 1);
  const paths = first.pages.map(p => pageFile(first, p));
  fs.unlinkSync(paths[1]);
  assert.deepEqual(render().pages.map(p => p.cached), [true, false]);
  assert.equal(decode.mock.callCount(), 2);
  assert.equal(encode.mock.callCount(), 3);
  for (const old of [fold.outputPath, paths[0]]) fs.utimesSync(old, new Date(0), new Date(0));
  vault.maxCrops = 2;
  assert.equal(vault.pruneCrops(), 2);
  assert.equal(fs.existsSync(fold.outputPath), false);
  assert.equal(fs.existsSync(paths[0]), false);
  assert.equal(fs.existsSync(paths[1]), true);
  assert.equal(fs.existsSync(fold.outputPath + ".sha256"), false);
  assert.equal(fs.existsSync(paths[0] + ".sha256"), false);
  assert.equal(fs.existsSync(paths[1] + ".sha256"), true);
});
