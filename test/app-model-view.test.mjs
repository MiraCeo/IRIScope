import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { dom, fire, image, mountApp, openCard } from "./app-fixture.mjs";
import { readImage } from "../app/bridge.mjs";
import { createViewer } from "../app/viewer.mjs";
import { makePill } from "../app/pills.mjs";
import { setLocale } from "../app/i18n.mjs";
import { planAppScale } from "../src/imaging.mjs";

const roi = { x: 420, y: 130, w: 80, h: 40 };
const other = { x: 320, y: 90, w: 88, h: 20 };
const size = { width: 720, height: 360 };
const large = { width: 3840, height: 2160 };
const scale = { p: 1, q: 1 };
const sentContext = { conversationId: "A", consumedAt: 1000, hasFull: true, regions: [roi, other] };

test("Model tier: only an empty final model response skips Blob creation; normal chunk checks still apply", async () => {
  const request = { sha256: image.sha256, tier: "model" };
  const empty = { ...request, totalBytes: 0, bytes: 0, offset: 0, nextOffset: 0, eof: true, base64: "", mimeType: "image/png" };
  for (const strategy of ["direct", "unsupported"]) {
    const modelView = { strategy, renderedSize: size };
    const result = await readImage(() => ({ ...empty, modelView }), request);
    assert.equal(result.blob, null);
    assert.equal(result.modelView, modelView);
  }
  for (const change of [{ tier: "thumb" }, { eof: false }, { base64: "YQ==" }, { totalBytes: 1 }, { offset: 2 }]) {
    await assert.rejects(readImage(() => ({ ...empty, ...change }), { ...request, tier: change.tier ?? "model" }));
  }
  const part = { ...empty, bytes: 1, base64: "YQ==", nextOffset: 1, eof: false, totalBytes: 2 };
  const result = await readImage((_, { offset }) => offset ?
    { ...part, offset, nextOffset: 2, eof: true, base64: "Yg==" } : part, request);
  assert.equal(await result.blob.text(), "ab");
  await assert.rejects(readImage(() => ({ ...part, totalBytes: 20 * 1024 ** 2 + 1 }), request), /分片信息无效/);
});

function focusView({ focusBoxes }) {
  const renderedSize = { width: 1972, height: focusBoxes ? 1200 : 1108 };
  const view = focusBoxes ? { strategy: "overview-focus", focusCount: focusBoxes.length } : { strategy: "single" };
  return { blob: new Blob(["view"]), renderedSize, modelView: { ...view, renderedSize, pixelExact: false } };
}

async function setup(t, strategy, loadModel, decode = async () => {}, {
  originalSize = strategy === "overview-focus" ? large : size, previewSize, width = 640,
  sent = null, initialRegion, fromSent, notify = assert.fail,
} = {}) {
  const { viewer: root } = dom(t);
  const make = document.createElement, calls = [], requests = [], copied = [], added = [], revoked = [], urls = [];
  document.createElement = tag => Object.assign(make(tag), { clientWidth: width, decode });
  t.mock.method(URL, "createObjectURL", () => "blob:" + urls.push(1));
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const native = strategy === "unsupported", rendered = ["fold", "single", "overview-focus"].includes(strategy);
  const detail = {
    ...image, image: { ...image, ...originalSize, format: native ? "bmp" : "png" },
    userTitle: "长".repeat(70), pixelOpsSupported: !native, browserPreviewEligible: native, sources: [],
    observations: [other, "full"].map(region => ({ region, text: "verified", level: "overview" })), obsTotal: 2,
  };
  const queued = rendered ? makePill(detail, roi, 4) : null;
  const viewer = createViewer({
    root, aux: true, call: async () => detail, selection: () => ({ canAttach: true }),
    queued: key => queued?.key === key ? queued : null,
    copyPath: (...args) => copied.push(args), attach: (...args) => added.push(args), notify,
    loadImage: async (args, signal) => {
      const { sha256, tier } = args;
      assert.equal(sha256, detail.sha256);
      calls.push(tier);
      if (tier !== "model") {
        const preview = planAppScale(originalSize, native ? Infinity : 2000);
        return { blob: new Blob(["source"]), ...preview, renderedSize: previewSize ?? preview.renderedSize, exifOrientation: rendered ? 6 : 1 };
      }
      requests.push(args);
      if (loadModel) return loadModel(signal, args);
      const renderedSize = rendered ? { width: 940, height: 310 } : originalSize;
      return { blob: rendered ? new Blob(["view"]) : null, renderedSize, scale: { p: 1, q: 3 },
        modelView: { strategy, renderedSize, strips: 3, cached: strategy === "fold", pixelExact: strategy === "direct" } };
    },
  });
  t.after(() => viewer.close());
  await viewer.open(detail.sha256, initialRegion === undefined ? (rendered ? roi : null) : initialRegion, sent, fromSent);
  await tick();
  const get = selector => root.querySelector(selector);
  const btn = title => root.querySelectorAll("button").find(button => button.title === title);
  const stage = get(".viewer-stage"), strip = get(".viewer-model");
  assert.equal(stage.parentNode.children.at(-2), strip);
  assert.ok(strip.hidden);
  const toggle = btn("模型视角"), viewOrig = btn("原图"), viewRoi = btn("框选区域");
  const views = get(".viewer-views");
  assert.ok(views.classList.contains("switch"));
  assert.equal(views.getAttribute("role"), "group");
  assert.equal(views.getAttribute("aria-label"), "查看视角");
  assert.deepEqual(views.children.map(b => b.getAttribute("aria-label")), ["原图", "框选区域", "模型视角"]);
  assert.equal(viewRoi.hidden, native);
  assert.equal(views.children.filter(b => b.getAttribute("aria-pressed") === "true").length, 1);
  assert.ok(!viewOrig.disabled && !toggle.disabled);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.deepEqual(calls, [native ? "original" : "preview"]);
  return { detail, calls, requests, copied, added, revoked, urls, viewer, root, btn, get, stage, strip, toggle, viewOrig, viewRoi,
    source: get(".viewer-image"), prompt: get("pre"), badges: () => strip.querySelectorAll(".viewer-tag").map(n => n.textContent) };
}

