import { bind, errorLabel, key, languageTag, msg, setText, t } from "./i18n.mjs";
import { displayBoxToOrigRect, displaySize, imageMatrix, origRectToDisplayRect } from "./coords.mjs";
import { createMetadataPanel } from "./governance.mjs";
import { createDeleteControl } from "./delete.mjs";
import { imageTitle } from "./gallery.mjs";
import { imageDataURL, releaseImageURL } from "./image-url.mjs";
import { formatPillLabel, formatQueueName, makePill } from "./pills.mjs";
import { el, formatBytes, icon } from "./ui.mjs";

const node = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = "viewer-" + cls;
  if (text != null) setText(el, text);
  return el;
};
const div = (cls, text) => node("div", cls, text);
const clamp = (value, lo, hi) => Math.max(lo, Math.min(value, hi));
const date = stamp => stamp ? new Date(stamp).toLocaleString(languageTag(), { hour12: false }) : "—";
const level = status => t(status === "verified-1:1" ? key("1:1 已核验") : status === "overview" ? key("概览") : key("暂无观察"));
const coords = box => box && box !== "full" ? "(" + box.x + ", " + box.y + ") · " + box.w + " × " + box.h : t("整图");

function button(label, glyph, action, compact = false) {
  const el = node("button");
  el.type = "button";
  bind(el, "title", msg(label));
  bind(el, "aria-label", msg(label));
  el.className = compact ? "btn icon-only" : "btn";
  if (glyph) el.append(icon(glyph, 16));
  if (!compact) el.append(node("span", null, msg(label)));
  el.onclick = action;
  return el;
}

// Each viewer (and each 1:1 window) owns its requests and display URLs.
// Late completions from an earlier image must not mutate the next viewer.
async function picture(ctx, args, fetchSignal, ownerSignal = fetchSignal) {
  const { blob, ...meta } = await ctx.loadImage(args, fetchSignal);
  fetchSignal.throwIfAborted();
  if (blob === null && args.tier === "model") return { meta };
  if (meta.renderedSize?.width === 0 || meta.renderedSize?.height === 0) throw new Error();
  const dataURL = ctx.dataImages ? await imageDataURL(blob, fetchSignal) : undefined;
  fetchSignal.throwIfAborted();
  ownerSignal.throwIfAborted();
  let url = dataURL ?? URL.createObjectURL(blob);
  const img = node("img", "image");
  img.alt = "";
  img.draggable = false;
  function release() {
    if (!url) return;
    ownerSignal.removeEventListener("abort", release);
    img.removeAttribute("src");
    releaseImageURL(url);
    url = null;
  }
  ownerSignal.addEventListener("abort", release);
  try {
    img.src = url;
    await img.decode();
    fetchSignal.throwIfAborted();
    return { img, meta, release };
  } catch (err) {
    release();
    throw err;
  }
}

