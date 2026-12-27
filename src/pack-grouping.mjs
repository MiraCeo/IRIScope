// Shared by the browser queue and the prewarm scheduler. No vault or codec dependencies.
export const QUEUE_PACK_MAX_SIDE = 2000, QUEUE_PACK_HEADER_HEIGHT = 20, QUEUE_PACK_GUTTER = 4;
export const QUEUE_CROP_MAX_TILE = 1800, QUEUE_CROP_OVERLAP = 60, QUEUE_CROP_MAX_TILES = 32;
export const OVERVIEW_RULER_LEFT = 52, OVERVIEW_RULER_TOP = 28, OVERVIEW_GUTTER = 4;
export const DEFAULT_STRIP_OVERLAP = 120, FOCUS_BAND_GAP = 12;

const integer = Number.isSafeInteger, json = JSON.stringify;
const product = (a, b) => BigInt(a) * BigInt(b);
const positive = n => integer(n) && n > 0;

export function reduced(p, q) {
  let a = p, b = q;
  while (b) [a, b] = [b, a % b];
  return { p: p / a, q: q / a };
}

// Only the largest fitting numerator at each denominator can win.
// Ascending denominators and a strict comparison keep the fraction reduced.
export function autoRatio(available, original) {
  let best;
  for (let q = 2; q <= 8; q++) {
    const p = Math.min(q - 1, Number(product(available, q) / BigInt(original)));
    if (p && (!best || product(p, best.q) > product(best.p, q))) best = { p, q };
  }
  return best && 20n * product(best.p, original) >= 19n * product(available, best.q) ? best : null;
}

export function scaleStrategy(ratio) {
  if (!ratio) return "area-fit";
  const { p, q } = ratio;
  if (p === q) return "native-1:1";
  return p === 1 ? `integer-box-1/${q}` : `rational-area-${p}_${q}`;
}

// The queue needs only auto geometry. Keep integer-only mode, receipt strings
// and divisor rounding out of its bundle without duplicating any pixel math.
function scalePixels(w, h, availW, availH, pick = autoRatio) {
  const [a, b] = product(availW, h) <= product(availH, w) ? [availW, w] : [availH, h];
  const ratio = a >= b ? { p: 1, q: 1 } : pick(a, b);
  const scaled = n => ratio
    ? Number((product(n, ratio.p) + BigInt(ratio.q - 1)) / BigInt(ratio.q))
    : Math.max(1, Number(product(n, a) / BigInt(b)));
  return { ratio, renderedWidth: scaled(w), renderedHeight: scaled(h) };
}

// Ruler and gutter have already been charged; internal bounds may be smaller than 256.
export function planScaleToBounds(w, h, availW, availH, mode = "auto", ParamError = RangeError) {
  if (![w, h, availW, availH].every(positive)) {
    throw new ParamError("Expected positive integer image dimensions and bounds");
  }
  const pick = mode === "integer" ? (a, b) => ({ p: 1, q: Math.ceil(b / a) }) : autoRatio;
  const { ratio, ...size } = scalePixels(w, h, availW, availH, pick);
  // divisor is receipt metadata only, never an input to a scale comparison.
  const divisor = ratio ? ratio.q / ratio.p : Number(Math.max(w / availW, h / availH).toFixed(4));
  return { strategy: scaleStrategy(ratio), divisor, ...(ratio && { ratio }), ...size };
}

const planner = (mode, ParamError) => (w, h, aw, ah) => planScaleToBounds(w, h, aw, ah, mode, ParamError);

function overviewGeometry(w, h, maxSide, ruler, measure) {
  const left = ruler ? OVERVIEW_RULER_LEFT : 0, top = ruler ? OVERVIEW_RULER_TOP : 0;
  const plan = measure(w, h, maxSide - left, maxSide - top);
  return { ...plan, finalWidth: left + plan.renderedWidth, finalHeight: top + plan.renderedHeight, ruler };
}

export function planOverviewScale(w, h, { maxSide = QUEUE_PACK_MAX_SIDE, mode, ruler = true } = {}, ParamError) {
  const plan = overviewGeometry(w, h, maxSide, ruler, planner(mode, ParamError));
  if (plan.strategy === "native-1:1") delete plan.ratio; // v3 public shape
  return plan;
}

export const bestFold = bounds => foldGeometry(bounds, planner(bounds.mode));