// Install after setup's synchronous first paint. dom() restores both globals.
function animationFrames() {
  let id = 0, now = 0;
  const pending = new Map();
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true,
    value(cb) { pending.set(++id, cb); return id; } });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: id => pending.delete(id) });
  function step(ts = now += 16) {
    assert.equal(pending.size, 1, "there must be a single draw loop");
    const [id, cb] = pending.entries().next().value;
    pending.delete(id);
    cb(ts);
  }
  function finish() {
    let count = 0;
    while (pending.size && ++count <= 80) step();
    assert.equal(pending.size, 0, "the animation must reach its clamped endpoint");
  }
  return { pending, step, finish };
}
const matrix = img => img.style.transform.slice(7, -1).split(",").map(Number);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + " != " + expected);

test("Zoom: damped wheel accumulates targets, anchors to displayed pixels and latches the whole inertial tail", async t => {
  const { stage, source, btn } = await setup(t, "direct");
  const { step, finish, pending } = animationFrames();
  const wheel = (deltaY, clientX, timeStamp, ctrlKey = false) =>
    fire(stage, "wheel", { deltaMode: 0, deltaY, clientX, clientY: 180, timeStamp, ctrlKey });
  const initial = matrix(source), [z0] = initial;
  assert.equal(wheel(0, 240, 0).defaultPrevented, false);
  assert.equal(pending.size, 0);
  assert.ok(wheel(-65, 240, 10).defaultPrevented);
  assert.deepEqual(matrix(source), initial);
  step();
  const [z, , , , x, y] = matrix(source);
  near(z, z0 * (1 + (Math.exp(65 * .0022) - 1) * (1 - Math.exp(-16 / 65))));
  near((240 - x) / z, (240 - initial[4]) / z0);
  for (const [delta, time] of [[-42, 45], [-25, 90], [-8, 130]]) wheel(delta, 380, time);
  step();
  assert.equal(pending.size, 1);
  finish();
  const [end, , , , ex, ey] = matrix(source);
  near(end, z0 * Math.exp(140 * .0022));
  near((380 - ex) / end, (380 - x) / z);
  near((180 - ey) / end, (180 - y) / z);
  btn("适应窗口").click();
  step();
  assert.ok(matrix(source)[0] > z0 && matrix(source)[0] < end);
  finish();
  assert.deepEqual(matrix(source), initial);
  wheel(10, 240, 291);
  wheel(85, 240, 300);
  step();
  near(matrix(source)[0], z0 * Math.exp(-95 * .0022));
  assert.equal(pending.size, 0);
  wheel(120, 240, 600);
  step();
  const mid = matrix(source)[0];
  wheel(-70, 240, 615, true);
  step();
  near(matrix(source)[0], mid * Math.exp(70 * .0022));
  assert.equal(pending.size, 0);
});

test("Zoom: a clamped endpoint terminates; reduced motion and invalid timestamps snap in a single frame", async t => {
  const { stage, source, btn } = await setup(t, "direct");
  const pointer = { clientX: 200, clientY: 200, button: 0, pointerId: 1 };
  fire(stage, "pointerdown", pointer);
  fire(stage, "pointerup", { ...pointer, clientX: -1000 });
  const [z0] = matrix(source);
  const { step, finish, pending } = animationFrames();
  fire(stage, "wheel", { deltaMode: 0, deltaY: -120, clientX: 640, clientY: 200 });
  finish();
  const [end, , , , x] = matrix(source);
  near(end, z0 * Math.exp(.0022 * 120));
  near(x, 40 - size.width * end);
  window.matchMedia = q => ({ matches: q === "(prefers-reduced-motion: reduce)" });
  btn("适应窗口").click();
  step();
  assert.equal(pending.size, 0);
  assert.equal(matrix(source)[0], z0);
  window.matchMedia = undefined;
  for (const ts of [NaN, Infinity, null]) {
    const before = matrix(source)[0];
    btn("放大").click();
    step(ts);
    assert.equal(pending.size, 0);
    near(matrix(source)[0], before * 1.25);
  }
});

for (const [width, expected] of [[320, 2 * (320 - 24) / 720], [640, 1], [960, 2]]) {
  test("Zoom: bare double-click progresses from fit at width " + width + ", respecting marks, movement and view", async t => {
    const { stage, source, viewRoi, viewOrig, toggle, get } = await setup(t, "direct", null, undefined, { width });
    const p = { button: 0, pointerId: 1, clientX: 180, clientY: 200 };
    const before = matrix(source);
    for (const key of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) fire(stage, "dblclick", { ...p, [key]: true });
    fire(get(".viewer-mark"), "dblclick", p);
    fire(stage, "dblclick", { ...p, button: 1 });
    assert.deepEqual(matrix(source), before);
    fire(source, "dblclick", p);
    near(matrix(source)[0], expected);
    fire(stage, "dblclick", p);
    assert.deepEqual(matrix(source), before);
    viewRoi.click();
    fire(stage, "dblclick", p);
    assert.deepEqual(matrix(source), before);
    viewOrig.click();
    await toggle.click();
    fire(stage, "dblclick", p);
    near(matrix(source)[0], expected);
    for (const distance of [5, 4]) {
      fire(stage, "pointerdown", p);
      fire(stage, "pointerup", { ...p, clientX: p.clientX + distance });
      fire(stage, "dblclick", p);
      near(matrix(source)[0], distance > 4 ? expected : before[0]);
    }
  });
}

