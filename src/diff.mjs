// Raw, unrotated RGBA comparison. No source pixels or request labels enter the LRU.
import { MAX_DECODE_PIXELS } from "./headers.mjs";
import {
  copyRgbaRows, downscaleArea, downscaleIntegerBox, drawText5x7, encodePng, fillRect, planScaleToBounds,
} from "./imaging.mjs";

export const MAX_CONCURRENT_DIFF_BYTES = 560 * 1024 * 1024;
export const MAX_DIFF_BOXES = 16;
export const MAX_PATCH_PAIRS = 8;
const CANVAS_MAX = 2000, MARGIN = 8, GAP = 8, HEADER_H = 20;
const BAND_GAP = 12, PAIR_GAP = 4, PATCH_CONTEXT_PAD = 16;

const diffMetaCache = new Map();
export function clearDiffMetaCache() { diffMetaCache.clear(); }

export function lookupDiffMeta(key, { deleteGen, cropGen }, verify) {
  const entry = diffMetaCache.get(key);
  if (!entry) return;
  diffMetaCache.delete(key);
  if (entry.deleteGen !== deleteGen || entry.cropGen !== cropGen ||
      !verify(entry.expectedWidth, entry.expectedHeight, entry.artifactDigest)) return;
  diffMetaCache.set(key, entry);
  return { width: entry.expectedWidth, height: entry.expectedHeight, diffMeta: structuredClone(entry.meta) };
}

export function rememberDiffMeta({ fullKey, width, height, diffMeta }, { deleteGen, cropGen }, artifactDigest) {
  diffMetaCache.delete(fullKey);
  diffMetaCache.set(fullKey, {
    expectedWidth: width, expectedHeight: height, artifactDigest, deleteGen, cropGen, meta: structuredClone(diffMeta),
  });
  if (diffMetaCache.size > 64) diffMetaCache.delete(diffMetaCache.keys().next().value);
}

const rounded = n => Number(n.toFixed(6));
const deltaAt = (a, b, i) => Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]),
  Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
const area = r => (r.x1 - r.x0) * (r.y1 - r.y0);

// Index active rectangles by y0, with the maximum y1 in each subtree.
// Once overlaps are removed, all remaining y intervals are disjoint.
// Each rectangle enters/leaves the tree once, so even many tall columns
// of x-overlapping, y-disjoint boxes cost O(K log K) per sweep.
function sweep(boxes) {
  const ys = [...new Set(boxes.map(box => box.y0))].sort((a, b) => a - b);
  const base = 2 ** Math.ceil(Math.log2(ys.length));
  const leaves = new Map(ys.map((y, i) => [y, base + i]));
  const top = new Int32Array(2 * base), active = new Array(base), done = [];
  function set(y, box) {
    let i = leaves.get(y);
    active[i - base] = box;
    top[i] = box?.y1 ?? 0;
    while (i > 1) {
      i >>= 1;
      top[i] = Math.max(top[2 * i], top[2 * i + 1]);
    }
  }
  boxes.sort((a, b) => a.x0 - b.x0 || a.y0 - b.y0);
  for (const other of boxes) {
    while (top[1] > other.y0) {
      // Leftmost interval ending after other.y0. If it begins on or
      // beyond other.y1, no remaining interval can intersect other.
      let i = 1;
      while (i < base) i = top[2 * i] > other.y0 ? 2 * i : 2 * i + 1;
      const cur = active[i - base];
      if (cur.y0 >= other.y1) break;
      set(cur.y0, null);
      if (other.x0 >= cur.x1) {
        done.push(cur); // Lazy x expiry; touching an edge is not overlap.
        continue;
      }
      other.x0 = Math.min(cur.x0, other.x0);
      other.y0 = Math.min(cur.y0, other.y0);
      other.x1 = Math.max(cur.x1, other.x1);
      other.y1 = Math.max(cur.y1, other.y1);
      other.changedPixels += cur.changedPixels;
    }
    set(other.y0, other);
  }
  for (const box of active) if (box) done.push(box);
  return done;
}