function foldGeometry({ short, long, axis, maxSide, overlap = DEFAULT_STRIP_OVERLAP }, measure) {
  if (overlap >= long) return null;
  const vertical = axis === "y";
  const availLong = maxSide - (vertical ? OVERVIEW_RULER_TOP : OVERVIEW_RULER_LEFT);
  let best = null;
  for (let k = 2; k <= 6; k++) {
    const slot = Math.floor((maxSide - (k - 1) * OVERVIEW_GUTTER) / k);
    const availShort = slot - (vertical ? OVERVIEW_RULER_LEFT : OVERVIEW_RULER_TOP);
    if (availShort < (k >= 5 ? 120 : 1) || availLong < 1 || (!overlap && k > long)) continue;
    const longest = Math.ceil((long - overlap) / k) + overlap;
    const plan = measure(short, longest, availShort, availLong);
    const scale = plan.ratio ?? reduced(plan.renderedHeight, longest);
    if (!best || product(scale.p, best.scale.q) > product(best.scale.p, scale.q)) {
      best = { foldCount: k, strategy: plan.strategy, scale };
    }
  }
  return best;
}

export function shouldAutoFold(single, fold, { maxSide, axis, long }) {
  if (!fold) return false;
  const one = single.ratio ?? reduced(axis === "y" ? single.renderedHeight : single.renderedWidth, long);
  const a = product(fold.scale.p, one.q), b = product(one.p, fold.scale.q);
  return 4n * a >= 5n * b || (
    20n * product(single.finalWidth, single.finalHeight) < 11n * product(maxSide, maxSide) &&
    20n * BigInt(one.p) < 13n * BigInt(one.q) && 7n * a >= 8n * b
  );
}