test("Zoom: captured badge and small-mark clicks select the matching card and suppress the stage double-click", async t => {
  const { stage, source, root } = await setup(t, "direct");
  const [full, small] = root.querySelectorAll(".viewer-mark");
  const [region, overview] = root.querySelectorAll(".viewer-card");
  assert.equal(full.dataset.small, "false");
  assert.equal(small.dataset.small, "true");
  const p = { button: 0, pointerId: 1, clientX: 180, clientY: 200 };
  const fit = matrix(source);
  for (const [target, card] of [[full.firstChild, overview], [small, region]]) {
    fire(target, "pointerdown", p);
    fire(stage, "pointerup", p);
    fire(stage, "dblclick", p);
    assert.equal(card.getAttribute("aria-pressed"), "true");
    assert.deepEqual(matrix(source), fit);
  }
  fire(stage, "pointerdown", p);
  fire(stage, "pointerup", p);
  fire(stage, "dblclick", p);
  assert.ok(matrix(source)[0] > fit[0]);
});

test("Zoom: pointer down, view change, suspension, visibility and disposal interrupt the current trajectory", async t => {
  const { stage, source, btn, viewRoi, viewer } = await setup(t, "direct");
  const { step, finish, pending } = animationFrames();
  function interrupt(cancel) {
    btn("放大").click();
    step();
    const before = source.style.transform;
    assert.equal(pending.size, 1);
    cancel();
    finish();
    assert.equal(source.style.transform, before);
  }
  const p = { pointerId: 1, button: 0, clientX: 180, clientY: 200 };
  interrupt(() => fire(stage, "pointerdown", p));
  fire(stage, "pointerup", p);
  interrupt(() => viewRoi.click());
  interrupt(() => { viewer.suspend(); viewer.resume(); });
  interrupt(() => fire(document, "visibilitychange"));
  interrupt(() => viewer.close());
});

test("Region: Shift preserves the previous selection on tiny drags; temporary pan is latched and always released", async t => {
  const { stage, source, get, viewOrig, viewRoi, toggle, viewer, btn } = await setup(t, "single");
  const mask = get(".viewer-mask"), outline = get(".viewer-outline");
  const box = outline.style.transform;
  assert.ok(!mask.hidden && mask.style.clipPath.startsWith("polygon(evenodd,"));
  viewOrig.click();
  assert.ok(mask.hidden);
  const p = { pointerId: 1, button: 0, clientX: 300, clientY: 200 };
  fire(get(".viewer-mark"), "pointerdown", { ...p, shiftKey: true });
  fire(stage, "pointerup", { ...p, clientX: 301 });
  assert.equal(stage.dataset.view, "roi");
  assert.ok(!outline.hidden && outline.style.transform === box);
  fire(get(".viewer-mark"), "pointerdown", { ...p, button: 1 });
  fire(stage, "pointerup", { ...p, button: 1 });
  assert.ok(!outline.hidden && outline.style.transform === box);
  const press = (target = stage, init) => fire(target, "keydown", { key: " ", ...init }).defaultPrevented;
  assert.equal(press(get(".viewer-mark")), false);
  const dialog = document.createElement("dialog");
  document.body.append(dialog);
  dialog.showModal();
  assert.equal(press(), false);
  dialog.close();
  assert.ok(press() && press(stage, { repeat: true }));
  const before = source.style.transform;
  fire(stage, "pointerdown", p);
  assert.equal(stage.dataset.drag, "pan");
  fire(stage, "keyup", { key: " " });
  assert.equal(stage.dataset.panHold, undefined);
  fire(stage, "pointerup", { ...p, clientX: -900 });
  assert.notEqual(source.style.transform, before);
  assert.equal(mask.style.clipPath, "none", "offstage ROI leaves a complete veil");
  for (const reset of [() => fire(window, "blur"), () => fire(document, "visibilitychange"),
    () => fire(stage, "lostpointercapture"), () => { viewer.suspend(); viewer.resume(); },
    () => { viewOrig.click(); viewRoi.click(); }]) {
    stage.focus();
    assert.ok(press());
    assert.equal(stage.dataset.panHold, "true");
    reset();
    assert.equal(stage.dataset.panHold, undefined);
    fire(stage, "pointerdown", p);
    assert.equal(stage.dataset.drag, "box");
    fire(stage, "pointercancel", p);
  }
  await toggle.click();
  assert.ok(mask.hidden);
  assert.ok(viewer.clearRegion());
  await btn("取消选区").click();
  assert.equal(stage.dataset.view, "roi");
  assert.ok(mask.hidden && outline.hidden);
  assert.match(get(".viewer-status").textContent, /Space/);
  stage.focus();
  assert.ok(press());
  viewer.close();
  assert.equal(stage.dataset.panHold, undefined);
});

test("Model View: explicit override wins over the snapshot; a stale failure cannot dismiss a subsequent request", async t => {
  const failures = [], notices = [];
  const { viewOrig, toggle, stage, strip, get, viewer } = await setup(t, "single",
    signal => new Promise((_, reject) => failures.push({ reject, signal })), undefined, { notify: msg => notices.push(msg) });
  const first = toggle.click();
  toggle.click();
  assert.equal(failures.length, 1);
  assert.ok(!failures[0].signal.aborted);
  viewOrig.click();
  assert.ok(failures[0].signal.aborted && get(".viewer-mask").hidden);
  assert.equal(stage.dataset.view, "original");
  const second = toggle.click();
  failures[0].reject(new Error("stale"));
  await first;
  assert.equal(notices.length, 0);
  assert.equal(stage.dataset.view, "model");
  assert.equal(strip.getAttribute("aria-busy"), "true");
  failures[1].reject(new Error("current"));
  await second;
  assert.equal(notices.length, 1);
  assert.equal(stage.dataset.view, "original");
  assert.ok(viewer.clearRegion() && get(".viewer-outline").hidden);
  assert.equal(viewer.clearRegion(), false);
});