// A union reaching back over the sweep line can bridge expired survivors.
// Re-sort and sweep again; every nonfinal pass shrinks the list.
export function mergeDiffBoxes(input) {
  let boxes = input.map(box => ({ ...box }));
  for (let pass = 0; boxes.length > 1 && pass < input.length; pass++) {
    const next = sweep(boxes);
    if (next.length === boxes.length) break;
    boxes = next;
  }
  return boxes.sort((a, b) => b.changedPixels - a.changedPixels || a.y0 - b.y0 || a.x0 - b.x0 || area(b) - area(a));
}

function compare({ width: w, height: h, data: a }, { data: b }, threshold) {
  const cellSize = Math.max(16, Math.ceil(Math.max(w, h) / 256));
  const cols = Math.ceil(w / cellSize), rows = Math.ceil(h / cellSize), cells = cols * rows;
  const count = new Uint32Array(cells);
  const minX = new Int32Array(cells).fill(w), minY = new Int32Array(cells).fill(h);
  const maxX = new Int32Array(cells), maxY = new Int32Array(cells);
  let changedPixels = 0, maxDelta = 0;
  for (let y = 0, i = 0; y < h; y++) {
    const row = Math.floor(y / cellSize) * cols;
    for (let x = 0; x < w; x++, i += 4) {
      const delta = deltaAt(a, b, i);
      maxDelta = Math.max(maxDelta, delta);
      if (delta <= threshold) continue;
      changedPixels++;
      const k = row + Math.floor(x / cellSize);
      count[k]++;
      minX[k] = Math.min(minX[k], x);
      maxX[k] = Math.max(maxX[k], x);
      minY[k] = Math.min(minY[k], y);
      maxY[k] = y;
    }
  }

  const queue = new Int32Array(cells), visited = new Uint8Array(cells), components = [];
  for (let k = 0; k < cells; k++) {
    if (!count[k] || visited[k]) continue;
    queue[0] = k;
    visited[k] = 1;
    const box = { x0: w, y0: h, x1: 0, y1: 0, changedPixels: 0 };
    for (let head = 0, tail = 1; head < tail; head++) {
      const n = queue[head], x = n % cols, y = Math.floor(n / cols);
      box.x0 = Math.min(box.x0, minX[n]);
      box.y0 = Math.min(box.y0, minY[n]);
      box.x1 = Math.max(box.x1, maxX[n] + 1);
      box.y1 = Math.max(box.y1, maxY[n] + 1);
      box.changedPixels += count[n];
      for (let ny = y - 1; ny <= y + 1; ny++) {
        if (ny < 0 || ny >= rows) continue;
        for (let nx = x - 1; nx <= x + 1; nx++) {
          if (nx < 0 || nx >= cols) continue;
          const j = ny * cols + nx;
          if (!count[j] || visited[j]) continue;
          visited[j] = 1;
          queue[tail++] = j;
        }
      }
    }
    components.push(box);
  }
  const boxes = mergeDiffBoxes(components), totalPixels = w * h;
  const diffBoxes = boxes.slice(0, MAX_DIFF_BOXES).map((r, i) => ({
    id: "#D" + (i + 1), changedPixels: r.changedPixels, areaRatio: rounded(area(r) / totalPixels),
    region: { x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 },
  }));
  return { sizeMismatch: false, identical: changedPixels === 0, changedPixels, totalPixels,
    changedRatio: rounded(changedPixels / totalPixels), maxDelta, totalDiffRegions: boxes.length, diffBoxes };
}

// Shared with contact sheets: compare snapped ratios, not rounded pixel sizes.
export function fitScale(w, h, availW, availH) {
  const { ratio } = planScaleToBounds(w, h, availW, availH);
  if (ratio) return { p: BigInt(ratio.p), q: BigInt(ratio.q) };
  return BigInt(availW) * BigInt(h) <= BigInt(availH) * BigInt(w)
    ? { p: BigInt(availW), q: BigInt(w) } : { p: BigInt(availH), q: BigInt(h) };
}

export function fitImage(src, w, h) {
  const plan = planScaleToBounds(src.width, src.height, w, h);
  if (plan.strategy === "native-1:1") return src;
  if (plan.ratio?.p === 1) return downscaleIntegerBox(src, plan.ratio.q);
  return downscaleArea(src, plan.renderedWidth, plan.renderedHeight, plan.ratio);
}

const textWidth = str => str.length ? str.length * 6 - 1 : 0;
const larger = (a, b) => a.p * b.q > b.p * a.q;
const two = [[2, 988, 1964], [1, 1984, 968]];
const three = [[2, 988, 968], [3, 656, 1964], [1, 1984, 636]];