function inspectPixels(ctx, detail, box) {
  const { root, signal } = ctx;
  const local = new AbortController();
  const dialog = node("dialog", "dialog");
  const header = div("dialog-head");
  const w = Math.min(1800, box.w), h = Math.min(1800, box.h);
  const region = { x: box.x + Math.floor((box.w - w) / 2), y: box.y + Math.floor((box.h - h) / 2), w, h };
  const limited = w < box.w || h < box.h;
  const title = msg(limited ? key("1:1 · 选区中心") : key("1:1 · 原始矩阵"));
  bind(dialog, "aria-label", title);
  header.append(node("strong", null, title), node("span", "sub", coords(region)), button(key("关闭局部"), "x", () => dialog.close(), true));
  const area = div("pixels", msg("正在读取原图像素…"));
  dialog.append(header, area);
  root.append(dialog);
  const dispose = () => {
    local.abort();
    signal.removeEventListener("abort", dispose);
    dialog.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  dialog.onclose = dispose;
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
  dialog.showModal();
  picture(ctx, { sha256: detail.sha256, tier: "region", region }, local.signal).then(({ img }) => {
    bind(img, "alt", msg("未旋转原图局部 {0}", coords(region)));
    area.replaceChildren(img);
  }).catch(() => {
    if (!local.signal.aborted) setText(area, msg("局部读取失败，请关闭后重试。"));
  });
}

function setTitle(heading, detail) {
  const title = () => imageTitle(detail);
  setText(heading, title);
  bind(heading, "title", title);
}

function metadata(detail, panel, copyPath) {
  const { image } = detail;
  const summary = div("section");
  summary.append(panel);
  const specs = node("dl", "specs");
  const exif = image.exifOrientation || 1;
  function spec(label, value) {
    const item = div("spec-item"), dd = node("dd", null, value);
    item.append(node("dt", null, msg(label)), dd);
    specs.append(item);
    return dd;
  }
  spec(key("原始尺寸"), image.width + " × " + image.height + " px");
  const bytes = spec(key("原件大小"), formatBytes(image.bytes));
  const exact = () => image.bytes.toLocaleString(languageTag()) + " B";
  bind(bytes, "title", exact);
  bind(bytes, "aria-label", exact);
  spec(key("格式 / 位深"), () => image.format.toUpperCase() + " · " + (image.bitDepth ? image.bitDepth + " bit" : t("未知位深")));
  spec(key("EXIF 方向"), () => exif + t(exif === 1 ? key(" · 无旋转") : key(" · 含方向标记")));
  spec(key("观察精度"), () => level(detail.noteStatus)).dataset.level = detail.noteStatus;
  const digest = div("digest"), actions = div("anchors");
  function copy(cls, label, text, kind) {
    const action = el("button", "btn copy-" + cls, msg(label));
    action.type = "button";
    action.onclick = () => copyPath(text, kind);
    actions.append(action);
  }
  copy("short-id", key("复制短 ID"), detail.sha256.slice(0, 12), "shortId");
  copy("ref", key("复制 ref="), "ref=" + detail.sha256, "ref");
  copy("sha", key("复制 SHA"), detail.sha256, "sha");
  digest.append(div("sub", "SHA-256"), node("code", "digest-code", detail.sha256), actions);
  summary.append(specs, digest);
  return summary;
}

// A source without an ID can have a host-specific unlinked token. Compact
// observations instead omit oversized IDs but keep their conversation token.
function sessionControls(ctx, label, { alias, conversationId: id, nodeId, client }, unlinkedNodeId, review = false) {
  const conversation = Boolean(id || review && nodeId);
  const token = nodeId ?? (!conversation && unlinkedNodeId);
  if (!conversation && !token) return div("sub", () => t(label) + " · " + t("未绑定"));
  const text = div("sub");
  if (label) text.append(node("span", null, msg(label)));
  const actions = div("session");
  if (id && !alias) actions.dataset.bare = "true";
  const name = id ? alias || id : msg(conversation ? key("此对话") : key("未关联对话"));
  const title = el("bdi", id && alias ? "thread-alias" : "", name);
  if (token && ctx.onOpenFolder) {
    const folder = node("button", "folder");
    folder.type = "button";
    bind(folder, "title", msg("打开文件夹 · {0}", name));
    folder.append(icon("folder", 14), title);
    folder.onclick = () => ctx.onOpenFolder(conversation
      ? { kind: "conversation", client, nodeId: token, ...(id ? { conversationId: id, name } : { nameKey: "untitled" }) }
      : { kind: "unlinked", client, nodeId: token }, ctx.signal);
    actions.append(folder);
  } else actions.append(title);
  if (id) {
    const copy = el("button", "copy-id");
    copy.type = "button";
    bind(copy, "title", msg("复制会话 ID"));
    bind(copy, "aria-label", msg("复制会话 ID"));
    if (alias) copy.append(el("bdi", "", id));
    copy.append(icon("copy", 14));
    copy.onclick = () => ctx.copyPath(id, "conversation");
    actions.append(copy);
  }
  text.append(actions);
  return text;
}

function provenance(detail, ctx) {
  const group = node("details", "section");
  group.open = true;
  group.append(node("summary", null, msg("来源投递记录 · {0}", detail.sources.length)));
  if (!detail.sources.length) {
    group.append(div("sub", msg("暂无投递记录")));
    if (detail.unlinkedNodeId) group.append(sessionControls(ctx, null, {}, detail.unlinkedNodeId));
  }
  for (const source of detail.sources) {
    const row = div("source");
    const head = div("source-head"), body = div("source-body");
    head.append(node("strong", "tag", [source.client, source.via].filter(Boolean).join(" · ")),
      div("sub", () => date(source.recordedAt)));
    body.append(sessionControls(ctx, key("投递会话"), source, detail.unlinkedNodeId));
    if (source.originalName || source.path) body.append(div("name", source.originalName || source.path));
    row.append(head, body);
    group.append(row);
  }
  return group;
}

function bounds(el, box) {
  el.style.transform = "translate(" + box.x + "px," + box.y + "px)";
  el.style.width = box.w + "px";
  el.style.height = box.h + "px";
}

// The bitmap uses CSS pixels. All overlays and drag edges go through
// coords.mjs, including clipped tail pixels and EXIF mirrors.
function workspace(ctx, detail, bodyEl, initialRegion, sentContext, fromSent) {
  const { signal, call, aux, action, attach, selection, tabs } = ctx;
  const { image, sha256, pixelOpsSupported } = detail;
  const backend = pixelOpsSupported === true;
  const native = !backend && (detail.nativePreviewEligible || detail.browserPreviewEligible);
  const pane = div("pane"), aside = node("aside", "info");
  const toolbar = div("toolbar"), stage = div("stage"), footer = div("footer");
  const state = div("hint", msg("正在加载预览…"));
  const mask = div("mask"), overlays = div("marks"), outline = div("outline");
  const sentBar = div("sent-bar"), sentMarks = div("sent-marks");
  const observations = div("section"), cards = div("cards");
  const entries = [];
  const size = () => ({ w: stage.clientWidth, h: stage.clientHeight });
  const unit = (view = transform) => ({ ...view, zoom: 1, pan: { x: 0, y: 0 } });
  const full = { x: 0, y: 0, w: image.width, h: image.height };
  let bitmap, transform, drag, selected, hovered, frame, anim, fitting = true;
  let fitRequested = true, layoutDirty = false, restore;
  // CSS minimums may leave a nonzero stage inside a 0 × 0 host iframe.
  const measurable = () => globalThis.window?.innerWidth !== 0 && globalThis.window?.innerHeight !== 0 &&
    stage.clientWidth > 0 && stage.clientHeight > 0;
  const interactive = () => transform?.zoom && measurable();
  let roi = backend ? initialRegion : null, pendingFocus = !!roi, scrollTop;
  let view = roi ? "roi" : "original", previousView = "original";
  let showMarks = true, spaceHeld = false, blockDouble = false;
  const wheelBurst = { ts: -Infinity, direct: false };
  let next = detail.nextObsOffset;

  const canvas = node("button", null, msg("画布")), info = node("button");
  tabs.setAttribute("role", "tablist");
  tabs.append(canvas, info);
  for (const tab of [canvas, info]) {
    tab.setAttribute("role", "tab");
    tab.onclick = () => switchTab(tab);
    tab.onkeydown = e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? canvas : e.key === "End" ? info : tab === canvas ? info : canvas;
      switchTab(next);
      next.focus();
    };
  }
  function saveScroll() {
    if (aside.offsetHeight) scrollTop = aside.scrollTop;
  }
  function switchTab(tab) {
    resetInput();
    saveScroll();
    bodyEl.dataset.tab = tab === canvas ? "canvas" : "info";
    for (const el of [canvas, info]) {
      el.tabIndex = el === tab ? 0 : -1;
      el.setAttribute("aria-selected", String(el === tab));
    }
    if (tab === info) aside.scrollTop = scrollTop ?? 0;
    else layout();
  }

  const currentTarget = () => anim?.targetZoom ?? transform.zoom;
  const native100 = () => transform.scale.q / transform.scale.p;
  const maxZoom = () => Math.max(32, native100());
  const zoomOut = button(key("缩小"), "minus", () => zoomTo(currentTarget() / 1.25), true);
  const zoomIn = button(key("放大"), "plus", () => zoomTo(currentTarget() * 1.25), true);
  const fitBtn = button(key("适应窗口"), "maximize", () => fit({ animate: true }), true);
  const reset = button("100%", null, () => zoomTo(native100()));
  const views = el("div", "switch viewer-views");
  views.setAttribute("role", "group");
  bind(views, "aria-label", msg("查看视角"));
  function viewButton(name, label, zh, en) {
    const control = button(label, null, () => setView(name));
    control.className = "";
    control.dataset.short = zh;
    control.dataset.en = en;
    views.append(control);
    return control;
  }
  const viewOrig = viewButton("original", key("原图"), "原图", "Orig");
  const viewRoi = viewButton("roi", key("框选区域"), "选区", "ROI");
  const viewModel = viewButton("model", key("模型视角"), "模型", "Model");
  viewRoi.hidden = !backend;
  const marks = button(key("观察框"), "layers", () => {
    showMarks = !showMarks;
    marks.setAttribute("aria-pressed", String(showMarks));
    draw();
  });
  marks.setAttribute("aria-pressed", "true");
  const orientation = button(key("原始矩阵"), "refresh", () => {
    const raw = transform.exifOrientation === 1;
    transform.exifOrientation = raw ? bitmap.exif : 1;
    const label = msg(raw ? key("原始矩阵") : key("按 EXIF 摆正"));
    setText(orientation.lastChild, label);
    bind(orientation, "title", label);
    bind(orientation, "aria-label", label);
    fit();
  });
  orientation.hidden = true;
  const strip = div("model"), header = div("anchors"), prompt = node("pre");
  strip.hidden = true;
  strip.append(header, prompt);
  function resetScroll() { prompt.scrollTop = prompt.scrollLeft = 0; }
  function setCollapsed(hidden) {
    prompt.hidden = hidden;
    collapse.setAttribute("aria-expanded", String(!hidden));
    if (!hidden) resetScroll();
  }
  const collapse = button(key("展开或收起提示文本"), "chevron-down", () => {
    setCollapsed(!prompt.hidden);
    layout();
  }, true);
  let model, committedKey, pendingKey = null, modelReqSeq = 0, modelFetchAbort;
  let original, initialKey, promptDetail, promptRegion, pill;
  const activeRegion = () => roi || (selected && selected.region !== full ? selected.region : null);
  const modelFocusBoxes = () => {
    const r = activeRegion();
    return backend && Math.max(image.width, image.height) > 2000 && r ? [r] : null;
  };
  function syncPrompt() {
    const region = activeRegion();
    if (promptRegion === region && promptDetail === detail) return;
    pill = makePill(detail, region);
    promptDetail = detail;
    promptRegion = region;
    // Only the draft knows a region's number; use fresh pill metadata for titles.
    const item = region ? ctx.queued?.(pill.key) : pill;
    setText(prompt, () => (item ? formatPillLabel(pill, item.number) : "▣ " + formatQueueName(pill)) + "\n" + pill.text);
    resetScroll();
  }
  const copy = button(key("复制文本"), "copy", action(() => ctx.copyPath(pill.text, "modelText")));
  function showModel(result) {
    const { strategy, strips, focusCount, renderedSize = result.meta.renderedSize, cached } = result.meta.modelView;
    const route = strategy === "overview-focus" ? msg("概览 + {0} 处 1:1", focusCount) :
      strategy === "fold" ? msg("折叠概览 · {0}段", strips) : strategy === "single" ? msg("单图概览") :
      strategy === "direct" ? msg("原图直读 · 模型直接无损查看") : msg("不支持像素裁切 · 仅提供路径与元数据");
    const tag = div("tag", route);
    bind(tag, "title", () => route() + (result.img ? " · " + t(cached ? key("已命中缓存") : key("按需渲染")) : ""));
    header.replaceChildren(tag, div("tag", renderedSize.width + "×" + renderedSize.height), copy, collapse);
    if (result.img) {
      bind(result.img, "alt", route);
      stage.prepend(result.img);
      // The rendered rulers and folded strips have no original scale or EXIF.
      result.transform = { originalSize: renderedSize, renderedSize, scale: { p: 1, q: 1 } };
    }
    model?.release?.();
    model?.img?.remove();
    model = result;
    syncPrompt();
    displayModel();
  }
  function displayModel() {
    resetInput();
    if (!strip.hidden && !original && !prompt.hidden) setCollapsed(pane.clientWidth <= 520 ||
      window.innerHeight <= 560 || stage.clientHeight < 160 || pane.scrollHeight > pane.clientHeight);
    if (model?.img) {
      const on = !strip.hidden;
      model.img.hidden = !on;
      (bitmap?.img ?? state).hidden = on;
      marks.disabled = orientation.disabled = hd.disabled = on || !bitmap;
      if (on) {
        original ??= { transform, fitting, fitRequested };
        transform = model.transform;
        fitting = model.fitting ?? true;
        fitRequested = !transform.zoom;
      } else {
        model.fitting = fitting;
        ({ transform, fitting, fitRequested } = original);
        original = null;
        if (!bitmap) {
          reading.textContent = "";
          setText(status, "");
        }
      }
    }
    syncView();
    layout();
  }
  function pending(key) {
    pendingKey = key;
    for (const el of [stage, strip]) {
      if (key === null) el.removeAttribute("aria-busy");
      else el.setAttribute("aria-busy", "true");
    }
  }
  function cancelModel() {
    modelReqSeq++;
    modelFetchAbort?.abort();
    pending(null);
  }
  async function syncModelBitmap() {
    if (strip.hidden || signal.aborted) return;
    const focusBoxes = modelFocusBoxes(), desiredKey = JSON.stringify(focusBoxes);
    if (pendingKey === desiredKey) return;
    // Cancel B before checking the committed A: A → B → A needs no new load.
    if (pendingKey !== null) cancelModel();
    if (desiredKey === committedKey) return syncPrompt();
    const seq = ++modelReqSeq;
    modelFetchAbort = new AbortController();
    pending(desiredKey);
    let result;
    try {
      result = await picture(ctx, { sha256, tier: "model", ...(focusBoxes && { focusBoxes }) },
        modelFetchAbort.signal, signal);
      if (signal.aborted || seq !== modelReqSeq || strip.hidden) return result.release?.();
      showModel(result);
      committedKey = desiredKey;
      pending(null);
    } catch (err) {
      if (result !== model) result?.release?.();
      if (seq !== modelReqSeq || signal.aborted) return;
      setView(previousView);
      ctx.notify(errorLabel(err.code));
    }
  }
  function setView(next) {
    if (view === next || next === "roi" && (!backend || !bitmap)) return;
    resetInput();
    const wasModel = view === "model";
    if (next === "model") previousView = view;
    view = next;
    strip.hidden = view !== "model";
    if (wasModel) {
      cancelModel();
      pendingFocus = initialKey !== JSON.stringify(activeRegion());
      return displayModel();
    }
    syncView();
    if (view === "model") {
      initialKey = JSON.stringify(activeRegion());
      sentMarks.hidden = true;
      if (model) displayModel();
      return syncModelBitmap();
    }
  }
  toolbar.append(zoomOut, zoomIn, fitBtn, reset, views, marks, orientation, sentBar);
  stage.tabIndex = 0;
  stage.append(state, mask, overlays, sentMarks, outline);
  mask.hidden = overlays.hidden = outline.hidden = sentMarks.hidden = true;
  const overview = node("button", null, msg("总览")), picker = node("select");
  bind(picker, "aria-label", msg("已发"));
  overview.onclick = () => pickSent(null);
  picker.onchange = () => pickSent(sent[picker.selectedIndex - 1]?.region ?? null);
  let sent = [];
  function setSent(context) {
    sentBar.replaceChildren(node("span", null, msg("已发")), overview, picker);
    picker.replaceChildren(node("option", null, () => (context?.hasFull ? "• " : "") + t("总览")));
    bind(overview, "title", msg(context?.hasFull ? key("整图") : key("总览")));
    overview.classList.toggle("is-full", context?.hasFull === true);
    sentMarks.replaceChildren();
    sent = (context?.regions ?? []).map((region, i) => {
      const n = i + 1, tab = node("button", null, n), mark = node("button", "sent-mark");
      const label = () => t("已发") + " " + n + " · " + coords(region);
      mark.append(node("span", null, n));
      for (const el of [tab, mark]) {
        bind(el, "title", label);
        bind(el, "aria-label", label);
        el.onclick = () => pickSent(region);
      }
      picker.append(node("option", null, n));
      sentBar.append(tab);
      sentMarks.append(mark);
      return { region, tab, mark };
    });
    sentBar.hidden = !sent.length;
    if (fromSent && roi && !sent.some(item => sameBox(item.region, roi))) pickSent(null);
    else updateSelection();
  }
  function sameBox(a, b) {
    return b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  }
  function updateSelection() {
    picker.selectedIndex = 0;
    overview.setAttribute("aria-pressed", String(!activeRegion()));
    sent.forEach(({ region, tab, mark }, i) => {
      const active = !!sameBox(region, activeRegion());
      if (active) picker.selectedIndex = i + 1;
      tab.setAttribute("aria-pressed", String(active));
      mark.classList.toggle("is-active", active);
    });
    draw();
    return syncModelBitmap();
  }
  function pickSent(region) {
    fromSent = !!region;
    selected = null;
    highlight(null);
    roi = region;
    if (region && backend) {
      if (view === "model") {
        previousView = "roi";
        syncView();
      } else setView("roi");
    }
    if (!original && (strip.hidden || (model && !model.img))) {
      pendingFocus = true;
      layout();
    }
    return updateSelection();
  }
  const reading = div("reading");
  const status = div("status");
  function clearSelection() {
    if (fromSent) return pickSent(null);
    roi = selected = null;
    highlight(null);
    pendingFocus = false;
    return updateSelection();
  }
  function clearRegion() {
    if (view === "model") setView(previousView);
    else if (activeRegion()) clearSelection();
    else if (view === "roi") setView("original");
    else return false;
    return true;
  }
  const clear = button(key("取消选区"), "x", clearSelection, true);
  clear.hidden = true;
  const hd = button(key("1:1 局部"), "zoom-in", () => inspectPixels(ctx, detail, roi || selected?.region || visible()));
  hd.hidden = !backend;
  const noSession = () => !selection(sha256).canAttach;
  const noRegion = () => noSession() || !backend || !bitmap || !activeRegion();
  const source = () => bitmap && { img: bitmap.img, transform: unit(original?.transform) };
  const attachFull = aux && button(key("加入整图"), "paperclip", action(() => {
    if (!noSession()) return attach(detail, null, source());
  }, noSession));
  const attachRegion = aux && backend && button(key("加入选区"), "paperclip", action(() => {
    if (!noRegion()) return attach(detail, activeRegion(), source());
  }, noRegion));
  function syncAttach() {
    if (attachFull) attachFull.disabled = !!attachFull.dataset.busy || noSession();
    if (attachRegion) attachRegion.disabled = !!attachRegion.dataset.busy || noRegion();
  }
  const tools = [zoomOut, zoomIn, fitBtn, reset, viewOrig, viewRoi, viewModel, marks, orientation, hd];
  tools.forEach(b => { b.disabled = true; });
  footer.append(reading, status);
  if (backend) footer.append(clear, hd);
  if (attachFull) footer.append(attachFull);
  if (attachRegion) {
    attachRegion.classList.add("primary");
    footer.append(attachRegion);
  }
  syncAttach();
  pane.append(toolbar, stage, strip, footer);
  const obsTitle = node("h3", null, msg("对话核验记录"));
  const count = node("small", "sub");
  obsTitle.append(count);
  const advances = (after, offset) => Number.isSafeInteger(after) && after > offset;
  const more = button(key("更多观察记录"), "chevron-down", action(async () => {
    const base = detail, offset = next, { noteRev, aliasRevision } = base;
    const stale = () => signal.aborted || base !== detail || next !== offset;
    if (stale() || !advances(offset, 0)) return;
    const read = async obsOffset => {
      try { return await call("detail", { sha256, obsOffset }, signal); }
      catch (err) { if (!stale()) throw err; }
    };
    const accept = (page, obsOffset) => {
      if (stale()) return false;
      const after = page.nextObsOffset;
      if (page.sha256 !== sha256 || page.obsOffset !== obsOffset || (after != null && !advances(after, obsOffset))) {
        throw new Error(t("观察记录分页无效，请刷新重试。"));
      }
      return true;
    };
    const result = await read(offset);
    if (!accept(result, offset)) return;
    if (noteRev !== result.noteRev || aliasRevision !== result.aliasRevision) {
      const first = await read(0);
      if (!accept(first, 0)) return;
      // Keep any draft and its original conflict revision, or a
      // committed-write notice, even as the observation pages change.
      if (first.noteRev !== noteRev) editor.sync(first);
      updateDetail(first);
      return;
    }
    next = result.nextObsOffset;
    appendRows(result.observations, result.unlinkedNodeId);
  }));
  observations.append(obsTitle, cards, more);
  const deletion = createDeleteControl(ctx, sha256);
  const editor = createMetadataPanel(ctx, detail, updateDetail);
  function renderInfo() {
    setText(info, msg("信息与记录 ({0})", detail.obsTotal));
    const scroll = aside.scrollTop;
    aside.replaceChildren(metadata(detail, editor.panel, ctx.copyPath), observations, provenance(detail, ctx), deletion.panel);
    aside.scrollTop = scroll;
  }
  // Refresh in place: even equal counts can hide changed conversations.
  // Keep the decoded bitmap, zoom and ROI, never mix observation revisions.
  function updateDetail(fresh) {
    detail = fresh;
    setTitle(ctx.heading, detail);
    if (bitmap) bitmap.img.alt = imageTitle(detail);
    const selectionId = selected?.row.id;
    selected = hovered = null;
    entries.length = 0;
    cards.replaceChildren();
    next = detail.nextObsOffset;
    appendRows(detail.observations);
    if (selectionId) {
      selected = entries.find(entry => entry.row.id === selectionId);
      highlight(selected);
    }
    updateSelection();
    renderInfo();
  }
  const controls = { setDelete: deletion.setDelete, clearRegion, setSent,
    refreshSelection() {
      syncAttach();
      promptDetail = null;
      syncModelBitmap();
    },
    setMetadata(enabled) {
      ctx.metadata = enabled;
      editor.setMetadata(enabled);
    },
    suspend() {
      saveScroll();
      resetInput();
    },
    resume() {
      if (scrollTop != null) aside.scrollTop = scrollTop;
      layout();
    },
  };
  renderInfo();
  bodyEl.append(pane, aside);
  switchTab(canvas);
  setSent(sentContext);

  function syncView() {
    stage.dataset.view = view;
    // Direct model previews still use original pixels; a mosaic can only pan.
    stage.dataset.mode = !original && (view === "model" ? previousView : view) === "roi" ? "box" : "pan";
    bind(stage, "aria-label", msg(backend && !original ? key("图像检验画布，滚轮缩放，拖动平移或框选，按 Shift 临时框选") :
      key("图像预览，滚轮缩放，拖动平移")));
    viewOrig.setAttribute("aria-pressed", String(view === "original"));
    viewRoi.setAttribute("aria-pressed", String(view === "roi"));
    viewModel.setAttribute("aria-pressed", String(view === "model"));
    draw();
  }

  function visible() {
    const { w, h } = size();
    return displayBoxToOrigRect({ x: 0, y: 0, w, h }, transform) || full;
  }

  function cancelAnim() {
    anim = null;
  }

  function animateTo(target) {
    fitting = false;
    anim = { ...target, gen: transform, lastTs: null };
    draw();
  }

  function anchoredPan({ anchor, q }, z) {
    return clampPan(anchor.x - q.x * z, anchor.y - q.y * z, z);
  }

  const reducedMotion = () => Boolean(globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  function advance(ts) {
    const { mode, targetZoom, targetPan, lastTs } = anim;
    const end = mode === "anchor" ? anchoredPan(anim, targetZoom) : targetPan;
    if (typeof ts === "number" && Number.isFinite(ts) && !reducedMotion()) {
      const dt = lastTs == null ? 16 : clamp(ts - lastTs, 0, 50);
      anim.lastTs = ts;
      const alpha = 1 - Math.exp(-dt / 65);
      const lerp = (a, b) => a + (b - a) * alpha;
      const z = lerp(transform.zoom, targetZoom);
      const { x, y } = transform.pan;
      const pan = mode === "anchor" ? anchoredPan(anim, z) : clampPan(lerp(x, end.x), lerp(y, end.y), z);
      // The cursor's ideal endpoint need not be reachable near an image edge.
      if (Math.abs(targetZoom - z) / Math.max(targetZoom, 1e-6) >= .001 || Math.hypot(end.x - pan.x, end.y - pan.y) >= .25) {
        transform.zoom = z;
        transform.pan = pan;
        return;
      }
    }
    transform.zoom = targetZoom;
    transform.pan = end;
    fitting = Boolean(anim.fitting);
    anim = null;
  }

  function spotlight(box) {
    const { w, h } = size();
    const x = clamp(box.x, 0, w), y = clamp(box.y, 0, h);
    const right = clamp(box.x + box.w, 0, w), bottom = clamp(box.y + box.h, 0, h);
    const point = (a, b) => a + "px " + b + "px";
    mask.style.clipPath = right <= x || bottom <= y ? "none" :
      "polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, " +
      [point(x, y), point(right, y), point(right, bottom), point(x, bottom), point(x, y)].join(", ") + ")";
  }

  function draw() {
    if (frame || signal.aborted || ctx.suspended() || !interactive()) return;
    const job = frame = {};
    job.id = requestAnimationFrame(ts => {
      if (job !== frame) return;
      frame = null;
      if (signal.aborted || ctx.suspended() || !interactive()) return;
      // Resolving a 0-height iframe can take the browser another layout pass
      // (e.g. dynamic viewport units). Clamp once, at paint, not to an interim
      // toolbar height that would permanently displace a manually panned image.
      if (restore?.view === transform) {
        const { w, h } = transform.viewport = size();
        transform.pan = clampPan(restore.x + w / 2, restore.y + h / 2, transform.zoom);
        restore = null;
      }
      if (anim?.gen === transform) advance(ts);
      else anim = null;
      const { zoom, scale } = transform;
      (original ? model : bitmap).img.style.transform = "matrix(" + imageMatrix(transform).join(",") + ")";
      overlays.hidden = !showMarks || !!original;
      if (!overlays.hidden) {
        for (const entry of entries) {
          const box = origRectToDisplayRect(entry.region, transform);
          bounds(entry.mark, box);
          entry.mark.dataset.small = String(box.w < 30 || box.h < 30);
        }
      }
      sentMarks.hidden = !sent.length || !strip.hidden;
      if (!sentMarks.hidden) {
        for (const item of sent) bounds(item.mark, origRectToDisplayRect(item.region, transform));
      }
      outline.hidden = !roi || !!original;
      mask.hidden = outline.hidden || view !== "roi";
      if (!outline.hidden) {
        const box = origRectToDisplayRect(roi, transform);
        bounds(outline, box);
        outline.dataset.small = String(box.w < 8 || box.h < 8);
        if (!mask.hidden) spotlight(box);
      }
      clear.hidden = !activeRegion();
      syncAttach();
      reading.textContent = Math.round(zoom * scale.p / scale.q * 1000) / 10 + "%";
      setText(status, () => roi ? t("选区 {0}", coords(roi)) : selected ? t("观察 {0}", coords(selected.row.region)) :
        stage.dataset.mode === "box" ? t("拖动框选区域 · 按住 Space 或中键平移") :
        t(original ? key("模型视角") : native ? key("原件预览") : scale.p === scale.q ? key("原始分辨率") : key("缩放预览")) +
        t(" · 拖动平移"));
      if (anim) draw();
    });
  }

  function fitTarget() {
    const { w, h } = size();
    const { width, height } = displaySize(unit());
    const z = Math.min(Math.max(1, w - 24) / width, Math.max(1, h - 24) / height, native100());
    return { targetZoom: z, targetPan: { x: (w - width * z) / 2, y: (h - height * z) / 2 } };
  }

  function fit({ animate = false } = {}) {
    fitRequested = true;
    restore = null;
    if (!measurable()) {
      layoutDirty = true;
      return;
    }
    if (!transform || ctx.suspended()) return;
    fitRequested = layoutDirty = false;
    const target = fitTarget();
    if (animate && transform.zoom) return animateTo({ ...target, mode: "target", fitting: true });
    cancelAnim();
    transform.zoom = target.targetZoom;
    transform.pan = target.targetPan;
    fitting = true;
    draw();
  }

  function clampPan(x, y, z) {
    const { w, h } = size();
    const { width, height } = displaySize({ ...transform, zoom: z });
    const minimum = (n, v) => Math.min(n / 2, v / 2, 40);
    const dx = minimum(width, w), dy = minimum(height, h);
    return { x: clamp(x, dx - width, w - dx), y: clamp(y, dy - height, h - dy) };
  }

  function move(x, y) {
    if (!interactive()) return;
    restore = null;
    transform.pan = clampPan(x, y, transform.zoom);
    fitting = false;
    draw();
  }

  function zoomTo(value, point, { animate = true } = {}) {
    if (!interactive()) return;
    restore = null;
    const { w, h } = size();
    const anchor = point ?? { x: w / 2, y: h / 2 };
    const { width, height } = displaySize(unit());
    const lo = Math.min(0.25, w / width / 2, h / height / 2);
    const z = clamp(value, Math.max(lo, 1e-6), maxZoom());
    const { pan, zoom } = transform;
    const q = { x: (anchor.x - pan.x) / zoom, y: (anchor.y - pan.y) / zoom };
    if (animate) return animateTo({ mode: "anchor", targetZoom: z, anchor, q });
    cancelAnim();
    transform.zoom = z;
    move(anchor.x - q.x * z, anchor.y - q.y * z);
  }

  function highlight(entry) {
    hovered = entry;
    for (const item of entries) {
      const active = (hovered || selected) === item;
      item.mark.classList.toggle("is-active", active);
      item.card.classList.toggle("is-active", active);
      item.card.setAttribute("aria-pressed", String(item === selected));
    }
  }

  function focusRegion(region, maxZoom) {
    if (!interactive()) return;
    const { w, h } = size();
    const rect = origRectToDisplayRect(region, unit());
    const z = Math.min(Math.max(1, w - 64) / rect.w, Math.max(1, h - 64) / rect.h, maxZoom);
    transform.zoom = z;
    move((w - rect.w * z) / 2 - rect.x * z, (h - rect.h * z) / 2 - rect.y * z);
  }

  function choose(entry, fromImage) {
    const showPrompt = !fromImage && !strip.hidden && !prompt.hidden;
    selected = entry;
    roi = null;
    fromSent = false;
    highlight(entry);
    if (fromImage) entry.card.scrollIntoView({ block: "nearest" });
    else {
      pendingFocus = !original;
      switchTab(canvas);
      stage.focus({ preventScroll: true });
      if (!showMarks) marks.click();
      if (!showPrompt && stage.getBoundingClientRect().bottom < 80) stage.scrollIntoView({ block: "center" });
    }
    if (showPrompt && strip.getBoundingClientRect().bottom <= 0) strip.scrollIntoView?.({ block: "nearest" });
    return updateSelection();
  }

  function appendRows(rows, unlinkedNodeId = detail.unlinkedNodeId) {
    for (const row of rows) {
      const number = entries.length + 1;
      const region = row.region && row.region !== "full" ? row.region : full;
      const card = node("button", "card");
      const mark = node("button", "mark");
      const entry = { row, card, mark, region };
      entries.push(entry);
      const warning = row.cropEvidence === "unverified" && msg("缺少近期 1:1 覆盖证据");
      const label = () => number + " · " + (warning ? warning() : level(row.level));
      const line = div("card-title");
      line.append(node("strong", null, warning ? number + " · 1:1" : label), node("span", null, () => coords(row.region)));
      if (warning) line.append(node("span", "evidence", warning));
      const session = sessionControls(ctx, key("核验会话"), row, unlinkedNodeId, true);
      card.append(line, div("text", row.text + (row.truncated ? "…" : "")), div("sub", () => date(row.recordedAt)));
      bind(mark, "aria-label", () => label() + " " + coords(row.region));
      bind(mark, "title", () => label() + " · " + coords(row.region));
      mark.append(node("span", null, number));
      for (const el of [card, mark]) {
        el.type = "button";
        el.dataset.level = row.level;
        if (warning) el.dataset.evidence = "unverified";
        el.onpointerenter = el.onfocus = () => { if (!drag) highlight(entry); };
        el.onpointerleave = el.onblur = () => { if (hovered === entry) highlight(null); };
        el.onclick = () => choose(entry, el === mark);
      }
      // Session navigation and copying must never select this observation.
      const review = div("review");
      review.append(card, session);
      cards.append(review);
    }
    // Full-image observations go behind small regions so that both remain clickable.
    const sorted = entries.slice().sort((a, b) => b.region.w * b.region.h - a.region.w * a.region.h);
    overlays.replaceChildren(...sorted.map(entry => entry.mark));
    count.textContent = entries.length + " / " + detail.obsTotal;
    if (!entries.length) cards.append(div("sub", msg("暂无观察记录")));
    more.hidden = !advances(next, detail.obsOffset ?? 0);
    marks.hidden = !entries.length;
    draw();
  }

  function pointer(e) {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function updateDrag(e) {
    const { x, y } = pointer(e);
    const dx = x - drag.x, dy = y - drag.y;
    const distance = Math.hypot(dx, dy);
    if (distance > 4) blockDouble = true;
    if (!drag.moved && distance < 2) return;
    drag.moved = true;
    if (drag.mode === "pan") move(drag.pan.x + dx, drag.pan.y + dy);
    else {
      if (selected || hovered) {
        selected = null;
        highlight(null);
      }
      fromSent = false;
      roi = displayBoxToOrigRect({ x: drag.x, y: drag.y, w: dx, h: dy }, transform);
      updateSelection();
    }
  }

  stage.onwheel = e => {
    if (!interactive() || drag || !e.deltaY) return;
    e.preventDefault();
    const now = e.timeStamp || performance.now(), amount = Math.abs(e.deltaY);
    if (e.ctrlKey) wheelBurst.direct = true;
    else if (now - wheelBurst.ts > 160) wheelBurst.direct = e.deltaMode === 0 && amount < 40;
    wheelBurst.ts = now;
    const factor = Math.exp(-clamp(e.deltaY * (e.deltaMode ? 16 : 1), -240, 240) * .0022);
    zoomTo((wheelBurst.direct ? transform.zoom : currentTarget()) * factor, pointer(e), { animate: !wheelBurst.direct });
  };
  stage.ondblclick = e => {
    if (!interactive() || view === "roi" || blockDouble || e.button !== 0 ||
        e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.target !== stage && e.target !== (original ? model : bitmap).img) return;
    const { targetZoom } = fitTarget(), z = transform.zoom;
    if ((!fitting && z > targetZoom * 1.03) || z >= maxZoom() * .98) fit({ animate: true });
    else zoomTo(Math.min(targetZoom * 2, z < native100() * .98 ? native100() : maxZoom()), pointer(e));
  };
  stage.onpointerdown = e => {
    if (!interactive() || drag || e.button > 1) return;
    e.preventDefault();
    cancelAnim();
    const activate = e.button === 0 && !e.shiftKey && !spaceHeld;
    const mark = activate && e.target.closest(".viewer-mark");
    const entry = mark && entries.find(item => item.mark === mark);
    const sentMark = activate && e.target.closest(".viewer-sent-mark");
    blockDouble = !!e.target.closest("button");
    const pan = !backend || original || e.button === 1 || spaceHeld;
    if (!pan && e.shiftKey && view === "original") setView("roi");
    drag = { ...pointer(e), id: e.pointerId, pan: transform.pan, entry, sentMark,
      mode: pan ? "pan" : e.shiftKey ? "box" : stage.dataset.mode };
    stage.setPointerCapture(e.pointerId);
    stage.dataset.drag = drag.mode;
    stage.focus({ preventScroll: true });
  };
  stage.onpointermove = e => { if (drag?.id === e.pointerId && interactive()) updateDrag(e); };
  stage.onpointerup = e => {
    if (drag?.id !== e.pointerId) return;
    if (!interactive()) return stopDrag();
    updateDrag(e);
    if (!drag.moved && drag.entry) choose(drag.entry, true);
    else if (!drag.moved && drag.sentMark && sentMarks.contains(drag.sentMark)) drag.sentMark.click();
    stopDrag();
  };
  function stopDrag() { drag = null; delete stage.dataset.drag; }
  function releaseSpace() {
    spaceHeld = false;
    delete stage.dataset.panHold;
  }
  function resetInput() {
    cancelAnim();
    releaseSpace();
    stopDrag();
    wheelBurst.ts = -Infinity;
  }
  stage.onlostpointercapture = stage.onpointercancel = resetInput;
  stage.onblur = releaseSpace;
  stage.onkeyup = e => { if (e.key === " " || e.code === "Space") releaseSpace(); };
  globalThis.window?.addEventListener?.("blur", resetInput, { signal });
  document.addEventListener?.("visibilitychange", resetInput, { signal });
  stage.onkeydown = e => {
    if (!transform || e.defaultPrevented || e.isComposing) return;
    if (e.key === " " && stage.dataset.mode === "box" && document.activeElement === stage &&
        !e.target.closest("button,input,textarea,select,a,[contenteditable]") && !document.querySelector("dialog[open]")) {
      spaceHeld = true;
      stage.dataset.panHold = "true";
    } else if (e.key === "+" || e.key === "=") zoomIn.click();
    else if (e.key === "-") zoomOut.click();
    else if (e.key === "0") fitBtn.click();
    else return;
    e.preventDefault();
  };
  function layout() {
    if (signal.aborted || ctx.suspended()) return;
    const { w, h } = size();
    if (anim?.fitting) fitRequested = true;
    cancelAnim();
    if (!measurable()) {
      layoutDirty = true;
      resetInput();
      return;
    }
    if (!transform) return;
    const previous = transform.viewport;
    transform.viewport = { w, h };
    if (fitRequested || fitting || !transform.zoom) fit();
    else if (layoutDirty || restore?.view === transform) {
      // Keep the same image-space point under the centre of the restored pane.
      layoutDirty = false;
      const { x, y } = transform.pan;
      if (restore?.view !== transform) restore = { view: transform, x: x - previous.w / 2, y: y - previous.h / 2 };
      draw();
    } else {
      const { x, y } = transform.pan;
      // Only the direct-view drawer can clip an ROI on its own bitmap.
      // Never undo a deliberate pan when restoring the original canvas.
      const b = roi && model && !strip.hidden && !original && origRectToDisplayRect(roi, transform);
      if (b && (b.x >= w || b.y >= h || b.x + b.w <= 0 || b.y + b.h <= 0)) {
        move(x + (w - b.w) / 2 - b.x, y + (h - b.h) / 2 - b.y);
      } else move(x, y);
    }
    if (pendingFocus && !original) {
      // A decode or tab change can precede the first measurable canvas.
      pendingFocus = false;
      const r = activeRegion();
      if (r) focusRegion(r, roi ? maxZoom() : Math.max(2, transform.zoom || 1));
      else fit();
    }
  }
  const resize = new ResizeObserver(layout);
  resize.observe(stage);
  globalThis.window?.addEventListener?.("resize", () => {
    if (!measurable()) layout();
    // Wait for the new media/container queries before reading the stage.
    // ResizeObserver may not fire when CSS minimums kept its size unchanged.
    else if (layoutDirty) requestAnimationFrame(() => { if (layoutDirty) layout(); });
  }, { signal });
  signal.addEventListener("abort", () => {
    resetInput();
    cancelModel();
    resize.disconnect();
    if (frame) cancelAnimationFrame(frame.id);
  }, { once: true });

  appendRows(detail.observations);
  syncView();
  function hint(label) {
    toolbar.replaceChildren(views);
    if (!bitmap && view === "roi") {
      view = "original";
      syncView();
    }
    viewOrig.disabled = viewModel.disabled = false;
    viewRoi.disabled = !bitmap;
    footer.hidden = !aux;
    setText(state, msg(label));
  }
  if (!backend && !native) {
    hint(key("此原件超出预览范围，可打开原图位置或复制路径。"));
    return controls;
  }

  picture(ctx, { sha256, tier: native ? "original" : "preview" }, signal).then(({ img, meta }) => {
    if (signal.aborted) return;
    resetInput();
    const { renderedSize, scale, exifOrientation = 1 } = meta;
    bitmap = { img, exif: exifOrientation };
    fitRequested = true;
    transform = { originalSize: image, renderedSize, scale, exifOrientation };
    bind(img, "alt", () => imageTitle(detail));
    img.width = renderedSize.width;
    img.height = renderedSize.height;
    stage.prepend(img);
    state.remove();
    orientation.hidden = exifOrientation === 1;
    tools.forEach(b => { b.disabled = false; });
    layout();
  }).catch(() => {
    if (!signal.aborted) hint(key("图片预览失败，可返回后重试或打开原图位置。"));
  });
  return controls;
}

export function createViewer({ root, aux, call, loadImage, dataImages = false, attach, selection, queued, fileView, notify, copyPath, onBack, onOpenFolder,
  metadata = false, onMetadataSaved, canDelete = false, deletion }) {
  let current, controls, setSent, suspended = false;
  function suspend() {
    if (!current || suspended) return;
    suspended = true;
    controls?.suspend();
    root.hidden = true;
  }
  function resume() {
    if (!current || !suspended) return;
    root.hidden = suspended = false;
    controls?.resume();
  }
  function close() {
    current?.abort();
    controls = null;
    setSent = null;
    current = null;
    root.hidden = true;
    root.replaceChildren();
  }

  async function open(sha256, region = null, sentContext = null, fromSent = !!sentContext && !!region) {
    current?.abort();
    suspended = false;
    controls = null;
    current = new AbortController();
    const { signal } = current;
    // The detail RPC and its retry must also observe history invalidation.
    setSent = context => {
      if (context === sentContext) return;
      sentContext = context;
      if (!context && fromSent) region = null;
      controls?.setSent(context);
    };
    const action = (fn, disabled = () => false) => async e => {
      const control = e.currentTarget;
      control.dataset.busy = "true";
      control.disabled = true;
      try { await fn(); }
      catch (error) { if (!signal.aborted) notify(error.code ? errorLabel(error.code) : error.message || t("操作失败，请重试")); }
      finally {
        delete control.dataset.busy;
        if (!signal.aborted) control.disabled = disabled();
      }
    };
    const header = div("header"), tabs = div("tabs"), content = div("body");
    const heading = node("h2", null, msg("正在打开图片…"));
    const back = button(key("返回图库"), "arrow-left", onBack ?? close, true);
    header.append(back, heading);
    root.hidden = false;
    root.replaceChildren(header, tabs, content);
    back.focus({ preventScroll: true });
    try {
      const detail = await call("detail", { sha256 }, signal);
      if (signal.aborted) return;
      setTitle(heading, detail);
      if (aux) header.append(button(key("打开原图"), "external-link", action(() => fileView(detail)), true));
      header.append(button(key("打开原图位置"), "folder", action(async () => {
        let result;
        try { result = await call("reveal", { sha256 }, signal); }
        catch (err) { throw new Error(errorLabel(err.code, "无法打开原图位置，请在详情中复制原图路径。")); }
        if (!signal.aborted) notify(t(result?.mode === "folder" ? key("已打开所在文件夹") : key("已请求打开原图位置")));
      }), true),
        button(key("复制原图路径"), "copy", action(() => copyPath(detail.blobPath)), true));
      controls = workspace({ root, tabs, signal, call, loadImage, dataImages, aux, attach, selection, queued, action, copyPath, notify, suspended: () => suspended,
        heading, metadata, onMetadataSaved, canDelete, deletion, onOpenFolder }, detail, content, region, sentContext, fromSent);
    } catch (err) {
      if (signal.aborted) return;
      setText(heading, msg("无法读取图片详情"));
      content.append(div("hint", () => errorLabel(err.code, "请确认原件和笔记可用。")),
        button(key("重新加载"), null, () => open(sha256, region, sentContext, fromSent)));
    }
  }
  return { open, close, suspend, resume, clearRegion() { return controls?.clearRegion(); },
    setSent(context) { setSent?.(context); },
    refreshSelection() { controls?.refreshSelection(); },
    setDelete(enabled) {
      if (canDelete === enabled) return;
      canDelete = enabled;
      controls?.setDelete(enabled);
    },
    setMetadata(enabled) {
      metadata = enabled;
      controls?.setMetadata(enabled);
    } };
}