for (const strategy of ["fold", "single"]) test("Model View: " + strategy + " uses PNG geometry and preserves original coordinates", async t => {
  const { detail, calls, copied, added, revoked, viewer, root, btn, get, stage, strip, toggle, source, prompt, badges } =
    await setup(t, strategy);
  const outline = get(".viewer-outline"), marks = get(".viewer-marks");
  assert.equal(stage.dataset.view, "roi");
  btn("框选区域").click();
  btn("放大").click();
  const before = source.style.transform, box = outline.style.transform;
  assert.equal(outline.hidden, false);
  await toggle.click();
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(strip.hidden, false);
  assert.deepEqual(badges(), [strategy === "fold" ? "折叠概览 · 3段" : "单图概览", "940×310"]);
  assert.ok(get(".viewer-tag").title.endsWith(strategy === "fold" ? "已命中缓存" : "按需渲染"));
  assert.equal(prompt.hidden, false);
  assert.ok(marks.hidden && outline.hidden && source.hidden);
  assert.ok(!btn("框选区域").disabled && !btn("原图").disabled);
  const preview = get(".viewer-image");
  assert.notEqual(preview, source);
  const z = (640 - 24) / 940, fitted = "matrix(" + [z, 0, 0, z, 12, (400 - 310 * z) / 2] + ")";
  assert.equal(preview.style.transform, fitted);
  const p = { button: 0, pointerId: 1, shiftKey: true, target: stage, clientX: 50, clientY: 60, preventDefault() {} };
  stage.onwheel({ ...p, deltaY: -120 });
  assert.notEqual(preview.style.transform, fitted);
  btn("100%").click();
  const oneToOne = preview.style.transform;
  assert.match(oneToOne, /^matrix\(1,0,0,1,/);
  stage.onpointerdown(p);
  assert.equal(stage.dataset.drag, "pan");
  stage.onpointerup({ ...p, clientX: 100, clientY: 100 });
  const moved = preview.style.transform;
  assert.notEqual(moved, oneToOne);
  const pill = makePill(detail, roi, 4);
  assert.equal(prompt.textContent, pill.label + "\n" + pill.text);
  assert.equal(Array.from(pill.label).length, 60);
  await btn("复制文本").click();
  assert.deepEqual(copied, [[pill.text, "modelText"]]);
  await btn("加入选区").click();
  assert.equal(added[0][2].img, source);
  assert.equal(added[0][2].transform.exifOrientation, 6);
  assert.deepEqual(added[0][1], roi);
  const collapse = btn("展开或收起提示文本");
  collapse.click();
  assert.ok(prompt.hidden && !strip.hidden);
  collapse.click();
  assert.equal(prompt.hidden, false);
  btn("框选区域").click();
  assert.ok(strip.hidden && preview.hidden && !marks.hidden && !source.hidden && !outline.hidden);
  assert.equal(stage.dataset.mode, "box");
  assert.equal(source.style.transform, before);
  assert.equal(outline.style.transform, box);
  await toggle.click();
  assert.equal(preview.style.transform, moved);
  await btn("取消选区").click();
  assert.equal(stage.dataset.view, "model");
  const [region, full] = root.querySelectorAll(".viewer-card");
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  window.innerWidth = 360;
  strip.rect = { top: -200, bottom: -40 };
  prompt.scrollLeft = 120;
  prompt.scrollTop = 15;
  region.click();
  assert.deepEqual([prompt.scrollLeft, prompt.scrollTop], [0, 0]);
  assert.deepEqual(strip.scrolled, { block: "nearest" });
  assert.ok(prompt.textContent.endsWith(makePill(detail, other).text));
  strip.rect = { top: 24, bottom: 184 };
  strip.scrolled = false;
  prompt.scrollLeft = 45;
  full.click();
  assert.equal(prompt.scrollLeft, 0);
  assert.equal(strip.scrolled, false);
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  collapse.click();
  region.click();
  prompt.scrollLeft = 70; // Edge retains the hidden pre's offset until it has a layout box again.
  collapse.click();
  assert.equal(prompt.scrollLeft, 0);
  assert.deepEqual(calls, ["preview", "model"]);
  assert.deepEqual(revoked, []);
  viewer.close();
  assert.deepEqual(revoked, ["blob:1", "blob:2"]);
});

test("Model View: atomic focus change replaces exactly one Blob and recenters the original on exit", async t => {
  let finish;
  const { requests, badges, root, get, toggle, viewer, revoked, strip, source, detail, prompt, stage, btn, copied } = await setup(t, "overview-focus",
    (_, args) => args.focusBoxes?.[0].x === other.x
      ? new Promise(resolve => { finish = () => resolve(focusView(args)); }) : focusView(args));
  const [region, full] = root.querySelectorAll(".viewer-card");
  const base = { sha256: image.sha256, tier: "model" };
  await toggle.click();
  const first = get(".viewer-image");
  assert.deepEqual(requests, [{ ...base, focusBoxes: [roi] }]);
  assert.deepEqual(badges(), ["概览 + 1 处 1:1", "1972×1200"]);
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.deepEqual(badges(), ["Overview + 1 at 1:1", "1972×1200"]);
  assert.match(get(".viewer-tag").title, /Rendered on demand/);
  setLocale("zh");
  btn("框选区域").click();
  const before = source.style.transform;
  await toggle.click();
  assert.equal(get(".viewer-image"), first);
  const pending = region.click();
  for (const el of [stage, strip]) assert.equal(el.getAttribute("aria-busy"), "true");
  assert.deepEqual(requests[1], { ...base, focusBoxes: [other] });
  assert.deepEqual(revoked, []);
  assert.ok(first.parentNode && !first.hidden);
  assert.ok(prompt.textContent.endsWith(makePill(detail, roi).text));
  await btn("复制文本").click();
  assert.deepEqual(copied, [[makePill(detail, roi).text, "modelText"]]);
  finish();
  await pending;
  for (const el of [stage, strip]) assert.equal(el.getAttribute("aria-busy"), null);
  assert.ok(prompt.textContent.endsWith(makePill(detail, other).text));
  assert.equal(first.parentNode, null);
  assert.deepEqual(revoked, ["blob:2"]);
  assert.equal(root.querySelectorAll(".viewer-image").length, 2);
  assert.equal(badges().length, 2);
  assert.ok(viewer.clearRegion());
  assert.ok(strip.hidden && !source.hidden);
  assert.notEqual(source.style.transform, before);
  assert.equal(requests.length, 2);
  await toggle.click();
  await full.click();
  assert.deepEqual(requests[2], base);
  assert.deepEqual(badges(), ["单图概览", "1972×1108"]);
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  assert.deepEqual(revoked, ["blob:2", "blob:3"]);
  viewer.close();
  assert.deepEqual(revoked.sort(), ["blob:1", "blob:2", "blob:3", "blob:4"]);
});

test("Model View: A → B → A cancels B without blanking A, re-fetching or accepting a late completion", async t => {
  const signals = [];
  let finish;
  const { root, source, requests, toggle, stage, get, revoked, prompt, strip, viewRoi } =
    await setup(t, "overview-focus", (signal, args) => {
      signals.push(signal);
      if (signals.length === 1) return focusView(args);
      return new Promise(resolve => { finish = () => resolve(focusView(args)); });
    }, undefined, { sent: sentContext });
  const [overview, a] = root.querySelectorAll(".viewer-sent-bar button");
  const original = source.style.transform;
  await toggle.click();
  const live = get(".viewer-image"), text = prompt.textContent;
  assert.equal(get(".viewer-sent-marks").hidden, true);
  const slow = overview.click();
  assert.equal(stage.getAttribute("aria-busy"), "true");
  assert.ok(!Object.hasOwn(requests[1], "focusBoxes"));
  assert.equal(prompt.textContent, text);
  assert.deepEqual(get(".viewer-tag").textContent, "概览 + 1 处 1:1");
  await a.click();
  assert.ok(signals[1].aborted && !signals[0].aborted);
  assert.ok(!live.hidden && live.parentNode && live.src);
  assert.equal(requests.length, 2);
  assert.equal(strip.getAttribute("aria-busy"), null);
  finish();
  await slow;
  assert.equal(get(".viewer-image"), live);
  assert.deepEqual(revoked, []);
  assert.equal(prompt.textContent, text);
  viewRoi.click();
  assert.equal(source.style.transform, original);
  assert.equal(get(".viewer-sent-marks").hidden, false);
});

test("Model View: invalidation during decode releases only the loser and preserves newer busy state", async t => {
  const decodes = [];
  const { toggle, requests, strip, viewer, root, revoked, get, btn } = await setup(t, "overview-focus",
    (_, args) => focusView(args), function () {
      if (this.src !== "blob:1") return new Promise(resolve => decodes.push(resolve));
    }, { sent: sentContext });
  const first = toggle.click();
  await tick();
  btn("取消选区").click();
  await tick();
  assert.ok(!Object.hasOwn(requests[1], "focusBoxes"));
  decodes[0]();
  await first;
  assert.equal(strip.getAttribute("aria-busy"), "true");
  assert.deepEqual(revoked, ["blob:2"]);
  const [, a] = root.querySelectorAll(".viewer-sent-bar button");
  const last = a.click();
  await tick();
  decodes[2]();
  await last;
  const live = get(".viewer-image");
  assert.equal(strip.getAttribute("aria-busy"), null);
  decodes[1]();
  await tick();
  assert.equal(get(".viewer-image"), live);
  assert.deepEqual(revoked, ["blob:2", "blob:3"]);
  viewer.close();
  assert.deepEqual(revoked.sort(), ["blob:1", "blob:2", "blob:3", "blob:4"]);
});

test("Model View: exiting mid-replacement restores the new selection; a failed retry clears busy", async t => {
  const notices = [];
  let finish, fetchSignal, count = 0;
  const { strip, stage, root, toggle, source, get, revoked, viewer } =
    await setup(t, "overview-focus", (signal, args) => {
      if (++count === 1) return focusView(args);
      if (count === 3) throw new Error("retry failed");
      fetchSignal = signal;
      return new Promise(resolve => { finish = () => resolve(focusView(args)); });
    }, undefined, { sent: sentContext, notify: value => notices.push(value) });
  const [, , b] = root.querySelectorAll(".viewer-sent-bar button");
  await toggle.click();
  const before = source.style.transform;
  const read = b.click();
  assert.ok(viewer.clearRegion());
  assert.ok(strip.hidden && !source.hidden && fetchSignal.aborted);
  assert.equal(stage.dataset.view, "roi");
  assert.notEqual(source.style.transform, before);
  assert.equal(stage.getAttribute("aria-busy"), null);
  finish();
  await read;
  await toggle.click();
  assert.equal(notices.length, 1);
  assert.equal(stage.dataset.view, "roi");
  assert.equal(strip.getAttribute("aria-busy"), null);
  assert.ok(strip.hidden && !source.hidden && !get(".viewer-outline").hidden);
  assert.deepEqual(revoked, []);
});

for (const strategy of ["direct", "unsupported"]) test("Model View: " + strategy + " reuses the existing image", async t => {
  const { requests, btn, detail, get, stage, toggle, source, prompt, badges, urls, viewOrig } = await setup(t, strategy);
  await toggle.click();
  assert.equal(get(".viewer-image"), source);
  assert.equal(urls.length, 1);
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  if (strategy === "direct") {
    assert.deepEqual(badges(), ["原图直读 · 模型直接无损查看", "720×360"]);
    btn("100%").click();
    const p = { button: 0, pointerId: 1, shiftKey: true, target: stage, clientX: 50, clientY: 60, preventDefault() {} };
    stage.onpointerdown(p);
    stage.onpointerup({ ...p, clientX: 100, clientY: 100 });
    assert.ok(prompt.textContent.endsWith(makePill(detail, { x: 90, y: 40, w: 50, h: 40 }).text));
  } else {
    assert.deepEqual(badges(), ["不支持像素裁切 · 仅提供路径与元数据", "720×360"]);
    t.after(() => setLocale("zh"));
    setLocale("en");
    assert.equal(toggle.title, "Model view");
    assert.ok(btn("Copy text"));
  }
  viewOrig.click();
  await toggle.click();
  assert.deepEqual(requests, [{ sha256: image.sha256, tier: "model" }]);
});

for (const [strategy, originalSize] of [["direct", { width: 2000, height: 1100 }], ["unsupported", large]]) {
  test("Model View: " + strategy + " never sends or keys by the selected observation", async t => {
    const { requests, toggle, root, viewOrig } = await setup(t, strategy, null, undefined, { originalSize });
    const [region, full] = root.querySelectorAll(".viewer-card");
    region.click();
    await toggle.click();
    viewOrig.click();
    full.click();
    await toggle.click();
    assert.deepEqual(requests, [{ sha256: image.sha256, tier: "model" }]);
  });
}

test("Model View: short screens collapse the prompt and keep a clipped direct ROI visible at the same zoom", async t => {
  const { stage, strip, prompt, toggle, btn, get } = await setup(t, "direct", null, undefined, { width: 400 });
  window.innerHeight = 560;
  Object.defineProperty(stage, "clientHeight", { get: () => strip.hidden ? 400 : prompt.hidden ? 300 : 120 });
  btn("100%").click();
  fire(stage, "pointerdown", { button: 0, pointerId: 1, shiftKey: true, clientX: 310, clientY: 320 });
  fire(stage, "pointerup", { pointerId: 1, clientX: 360, clientY: 360 });
  const outline = get(".viewer-outline");
  assert.equal(outline.style.transform, "translate(310px,320px)");
  await toggle.click();
  const collapse = btn("展开或收起提示文本");
  assert.ok(prompt.hidden && !strip.hidden);
  assert.equal(collapse.getAttribute("aria-expanded"), "false");
  assert.equal(outline.style.transform, "translate(175px,130px)");
  collapse.click();
  assert.equal(prompt.hidden, false);
  assert.equal(collapse.getAttribute("aria-expanded"), "true");
  assert.equal(outline.style.transform, "translate(175px,40px)");
  assert.equal(outline.style.width, "50px");
  collapse.click();
  btn("框选区域").click();
  assert.equal(outline.style.transform, "translate(175px,40px)", "a visible ROI must not jump");
  stage.clientWidth = 170;
  await toggle.click();
  assert.equal(outline.style.transform, "translate(60px,130px)");
});

test("Model View: a tight stage collapses the prompt even on a taller screen", async t => {
  const { stage, toggle, prompt } = await setup(t, "direct");
  stage.clientHeight = 112;
  await toggle.click();
  assert.ok(prompt.hidden);
});

test("Viewer: a 520px pane starts collapsed even with ample height", async t => {
  const { prompt, toggle, stage, btn } = await setup(t, "direct", null, undefined, { width: 520 });
  assert.ok(stage.clientHeight >= 160 && window.innerHeight > 560);
  await toggle.click();
  assert.ok(prompt.hidden);
  btn("展开或收起提示文本").click();
  assert.equal(prompt.hidden, false);
});

test("Viewer: sent marks follow EXIF and pointer capture; dragging never activates a mark or edits a draft", async t => {
  const { root, stage, source, get, added, viewer, toggle } = await setup(t, "fold", null, undefined,
    { initialRegion: null, sent: sentContext });
  const picker = get(".viewer-sent-bar select"), outline = get(".viewer-outline");
  const [all, a, b] = root.querySelectorAll(".viewer-sent-bar button");
  const [first, second] = root.querySelectorAll(".viewer-sent-mark");
  const fitted = source.style.transform;
  assert.ok(!get(".viewer-sent-marks").hidden && outline.hidden && all.classList.contains("is-full"));
  assert.equal(all.getAttribute("aria-pressed"), "true");
  const point = { pointerId: 1, button: 0, clientX: 220, clientY: 80 };
  fire(first, "pointerdown", point);
  assert.ok(stage.hasPointerCapture(1));
  fire(stage, "pointerup", { ...point, clientX: 230 });
  assert.equal(a.getAttribute("aria-pressed"), "false");
  fire(first.firstChild, "pointerdown", point);
  fire(stage, "pointerup", point);
  assert.equal(picker.selectedIndex, 1);
  assert.ok(!outline.hidden && first.classList.contains("is-active"));
  for (const prop of ["transform", "width", "height"]) assert.equal(first.style[prop], outline.style[prop]);
  assert.notEqual(source.style.transform, fitted);
  picker.selectedIndex = 2;
  fire(picker, "change");
  assert.equal(b.getAttribute("aria-pressed"), "true");
  assert.equal(second.style.transform, outline.style.transform);
  await all.click();
  assert.equal(source.style.transform, fitted);
  assert.ok(outline.hidden);
  assert.deepEqual(added, []);
  root.querySelectorAll(".viewer-views button")[0].click();
  await toggle.click();
  await a.click();
  assert.ok(get(".viewer-sent-marks").hidden && viewer.clearRegion());
  assert.equal(stage.dataset.view, "roi");
  assert.equal(picker.selectedIndex, 1);
  assert.ok(!outline.hidden && get(".viewer-model").hidden);
  assert.ok(viewer.clearRegion() && outline.hidden);
  assert.equal(picker.selectedIndex, 0);
  assert.equal(stage.dataset.view, "roi");
  assert.ok(viewer.clearRegion());
  assert.equal(stage.dataset.view, "original");
  assert.equal(viewer.clearRegion(), false);
});

test("Sent areas leave the live viewport alone during first Model load, then focus in direct mode", async t => {
  let finish;
  const { root, source, toggle, strip, requests } = await setup(t, "direct", () =>
    new Promise(resolve => { finish = () => resolve({ blob: null, renderedSize: size,
      modelView: { strategy: "direct", renderedSize: size, pixelExact: true } }); }),
  undefined, { sent: sentContext });
  const [, first, second] = root.querySelectorAll(".viewer-sent-bar button");
  const fitted = source.style.transform;
  const opening = toggle.click();
  assert.equal(strip.getAttribute("aria-busy"), "true");
  await first.click();
  assert.equal(first.getAttribute("aria-pressed"), "true");
  assert.equal(source.style.transform, fitted);
  finish();
  await opening;
  const before = source.style.transform;
  await second.click();
  assert.notEqual(source.style.transform, before);
  assert.equal(requests.length, 1);
});

test("Viewer: invalidating sent history clears only a sent selection, even while suspended", async t => {
  const { viewer, get, root } = await setup(t, "single", null, undefined, { sent: sentContext, fromSent: false });
  const outline = get(".viewer-outline");
  assert.ok(!outline.hidden);
  viewer.setSent(null);
  assert.ok(!outline.hidden && get(".viewer-sent-bar").hidden);
  viewer.setSent(sentContext);
  await root.querySelectorAll(".viewer-sent-bar button")[2].click();
  viewer.suspend();
  viewer.setSent(null);
  viewer.resume();
  assert.ok(outline.hidden && get(".viewer-sent-marks").hidden);
  assert.equal(root.querySelectorAll(".viewer-sent-mark").length, 0);
});

test("Viewer: a detail retry and a late response both honor sent history invalidation", async t => {
  const { viewer: root } = dom(t);
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 640, decode: async () => {} });
  let resume, calls = 0;
  const detail = { ...image, image: { ...image, ...size }, pixelOpsSupported: true, sources: [], observations: [], obsTotal: 0 };
  const viewer = createViewer({
    root, call: async () => {
      if (++calls === 1) throw new Error("retry");
      if (calls === 3) await new Promise(resolve => { resume = resolve; });
      return detail;
    },
    loadImage: async () => ({ blob: new Blob(["view"]), renderedSize: size, scale }),
  });
  t.after(() => viewer.close());
  await viewer.open(detail.sha256, roi, sentContext);
  viewer.setSent(null);
  await root.querySelector(".viewer-body button").click();
  await tick();
  assert.ok(root.querySelector(".viewer-sent-bar").hidden && root.querySelector(".viewer-outline").hidden);
  const opening = viewer.open(detail.sha256, roi, sentContext);
  viewer.setSent(null);
  resume();
  await opening;
  await tick();
  assert.ok(root.querySelector(".viewer-sent-bar").hidden && root.querySelector(".viewer-outline").hidden);
});