function bestLayout(a, b, choices) {
  let best, score;
  for (const layout of choices) {
    const [, w, h] = layout;
    const sa = fitScale(a.width, a.height, w, h), sb = fitScale(b.width, b.height, w, h);
    const min = larger(sa, sb) ? sb : sa;
    if (!score || larger(min, score)) {
      best = layout;
      score = min;
    }
  }
  return best;
}

function overview(items, [cols, availW, availH], strip = false) {
  const panels = [];
  let right = 0, bottom = 0;
  for (const [i, item] of items.entries()) {
    const { width, height } = item;
    const { renderedWidth: w, renderedHeight: h } = planScaleToBounds(width, height, availW, availH);
    const panelW = Math.min(availW, Math.max(w, strip ? 120 : textWidth("#A BEFORE") + 8));
    const x = i % cols ? right + GAP : MARGIN;
    const y = i < cols ? MARGIN : bottom + GAP;
    const short = ["#A BEFORE", "#B AFTER", "#DIFF"][i];
    const long = short + " " + width + "x" + height;
    const label = i < 2 && textWidth(long) + 8 <= panelW ? long : short;
    const dst = { x: x + Math.floor((panelW - w) / 2), y: y + HEADER_H, w, h };
    panels.push({ x, y, panelW, label, availW, availH, dst });
    right = Math.max(right, x + panelW);
    bottom = Math.max(bottom, dst.y + h);
  }
  return { panels, width: right + MARGIN, height: bottom + MARGIN, patches: [] };
}

function packBand(layout, boxes, width, height) {
  const bandY = layout.height - MARGIN + BAND_GAP;
  const bandW = CANVAS_MAX - 2 * MARGIN, bandH = CANVAS_MAX - MARGIN - bandY;
  let rowX = 0, rowY = 0, rowH = 0;
  const unpacked = [];
  for (const { id, region: r } of boxes) {
    if (layout.patches.length >= MAX_PATCH_PAIRS * 2) {
      unpacked.push({ id, reason: "PAIR_LIMIT" });
      continue;
    }
    const x = Math.max(0, r.x - PATCH_CONTEXT_PAD), y = Math.max(0, r.y - PATCH_CONTEXT_PAD);
    const w = Math.min(width, r.x + r.w + PATCH_CONTEXT_PAD) - x;
    const h = Math.min(height, r.y + r.h + PATCH_CONTEXT_PAD) - y;
    const tileW = Math.max(w, textWidth(id + "-A") + 8), tileH = HEADER_H + h;
    // Do not advance the shelf on a failed trial (a later box may still fit).
    const current = rowX ? rowX + GAP : 0, next = rowY + rowH + GAP;
    const place = [
      [current, rowY, false], [current, rowY, true], [0, next, false], [0, next, true],
    ].find(([left, top, vertical]) =>
      left + (vertical ? tileW : 2 * tileW + PAIR_GAP) <= bandW &&
      top + (vertical ? 2 * tileH + PAIR_GAP : tileH) <= bandH);
    if (!place) {
      unpacked.push({ id, reason: "INSUFFICIENT_SPACE" });
      continue;
    }
    const [left, top, vertical] = place;
    rowX = left + (vertical ? tileW : 2 * tileW + PAIR_GAP);
    rowH = Math.max(top === rowY ? rowH : 0, vertical ? 2 * tileH + PAIR_GAP : tileH);
    rowY = top;
    layout.width = Math.max(layout.width, 2 * MARGIN + rowX);
    layout.height = bandY + rowY + rowH + MARGIN;
    for (const side of ["before", "after"]) {
      const second = side === "after";
      const slotX = MARGIN + left + (second && !vertical ? tileW + PAIR_GAP : 0);
      const slotY = bandY + top + (second && vertical ? tileH + PAIR_GAP : 0);
      const dst = { x: slotX + Math.floor((tileW - w) / 2), y: slotY + HEADER_H, w, h };
      layout.patches.push({ x: slotX, y: slotY, panelW: tileW, label: id + (second ? "-B" : "-A"),
        diffId: id, side, region: { x, y, w, h }, dst });
    }
  }
  if (unpacked.length) layout.unpackedDiffBoxes = unpacked;
}