export function clipBox(box, width, height) {
  if (!box || !integer(box.x) || !integer(box.y) || !positive(box.w) || !positive(box.h) ||
      (box.label != null && typeof box.label !== "string")) return null;
  const x = Math.max(0, box.x), y = Math.max(0, box.y);
  const w = Math.min(width, box.x + box.w) - x, h = Math.min(height, box.y + box.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function focusBands({ finalWidth: w, finalHeight: h }, maxSide) {
  const bottom = [0, h + FOCUS_BAND_GAP], right = [w + FOCUS_BAND_GAP, 0];
  return (w >= h ? [bottom, right] : [right, bottom])
    .filter(([x, y]) => maxSide > x && maxSide - y > QUEUE_PACK_HEADER_HEIGHT);
}

export function canPlanOverviewFocus(width, height, boxes, { maxSide = QUEUE_PACK_MAX_SIDE } = {}) {
  const long = Math.max(width, height), short = Math.min(width, height);
  if (!positive(width) || !positive(height) || !integer(maxSide) || maxSide <= OVERVIEW_RULER_LEFT || long <= maxSide ||
      !Array.isArray(boxes) || !boxes.length || boxes.length > 8) return false;
  const clipped = Array.from(boxes, b => clipBox(b, width, height));
  if (clipped.includes(null)) return false;
  const single = overviewGeometry(width, height, maxSide, true, scalePixels);
  const bounds = { short, long, axis: height >= width ? "y" : "x", maxSide };
  if (single.ratio?.q === 1 ||
      (long >= 2 * short && shouldAutoFold(single, foldGeometry(bounds, scalePixels), bounds))) return false;
  return focusBands(single, maxSide).some(([x, y]) => pageEnd(clipped, 0, maxSide - x, maxSide - y) === clipped.length);
}

export const canFitSinglePack = (w, h) => positive(w) && positive(h) &&
  w <= QUEUE_PACK_MAX_SIDE && h + QUEUE_PACK_HEADER_HEIGHT <= QUEUE_PACK_MAX_SIDE;

// planLines(tight): only the minimum prefix height matters for feasibility.
// Charge a gutter for every row/column and cancel the first one.
function pageEnd(rects, start, maxW = QUEUE_PACK_MAX_SIDE, maxH = QUEUE_PACK_MAX_SIDE) {
  const heights = [];
  heights[start] = -QUEUE_PACK_GUTTER;
  for (let i = start; i < heights.length; i++) {
    let width = -QUEUE_PACK_GUTTER, height = 0;
    for (let j = i; j < rects.length; j++) {
      const r = rects[j], w = r.w ?? r.width, h = r.h ?? r.height;
      if (!positive(w) || !positive(h)) break;
      width += w + QUEUE_PACK_GUTTER;
      height = Math.max(height, h);
      const total = heights[i] + QUEUE_PACK_GUTTER + QUEUE_PACK_HEADER_HEIGHT + height;
      if (width > maxW || total > maxH) break;
      heights[j + 1] = Math.min(heights[j + 1] ?? Infinity, total);
    }
  }
  return heights.length - 1;
}

export const tightPageFits = rects => pageEnd(rects, 0) === rects.length;

export function tightMultiPageCount(rects) {
  const pages = [0];
  for (let s = 0; s < rects.length - 1; s++) {
    if (pages[s] == null) continue;
    const last = pageEnd(rects, s);
    if (!s && last === rects.length) return 1;
    for (let end = s + 2; end <= last; end++) pages[end] = Math.min(pages[end] ?? Infinity, pages[s] + 1);
  }
  return pages[rects.length] ?? Infinity;
}

const tiles = n => n <= QUEUE_CROP_MAX_TILE ? 1 :
  Math.ceil((n - QUEUE_CROP_OVERLAP) / (QUEUE_CROP_MAX_TILE - QUEUE_CROP_OVERLAP));
export const estimateCropTiles = box => tiles(box.w) * tiles(box.h);

function sheetGroups(items, candidates) {
  const count = ids => tightMultiPageCount(ids.map(i => items[i]));
  if (candidates.length < 2) return [];
  if (count(candidates) < Infinity) return [candidates];
  if (candidates.length > 8) return [];

  // dp[mask] covers the first remaining bit with a group or a single.
  // At most eight items: one decimal digit each for pages, groups and
  // uncovered items. Original indices are also single digits for lex ties.
  const dp = [[0, "", []]], sets = [], costs = []; // [cost, lexicographic rank, groups]
  for (let mask = 1; mask < 1 << candidates.length; mask++) {
    const first = mask & -mask, rest = mask ^ first;
    sets[mask] = candidates.filter((_, i) => mask & (1 << i));
    costs[mask] = count(sets[mask]) * 100 + 10;
    let best = dp[rest].slice();
    best[0] += 101; // Deliver the first image separately.
    for (let sub = rest; sub; sub = (sub - 1) & rest) {
      const head = sub | first, tail = dp[rest ^ sub];
      const cost = costs[head] + tail[0];
      if (cost > best[0]) continue;
      const lex = sets[head].join("") + tail[1];
      if (cost < best[0] || lex < best[1]) best = [cost, lex, [sets[head], ...tail[2]]];
    }
    dp.push(best);
  }
  return dp.at(-1)[2];
}

export function planQueuePacking(items, { maxSide = QUEUE_PACK_MAX_SIDE } = {}) {
  const crops = Object.create(null), full = [], candidates = [], groups = [], seen = new Set();
  const sha = i => items[i].sha256.toLowerCase();
  const boxes = [];
  items.forEach((item, i) => {
    if (item.pixelOpsSupported !== true) return;
    const r = item.region, id = sha(i);
    if (r !== null) {
      if (!r || typeof r !== "object" || Array.isArray(r)) return;
      boxes[i] = [r.x, r.y, r.w, r.h];
      if (!boxes[i].every(integer) || r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0) return;
    }
    const key = json([id, boxes[i]]);
    if (seen.has(key)) return;
    seen.add(key);
    const indices = r ? crops[id] ??= [] : full;
    indices.push(i);
  });
  // A reduced overview ceiling does not reduce the independent sheet budget.
  for (const fullIndex of full) {
    const sha256 = sha(fullIndex), roiIndices = crops[sha256];
    const { width, height } = items[fullIndex];
    if (roiIndices && canPlanOverviewFocus(width, height, roiIndices.map(i => items[i].region), { maxSide })) {
      groups.push({
        kind: "overview-focus", sha256, fullIndex, roiIndices,
        indices: [fullIndex, ...roiIndices].sort((a, b) => a - b),
        key: json(["overview-focus", sha256, roiIndices.map(i => boxes[i])]),
      });
      delete crops[sha256];
    } else if (canFitSinglePack(width, height)) candidates.push(fullIndex);
  }
  for (const [sha256, indices] of Object.entries(crops)) {
    const total = indices.reduce((n, i) => n + estimateCropTiles(items[i].region), 0);
    if (indices.length >= 2 && total <= QUEUE_CROP_MAX_TILES) {
      groups.push({ kind: "crop", sha256, indices, key: json(["crop", sha256, indices.map(i => boxes[i])]) });
    }
  }
  for (const indices of sheetGroups(items, candidates)) {
    groups.push({ kind: "sheet", indices, key: json(["sheet", indices.map(sha)]) });
  }
  groups.sort((a, b) => a.indices[0] - b.indices[0]);
  const byIndex = Array(items.length).fill(null);
  groups.forEach((group, groupIndex) => group.indices.forEach((i, memberIndex) => {
    byIndex[i] = { kind: group.kind, group, groupIndex, memberIndex, groupSize: group.indices.length };
  }));
  return { groups, byIndex };
}

export const packSignature = (items, opts) => json(planQueuePacking(items, opts).groups.map(g => g.key));