test("Model View: exiting without selection changes preserves a deliberately panned original", async t => {
  const { stage, toggle, source, viewer } = await setup(t, "single");
  const initial = source.style.transform;
  const p = { button: 1, pointerId: 1, clientX: 300, clientY: 200 };
  fire(stage, "pointerdown", p);
  fire(stage, "pointerup", { ...p, clientX: -500 });
  const before = source.style.transform;
  assert.notEqual(before, initial);
  await toggle.click();
  assert.ok(viewer.clearRegion());
  assert.equal(source.style.transform, before);
});

test("Viewer tabs: keyboard, pre-layout observation focus, hidden scroll protection and live localization", async t => {
  const { viewer, root, stage, source, get } = await setup(t, "direct");
  const [header, tabs, body] = root.children, [canvas, info] = tabs.children;
  const aside = get(".viewer-info"), pane = get(".viewer-pane");
  assert.equal(header.className, "viewer-header");
  assert.equal(tabs.getAttribute("role"), "tablist");
  assert.equal(canvas.getAttribute("role"), "tab");
  assert.equal(info.textContent, "信息与记录 (2)");
  assert.equal(body.dataset.tab, "canvas");
  assert.equal(canvas.getAttribute("aria-selected"), "true");
  fire(canvas, "keydown", { key: "ArrowRight" });
  assert.equal(body.dataset.tab, "info");
  assert.equal(document.activeElement, info);
  assert.ok(!pane.hidden && !aside.hidden);
  const before = source.style.transform;
  aside.scrollTop = 290;
  stage.clientWidth = 0;
  get(".viewer-card").click();
  assert.equal(body.dataset.tab, "canvas");
  assert.equal(source.style.transform, before);
  assert.ok(!pane.hidden && !aside.hidden);
  aside.offsetHeight = aside.scrollTop = 0;
  viewer.suspend();
  stage.clientWidth = 640;
  viewer.resume();
  assert.notEqual(source.style.transform, before);
  assert.doesNotMatch(source.style.transform, /NaN|Infinity/);
  info.click();
  assert.equal(aside.scrollTop, 290);
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.equal(canvas.textContent, "Canvas");
  assert.equal(info.textContent, "Info & Notes (2)");
});