export function planDiffCanvas(a, b, { sizeMismatch, identical, changedPixels, totalPixels, diffBoxes }) {
  if (sizeMismatch || identical) {
    return { ...overview([a, b], bestLayout(a, b, two)),
      patchFallbackReason: sizeMismatch ? "SIZE_MISMATCH" : "IDENTICAL" };
  }
  const globalChange = 20n * BigInt(changedPixels) > 7n * BigInt(totalPixels);
  if (!globalChange) {
    const strip = overview([a, b, a], [3, 656, 900], true);
    packBand(strip, diffBoxes, a.width, a.height);
    if (strip.patches.length) return strip;
  }
  return { ...overview([a, b, a], bestLayout(a, b, three)),
    patchFallbackReason: globalChange ? "GLOBAL_CHANGE" : "INSUFFICIENT_SPACE" };
}

function makeCanvas({ width, height, panels, patches }) {
  if (width > CANVAS_MAX || height > CANVAS_MAX) throw new Error("Invalid diff layout");
  const data = new Uint8Array(width * height * 4);
  fillRect(data, width, height, 0, 0, width, height, 229, 231, 235);
  for (const { x, y, panelW, label } of [...panels, ...patches]) {
    fillRect(data, width, height, x, y, panelW, HEADER_H, 31, 41, 55);
    drawText5x7(data, width, height, x + 4, y + 6, label, 255, 255, 255, x + panelW, y + HEADER_H);
  }
  if (patches.length) {
    const { dst } = panels[0];
    fillRect(data, width, height, MARGIN, dst.y + dst.h, width - 2 * MARGIN, BAND_GAP, 156, 163, 175);
  }
  return { data, width, height };
}

function paintSource(canvas, { availW, availH, dst }, src) {
  const fitted = fitImage(src, availW, availH);
  copyRgbaRows(fitted, { x: 0, y: 0, w: dst.w, h: dst.h }, canvas.data, canvas.width, dst.x, dst.y);
}

export const bin = (x, src, out) => Math.floor(((x + 1) * out - 1) / src);

function outline({ data, width, height }, dst, w, h, { id, region: r }) {
  const left = bin(r.x, w, dst.w), right = bin(r.x + r.w - 1, w, dst.w) + 1;
  const top = bin(r.y, h, dst.h), bottom = bin(r.y + r.h - 1, h, dst.h) + 1;
  // Only gray bins can be overwritten: never cover a nearby crimson bin,
  // even for boxes outside the top 16 or projections just one pixel wide.
  const gray = (x, y) => {
    const i = ((y + dst.y) * width + x + dst.x) * 4;
    return data[i] === data[i + 1];
  };
  for (let y = Math.max(0, top - 2); y < Math.min(dst.h, bottom + 2); y++) {
    for (let x = Math.max(0, left - 2); x < Math.min(dst.w, right + 2); x++) {
      if (y >= top && y < bottom && x === left) x = right;
      if (x >= dst.w || !gray(x, y)) continue;
      const i = ((y + dst.y) * width + x + dst.x) * 4;
      data[i] = 37; data[i + 1] = 99; data[i + 2] = 235;
    }
  }
  const tag = id.slice(1), tw = textWidth(tag);
  candidates: for (const [x, y] of [[left, top - 10], [left, bottom + 3], [right + 3, top], [left - tw - 3, top]]) {
    if (x < 0 || y < 0 || x + tw > dst.w || y + 7 > dst.h) continue;
    for (let j = y; j < y + 7; j++) for (let i = x; i < x + tw; i++) if (!gray(i, j)) continue candidates;
    drawText5x7(data, width, height, dst.x + x, dst.y + y, tag, 37, 99, 235);
    break;
  }
}

// BT.601 on a white backdrop is for display only; deltas use all four
// straight channels, including the RGB values of fully transparent pixels.
function luma(data, i) {
  const rgb = (299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) / 1000;
  return 255 + (rgb - 255) * data[i + 3] / 255;
}