test("Model View: preview stays single-box while the host groups attached regions with their own labels", async t => {
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const detail = { ...image, image: { ...image, ...size }, sources: [], pixelOpsSupported: true,
    observations: [{ region: other, text: "sample", level: "overview" }], obsTotal: 1 };
  const { n, updates } = await mountApp(t, { aux: true, server: {
    replyDetail: true, replyImage: true,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_detail") return ok(detail);
      if (name === "iris_app_image") return ok({ ...args, mimeType: "image/png", eof: true, renderedSize: size, scale,
        ...(args.tier === "model" ? { base64: "", totalBytes: 0, modelView: { strategy: "direct" } }
          : { base64: "AA==", totalBytes: 1, bytes: 1, nextOffset: 1 }) });
      return result;
    },
  } });
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {} });
  await n.overview.onclick();
  await openCard(n.images.querySelector(".tile-open"));
  await tick();
  const stage = n.viewer.querySelector(".viewer-stage"), prompt = n.viewer.querySelector("pre");
  const click = title => n.viewer.querySelectorAll("button").find(b => b.title === title).click();
  await click("模型视角");
  fire(stage, "pointerdown", { button: 0, pointerId: 1, shiftKey: true, clientX: 150, clientY: 170 });
  fire(stage, "pointerup", { pointerId: 1, clientX: 240, clientY: 210 });
  const boxes = [];
  async function attach(number) {
    const preview = prompt.textContent;
    assert.doesNotMatch(preview, /区域\d/);
    const body = preview.slice(preview.indexOf("\n") + 1);
    const [box] = JSON.parse(body.split("boxes=")[1]);
    boxes.push(box);
    assert.equal(body, makePill(detail, box).text);
    await click("加入选区");
    const draft = updates.at(-1).params.content, sent = draft.at(-1);
    const label = sent._meta["com.google.antigravity/ui"].label;
    assert.ok(label.endsWith("区域" + number));
    assert.equal(prompt.textContent, label + "\n" + body);
    assert.equal(draft.length, number);
    if (number === 1) assert.equal(sent.text, body);
    else {
      assert.deepEqual(box, other);
      assert.ok(draft[0].text.endsWith("iris_crop ref=" + detail.sha256 + " boxes=" + JSON.stringify(boxes)));
      assert.match(sent.text, /Packed crop group 1 \(2\/2,/);
      assert.ok(sent.text.endsWith("ref=" + detail.sha256 + "\nbox=" + JSON.stringify(other)));
    }
  }
  await attach(1);
  await click("取消选区");
  n.viewer.querySelector(".viewer-card").click();
  await attach(2);
});

test("Model View: no duplicate fetch or stale Blob if closed while loading", async t => {
  let finish, signal;
  const { calls, viewer, toggle, urls, revoked } = await setup(t, "single", current => {
    signal = current;
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = toggle.click();
  toggle.click();
  viewer.close();
  assert.ok(signal.aborted);
  finish({ blob: new Blob(["stale"]) });
  await pending;
  assert.deepEqual(calls, ["preview", "model"]);
  assert.equal(urls.length, 1);
  assert.deepEqual(revoked, ["blob:1"]);
});

test("Model View: native decode failure leaves the hint and metadata route available", async t => {
  const { get, toggle, badges } = await setup(t, "unsupported", null, async () => { throw new Error("bad bitmap"); });
  await toggle.click();
  assert.match(get(".viewer-hint").textContent, /预览失败/);
  assert.ok(get(".viewer-marks").hidden);
  assert.equal(badges()[0], "不支持像素裁切 · 仅提供路径与元数据");
});

test("Model View: a failed preview can still show a rendered model and return to the hint", async t => {
  const { get, stage, btn, viewOrig, viewRoi, toggle } = await setup(t, "single", null, async function () {
    if (this.src === "blob:1") throw new Error("bad preview");
  }, { initialRegion: null });
  const hint = get(".viewer-hint");
  assert.match(hint.textContent, /预览失败/);
  await toggle.click();
  assert.ok(hint.hidden && !get(".viewer-image").hidden);
  assert.ok(!viewOrig.disabled && viewRoi.disabled);
  viewOrig.click();
  assert.equal(stage.dataset.view, "original");
  assert.ok(!hint.hidden && get(".viewer-image").hidden);
  assert.ok(btn("1:1 局部").disabled);
  assert.equal(get(".viewer-reading").textContent, "");
});

test("Model View: a zero-size or metadata-only preview never shows orphan observation badges", async t => {
  const { viewer, detail, get, toggle } = await setup(t, "unsupported", null, undefined, { previewSize: { width: 0, height: 0 } });
  assert.ok(get(".viewer-marks").hidden);
  await toggle.click();
  assert.ok(get(".viewer-marks").hidden);
  detail.browserPreviewEligible = false;
  await viewer.open(detail.sha256);
  assert.ok(!get(".viewer-image") && get(".viewer-card"));
  assert.ok(get(".viewer-marks").hidden);
  const [orig, region, model] = get(".viewer-views").children;
  assert.ok(!orig.disabled && !model.disabled && region.hidden);
  await model.click();
  assert.equal(get(".viewer-model").hidden, false);
  orig.click();
  assert.ok(get(".viewer-model").hidden && get(".viewer-hint"));
});

test("Onboarding: Tab and Shift+Tab wrap within the dialog without intercepting Escape", async t => {
  const { n } = await mountApp(t, { server: { settings: {
    revision: 1, vaultEpoch: 1, vaultDir: "fixture", locale: "zh", hoverDwellMs: 400,
  } } });
  await n["settings-toggle"].click();
  n["settings-nav-display"].click();
  n["replay-guide"].click();
  const guide = document.querySelector("#onboarding-dialog");
  const [close, start] = guide.querySelectorAll("button");
  start.focus();
  for (const shiftKey of [false, true]) for (const button of [close, start]) {
    assert.ok(fire(document.activeElement, "keydown", { key: "Tab", shiftKey }).defaultPrevented);
    assert.equal(document.activeElement, button);
  }
  close.hidden = true;
  assert.ok(fire(start, "keydown", { key: "Tab" }).defaultPrevented);
  assert.equal(document.activeElement, start);
  assert.equal(fire(start, "keydown", { key: "Escape" }).defaultPrevented, false);
  start.click();
  assert.equal(guide.open, false);
});

test("Model View: queued region prompt header adopts refreshed userTitle instead of stale draft copy", async t => {
  const { viewer: root } = dom(t);
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {} });
  t.mock.method(URL, "createObjectURL", () => "blob:1");
  t.mock.method(URL, "revokeObjectURL", () => {});
  const detail = {
    ...image, image: { ...image, ...size, format: "png" }, userTitle: "Old Title",
    pixelOpsSupported: true, browserPreviewEligible: false, sources: [], observations: [], obsTotal: 0,
  };
  // Draft stays frozen on the pre-save title (simulating updateDetail running before capture.refreshTitle).
  const staleDraft = makePill(detail, roi, 2);
  const viewer = createViewer({
    root, aux: true, call: async () => ({ ...detail }), selection: () => ({ canAttach: true }),
    queued: key => (staleDraft.key === key ? { ...staleDraft } : null),
    copyPath() {}, attach() {}, notify: assert.fail,
    loadImage: async ({ tier }) => tier === "model"
      ? { blob: null, renderedSize: size, scale, modelView: { strategy: "direct", renderedSize: size, strips: 1, cached: false, pixelExact: true } }
      : { blob: new Blob(["x"]), renderedSize: size, scale, exifOrientation: 1 },
  });
  t.after(() => viewer.close());
  await viewer.open(detail.sha256, roi);
  await tick();
  const btn = title => root.querySelectorAll("button").find(b => b.title === title);
  await btn("模型视角").click();
  assert.match(root.querySelector("pre").textContent, /^▣ Old Title · 区域2\n/);
  detail.userTitle = "New Title";
  await viewer.open(detail.sha256, roi);
  await tick();
  await btn("模型视角").click();
  assert.match(root.querySelector("pre").textContent, /^▣ New Title · 区域2\n/);
});