function paintDiff(canvas, dst, { data: a, width: w, height: h }, { data: b }, threshold, boxes) {
  const { data, width } = canvas;
  for (let y = 0; y < dst.h; y++) {
    const y0 = Math.floor(y * h / dst.h), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / dst.h));
    for (let x = 0; x < dst.w; x++) {
      const x0 = Math.floor(x * w / dst.w), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / dst.w));
      let sum = 0, max = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let i = (sy * w + x0) * 4, end = (sy * w + x1) * 4; i < end; i += 4) {
          sum += luma(a, i) + luma(b, i);
          max = Math.max(max, deltaAt(a, b, i));
        }
      }
      const bg = Math.round(0.25 * sum / (2 * (x1 - x0) * (y1 - y0)) + 0.75 * 248);
      const alpha = max > threshold ? 0.45 + 0.55 * (max / 255) : 0;
      const pos = ((dst.y + y) * width + dst.x + x) * 4;
      data[pos] = Math.round(bg * (1 - alpha) + 225 * alpha);
      data[pos + 1] = Math.round(bg * (1 - alpha) + 29 * alpha);
      data[pos + 2] = Math.round(bg * (1 - alpha) + 72 * alpha);
      data[pos + 3] = 255;
    }
  }
  for (const box of boxes) outline(canvas, dst, w, h, box);
}

let activeBytes = 0, budget = MAX_CONCURRENT_DIFF_BYTES;
export function configureDiffForTest(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid diff budget");
  const previous = budget;
  budget = maxBytes;
  return () => { budget = previous; };
}

function failed(message, details = {}) {
  const code = "RENDER_FAILED";
  return Object.assign(new Error(message), { code, details: { code, ...details } });
}

function pixels({ width, height }) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height > MAX_DECODE_PIXELS) {
    throw failed("Invalid diff dimensions");
  }
  return width * height;
}

export function renderDiff(before, after, threshold, decode) {
  const n = pixels(before), m = pixels(after);
  const same = before.sha256 === after.sha256;
  const sizeMismatch = before.width !== after.width || before.height !== after.height;
  if (same && sizeMismatch) throw failed("Inconsistent diff source dimensions");
  const reserve = same || sizeMismatch ? 4 * Math.max(n, m) + 16 * 1024 * 1024 : 8 * n + 20 * 1024 * 1024;
  if (activeBytes + reserve > budget) {
    throw failed("Diff memory budget exceeded", { reason: "DIFF_MEMORY_LIMIT", retryable: true });
  }
  function read(item) {
    const src = decode(item);
    if (src?.width !== item.width || src.height !== item.height || src.data?.length !== src.width * src.height * 4) {
      throw failed("Invalid decoded diff pixels");
    }
    return src;
  }
  activeBytes += reserve;
  try {
    // In mismatch mode the first read is scoped to a single paint call.
    const a = sizeMismatch ? null : read(before);
    const b = same ? a : sizeMismatch ? null : read(after);
    const stats = !same && !sizeMismatch ? compare(a, b, threshold) : {
      sizeMismatch, identical: same ? true : null, changedPixels: same ? 0 : null,
      totalPixels: same ? n : null, changedRatio: same ? 0 : null, maxDelta: same ? 0 : null,
      totalDiffRegions: 0, diffBoxes: [],
    };
    const layout = planDiffCanvas(before, after, stats);
    const canvas = makeCanvas(layout);
    const { panels, patches, patchFallbackReason, unpackedDiffBoxes } = layout;
    paintSource(canvas, panels[0], a ?? read(before));
    paintSource(canvas, panels[1], b ?? read(after));
    if (panels[2]) paintDiff(canvas, panels[2].dst, a, b, threshold, stats.diffBoxes);
    const packedMeta = patches.map(({ diffId, side, region, dst, label: slot }) => {
      copyRgbaRows(side === "before" ? a : b, region, canvas.data, canvas.width, dst.x, dst.y);
      return { diffId, side, slot, region, dst };
    });
    const oa = before.exifOrientation, ob = after.exifOrientation;
    const note = oa !== ob || [oa, ob].some(o => o !== undefined && o !== 1);
    const diffMeta = { ...stats, packedMeta, ...(patchFallbackReason && { patchFallbackReason }),
      ...(unpackedDiffBoxes && { unpackedDiffBoxes }), ...(oa !== ob && { orientationMismatch: true }),
      ...(note && { orientationNote: `Raw unrotated pixels; EXIF orientation A: ${oa ?? "unknown"}, B: ${ob ?? "unknown"}.` }) };
    return { png: encodePng(canvas), width: canvas.width, height: canvas.height, diffMeta };
  } finally {
    activeBytes -= reserve;
  }
}
