// Optional offline UI acceptance. Point IRIS_PLAYWRIGHT at an existing
// Playwright installation and IRIS_CHROMIUM at a local Edge executable
// (defaults to the msedge channel). Neither the App nor npm test imports Playwright.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { fixture as conversationFixture } from "../fixtures/conversation-aliases-fixtures.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
const out = mkdtempSync(join(tmpdir(), "iris-edge-"));
const html = readFileSync(join(cwd, "assets/app.html"), "utf8");
const old = execFileSync("git", ["show", "v0.2.4:assets/app.html"], {
  cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, encoding: "utf8", windowsHide: true,
});
console.log(out);

// Synthetic MCP host and generated fixtures only. Use the shipped script,
// CSP, iframe transport, decoders and layout without opening any local file.
function host({ source, aux, dark, mismatch, locale = "zh-CN", canDelete = true, matrix = false, provenance, cold,
  historyROI, historyClear, sent, model, metadataOnly, emptyVault, emptyThread, markRegions }) {
  const frame = document.createElement("iframe");
  frame.style = "position:fixed;inset:0;width:100%;height:100%;border:none";
  if (cold) frame.style.width = frame.style.height = "0px";
  const colors = ["#2b628c", "#267e7a", "#df9852", "#9d685f", "#667ac6"];
  if (matrix) colors[1] = "#fff";
  const thumbs = colors.map((color, i) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = "#ffffff4d";
    ctx.beginPath();
    ctx.arc(95 + i * 30, 90, 70, 0, Math.PI * 2);
    ctx.fill();
    return canvas.toDataURL().split(",")[1];
  });
  const date = "2026-12-24T08:00:00Z";
  const images = Array.from({ length: 48 }, (_, i) => ({
    sha256: (i + 1).toString(16).padStart(64, "0"), format: "png", title: "水岸 · 色彩提案 " + (i + 1),
    width: 640, height: 360, bytes: 6144, lastSeenAt: date, pixelOpsSupported: true,
    noteStatus: ["overview", "verified-1:1", "none"][i % 3],
  }));
  const focus = model === "overview-focus";
  if (focus) Object.assign(images[0], { width: 3840, height: 2160 });
  if (model === "unsupported") Object.assign(images[0], { pixelOpsSupported: false, browserPreviewEligible: !metadataOnly });
  // Three reads of one original: two distinct selections and a repeat.
  const history = (sent ?? (historyROI ? [historyROI, { ...historyROI, x: 168 }, historyROI] : [])).map((region, i) => ({
    ...images[0], userTitle: images[0].title, region, consumedAt: Date.now() - i * 1000,
  }));
  if (matrix) {
    const local = year => new Date(year, 11, 26, 0, 19, 49).toISOString(), year = new Date().getFullYear();
    const filename = title => ({ title, originalNames: [title] });
    Object.assign(images[0], filename("Screenshot.png"), {
      firstSeenAt: local(year), lastSeenAt: local(year), seenCount: 4,
    });
    Object.assign(images[1], { format: "gif", browserPreviewEligible: true, pixelOpsSupported: false,
      title: "UnbrokenAnimationTitle".repeat(5), lastSeenAt: local(year - 1), seenCount: 27 });
    Object.assign(images[2], filename("011.png"), { lastSeenAt: "invalid" });
    Object.assign(images[3], filename("wrong.jpg"));
    Object.assign(images[4], { userTitle: "image.png", title: "image.png" });
    Object.assign(images[5], { format: "jpeg", title: "image.png", truncated: true,
      pillNameHint: { nameKind: "name", title: "photo.JpEg", filenameTitle: true } });
    Object.assign(images[11], filename("Map.png"));
    window.warm = [];
  } else if (aux && innerWidth === 360) images[0].originalNames = ["长".repeat(246) + ".png"];
  const client = cold ? "codex" : "agy";
  const hostNode = { kind: "client", group: "clients", client, nameKey: "client", nodeId: "host-node",
    covers: images.slice(0, 4), count: images.length, activity: date, current: true };
  const folders = images.slice(0, 24).map((it, i) => ({
    kind: "conversation", client, group: "conversations", nodeId: "node-" + i, name: it.title,
    conversationId: String(i).padStart(8, "0") + "-1234-4123-8888-e1e210abcdef", shortId: "id-" + i,
    covers: images.slice(i, i + i % 4 + 1), count: i + 3, activity: date, current: !i,
  }));
  const cachePolicy = {
    crops: { limit: 120, source: "default" }, thumbs: { limit: 500, source: "default" },
    cropBytes: { limit: 256 * 1024 * 1024, source: "default" },
    thumbBytes: { limit: 128 * 1024 * 1024, source: "default" },
  };
  const calls = window.calls = { open: 0, settings: 0, consumption: 0, updateModelContext: 0, list: 0,
    health: 0, logs: 0, detail: 0, manage: 0 };
  const settings = window.savedSettings = { revision: 1, vaultEpoch: 1, vaultSource: "default", cachePolicy, onboardingDismissed: false,
    vaultOverridden: false, locale: "auto", hoverDwellMs: 400, vaultDir: "/fixture/vault" };
  window.emptyThread = emptyThread;
  window.modelRequests = [];
  window.settingsWrites = [];
  window.historyClears = [];
  window.imageCalls = 0;
  window.conversation = provenance?.source.conversationId ?? "A";
  if (provenance) images[0].sha256 = provenance.sha256;
  window.failures = [];
  window.order = [];
  addEventListener("message", ({ data, source: from }) => {
    const { id, method, params } = data;
    if (from !== frame.contentWindow) return;
    if (cold) window.order.push(params?.name ?? method);
    if (id === undefined) return;
    const reply = result => from.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = (data, meta) => reply({ content: [], structuredContent: { ok: true, data },
      _meta: { "iris/client": client, [cold ? "openai/conversation_id" : "antigravity.google/conversation_id"]: window.conversation,
        "agy-iris/vault": "fixture", ...meta } });
    if (method === "ui/initialize") {
      window.version = params.appInfo.version;
      return reply({
        protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
        hostCapabilities: { serverTools: {}, ...(aux && !cold && { updateModelContext: {} }) },
        hostContext: { theme: dark ? "dark" : "light", locale, ...(cold && { displayMode: "fullscreen" }) },
      });
    }
    if (method === "ui/update-model-context") {
      calls.updateModelContext++;
      window.draft = params.content;
      if (matrix) window.labels = params.content.map(item => item._meta["com.google.antigravity/ui"].label);
      if (window.holdQueueClear && !params.content.length) {
        window.finishQueueClear = () => reply({});
        return;
      }
      return reply({});
    }
    const tool = params.name?.replace(/^iris_app_/, "");
    if (Object.hasOwn(calls, tool)) calls[tool]++;
    const a = params.arguments;
    if (window.folderRPC && ["list", "manage"].includes(tool)) {
      if (tool === "list") window.lastList = a;
      else (window.folderRequests ??= []).push(a);
      return window.folderRPC(tool, a).then(result => {
        if (result.isError) reply(result);
        else ok(result.structuredContent.data);
      }, error => window.failures.push(error.message));
    }
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId: window.conversation, version: mismatch ? "older" : window.version,
        hostClient: client, ...(cold && { surface: "aux_pane" }),
        vaultEpoch: 1, settingsRevision: settings.revision, capabilities: { settings: true, fileView: !cold } },
        { "agy-iris/governance": { aliases: 1, cacheClear: 1, metadata: 1, ...(canDelete && { delete: 1 }),
          ...(historyClear && { historyClear }), ...(window.folderRPC && { folders: 1 }) },
          ...(matrix && { "agy-iris/prewarm": 1, "agy-iris/prewarm-result": 1, "agy-iris/crop-gen": 1 }) });
      case "iris_app_prewarm":
        window.warm.push(a);
        return ok({ accepted: true, revision: a.revision,
          states: a.items.map(item => item.region && !window.acceptRetry ? "cold" : "ready") });
      case "iris_app_settings": {
        if (a.action === "preview") return ok({ kind: "missing", needsCreate: true, vaultDir: a.vaultDir });
        if (a.action === "get") return ok(settings);
        if (a.action === "update" && a.expectedRevision === settings.revision) {
          const keys = ["locale", "hoverDwellMs", "gridSizeGlobal", "gridSizeAux", "showSeconds", "onboardingDismissed"].filter(k => k in a);
          if (keys.length === 1) {
            window.settingsWrites.push(a);
            settings[keys[0]] = a[keys[0]];
            settings.revision++;
            return ok(settings);
          }
        }
        return window.failures.push(a.action);
      }
      case "iris_app_manage": {
        if (a.action === "clearHistory" && historyClear === 1) {
          window.historyClears.push(a);
          history.length = 0;
          // Two distinct selections here, plus another conversation for a global clear.
          return ok({ ok: true, action: "clearHistory", scope: a.scope, changed: true, revision: 2,
            clearedConversations: aux ? 1 : 2, clearedEntries: aux ? 2 : 7 });
        }
        const image = images.find(it => it.sha256 === a.sha256);
        if (a.action === "previewDelete" && image?.noteStatus === "none") {
          return ok({ ...image, ok: true, action: a.action, confirmShortId: image.sha256.slice(0, 12),
            noteRev: "a".repeat(64), confirmToken: "c".repeat(64), expiresInMs: 120000, sourceCount: 1,
            observationCount: 0, protectedCropCount: 0, protectedCropRetryAfterMs: 0, userTitle: "", aiTitle: "",
            originalNames: ["scratch.png"], projects: [], conversationIds: [], conversationAliases: [] });
        }
        if (a.action === "confirmDelete" && image?.noteStatus === "none" && a.confirmToken === "c".repeat(64)) {
          images.splice(images.indexOf(image), 1);
          return ok({ ok: true, action: a.action, sha256: image.sha256, deleteCommitted: true, deleteGen: 1 });
        }
        if (a.action !== "patchMetadata" || !image || a.expectedRev !== (image.noteRev ?? "a".repeat(64)) || !a.patch?.userTitle)
          return window.failures.push(a);
        image.title = image.userTitle = a.patch.userTitle;
        image.noteRev = "b".repeat(64);
        return ok({ noteCommitted: true, indexUpdated: true });
      }
      case "iris_app_health": {
        if (a.mode === "verify") return ok({ ok: true, checkedBlobs: 48, checkedNotes: 32, totalBytes: 294912,
          errorCount: 0, warningCount: 18, temporaryFileCount: 0, ...window.auditFixture,
          warnings: Array.from({ length: 18 }, (_, i) => "fixture warning " + (i + 1)) });
        return ok({ totalItems: 48, totalBlobBytes: 294912, byNoteStatus: { "verified-1:1": 16, overview: 16, none: 16 },
          cachePolicy, cropsBytes: 4096, thumbsBytes: 8192, cropSlots: { used: 8, limit: cachePolicy.crops.limit, protected: 0 },
          activeUploads: 0, reservedBytes: 0, committingUploads: 0, expiredUploads: 0, invalidUploads: 0,
          pending: 0, droppedEvents: 0, warnings: [], ...window.summaryFixture });
      }
      case "iris_app_logs": {
        if (a.cursor != null && a.cursor !== "next-page") window.failures.push(a.cursor);
        const items = Array.from({ length: a.cursor ? 2 : 100 }, (_, i) => ({
          recordedAt: date, event: i % 2 ? "overview" : "inspect", source: "app", ok: true, durationMs: 15, bytes: 6144,
        }));
        if (window.logCode) {
          if (!a.cursor) Object.assign(items[0], { ok: false, code: window.logCode, durationMs: 4520,
            ref: "abcd1234", source: "prewarm", strategy: "fold", cached: false });
          else Object.assign(items[0], { ref: "fedc9876" });
        }
        if (!a.cursor && window.historyClears.length) {
          items[0] = { recordedAt: date, event: "history.clear", source: "app", ok: true, durationMs: 2 };
        }
        return ok({ items, nextCursor: a.cursor ? null : "next-page", total: 102, invalid: 0 });
      }
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null),
        ...(a.includeHistory === true && { history }) });
      case "iris_app_reveal":
        window.revealed = a.sha256;
        return ok({});
      case "iris_app_list": {
        window.lastList = a;
        const album = images.map((image, i) => ({
          ...image, userTitle: image.title, sortMs: Date.parse(date) - Math.floor(i / 16) * 86400000,
          groupKey: "b", groupLabel: "项目 B",
        }));
        if (a.groupBy === "project") {
          album.splice(0, 0, { ...album[0], groupKey: "a", groupLabel: "项目 A" });
          Object.assign(album[2], { format: "gif", browserPreviewEligible: true });
        }
        const scoped = a.scope === "conversation";
        const atRoot = !scoped && !a.nodeId;
        const data = {
          items: emptyVault || a.query === "empty" || scoped && (!window.conversation || window.emptyThread) ? [] :
            a.view === "folders" ? atRoot && !a.query ? [hostNode] : folders :
            a.groupBy ? album.slice(0, 48) : images,
          nextOffset: null, conversationScoped: scoped && !!window.conversation, aliasRevision: 1,
          breadcrumbs: [{ kind: "root", nodeId: "root" }, ...(atRoot ? [] : [hostNode]), ...folders.filter(folder => folder.nodeId === a.nodeId)],
          groupCounts: { clients: +atRoot, conversations: atRoot ? 0 : 24, unlinked: 0 },
        };
        if (provenance && a.nodeId && a.nodeId !== hostNode.nodeId) {
          const { source, first, more, unlinked } = provenance;
          if (a.nodeId === unlinked) data.breadcrumbs.push(
            { kind: "unlinked", client, nodeId: unlinked, nameKey: "unlinked" });
          else {
            const thread = [source, first, more].find(item => item.nodeId === a.nodeId);
            if (!thread) window.failures.push(a.nodeId);
            else data.breadcrumbs.push({ ...thread, kind: "conversation", name: thread === source ? "Delivery" : "Review" });
          }
        }
        if (matrix && a.searchIn) {
          data.items = data.items.map(item => ({ ...item, hit: { text: "Deep-search match" } }));
          Object.assign(data, { scanned: 48, totalCandidates: 48, scanComplete: true });
        } else if (a.searchIn) {
          if (a.offset === 0) return ok({ ...data, items: [], total: 0, snapshotId: "s",
            scanned: 8, totalCandidates: 48, nextOffset: 8, scanComplete: false });
          if (!window.stalled) { window.stalled = true; return; }
          Object.assign(data, { scanned: 48, totalCandidates: 48, scanComplete: true });
        }
        const total = data.items.length;
        if (a.limit === 1) data.items = data.items.slice(0, 1);
        if (cold === "layout-first" && calls.list === 1) window.releaseList = () => ok({ ...data, total });
        else ok({ ...data, total });
        return;
      }
      case "iris_app_image": {
        window.imageCalls++;
        if (a.tier === "model") {
          window.modelRequests.push(a);
          const rendered = model === "single" || model === "fold" || focus;
          const base64 = rendered ? thumbs[a.focusBoxes ? 2 : 3] : "", bytes = atob(base64).length;
          const renderedSize = rendered ? { width: 320, height: 180 } : { width: 640, height: 360 };
          const deliver = () => ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true, mimeType: "image/png",
            renderedSize, scale: { p: 1, q: model === "single" ? 2 : 1 },
            modelView: { strategy: focus && !a.focusBoxes ? "single" : model, renderedSize, strips: model === "fold" ? 3 : 1,
              ...(focus && { focusCount: a.focusBoxes?.length }),
              pixelExact: model === "direct", cached: model === "fold" } });
          if (window.holdModel) window.finishModel = deliver;
          else deliver();
          return;
        }
        const base64 = thumbs[parseInt(a.sha256, 16) % thumbs.length], bytes = atob(base64).length;
        const send = () => ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true, mimeType: "image/png",
          renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: focus && a.sha256 === images[0].sha256 ? 12 : 2 },
          exifOrientation: a.sha256 === images[0].sha256 && window.lastList.groupBy ? 6 : 1 });
        if (cold === "layout-first" && a.tier === "preview") window.releasePreview = send;
        else send();
        return;
      }
      case "iris_app_detail": {
        if (window.holdDetail) { window.reading = true; return; }
        const image = images.find(it => it.sha256 === a.sha256);
        if (provenance) {
          window.lastDetail = a;
          const { source, first, more, legacy, unlinked } = provenance;
          const obsOffset = a.obsOffset ?? 0;
          const detail = { ...image, image, projects: ["Ocean"], noteRev: "a".repeat(64), aliasRevision: 1, metadataTruncated: {}, obsOffset };
          const row = { level: "overview", region: "full", recordedAt: date, text: "Review" };
          if (image === images[1]) return ok({ ...detail, sources: [], unlinkedNodeId: unlinked,
            obsTotal: 1, observations: [row], nextObsOffset: null });
          return ok({ ...detail, sources: [source, { client: "local" }, { conversationId: legacy }],
            obsTotal: 3, observations: obsOffset ? [{ ...row, ...more }] : [{ ...row, ...first }, row],
            nextObsOffset: obsOffset ? null : 2 });
        }
        const regions = markRegions ?? images.slice(0, 6).map((_, i) =>
          model && !i ? { x: 80, y: 40, w: 120, h: 60 } : "full");
        return ok({ ...image, image, userTitle: matrix ? image.userTitle : image.title,
          recordId: image.sha256, noteRev: image.noteRev ?? "a".repeat(64), metadataTruncated: {},
          sources: [{ client: "test", originalName: "底部.png" }],
          obsTotal: regions.length, observations: regions.map((region, i) => ({
            level: "overview", region, recordedAt: date, text: images[i].title,
          })) });
      }
      default: window.failures.push(method + ":" + params.name);
    }
  });
  frame.srcdoc = source;
  document.body.append(frame);
}

const browser = await chromium.launch({
  ...(process.env.IRIS_CHROMIUM ? { executablePath: process.env.IRIS_CHROMIUM } : { channel: "msedge" }),
  headless: true, ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
const report = { version: browser.version(), sha256: createHash("sha256").update(html).digest("hex"),
  http: [], storage: [], cases: [], touch: [], workspaces: [], matrix: [], provenance: [], desktop: [], release: [] };

async function offlineContext(width, height, hasTouch = false) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width, height }, hasTouch });
  await context.route(/^https?:/i, route => { report.http.push(route.request().url()); return route.abort(); });
  // Keep a record in the synthetic parent even across a fresh App mount.
  await context.addInitScript(() => {
    if (window === top) { window.storageAccess = []; return; }
    for (const key of ["localStorage", "sessionStorage", "indexedDB", "caches"]) {
      Object.defineProperty(window, key, { get() { top.storageAccess.push(key); } });
    }
  });
  context.setDefaultTimeout(4500);
  return context;
}

async function closeOffline(context) {
  try {
    for (const page of context.pages()) report.storage.push(...await page.evaluate(() => window.storageAccess));
    assert.deepEqual(await context.storageState(), { cookies: [], origins: [] });
    assert.deepEqual(report.storage, []);
  } finally { await context.close(); }
}

const openCard = tile => tile.locator(".tile-open").dblclick();
async function openHost(f) {
  const host = f.locator('.folder[data-id="host-node"]');
  assert.equal(await host.locator(".tile-title").textContent(), "Antigravity");
  assert.equal(await host.locator(".alias-rename").count(), 0);
  await openCard(host);
  await f.locator(".folder-thread").first().waitFor({ state: "attached" });
  assert.equal(await f.locator("#crumbs [aria-current]").textContent(), "Antigravity");
}
async function toggleQueue(tile) {
  await tile.hover();
  await tile.locator(".tile-queue").click();
}

async function selectCard(page, tile, target = ".tile-open") {
  const effects = () => page.evaluate(() => [window.calls.list, window.calls.detail, window.calls.updateModelContext]);
  const before = await effects();
  await tile.locator(target).click();
  assert.equal(await tile.getAttribute("data-selected"), "true");
  assert.deepEqual(await effects(), before, "selection alone does not navigate or send a queue update");
}

// Visibility alone misses opacity:0 and a sibling blocking pointer events.
async function checkPencil(folder, expected) {
  const state = await folder.locator(".alias-rename").evaluate(button => {
    const style = getComputedStyle(button);
    const rect = button.getBoundingClientRect();
    return [Number(style.opacity), style.pointerEvents !== "none",
      button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))];
  });
  assert.deepEqual(state, expected ? [1, true, true] : [0, false, false]);
}

async function noOverflow(f, selectors) {
  const overflow = await f.evaluate(selectors => ["html", "#top", "main", ...selectors].filter(selector => {
    const el = document.querySelector(selector);
    return !el?.clientWidth || el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth + 1;
  }), selectors);
  assert.deepEqual(overflow, []);
}

// The new node tokens are opaque, distinct from both the host ID and the
// display alias. Keep clipboard traffic inside this one synthetic iframe.
const provenance = {
  sha256: "abcdef0123456789".repeat(4),
  source: { conversationId: "ceafd100-18a0-42f1-abcd-e1e210abcdef", nodeId: "s".repeat(24), alias: "LongAlias".repeat(7),
    client: "agy", originalName: "source.png", recordedAt: "2026-12-24T08:00:00Z" },
  first: { conversationId: "ceafd101-18a0-42f1-abcd-e1e210abcdef", nodeId: "f".repeat(24) },
  more: { conversationId: "ceafd102-18a0-42f1-abcd-e1e210abcdef", nodeId: "m".repeat(24) },
  legacy: "ceafd103-18a0-42f1-abcd-e1e210abcdef", unlinked: "u".repeat(24),
};

async function mockClipboard(f) {
  await f.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text) {
        if (window.deny) throw new DOMException("Denied", "NotAllowedError");
        window.copied = text;
      },
    } });
  });
}

async function checkCopies(f, zh) {
  const { sha256, source, first } = provenance;
  const anchors = f.locator(".viewer-digest .viewer-anchors");
  const shortId = anchors.locator(".copy-short-id"), ref = anchors.locator(".copy-ref"), sha = anchors.locator(".copy-sha");
  assert.equal(await f.textContent(".viewer-digest-code"), sha256);
  assert.equal(await anchors.locator("button.primary").count(), 0);
  assert.equal(await sha.innerText(), zh ? "复制 SHA" : "Copy SHA");
  const specs = f.locator(".viewer-specs > .viewer-spec-item");
  assert.equal(await specs.locator("dt + dd").count(), 5);
  assert.equal(await specs.nth(1).locator("dd").innerText(), "6 KiB");
  assert.equal(await specs.nth(1).locator("dd").getAttribute("title"), "6,144 B");
  assert.equal(await specs.last().locator("dd").getAttribute("data-level"), "overview");
  assert.equal(await f.innerText(".viewer-tag-project"), "Ocean");
  assert.ok(await f.isVisible(".viewer-summary.is-empty"));
  assert.equal(await f.locator(".viewer-info > details + .delete-actions:last-child")
    .evaluate(el => getComputedStyle(el).borderTopStyle), "dashed");
  assert.equal(await shortId.innerText(), zh ? "复制短 ID" : "Copy short ID");
  assert.equal(await ref.innerText(), zh ? "复制 ref=" : "Copy ref=");
  await mockClipboard(f);
  const actions = [
    [shortId, sha256.slice(0, 12), zh ? /短 ID/ : /short ID/i],
    [ref, "ref=" + sha256, /ref=/i],
    [sha, sha256, /SHA-256/],
    [f.locator(".viewer-source .copy-id").first(), source.conversationId, zh ? /会话 ID/ : /conversation ID/i],
    [f.locator(".viewer-review .copy-id").first(), first.conversationId, zh ? /会话 ID/ : /conversation ID/i],
  ];
  for (const [button, value, label] of actions) {
    await button.click();
    assert.equal(await f.evaluate(() => window.copied), value);
    assert.match(await f.innerText("#toast:visible"), label);
    assert.equal(await f.locator('.viewer-card[aria-pressed="true"]').count(), 0);
  }
  await f.evaluate(() => { window.deny = true; });
  for (const [button, value, label] of actions.slice(0, 4)) {
    await button.click();
    const dialog = f.locator(".copy-dialog[open]");
    const hint = await dialog.locator("label").innerText();
    assert.match(hint, /Ctrl\+C/);
    assert.match(hint, label);
    assert.deepEqual(await dialog.locator("textarea").evaluate(el =>
      [el.readOnly, el.value, el.selectionStart, el.selectionEnd]), [true, value, 0, value.length]);
    await dialog.locator("button").click();
    await dialog.waitFor({ state: "detached" });
  }
}

async function checkProvenance(aux, locale, dark) {
  const zh = locale === "zh-CN";
  const tag = ["provenance", aux ? "aux" : "global", locale, dark ? "dark" : "light"].join("-");
  const context = await offlineContext(360, 800), page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, locale, dark, provenance });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator("#images .tile:not(.folder)");
    const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const open = async index => {
      const tile = tiles.nth(index);
      if (aux) {
        await tile.hover();
        await tile.getByRole("button", { name: zh ? "查看详情" : "View details", exact: true }).click();
      } else await openCard(tile);
      await f.waitForSelector(".viewer-stage img");
      await f.locator(".viewer-tabs [role=tab]").last().click();
    };
    const queue = () => f.locator(".queue-rail .queue-name").allTextContents();
    if (aux) {
      await toggleQueue(tiles.first());
      await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
    }
    const draft = await queue();
    assert.equal(draft.length, aux ? 1 : 0);
    const sends = await page.evaluate(() => window.calls.updateModelContext);
    const jump = async (button, nodeId, crumb) => {
      await button.click();
      await f.waitForSelector('#folders[aria-pressed=true]');
      await tiles.first().waitFor();
      await paint();
      const args = await page.evaluate(() => window.lastList);
      assert.deepEqual([args.view, args.scope, args.nodeId, args.offset, args.query, args.groupBy],
        ["images", nodeId ? "all" : "conversation", nodeId, 0, undefined, undefined]);
      assert.equal(await f.textContent("#crumbs [aria-current]"), crumb);
      assert.ok(await f.isHidden("#viewer"));
      assert.equal(await f.inputValue("#query"), "");
      assert.equal(await f.locator("#gallery-scroll").evaluate(el => el.scrollTop), 0);
      assert.deepEqual(await queue(), draft);
      assert.equal(await page.evaluate(() => window.calls.updateModelContext), sends);
      if (aux) assert.equal(await tiles.first().locator(".tile-queue").textContent(), "1");
    };
    await f.click("#overview");
    await f.click("#search-open");
    await f.fill("#query", "色彩 提案");
    await f.press("#query", "Enter");
    await page.waitForFunction(() => window.lastList.query === "色彩 提案");
    await f.waitForSelector("[data-layout=album] .tile img");
    await paint();
    const pane = f.locator("#gallery-scroll");
    await pane.evaluate(el => { el.scrollTop = 20; });
    assert.equal(await pane.evaluate(el => el.scrollTop), 20);
    await open(0);
    assert.equal(await f.evaluate(() => document.documentElement.style.colorScheme), dark ? "dark" : "light");
    const sources = f.locator(".viewer-source"), delivery = sources.first().locator(".viewer-folder");
    assert.equal(await sources.locator(".viewer-source-head + .viewer-source-body").count(), 3);
    assert.equal(await sources.first().locator(".viewer-source-body .viewer-name").innerText(), "source.png");
    assert.equal(await delivery.locator("bdi").textContent(), provenance.source.alias);
    assert.equal(await sources.nth(2).locator(".viewer-folder").count(), 0);
    assert.ok(await sources.nth(2).locator(".copy-id").isVisible());
    assert.ok((await sources.nth(2).locator("bdi").allTextContents()).includes(provenance.legacy));
    for (const mixed of [sources.nth(1), f.locator(".viewer-cards > *").nth(1)]) {
      assert.match(await mixed.innerText(), zh ? /未绑定/ : /Unbound/);
      assert.equal(await mixed.locator(".viewer-folder, .copy-id").count(), 0);
    }
    const sessions = f.locator(".viewer-review > .viewer-card + .viewer-sub");
    assert.ok(await sessions.first().locator(".viewer-folder").isVisible());
    await checkCopies(f, zh);
    const more = f.getByRole("button", { name: zh ? "更多观察记录" : "More observations" });
    await more.click();
    await f.locator(".viewer-card").nth(2).waitFor();
    assert.equal(await page.evaluate(() => window.lastDetail.obsOffset), 2);
    assert.ok(await more.isHidden());
    assert.equal(await sessions.locator(".copy-id").count(), 2);
    assert.equal(await sessions.locator(".viewer-folder").count(), 2);
    assert.equal(await f.locator("#viewer button button").count(), 0);
    const widths = [300, 320, 1280, 1440, 360];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      await paint();
      await noOverflow(f, ["#viewer", ".viewer-body", ".viewer-info", ".viewer-specs", ".viewer-digest", ".viewer-info .viewer-anchors", ".viewer-cards"]);
      assert.ok(await f.locator('.viewer-session[data-bare="true"]').evaluateAll(rows =>
        rows.length === 3 && rows.every(row => {
          const name = row.firstElementChild.getBoundingClientRect(), copy = row.querySelector(".copy-id").getBoundingClientRect();
          return name.right <= copy.left && Math.abs(name.y + name.height / 2 - copy.y - copy.height / 2) < 1;
        })), tag + " " + width + ": issued and legacy IDs keep their copy button on the same row");
      const infoWidth = await f.locator(".viewer-info").evaluate(el => {
        const style = getComputedStyle(el);
        return el.getBoundingClientRect().width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
          - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      });
      assert.equal(await f.locator(".viewer-specs").evaluate(el =>
        getComputedStyle(el).gridTemplateColumns.split(" ").length), infoWidth <= 280 ? 1 : 2);
      const overflow = await f.evaluate(() => [...document.querySelectorAll(
        ".viewer-specs dd,.viewer-digest-code,.viewer-anchors button,.viewer-source,.viewer-review,.viewer-sub,.viewer-folder,.copy-id"
      )].filter(el => el.clientWidth && (el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth + 1))
        .map(el => el.className || el.tagName));
      assert.deepEqual(overflow, [], tag + " " + width + ": " + overflow);
    }
    await jump(delivery, aux ? undefined : provenance.source.nodeId, aux ? (zh ? "当前对话" : "Current conversation") : "Delivery");
    await f.click("#back");
    await f.waitForSelector("[data-layout=album] .tile img");
    await paint();
    assert.equal(await f.getAttribute("#overview", "aria-pressed"), "true");
    assert.equal(await f.inputValue("#query"), "色彩 提案");
    assert.equal(await pane.evaluate(el => el.scrollTop), 20);
    await open(0);
    await more.click();
    await jump(sessions.last().locator(".viewer-folder"), provenance.more.nodeId, "Review");
    await open(1);
    const unlinked = f.locator("details .viewer-folder");
    assert.equal(await unlinked.innerText(), zh ? "未关联对话" : "Unlinked");
    assert.equal(await sessions.locator(".viewer-folder").count(), 1);
    assert.equal(await f.locator("#viewer .copy-id, #viewer button button").count(), 0);
    await jump(unlinked, provenance.unlinked, zh ? "未关联对话的本地图片" : "Unlinked local images");
    assert.ok((await f.textContent("#crumbs")).includes("Antigravity"));
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.provenance.push({ tag, widths, sends });
    console.log(tag, widths, "anchor copy, navigation, Back and unlinked");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.lastList, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

function actionLabels(aux, zh, canDelete) {
  const labels = [zh ? "打开原图位置" : "Reveal original"];
  if (aux) labels.unshift(zh ? "查看详情" : "View details");
  if (canDelete) labels.push(zh ? "快捷删除" : "Quick delete");
  return labels;
}

// P2-04: no mouse movement, focus or first tap on the card to reveal its buttons.
async function checkTouch({ aux, locale, canDelete, tag }) {
  const context = await offlineContext(360, 720, true);
  const zh = locale === "zh-CN";
  tag += "-touch-360x720";
  try {
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(host, { source: html, aux, locale, canDelete });
    const f = page.frameLocator("iframe");
    await f.locator(".tile").first().waitFor();
    if (aux) await f.locator("#up").tap();
    else {
      const hostTile = f.locator('.folder[data-id="host-node"] .tile-open');
      await hostTile.tap();
      await hostTile.tap();
    }
    await f.locator(".folder-thread").first().waitFor({ state: "attached" });
    const folder = f.locator("[data-layout=grid] .folder").first();
    await folder.waitFor();
    assert.ok(await folder.evaluate(el => !el.matches(":hover,:focus-within")));
    await checkPencil(folder, true);
    await folder.locator(".alias-rename").tap();
    await f.locator(".alias-cancel").tap();
    await f.locator(".alias-dialog").waitFor({ state: "hidden" });
    await folder.locator(".tile-open").tap();
    assert.equal(await folder.getAttribute("data-selected"), "true");
    await folder.locator(".tile-open").tap();
    await f.locator("#crumbs .alias-rename").waitFor();
    await checkPencil(f.locator("#address"), true);
    await f.locator("#overview").tap();
    const tiles = f.locator("[data-layout=album] .tile");
    await tiles.first().locator("img").waitFor();
    const actions = tiles.first().locator(".tile-actions");
    const buttons = await actions.evaluate(el => {
      const style = getComputedStyle(el);
      if (!matchMedia("(hover: none)").matches || el.closest(".tile").matches(":hover,:focus-within") ||
          style.opacity !== "1" || style.pointerEvents === "none") return [];
      return [...el.children].map(button => {
        const { left, top, width, height } = button.getBoundingClientRect();
        const target = document.elementFromPoint(left + width / 2, top + height / 2);
        return button.contains(target) && button.getAttribute("aria-label");
      });
    });
    assert.deepEqual(buttons, actionLabels(aux, zh, canDelete));
    await page.screenshot({ path: join(out, tag + ".png") });
    await actions.getByRole("button", { name: zh ? "打开原图位置" : "Reveal original" }).tap();
    await page.waitForFunction(() => window.revealed);
    assert.equal(await page.evaluate(() => window.revealed), "1".padStart(64, "0"));
    assert.equal(await f.locator("#viewer").isVisible(), false);
    if (aux) {
      await tiles.nth(1).getByRole("button", { name: zh ? "查看详情" : "View details" }).tap();
      await f.locator(".viewer-stage img").waitFor();
      assert.equal(await f.locator("#capture").getAttribute("data-queued"), "false");
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.touch.push({ tag, buttons });
    console.log(tag, "hover:none", buttons);
  } finally { await closeOffline(context); }
}

// Reuse the same live page while resizing: this also exercises CSS breakpoints
// on decoded thumbnails and existing queue cards, not just initial layout.
const viewports = [
  [300, 720], [360, 480], [360, 720], [380, 720], [439, 720], [440, 720], [460, 720],
  [619, 800], [620, 800], [629, 800], [639, 800], [640, 800], [641, 800],
  [760, 850], [779, 800], [780, 800], [800, 800], [900, 900], [929, 800], [930, 800], [1280, 800], [1440, 900], [1920, 1080],
];

function layoutProbe({ mode, aux, labels, zh }) {
  const get = selector => document.querySelector(selector);
  const box = (selector, parent = document) => parent.querySelector(selector).getBoundingClientRect();
  const verify = (value, reason) => {
    if (!value) throw new Error(innerWidth + "x" + innerHeight + " " + mode + ": " + reason);
  };
  const close = (a, b) => Math.abs(a - b) <= 1;
  const sameRow = (a, b) => close(a.top + a.height / 2, b.top + b.height / 2);
  const scope = box("#scope"), search = box(".search"), filter = box("#filter-toggle"), sort = box("#sorting");
  verify(get("#gallery #scope") && !get("#top #scope"), "misplaced switch");
  const gallery = box("#gallery"), layout = box("#layout");
  verify(get(".tools > #layout") && !get("#facets #layout"), "layout belongs outside the filter panel");
  for (const selector of ["html", "#top", "main", "#gallery", ".tools", ".search", "#sorting", "#gallery-scroll", "#images"]) {
    const node = get(selector);
    verify(node.scrollWidth <= node.clientWidth, selector + " overflow: " + (node.scrollWidth - node.clientWidth));
  }
  const album = mode === "album" || mode === "albumDraft";
  const draft = mode === "deep" || mode === "albumDraft";
  const query = box("#query").width, tools = box("#tools"), open = box("#search-open"), x = box("#search-close");
  const narrow = gallery.width < 440, expanded = get("#tools").dataset.searchOpen === "true";
  verify(tools.height <= 42 && (album || box("#trail").top >= tools.bottom), "toolbar must use only one row above navigation");
  verify(get("#search-open").getAttribute("aria-expanded") === String(expanded), "search disclosure state");
  if (expanded) {
    verify(narrow && !scope.width && !open.width && !filter.width && !layout.width && x.width &&
      close(search.width, gallery.width), "expanded search must replace the entire first row");
  } else {
    const field = narrow ? open : search;
    verify(field.width && !(narrow ? search : open).width && !x.width, "wrong search control");
    verify(close(scope.left, gallery.left) && sameRow(scope, field) && sameRow(scope, filter) &&
      scope.right < field.left && field.right < filter.left, "search/filter collision");
    verify(album ? !layout.width : sameRow(layout, scope) && layout.left > filter.right &&
      close(layout.right, gallery.right), "layout visibility");
  }
  if (!narrow || expanded) {
    verify(query >= (gallery.width >= 780 ? (zh ? 280 : 220) : 52), "query too narrow: " + query);
    if (draft) verify(box("#run-search").width && box("#run-search").left >= box("#query").right, "Enter hint");
  }
  if (gallery.width < 780) {
    verify(!sort.width && !box("#facets").width, "sorting should be inside the closed popover");
    if (draft) verify(get("#filter-toggle").dataset.count === "1", "filter count");
  } else {
    verify(sameRow(filter, sort) && filter.right < sort.left && (album || sort.right < layout.left), "sort alignment");
    verify(sort.height <= 40, "sort controls wrapped");
    if (album) verify(box("#groupBy").width && box("#sortBy").width, "missing album selects");
  }
  if (aux) {
    const queued = !album && mode !== "folders", short = innerHeight <= 540;
    verify(get("#capture").dataset.queued === String(queued), "unexpected queue state");
    verify(box("#capture").height === (queued ? (short ? 170 : 216) : (short ? 38 : 44)), "capture height");
    if (innerWidth === 360 && short && mode === "grid") {
      verify(innerHeight - box("#gallery-scroll").top >= 80, "short-pane visibility");
    }
  }
  if (innerHeight <= 560 || mode === "list" && innerWidth <= 720) {
    verify(getComputedStyle(get("#toast")).top === "58px", "toast overlaps results");
  }
  const cards = Array.from(document.querySelectorAll("#images .tile")), tile = cards[0];
  const rect = tile.getBoundingClientRect(), width = rect.width;
  if (mode === "folders" || mode === "grid") {
    const grid = box("#images"), style = getComputedStyle(get("#images"));
    const w = grid.width;
    const slot = !aux ? 200 : w < 324 ? 220 : w < 380 ? 156 : w < 452 ? 184 : w < 576 ? 220 :
      w < 684 ? 184 : w < 772 ? 220 : w < 916 ? 184 : w < 968 ? 220 : 184;
    verify(cards.every(card => card.getBoundingClientRect().width === slot), "nonuniform tracks: " + w + "/" + width);
    const columns = Math.floor((w + 12) / (slot + 12));
    verify(style.gridTemplateColumns.split(" ").length === columns, "slot count");
    if (aux) {
      const exact = { 300: [1, 220], 380: [2, 156], 460: [2, 184], 629: [3, 184], 760: [3, 220] }[innerWidth];
      if (exact) verify(columns === exact[0] && width === exact[1], "wrong aux slots");
    }
    const last = cards.map(c => c.getBoundingClientRect()).filter(r => r.top === rect.top).at(-1);
    verify(style.gap === "12px" && style.justifyContent === "center" &&
      close(rect.left - grid.left, grid.right - last.right), "grid alignment");
  }
  if (mode === "folders") return { query, width };
  const buttons = [...tile.querySelectorAll(".tile-actions button")];
  verify(buttons.length === labels.length && buttons.every((b, i) => b.getAttribute("aria-label") === labels[i]),
    "wrong action set");
  if (album) {
    verify(width === rect.height && width >= (aux ? 88 : 110) && width <= (aux ? 96 : 128), "album square");
    verify(!get(".tile-meta"), "album metadata");
    if (buttons.length === 3) verify(box(".tile-actions").height === 76, "album stack");
  } else if (mode === "grid") {
    const cover = box(".tile-cover"), badge = box(".tile-frame .tile-badge"), extra = box(".tile-frame .tile-extra");
    const actions = box(".tile-actions"), title = box(".tile-title", cards[1]);
    const gif = box(".tile-cover", cards[1]), play = box(".tile-load", cards[1]);
    verify(close(gif.width / 4 * 3, gif.height) && sameRow(play, gif) &&
      close(play.left + play.width / 2, gif.left + gif.width / 2), "GIF off-center");
    const line = parseFloat(getComputedStyle(cards[1].querySelector(".tile-title")).lineHeight);
    verify(close(title.height, line * 2), "two-line clamp " + title.height + " vs " + line);
    const size = width === 156 ? 24 : 30;
    verify(buttons.every(b => b.offsetHeight === size && b.offsetWidth === size), "action size");
    verify(actions.right <= cover.right && actions.top >= cover.top && actions.bottom < badge.top &&
      actions.right > cover.right - 14 && actions.top < cover.top + 14, "top-right actions");
    verify(badge.bottom <= cover.bottom && badge.bottom > cover.bottom - 14 && badge.left < cover.left + 14 &&
      extra.bottom <= cover.bottom && extra.bottom > cover.bottom - 14 && extra.right > cover.right - 14 &&
      badge.right < extra.left, "bottom badges");
    if (aux) {
      const num = box(".tile-queue"), region = box(".tile-regions");
      verify(num.left < cover.left + 14 && num.top < cover.top + 14 && num.width && region.width &&
        num.right < region.left && sameRow(num, region) && region.right < actions.left, "selection collision");
    }
    const date = box(".tile-info"), usage = box(".tile-usage"), stats = box(".tile-stats");
    verify(close(date.left, stats.left) && close(usage.right, stats.right) && date.right < usage.left, "stats layout");
  } else if (mode === "list") {
    const name = cards[1].querySelector(".tile-title");
    const tracks = getComputedStyle(get(".tile-open")).gridTemplateColumns.split(" ");
    verify(tracks.length === (width < 320 ? 2 : width < 660 ? 3 : width < 860 ? 4 : 5), "list tier");
    verify((width < 660 ? rect.height >= 46 : rect.height === 46) &&
      close(name.offsetHeight, parseFloat(getComputedStyle(name).lineHeight)), "list line");
    if (aux && innerWidth === 629) verify(name.offsetWidth >= 320, "daily filename width: " + name.offsetWidth);
    verify(getComputedStyle(get(".tile-extra"), "::before").content === "none", "duplicate list format");
  } else {
    verify(get(".tile-hit").textContent === "Deep-search match" && box(".tile-hit").height, "missing search hit");
  }
  return { query, width };
}

async function checkWhiteMat(first) {
  const cover = first.locator(".tile-cover");
  const style = await cover.evaluate(el => {
    const img = getComputedStyle(el.querySelector("img"));
    return [img.filter, img.objectFit, getComputedStyle(el, "::after").boxShadow];
  });
  assert.deepEqual(style.slice(0, 2), ["none", "contain"]);
  assert.match(style[2], /inset/);
  assert.match(style[2], /0px 0px 0px 1px/);
  const { width, height, data } = PNG.sync.read(await cover.screenshot());
  const pixel = y => {
    const index = 4 * (width * y + Math.floor(width / 2));
    return [...data.subarray(index, index + 3)];
  };
  assert.deepEqual(pixel(Math.floor(height / 2)), [255, 255, 255]);
  assert.ok(pixel(9).every(channel => channel < 245), "white contents must stand out from the mat");
}

async function checkRetry(card, zh, expectedWidth) {
  const state = await card.evaluate(card => {
    const main = card.querySelector(".queue-open"), button = card.querySelector(":scope > .queue-retry-warm");
    const frame = card.querySelector(".queue-cover").getBoundingClientRect();
    const region = card.querySelector(".queue-region").getBoundingClientRect(), retry = button.getBoundingClientRect();
    const hit = r => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      text: button.textContent, title: button.title, label: button.getAttribute("aria-label"),
      width: frame.width, size: [retry.height, retry.left - frame.left, frame.bottom - retry.bottom],
      clear: main.contains(hit(frame)) && button.contains(hit(retry)) && retry.right < region.left &&
        retry.width <= frame.width / 2 - 8 && button.scrollWidth <= button.clientWidth &&
        !card.querySelector(".queue-warm").offsetWidth && !button.disabled,
    };
  });
  const title = zh ? "重试预热" : "Retry prewarm";
  assert.deepEqual(state, { text: zh ? "冷回退 ↻" : "Cold ↻", title, label: title,
    width: expectedWidth ?? state.width, size: [24, 6, 6], clear: true });
}

// Real drag selections, queue delivery, prewarm results and manual group retry.
async function addRegions(page, f, zh) {
  await f.click('.viewer-views [aria-label="' + (zh ? "框选区域" : "Region") + '"]');
  await checkView(f, "roi");
  const stage = await f.locator(".viewer-stage").boundingBox();
  const x = stage.x + stage.width / 2, y = stage.y + stage.height / 2;
  for (const offset of [-80, 20]) {
    await page.mouse.move(x + offset, y - 40);
    await page.mouse.down();
    await page.mouse.move(x + offset + 60, y + 20, { steps: 3 });
    await page.mouse.up();
    await f.click(".viewer-footer .primary:enabled");
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  }
  await page.keyboard.press("Escape");
  await f.waitForSelector(".viewer-outline", { state: "hidden" });
  await checkView(f, "roi");
  await page.keyboard.press("Escape");
  await checkView(f, "original");
}

async function retryQueue(page, f, zh, tag) {
  const strip = f.locator(".queue-rail .queue-card"), modal = f.locator(".queue-dialog .queue-card");
  const last = strip.last();
  await last.locator(".queue-retry-warm").waitFor();
  for (const width of [640, 360]) {
    await page.setViewportSize({ width, height: 720 });
    await last.scrollIntoViewIfNeeded();
    await checkRetry(last, zh, width === 640 ? 136 : 120);
    await page.screenshot({ path: join(out, tag + "-cold-" + width + ".png") });
    await f.click(".capture-action[aria-haspopup=dialog]");
    await checkRetry(modal.last(), zh);
    if (width === 640) await page.keyboard.press("Escape");
  }
  // The first group retry stays cold. A retry on the other member in
  // the rail must warm both, without retrying the unrelated whole image.
  const [sends, count] = await page.evaluate(() => [window.calls.updateModelContext, window.warm.length]);
  await modal.last().locator(".queue-retry-warm").click();
  await page.waitForFunction(count => window.warm.length > count, count);
  await modal.last().locator(".queue-retry-warm").waitFor();
  assert.ok(await modal.last().locator(".queue-open").evaluate(el => el.matches(":focus")));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.acceptRetry = true; });
  await strip.nth(1).locator(".queue-retry-warm").click();
  await strip.nth(1).locator(".queue-warm[data-state=ready]").waitFor();
  assert.ok(await strip.nth(1).locator(".queue-open").evaluate(el => el.matches(":focus")));
  assert.equal(await f.locator(".queue-warm[data-state=ready]").count(), 6);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), sends);
  const [initial, ...retries] = await page.evaluate(count => window.warm.slice(count - 1), count);
  assert.equal(initial.items.length, 3);
  assert.equal(retries.length, 2);
  for (const { items, revision } of retries) {
    assert.ok(revision > initial.revision);
    assert.deepEqual(items, initial.items.map(item => item.region ? { ...item, attempt: revision } : item));
  }
}

// Keep the top image partially visible. Other cards crossing the observer
// boundary can legitimately release URLs, so monitor the anchor's URL only.
async function switchLayout(f) {
  const anchor = await f.locator(".tile").first().elementHandle();
  await anchor.evaluate(el => {
    const pane = document.querySelector("#gallery-scroll");
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top + 100;
  });
  const img = await f.locator(".tile").first().locator("img").elementHandle();
  const src = await img.getAttribute("src");
  assert.match(src, /^blob:/);
  for (const layout of ["list", "grid", "list"]) {
    await f.click("#" + layout);
    const position = await f.evaluate(async ({ anchor, img, src }) => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const top = document.querySelector("#gallery-scroll").getBoundingClientRect().top;
      return [anchor === document.querySelector(".tile"), img === anchor.querySelector("img") && img.src === src,
        Math.round(anchor.getBoundingClientRect().top - top)];
    }, { anchor, img, src });
    assert.deepEqual(position.slice(0, 2), [true, true], "card or object URL rebuilt");
    assert.ok(Math.abs(position[2] + 30) <= 1, JSON.stringify(position));
  }
  await img.dispose();
  await anchor.dispose();
}

async function checkMatrix({ aux, locale, canDelete, tag }) {
  const zh = locale === "zh-CN", labels = actionLabels(aux, zh, canDelete);
  const context = await offlineContext(900, 900), page = await context.newPage(), errors = [];
  const cases = viewports.map(([width, height]) => ({ tag, width, height }));
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, locale, canDelete, matrix: true });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator(".tile"), first = tiles.first();
    const resize = async (width = 900, height = 900) => {
      await page.setViewportSize({ width, height });
      await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const sweep = async mode => {
      for (const row of cases) {
        await resize(row.width, row.height);
        row[mode] = await f.evaluate(layoutProbe, { mode, aux, labels, zh });
      }
      await resize();
    };
    const boundaries = async (mode, thresholds) => {
      // Pin content widths on both sides of each breakpoint, allowing for
      // the real frame's padding and platform-specific scrollbar gutter.
      const gutter = await f.evaluate(() => innerWidth - document.querySelector("#images").clientWidth);
      for (const threshold of thresholds) {
        for (const content of [threshold - 1, threshold]) {
          await resize(content + gutter);
          assert.equal((await f.locator("#images").boundingBox()).width, content);
          await f.evaluate(layoutProbe, { mode, aux, labels, zh });
        }
      }
      await resize();
    };
    if (aux) {
      await resize(300, 720);
      const root = f.locator("#crumbs > button:first-child");
      assert.equal(await root.textContent(), zh ? "资料库" : "Vault");
      assert.equal(await f.locator("#address svg").count(), 1);
      assert.equal((await root.locator("span").boundingBox()).width, 1);
      assert.ok(await f.locator("#crumbs [aria-current]").evaluate(el => el.clientWidth >= 50 && el.scrollWidth === el.clientWidth),
        "current conversation must fit beside the root icon");
      await f.click("#filter-toggle");
      const pop = await f.locator("#facets").boundingBox();
      assert.ok(pop.x >= 0 && pop.x + pop.width <= 300 && pop.y >= 0 && pop.y + pop.height <= 720);
      assert.equal(await f.locator("#filters").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length), 1);
      await noOverflow(f, ["#gallery", "#nav", "#address", "#crumbs", "#facets", "#filters"]);
      await resize(629, 800);
      assert.ok(await f.isVisible("#filters") && await f.isVisible("#sorting"));
      await page.keyboard.press("Escape");
      await f.fill("#query", "empty");
      await f.press("#query", "Enter");
      await f.waitForSelector("#empty");
      assert.equal((await f.locator('#capture[data-mode="idle"][data-tray="none"]').boundingBox()).height, 44);
      await f.fill("#query", "");
      await f.press("#query", "Enter");
      await first.waitFor();
      await resize();
      await f.click("#up");
    } else await openHost(f);
    await f.waitForSelector(".folder");
    await sweep("folders");
    await selectCard(page, f.locator(".folder").first());
    await f.click("#overview");
    await f.waitForSelector("[data-layout=album] .tile img");
    const square = await first.boundingBox();
    await selectCard(page, first);
    assert.deepEqual(await first.boundingBox(), square, "the selection chip must not shift the album");
    await sweep("album");
    // Combine the two English selects with an unsubmitted deep-search hint.
    await f.selectOption("#groupBy", "none");
    await f.fill("#query", "Overview");
    await f.press("#query", "Enter");
    await f.click("#filter-toggle");
    await f.check("#deep");
    await page.waitForFunction(() => window.lastList.groupBy === "none" && window.lastList.searchIn === "all");
    await f.waitForSelector("[data-layout=album] .tile img");
    await f.fill("#query", "pending");
    await sweep("albumDraft");
    assert.equal(await page.evaluate(() => window.lastList.query), "Overview");
    await f.click("#folders");
    await openCard(f.locator(".folder").first());
    await f.waitForSelector("#crumbs .alias-rename");
    const address = f.locator("#address"), pencil = address.locator(".alias-rename");
    await page.mouse.move(0, 0);
    await f.focus("#nav-refresh");
    await checkPencil(address, false);
    const rect = await pencil.boundingBox();
    await address.hover();
    await checkPencil(address, true);
    assert.deepEqual(await pencil.boundingBox(), rect, "pencil must not reflow breadcrumbs");
    await page.mouse.move(0, 0);
    await f.focus("#crumbs [aria-current]");
    await page.keyboard.press("Tab");
    assert.ok(await pencil.evaluate(el => el.matches(":focus-visible")));
    await checkPencil(address, true);
    await f.focus("#query");
    await checkPencil(address, false);

    const title = (zh ? "截图" : "Screenshot") + " 12-26 00:19:49";
    const text = (i, selector) => tiles.nth(i).locator(selector).textContent();
    assert.equal(await text(0, ".tile-title"), title);
    assert.equal(await text(0, ".tile-frame .tile-extra"), "640×360");
    assert.equal(await text(0, ".tile-stats .tile-info"), "12/26 00:19:49");
    assert.equal(await text(0, ".tile-stats .tile-usage"), zh ? "引用 4 次" : "Used 4×");
    assert.equal(await text(1, ".tile-info"), (new Date().getFullYear() - 1) + "/12/26 00:19:49");
    assert.equal(await text(2, ".tile-stats"), "—");
    assert.equal(await tiles.nth(2).locator(".tile-badge,.tile-usage").count(), 0);
    assert.doesNotMatch(await tiles.nth(2).locator(".tile-open").getAttribute("aria-label"), /无记录|No notes/);
    assert.ok((await f.locator(".tile-stats").allTextContents()).every(t => !t.includes("·")));
    assert.deepEqual((await f.locator(".tile-format").allTextContents()).slice(0, 6),
      ["PNG", "GIF", "PNG", "PNG", "PNG", "JPG"]);
    assert.deepEqual((await f.locator(".tile-title").allTextContents()).slice(2, 6),
      ["011", "wrong.jpg", "image.png", "photo"]);
    await first.locator("img").waitFor();
    await checkWhiteMat(first);
    if (aux) {
      const queueVis = tile => tile.locator(".tile-queue").evaluate(el => {
        const s = getComputedStyle(el);
        return [Number(s.opacity), s.pointerEvents !== "none"];
      });
      await page.mouse.move(0, 0);
      assert.deepEqual(await queueVis(first), [0, false], "unqueued + stays hidden until hover");
      await first.hover();
      assert.deepEqual(await queueVis(first), [1, true], "unqueued + appears on hover");
    }
    await selectCard(page, first);
    if (aux) {
      await toggleQueue(first);
      await f.waitForSelector(".queue-rail .queue-name");
      await f.focus("#query");
      await page.mouse.move(0, 0);
      const queuedVis = await first.locator(".tile-queue").evaluate(el => {
        const s = getComputedStyle(el);
        return [Number(s.opacity), s.pointerEvents !== "none"];
      });
      assert.deepEqual(queuedVis, [1, true], "queued badge stays permanently visible");
      await first.hover();
      await first.locator(".tile-actions button").first().click();
    } else await openCard(first);
    await f.waitForSelector(".viewer-stage img");
    assert.equal(await f.textContent(".viewer-header h2"), title);
    assert.equal(await f.getAttribute(".viewer-stage img", "alt"), title);
    assert.equal(await f.locator(".delete-record").count(), canDelete ? 1 : 0);
    if (aux) await addRegions(page, f, zh);
    await page.keyboard.press("Escape");
    await f.waitForSelector(".tile-cover img");
    if (aux) {
      const label = title + " · 640×360";
      assert.equal(await f.textContent(".queue-rail .queue-name"), label);
      assert.equal(await page.evaluate(() => window.labels[0]), "🖼 " + label);
      assert.equal(await text(0, ".tile-queue"), "1");
      assert.equal(await text(0, ".tile-regions"), zh ? "2区" : "2R");
    }
    await sweep("grid");
    if (aux && !zh && canDelete) await boundaries("grid", [324, 380, 452, 576, 684, 772, 916, 968]);
    await first.hover();
    await page.screenshot({ path: join(out, tag + "-cards.png") });
    if (aux) {
      await retryQueue(page, f, zh, tag);
      await resize();
      await toggleQueue(tiles.nth(2));
      await page.waitForFunction(() => window.labels.length === 4);
      assert.equal(await f.locator(".queue-rail .queue-name").last().textContent(), "011.png");
      assert.equal(await page.evaluate(() => window.labels.at(-1)), "🖼 011.png");
    }
    await switchLayout(f);
    await sweep("list");
    if (aux && !zh && canDelete) {
      await boundaries("list", [320, 660, 860]);
      await resize(629, 800);
      await first.locator('[aria-label="Reveal original"]').click();
      await f.waitForSelector("#toast:visible");
      assert.equal((await f.locator("#toast").boundingBox()).y, 58);
      await resize(360, 480);
      assert.equal((await f.locator("#toast").boundingBox()).y, 58);
      await resize();
    }
    const long = tiles.nth(1);
    await selectCard(page, long, ".tile-title");
    for (const layout of ["list", "grid"]) {
      if (layout === "grid") await f.click("#grid");
      assert.equal(await long.getAttribute("data-selected"), "true");
      assert.ok(await long.locator(".tile-title").evaluate(title =>
        title.clientHeight >= title.scrollHeight - 1 && title.clientWidth >= title.scrollWidth - 1),
        "selected " + layout + " title expands in place");
    }
    assert.equal((await long.boundingBox()).width, aux ? 184 : 200);
    await f.selectOption("#sortBy", "bytes");
    await first.locator('.tile-info:text("6 KiB")').waitFor();
    await f.fill("#query", "Deep");
    await f.press("#query", "Enter");
    await f.click("#filter-toggle");
    await f.check("#deep");
    await f.waitForSelector(".tile-hit");
    await f.fill("#query", "pending");
    assert.equal(await f.innerText("#run-search"), zh ? "按 Enter 搜索" : "Press Enter");
    await sweep("deep");
    assert.equal(await page.evaluate(() => window.lastList.query), "Deep");
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.matrix.push(...cases);
    console.log(tag, cases.length, "viewports; minimum query",
      Math.floor(Math.min(...cases.flatMap(c => [c.folders, c.album, c.albumDraft, c.grid, c.list, c.deep].map(m => m.query)).filter(Boolean))), "px");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

async function checkDesktop(aux) {
  const tag = (aux ? "aux" : "global") + "-desktop";
  const context = await offlineContext(1000, 800), page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, matrix: true });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator("#images .tile:not(.folder)"), first = tiles.first();
    const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (!aux) {
      await openHost(f);
      await openCard(f.locator(".folder").first());
    }
    await first.waitFor();
    const metric = first.locator(".tile-info"), title = first.locator(".tile-title");
    assert.equal(await metric.textContent(), "12/26 00:19:49");
    const reads = await page.evaluate(() => window.calls.list);
    await f.click("#settings-toggle");
    await f.waitForSelector("#settings-back:enabled");
    await checkSettingsTab(f, "display");
    // A legacy settings response lacks all three keys. Even the suspended
    // gallery must update before navigating back, without another list read.
    for (const [control, value] of [["#grid-size-global", "large"], ["#grid-size-aux", "small"], ["#show-seconds", "false"]]) {
      assert.equal(await f.inputValue(control), control === "#show-seconds" ? "true" : "medium");
      await f.selectOption(control, value);
      await f.waitForSelector(control + ":enabled");
      assert.equal(await f.inputValue(control), value);
      assert.equal(await f.getAttribute("body", "data-card-size"), !aux ? "large" : control === "#grid-size-global" ? "medium" : "small");
    }
    assert.equal(await metric.textContent(), "12/26 00:19");
    assert.equal(await title.textContent(), "截图 12-26 00:19");
    await f.click("#settings-back");
    await first.waitFor();
    assert.equal((await first.boundingBox()).width, aux ? 156 : 248);
    assert.equal(await page.evaluate(() => window.calls.list), reads);

    await f.click("#list");
    await paint();
    const pane = f.locator("#gallery-scroll"), bar = f.locator(".selection-bar");
    const top = (await first.boundingBox()).y;
    await selectCard(page, first);
    await tiles.nth(2).locator(".tile-open").click({ modifiers: ["Control"] });
    await bar.waitFor();
    assert.equal((await first.boundingBox()).y, top, "selection bar moved the first row");
    assert.ok(await bar.evaluate(el => {
      const r = el.getBoundingClientRect(), pane = el.parentElement, p = pane.getBoundingClientRect();
      return Math.abs(r.left + r.width / 2 - p.left - pane.clientWidth / 2) <= 1 && Math.abs(r.bottom - p.bottom) <= 12;
    }), "selection bar must be centered at the bottom of the scroll pane");
    await first.locator('[aria-label="打开原图位置"]').click();
    await f.waitForSelector("#toast:visible");
    const toast = await f.locator("#toast").boundingBox();
    assert.ok(toast.y >= 0 && toast.y + toast.height < (await bar.boundingBox()).y, "toast obscures selection");

    await tiles.nth(2).locator(".tile-open").click({ button: "right" });
    const menu = f.locator(".tile-menu");
    await menu.waitFor();
    const rect = await menu.boundingBox();
    await pane.evaluate(el => el.scrollTop = 360);
    await paint();
    assert.equal(await pane.evaluate(el => el.scrollTop), 360);
    assert.deepEqual(await menu.boundingBox(), rect, "scroll displaced or dismissed the menu");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    assert.ok(await tiles.nth(2).locator(".tile-open").evaluate(el => document.activeElement === el));

    const row = tiles.nth(11), label = row.locator(".tile-title");
    const original = await label.textContent(), id = await row.getAttribute("data-id");
    assert.equal(original, "Map", "display title omits the matching filename suffix");
    await selectCard(page, row);
    await bar.waitFor({ state: "hidden" });
    await label.click(); // A separate title click, not a double-click or F2.
    const input = row.locator(".tile-rename-input");
    assert.equal(await input.inputValue(), original);
    await input.fill("已改名");
    await input.press("Enter");
    await row.locator('.tile-title:text-is("已改名")').waitFor();
    await paint();
    assert.equal(await page.evaluate(() => window.calls.manage), 1);
    assert.equal(await pane.evaluate(el => el.scrollTop), 360);
    assert.deepEqual(await f.locator(".tile[data-selected]").evaluateAll(nodes => nodes.map(n => n.dataset.id)), [id]);

    await page.setViewportSize({ width: 260, height: 800 });
    await paint();
    const normal = tiles.nth(12).locator(".tile-title");
    const narrow = await normal.boundingBox();
    assert.ok(narrow?.width > 0 && narrow.x >= 0 && narrow.x + narrow.width <= 260 && await normal.isVisible());
    assert.ok(await normal.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), "narrow List title is covered or outside the viewport");
    await noOverflow(f, ["#gallery-scroll", "#images"]);
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.desktop.push({ tag, titleWidth: narrow.width });
    console.log(tag, "display, selection, toast, menu, rename; 260px List title", narrow.width, "px");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

async function check(width, height, aux) {
  const context = await offlineContext(width, height);
  const errors = [], tag = (aux ? "aux-" : "global-") + width + "x" + height;
  let page, f;
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png"), animations: "disabled" });
  const start = async source => {
    page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(host, { source, aux, dark: width === 900 });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    f = page.frames()[1];
    await paint();
  };
  const layout = async key => {
    await f.click("#" + key);
    await paint();
  };
  const measure = () => f.evaluate(() => {
    const get = id => document.getElementById(id);
    const pane = get("gallery-scroll");
    const tiles = [...document.querySelectorAll(".tile")].map(n => n.getBoundingClientRect());
    const top = Math.max(0, pane?.getBoundingClientRect().top ?? 0);
    return {
      height: tiles[0].height, visible: tiles.filter(r => r.top >= top && r.bottom <= innerHeight).length,
      space: innerHeight - tiles[0].top, cardWidth: tiles[0].width, contentWidth: get("images").getBoundingClientRect().width,
      in600: tiles.filter(r => r.bottom <= tiles[0].top + 600).length,
      stage: get("capture").offsetHeight, toolbar: get("scope").getBoundingClientRect().y,
      fixed: getComputedStyle(document.body).overflowY === "hidden", top,
      overflow: pane && pane.scrollWidth - pane.clientWidth,
      y: pane?.scrollTop || scrollY,
    };
  });
  const checkAlbum = async () => {
    assert.deepEqual(await f.locator("#scope button").allTextContents(), ["文件夹", "总览"]);
    assert.equal(await f.isVisible("#home"), aux);
    assert.equal(await f.textContent("#crumbs"), aux ? "资料库›Antigravity›当前对话" : "资料库");
    assert.ok(await f.evaluate(() => {
      const address = document.getElementById("address"), style = getComputedStyle(address);
      return style.backgroundColor !== "rgba(0, 0, 0, 0)" && parseFloat(style.borderRadius) >= 6 &&
        address.getBoundingClientRect().top >= document.getElementById("query").getBoundingClientRect().bottom &&
        [...document.querySelectorAll("#nav > button")].every(button => {
          const css = getComputedStyle(button);
          return css.borderWidth === "0px" && css.backgroundColor === "rgba(0, 0, 0, 0)" && button.querySelector("svg");
        });
    }));
    // Focus the frame before counting: a window focus is itself a host
    // identity notification. The local refresh must issue only a list read.
    await f.focus("#nav-refresh");
    await paint();
    const calls = await page.evaluate(() => window.calls);
    await f.click("#nav-refresh");
    await page.waitForFunction(n => window.calls.list > n, calls.list);
    await f.waitForSelector("#nav-refresh:enabled");
    await paint();
    assert.equal(await page.evaluate(() => window.lastList.refresh), true);
    assert.deepEqual(await page.evaluate(() => window.calls), { ...calls, list: calls.list + 1 });
    await shot("navigation");
    if (width === 360) {
      await noOverflow(f, ["#gallery", "#nav", "#address", "#crumbs"]);
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      assert.equal(await f.getAttribute("body", "data-page"), "settings");
      assert.equal(await f.getAttribute("#settings-toggle", "aria-current"), "page");
      assert.ok(await f.isDisabled("#refresh") && await f.isHidden("#refresh"));
      assert.ok(await f.isHidden("#gallery") && await f.isHidden("#capture"));
      await noOverflow(f, ["#settings", "#settings-content"]);
      await checkSettingsTab(f, "display");
      await f.click("#settings-nav-cache");
      await checkSettingsTab(f, "cache");
      if (aux) {
        assert.ok(await f.isHidden("#health-toggle"));
        assert.equal(await f.locator("#health > *").count(), 0);
        assert.ok(await f.isHidden("#settings-health"));
        assert.match(await f.textContent("#settings-budget"), /请在完整版的「健康与日志」中清理缓存/);
      } else await f.waitForSelector("#settings-health");
      assert.match(await f.textContent("#settings-budget .cache-policy"), /裁切空间.*256 MiB.*268435456 B/);
      await noOverflow(f, ["#settings", "#settings-content"]);
      await shot("settings");
      await f.click("#settings-back");
      await f.waitForSelector("#gallery .tile");
      await paint();
      assert.equal(await f.isVisible("#capture"), aux);
      assert.ok(await f.isEnabled("#refresh"));
      assert.equal(await page.evaluate(() => window.calls.list), calls.list + 1);
      assert.equal(await page.evaluate(() => window.calls.health + window.calls.logs), 0);
      await noOverflow(f, ["#nav", "#address", "#crumbs"]);
    }
    await f.click("#overview");
    await f.waitForSelector('[data-layout=album] .tile img');
    await paint();
    assert.equal(await f.isVisible("#trail"), false);
    assert.equal(await f.locator("#trail").count(), 1);
    assert.equal(await f.isVisible("#layout"), false);
    assert.equal(await f.locator("#images .tile-meta, #images [title]").count(), 0);
    assert.equal(await f.locator("#images .group").count(), 3);
    assert.equal((await measure()).overflow, 0);
    const size = await f.locator(".tile").first().evaluate(tile => {
      const rect = tile.getBoundingClientRect();
      return { width: rect.width, height: rect.height, gap: getComputedStyle(tile.parentNode).gap,
        fit: getComputedStyle(tile.querySelector("img")).objectFit };
    });
    assert.equal(size.fit, "cover");
    assert.equal(size.width, size.height);
    assert.equal(size.gap, aux ? "4px" : "6px");
    assert.ok(size.width >= (aux ? 88 : 110) && size.width <= (aux ? 96 : 128), JSON.stringify(size));
    await shot("album");
    if (width === 360 && height === 720 || width === 1280 && height === 800) {
      const first = f.locator(".tile-open").first();
      await page.mouse.move(0, 0);
      await f.waitForFunction(() => document.querySelector(".tile img")?.naturalWidth);
      await paint();
      await first.evaluate(el => el.addEventListener("pointerenter", () => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector(".hover-preview canvas")) return;
          window.dwellMs = performance.now() - start;
          observer.disconnect();
        });
        observer.observe(document.body, { childList: true });
      }, { capture: true, once: true }));
      await first.hover();
      const reads = await page.evaluate(() => window.imageCalls);
      await f.waitForSelector(".hover-preview canvas");
      size.dwellMs = await f.evaluate(() => window.dwellMs);
      size.canvas = await f.locator(".hover-preview canvas").evaluate(c => [c.width, c.height]);
      size.extraReads = (await page.evaluate(() => window.imageCalls)) - reads;
      assert.ok(size.dwellMs >= 395, "400 ms dwell must not fire early");
      assert.deepEqual(size.canvas, [135, 240]);
      assert.equal(size.extraReads, 0, "EXIF dwell reuses the existing bitmap");
      await shot("album-preview");
      await page.mouse.move(0, 0);
      const collapsed = !await f.isVisible("#groupBy");
      if (collapsed) await f.click("#filter-toggle");
      await f.selectOption("#groupBy", "project");
      if (collapsed) await page.keyboard.press("Escape");
      await f.waitForSelector(".group:text('项目 B')");
      await paint();
      const copies = f.locator(".tile").filter({ has: f.locator('[aria-label*="提案 1 ·"]') });
      assert.equal(await copies.count(), 2);
      if (aux) {
        // Exercise the lower bound in the actual browser, including the
        // current OS scrollbar gutter (not a fixed platform assumption).
        const chrome = await f.evaluate(() => innerWidth - document.getElementById("gallery-scroll").clientWidth);
        await page.setViewportSize({ width: chrome + 364, height });
        await paint();
        const before = await measure();
        await selectCard(page, copies.first());
        assert.notEqual(await copies.last().getAttribute("data-selected"), "true");
        await toggleQueue(copies.first());
        await f.waitForSelector(".queue-rail img:not([hidden])");
        await paint();
        const after = await measure();
        assert.deepEqual([before.stage, after.stage, after.toolbar], [44, 216, before.toolbar + 216 - 44]);
        assert.deepEqual(await copies.locator(".tile-queue").allTextContents(), ["1", "1"]);
        // Selection belongs to one card; queue membership follows the SHA
        // across both project groups. Both buttons now expose aria-pressed.
        assert.equal(await copies.locator(".tile-open[aria-pressed=true]").count(), 1);
        assert.equal(await copies.locator(".tile-queue[aria-pressed=true]").count(), 2);
        assert.equal(await f.locator(".queue-rail .queue-open").count(), 1);
        await first.hover();
        const dimensions = await copies.first().evaluate(tile => {
          const rect = el => el.getBoundingClientRect();
          const badge = rect(tile.querySelector(".tile-queue")), actions = tile.querySelector(".tile-actions");
          return [rect(tile).width, rect(tile).height, badge.width, badge.height, badge.left - rect(tile).left,
            rect(actions).left > badge.right, rect(actions).bottom <= rect(tile).bottom, rect(actions).height,
            getComputedStyle(actions).flexDirection, getComputedStyle(actions).opacity,
            ...Array.from(actions.children, el => [rect(el).width, rect(el).height, rect(el.querySelector("svg")).width])];
        });
        assert.deepEqual(dimensions, [88, 88, 18, 18, 4, true, true, 76, "column", "1", [24, 24, 14], [24, 24, 14], [24, 24, 14]]);
        assert.ok(await f.locator(".tile-load[aria-label='播放 GIF']").evaluate(play => {
          const tile = play.closest(".tile"), actions = tile.querySelector(".tile-actions");
          return tile.offsetWidth === 88 && play.getBoundingClientRect().right <= actions.getBoundingClientRect().left;
        }));
        assert.equal(await f.locator("#images [title]").count(), 0);
        size.minimum = dimensions;
        await shot("album-selected-88");
        await toggleQueue(copies.last());
        await f.waitForSelector("#capture[data-queued=false]");
        assert.equal(await copies.locator(".tile-open[aria-pressed=true]").count(), 1);
        assert.equal(await copies.locator(".tile-queue[aria-pressed=true]").count(), 0);
        await page.setViewportSize({ width, height });
        await paint();
      }
      if (width === 360) {
        const second = copies.last();
        await second.evaluate(el => {
          const pane = document.getElementById("gallery-scroll");
          pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 3;
        });
        await paint();
        const position = (await measure()).y;
        assert.ok(position > 90);
        if (aux) await second.locator(".tile-actions button").first().click();
        else await openCard(second);
        await f.waitForSelector(".viewer-stage img");
        await f.click("#refresh");
        await f.waitForSelector("#refresh:enabled");
        await page.keyboard.press("Escape");
        await f.waitForSelector("#gallery-scroll .tile");
        await paint();
        assert.equal((await measure()).y, position);
        assert.ok(await f.evaluate(() => document.activeElement.closest(".tile")?.dataset.id.startsWith("b\0")));
      }
    }
    await f.click("#folders");
    await f.waitForSelector("#trail");
    await paint();
    assert.equal(await f.isDisabled("#back"), true);
    return size;
  };
  const checkEmpty = async () => {
    for (const id of [null, "empty"]) {
      await page.evaluate(id => { window.conversation = id; window.emptyThread = true; }, id);
      await f.evaluate(() => window.dispatchEvent(new Event("focus")));
      await f.waitForSelector(id ? "#empty strong:text('当前对话还没有图片')" : "#empty strong:text('尚未关联对话')");
      await paint();
      assert.equal(await f.isVisible("#home"), !!id);
      assert.equal(await f.textContent("#crumbs"), "资料库›Antigravity›当前对话");
      assert.equal(await page.evaluate(() => window.lastList.scope), "conversation");
      assert.equal(await page.evaluate(() => "nodeId" in window.lastList), false);
      assert.equal(await f.isDisabled("#back"), true);
      assert.equal(await f.isDisabled("#forward"), true);
      await shot(id ? "empty" : "no-host");
      assert.equal(await f.getAttribute("#capture", "data-mode"), id ? "empty" : "idle");
      assert.equal(await f.getAttribute("#capture", "data-tray"), id ? "none" : "status");
      assert.equal(await f.locator(".capture-drop").evaluate(el => el.offsetHeight), id ? 196 : 44);
      if (!id) assert.match(await f.innerText(".capture-tray"), /无活跃对话/);
      if (!id) {
        await f.click("#empty button");
        await f.waitForSelector(".folder");
        assert.equal(await f.textContent("#crumbs"), "资料库");
      }
    }
    await page.evaluate(() => { window.conversation = "A"; window.emptyThread = false; });
    await f.evaluate(() => window.dispatchEvent(new Event("focus")));
    await f.waitForSelector(".tile-open");
    await paint();
  };
  try {
    await start(old);
    if (!aux) await f.click("#all");
    // Only the historical v0.2.4 baseline hides Layout in its popover.
    const legacyPopover = !await f.isVisible("#list");
    if (legacyPopover) await f.click("#filter-toggle");
    await layout("list");
    if (legacyPopover) await page.keyboard.press("Escape");
    const baseline = await measure();
    await page.close();

    await start(html);
    const album = await checkAlbum();
    if (aux && width === 360 && height === 720) await checkEmpty();
    if (aux) await f.click("#up");
    else {
      assert.equal(await f.textContent(".group"), "宿主端 1");
      assert.equal(await f.textContent(".folder-current"), "当前宿主");
      await openHost(f);
    }
    await f.waitForSelector(".folder-thread", { state: "attached" });
    assert.equal(await f.textContent("#crumbs"), "资料库›Antigravity");
    await f.waitForSelector(".tile-mosaic img");
    await paint();
    const grid = await measure();
    assert.equal(grid.fixed, height >= 540);
    assert.equal(grid.overflow, 0);
    assert.equal(await f.textContent(".group"), "对话 24");
    assert.ok(await f.evaluate(() => getComputedStyle(document.querySelector(".tile-frame"), "::before").clipPath.startsWith("polygon")));
    await shot("folders");
    if (width === 1280 && height === 800) {
      const folder = f.locator(".folder").first();
      await page.mouse.move(0, 0);
      await checkPencil(folder, false);
      await folder.locator(".tile-open").hover();
      await checkPencil(folder, true);
      await page.mouse.move(0, 0);
      await folder.locator(".tile-open").focus();
      await page.keyboard.press("Tab");
      assert.ok(await folder.locator(".alias-rename").evaluate(el => el.matches(":focus-visible")));
      await checkPencil(folder, true);
      await page.keyboard.press("Enter");
      await f.waitForSelector(".alias-dialog[open]");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".alias-dialog", { state: "hidden" });
    }
    await f.click("#filter-toggle");
    await paint();
    const panel = await f.evaluate(() => {
      const rect = document.querySelector(document.getElementById("gallery").clientWidth < 780 ? "#facets" : "#filters").getBoundingClientRect();
      const deep = document.querySelector("#deep");
      return [rect.top >= 0, rect.bottom <= innerHeight, deep.disabled, deep.offsetWidth < 22, deep.offsetWidth > 0];
    });
    assert.ok(panel.every(Boolean), JSON.stringify(panel));
    assert.equal((await measure()).top, grid.top);
    await shot("filters");
    await page.keyboard.press("Escape");
    assert.equal(await f.evaluate(() => document.activeElement.id), "filter-toggle");
    await f.click("#filter-toggle");
    await page.mouse.click(4, 75);
    assert.equal(await f.isVisible("#filters"), false);
    assert.equal(await f.evaluate(() => document.activeElement.id), "filter-toggle");
    await layout("list");
    const folder = await measure();
    assert.equal(folder.height, 52);
    assert.equal(folder.in600, 11);
    // Six 184px columns can beat List. This fixture fits two Grid rows in
    // 600px; only the first row has the taller current-conversation badge.
    const columns = Math.floor((grid.contentWidth + 12) / (grid.cardWidth + 12));
    assert.equal(grid.in600, columns * 2);
    assert.equal(grid.visible % columns, 0);
    assert.equal(folder.visible, Math.floor(folder.space / 52));
    assert.equal(folder.overflow, 0);
    const id = await f.locator(".folder-thread").first().evaluate(el => [el.textContent, el.scrollWidth <= el.clientWidth]);
    assert.deepEqual(id, ["会话 ID：00000000-1234-4123-8888-e1e210abcdef", width > 360]);
    await shot("threads");
    if (aux) await f.click("#home");
    else await openCard(f.locator(".folder").first());
    await f.waitForSelector(".tile:not(.folder) img");
    await paint();
    if (width === 360) await noOverflow(f, ["#nav", "#address", "#crumbs"]);
    const rows = await measure();
    assert.equal(rows.height, 46);
    assert.equal(rows.in600, 13);
    assert.equal(rows.in600, baseline.in600);
    assert.ok(rows.visible >= baseline.visible - 1, JSON.stringify({ rows, baseline }));
    assert.equal(rows.overflow, 0);
    assert.equal(await f.locator('[data-layout=list] .tile-actions button[aria-label="快捷删除"][aria-haspopup=dialog]').count(), 48);
    assert.equal(await f.isVisible("#pages"), false);
    await shot("images");
    const fullStage = height <= 540 ? 170 : 216, idle = height <= 540 ? 38 : 44;
    const toolbar = rows.toolbar + (aux ? fullStage - idle : 0);
    if (aux) {
      assert.equal(rows.stage, idle);
      await toggleQueue(f.locator(".tile").first());
      await f.waitForSelector(".queue-rail img:not([hidden])");
      await paint();
      const queued = await measure();
      assert.equal(queued.stage, fullStage);
      assert.equal(queued.toolbar, toolbar);
      await shot("queued");
      if (width === 620) {
        await f.click(".capture-action[aria-haspopup=dialog]");
        await f.hover("dialog .queue-open");
        await f.waitForSelector("dialog .hover-preview canvas");
        await page.keyboard.press("Escape");
        assert.ok(await f.isVisible("dialog[open]"));
        assert.equal(await f.isVisible(".hover-preview"), false);
        await page.keyboard.press("Escape");
        await f.waitForSelector("dialog", { state: "hidden" });
      }
    }
    await f.evaluate(() => {
      const pane = document.getElementById("gallery-scroll");
      (getComputedStyle(pane).overflowY === "auto" ? pane : window).scrollTo(0, 360);
    });
    await paint();
    const scrolled = await measure();
    assert.equal(scrolled.y, 360);
    assert.equal(scrolled.toolbar, toolbar - (rows.fixed ? 0 : 360));
    // Use a fully visible target so automation doesn't scroll before pointerdown.
    const target = f.locator(".tile").nth(8);
    const inspect = () => aux ? target.locator('.tile-actions [aria-label="查看详情"]').click() : openCard(target);
    await inspect();
    await f.waitForSelector(".viewer-stage img");
    await paint();
    const tabs = f.locator(".viewer-tabs");
    const stacked = await f.locator("#viewer").evaluate(el => el.clientWidth <= 800);
    assert.equal(await tabs.isVisible(), stacked);
    if (stacked) await tabs.getByRole("tab").last().click();
    const detail = await f.evaluate(() => {
      const info = document.querySelector(".viewer-info");
      info.scrollTop = info.scrollHeight;
      const sources = document.querySelector(".viewer-source");
      return { offset: info.scrollTop, bottom: sources.getBoundingClientRect().bottom };
    });
    assert.equal(await f.isHidden(".viewer-pane"), stacked);
    assert.ok(detail.offset > 0 && detail.bottom <= height + 1, JSON.stringify(detail));
    await shot("detail");
    if (width === 620) {
      await f.click("#refresh");
      await f.waitForSelector("#refresh:enabled");
    }
    await page.keyboard.press("Escape");
    await f.waitForSelector("#gallery-scroll");
    await paint();
    assert.equal((await measure()).y, 360);
    assert.ok(await f.evaluate(() => document.activeElement.closest(".tile")?.dataset.id.endsWith("09")));
    if (aux && width === 360 && height === 720) {
      // The compact one-row tools leave room for fixed scrolling even
      // as the expanded queue grows from 170 to 216 px above 540px.
      for (const [h, locked] of [[539, false], [540, true], [541, true], [552, true], [580, true], [596, true], [720, true]]) {
        await page.setViewportSize({ width, height: h });
        await paint();
        const m = await measure();
        assert.equal(m.fixed, locked, JSON.stringify(m));
        assert.equal(m.stage, h <= 540 ? 170 : 216);
      }
      // The document scroll origin can round a half-pixel toolbar edge.
      assert.ok(Math.abs((await measure()).y - 360) <= 1);
    }
    if (aux && width === 360) {
      // P2-04: trigger a real pending draft by leaving and returning to A.
      for (const id of ["B", "A"]) {
        await page.evaluate(next => { window.conversation = next; }, id);
        await f.evaluate(() => window.dispatchEvent(new Event("focus")));
        await f.waitForSelector(id === "B" ? "#capture[data-queued=false]" : ".capture-state[data-status=pending]");
        await f.waitForSelector(".tile");
        await paint();
      }
      const pending = await measure();
      assert.equal(pending.stage, fullStage);
      assert.equal(pending.toolbar, toolbar);
      assert.equal(await f.textContent(".capture-retry"), "重新添加");
      assert.ok(await f.locator(".capture-heading").evaluate(el =>
        el.offsetHeight === (innerHeight <= 540 ? 30 : 36) && el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll("strong,.capture-state")].every(n => n.clientWidth > 0 &&
          getComputedStyle(n).whiteSpace === "nowrap" && getComputedStyle(n).textOverflow === "ellipsis") &&
        [...el.querySelectorAll(".capture-action")].every(n => n.clientWidth >= n.scrollWidth)));
      await shot("pending");

      if (height === 480) {
        // P2-06: a 250-character filename is clamped, never its metadata.
        await page.setViewportSize({ width, height: 300 });
        await paint();
        await f.hover(".queue-rail .queue-open");
        await f.waitForSelector(".hover-preview canvas");
        assert.ok(await f.locator(".hover-preview").evaluate(el => {
          const [image, title, info] = el.children;
          const bounds = el.getBoundingClientRect(), bottom = info.getBoundingClientRect().bottom;
          return bounds.top >= 6 && bounds.bottom <= innerHeight - 6 && image.clientHeight > 0 &&
            image.clientHeight < 240 && title.textContent.length === 250 &&
            title.clientHeight === 2 * parseFloat(getComputedStyle(title).lineHeight) &&
            info.textContent === "640 × 360 · 6 KiB" && bottom <= bounds.bottom && info.clientHeight > 0;
        }));
        await shot("preview-360x300");
      }
    }
    if (width === 900) {
      await inspect();
      await f.waitForSelector(".viewer-stage img");
      await page.evaluate(() => { window.holdDetail = true; });
      await f.click("#refresh");
      await page.waitForFunction(() => window.reading);
      await page.evaluate(useFocus => {
        window.conversation = "B";
        if (!useFocus) document.querySelector("iframe").contentWindow.postMessage({
          jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" },
        }, "*");
      }, aux);
      if (aux) await f.evaluate(() => window.dispatchEvent(new Event("focus")));
      await f.waitForSelector("#gallery-scroll .tile");
      await paint();
      assert.equal((await measure()).y, 0);
      assert.ok(await f.isDisabled("#back"));
      assert.equal(await f.getAttribute("#folders", "aria-pressed"), "true");
      assert.equal(await page.evaluate(() => window.lastList.refresh), undefined);
    }
    if (width === 620 || width === 1280 && height === 800) {
      await f.evaluate(() => document.getElementById("gallery-scroll").scrollTop = 0);
      await layout("grid");
      await page.mouse.move(0, 0);
      await f.waitForSelector(".tile-cover img");
      await paint();
      const action = f.locator(".tile-actions").first();
      assert.equal(await action.evaluate(el => getComputedStyle(el).opacity), "0");
      await f.hover(".tile-open");
      assert.equal(await action.evaluate(el => getComputedStyle(el).opacity), "1");
      assert.deepEqual(await action.evaluate(el => [el.offsetWidth, el.offsetHeight,
        el.lastElementChild.getAttribute("aria-label")]), [aux ? 98 : 64, 30, "快捷删除"]);
      const reads = await page.evaluate(() => window.imageCalls);
      await f.waitForSelector("body > .hover-preview canvas");
      assert.equal(await page.evaluate(() => window.imageCalls), reads);
      await shot("preview");
      await action.locator("button").first().hover();
      assert.equal(await f.isVisible(".hover-preview"), false);
      if (width === 620) {
        const tile = f.locator(".tile").first();
        await tile.evaluate(el => {
          const pane = document.getElementById("gallery-scroll");
          pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top + 100;
        });
        await paint();
        await layout("list");
        const visible = await tile.evaluate(el => el.getBoundingClientRect().bottom -
          document.getElementById("gallery-scroll").getBoundingClientRect().top);
        assert.ok(Math.abs(visible - 16) <= 1, "the grid anchor must stay visible after switching to list");
      }
      await f.fill("#query", "empty");
      await f.waitForSelector("#empty");
      assert.ok(await f.locator("#gallery-scroll").evaluate(el => el.scrollHeight === el.clientHeight));
      await f.click("#filter-toggle");
      await f.check("#deep");
      await f.waitForSelector("#checked:text('已检查 8 / 48 张')");
      assert.equal((await f.locator("#scan").boundingBox()).height, 28);
      await f.click("#stop");
      assert.equal(await f.textContent("#checked"), "已停止 · 8/48");
      await f.click("#stop");
      await f.waitForSelector("#scan", { state: "hidden" });
      await f.fill("#query", "未提交");
      assert.equal(await f.innerText("#run-search"), "按 Enter 搜索");
      assert.equal(await page.evaluate(() => window.lastList.query), "empty");
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    const result = { tag, baseline, grid, folder, rows, detail, album };
    report.cases.push(result);
    console.log(tag, "visible", baseline.visible, "->", rows.visible, "per 600px", baseline.in600, "->", rows.in600);
  } catch (error) {
    console.error(tag, errors, await measure().catch(() => null));
    await shot("failure");
    throw error;
  } finally { await closeOffline(context); }
}

async function checkWorkspace(width, height) {
  const tag = "workspace-" + width + "x" + height;
  const context = await offlineContext(width, height);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png"), animations: "disabled" });
  const desktop = height > 500, mismatch = width === 1920;
  try {
    await page.evaluate(host, { source: html, aux: false, mismatch });
    await page.frameLocator("iframe").locator(".folder").first().waitFor();
    const f = page.frames()[1];
    const focus = selector => f.evaluate(s => document.activeElement.matches(s), selector);
    const viewerState = () => f.evaluate(() => {
      const get = selector => document.querySelector(selector), img = get(".viewer-stage img");
      return { src: img.src, transform: img.style.transform, zoom: get(".viewer-reading").textContent,
        roi: get(".viewer-status").textContent, outline: get(".viewer-outline").style.cssText,
        draft: get(".metadata-userTitle").value, scroll: get(".viewer-info").scrollTop };
    });
    assert.equal(await page.evaluate(() => window.version), version);
    assert.ok(await f.isHidden("#boot"));
    assert.equal(await page.evaluate(() => window.calls.health + window.calls.logs), 0);
    let before, settingsCalls;
    if (desktop) {
      await openHost(f);
      await openCard(f.locator(".folder").first());
      await openCard(f.locator(".tile:not(.folder)").first());
      await f.waitForSelector(".viewer-stage img");
      await f.click('.viewer-toolbar [aria-label="放大"]');
      await waitZoom(f, "125%");
      await f.click('.viewer-views [aria-label="框选区域"]');
      const stage = await f.locator(".viewer-stage").boundingBox();
      const x = stage.x + stage.width / 2, y = stage.y + stage.height / 2;
      await page.mouse.move(x - 90, y - 65);
      await page.mouse.down();
      await page.mouse.move(x + 50, y + 35, { steps: 5 });
      await page.mouse.up();
      await f.waitForSelector(".viewer-outline");
      await f.click(".metadata-edit");
      await f.fill(".metadata-userTitle", "未保存的标题");
      await f.locator(".viewer-info").evaluate(el => el.scrollTop = 240);
      before = await viewerState();
      assert.equal(before.zoom, "125%");
      assert.match(before.roi, /^选区 /);
      assert.ok(before.scroll > 0);
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      await checkSettingsTab(f, "display");
      await f.click("#settings-nav-vault");
      await checkSettingsTab(f, "vault");
      await f.fill("#vault-dir", "/fixture/draft");
      await f.click("#vault-preview");
      await f.check("#vault-create");
      assert.ok(await f.isEnabled("#vault-switch"));
      const confirmation = await f.locator("#create-option").boundingBox();
      const change = await f.locator("#vault-switch").boundingBox();
      assert.ok(confirmation.x + confirmation.width + 8 <= change.x || confirmation.y + confirmation.height + 8 <= change.y);
      await shot("settings");
      await f.click("#settings-nav-cache");
      settingsCalls = await page.evaluate(() => window.calls.settings);
      await f.click("#settings-health");
    } else await f.click("#health-toggle");
    await f.waitForSelector(".health-more:enabled");
    assert.match(await f.textContent("#health .cache-policy"), /256 MiB.*268435456 B/);
    assert.equal(await f.getAttribute("#health-toggle", "aria-current"), "page");
    assert.ok(await f.isDisabled("#refresh") && await f.isHidden("#refresh"));
    assert.ok(await f.isHidden("#boot") && await f.isHidden("#gallery") &&
      await f.isHidden("#settings") && await f.isHidden("#viewer"));
    if (desktop) {
      assert.ok(await focus(".health-maintenance"));
      assert.ok(await f.locator(".clear-both").evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + 12, r.top + 12));
      }));
    }
    const bounds = () => f.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const top = rect("#top"), main = rect("main"), health = rect("#health");
      const left = rect(".health-overview"), right = rect(".health-history");
      return { top: top.bottom, main: main.top, end: main.bottom, gap: main.height - health.height,
        columns: left.width >= 340 && left.width <= 460 && left.right < right.left &&
          left.top === right.top && left.bottom === right.bottom && left.bottom >= innerHeight - 32 };
    });
    const layout = await bounds();
    assert.ok(layout.columns && layout.top === layout.main && layout.end === height &&
      layout.gap >= 0 && layout.gap <= 52, JSON.stringify(layout));
    await noOverflow(f, ["#health", ".health-overview", ".health-history", ".health-scroll"]);
    if (mismatch) {
      await f.click("#dismiss-update");
      const resized = await bounds();
      assert.ok(resized.columns && resized.top < layout.top && resized.main === resized.top && resized.end === height);
    }
    await shot("overview");
    // The user can reach every action even at 500 px tall. Trial clicks
    // scroll and hit-test without committing a cache-clear request.
    for (const name of ["crops", "thumbs", "both"]) await f.locator(".clear-" + name).click({ trial: true });
    assert.equal(await page.evaluate(() => window.calls.manage), 0);
    await f.click(".health-verify");
    const warnings = f.locator(".health-report details");
    await warnings.waitFor();
    assert.equal(await warnings.evaluate(el => el.open), false);
    assert.equal(await warnings.locator("summary").innerText(), "提醒详情 (18)");
    await warnings.locator("summary").click();
    assert.ok(await warnings.locator("ul").evaluate(el => el.clientHeight <= 180 && el.scrollHeight > el.clientHeight));
    const last = f.locator(".health-report li").last();
    await last.waitFor();
    await last.scrollIntoViewIfNeeded();
    assert.equal(await last.textContent(), "fixture warning 18");
    assert.ok(await last.evaluate(el => {
      const rect = el.getBoundingClientRect(), pane = el.closest(".health-overview").getBoundingClientRect();
      return rect.top >= pane.top && rect.bottom <= pane.bottom && rect.bottom <= innerHeight;
    }));
    await shot("verify");
    await f.selectOption(".health-event", "inspect");
    const scroll = await f.evaluate(() => {
      const get = selector => document.querySelector(selector);
      const stats = get(".health-overview"), logs = get(".health-scroll");
      const bottom = stats.scrollTop;
      logs.scrollTop = 360;
      const independent = bottom > 0 && stats.scrollTop === bottom && logs.scrollTop === 360;
      stats.scrollTop = 125;
      const fixed = [".health-filters", ".health-counter", ".health-more"].every(selector => {
        const rect = get(selector).getBoundingClientRect();
        return rect.top >= get("#top").getBoundingClientRect().bottom && rect.bottom <= innerHeight;
      });
      const sticky = get(".health-scroll th").getBoundingClientRect().top - logs.getBoundingClientRect().top;
      return { bottom, independent, fixed, sticky, left: stats.scrollTop, right: logs.scrollTop };
    });
    assert.ok(scroll.independent && scroll.fixed && Math.abs(scroll.sticky) < 3 &&
      scroll.left === 125 && scroll.right === 360, JSON.stringify(scroll));
    await shot("independent-scroll");
    if (desktop) {
      await f.click(".health-back");
      await f.waitForSelector("#settings-health");
      assert.ok(await focus("#settings-health"));
      await checkSettingsTab(f, "cache");
      await f.click("#settings-nav-vault");
      assert.equal(await f.inputValue("#vault-dir"), "/fixture/draft");
      assert.ok(await f.isHidden("#create-option") && !await f.isChecked("#vault-create") && await f.isDisabled("#vault-switch"));
      assert.equal(await page.evaluate(() => window.calls.settings), settingsCalls);
      await f.click("#settings-back");
      await f.waitForSelector(".viewer-outline");
      assert.ok(await focus("#settings-toggle"));
      assert.deepEqual(await viewerState(), before);
      assert.equal(await page.evaluate(() => window.calls.detail), 1);
      await shot("resume");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".viewer-outline", { state: "hidden" });
      await checkView(f, "roi");
      await page.keyboard.press("Alt+ArrowLeft");
      await checkView(f, "original");
      await page.keyboard.press("Alt+ArrowLeft");
      await f.waitForFunction(() => document.activeElement.matches(".tile:not(.folder) .tile-open"));
    } else {
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".health-more");
      assert.equal(await f.inputValue(".health-event"), "inspect");
      assert.equal(await f.locator(".health-overview").evaluate(el => el.scrollTop), scroll.left);
      assert.equal(await f.locator(".health-scroll").evaluate(el => el.scrollTop), scroll.right);
      await f.click(".health-more");
      await f.waitForSelector(".health-scroll tbody tr:nth-child(51)");
      assert.equal(await page.evaluate(() => window.calls.logs), 2);
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.workspaces.push({ tag, layout, scroll, zoom: before?.zoom, roi: before?.roi });
    console.log(tag, "independent scroll", scroll.left, scroll.right, before?.zoom ?? "log cursor");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await shot("failure");
    throw error;
  } finally { await closeOffline(context); }
}

// Use a fresh host per scenario. Only the synthetic settings object survives
// reloading the iframe; the App never receives a browser storage backend.
async function checkRelease(tag, options, check) {
  const context = await offlineContext(options.width ?? (options.model || !options.aux ? 1280 : 360), options.height ?? 900);
  const page = await context.newPage(), errors = [];
  const cleanup = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    // Use real node tokens, listings, locks and CAS in a private temporary
    // vault. Keep thumbnails, capabilities and all other host services local.
    let peer;
    if (options.customFolders) {
      const { vault, ingest, session } = conversationFixture({ after: fn => cleanup.push(fn) });
      ingest(1, { client: "agy", conversationId: "A", userTitle: "Topic AGY" });
      ingest(2, { client: "codex", conversationId: "B", userTitle: "Topic Codex" });
      const local = session(vault, "A");
      peer = session(vault, "B");
      await page.exposeFunction("folderRPC", async (tool, args) => {
        assert.ok(["list", "manage"].includes(tool));
        const frame = await local.app(tool, args);
        assert.equal(frame.error, undefined);
        return frame.result;
      });
    }
    await page.evaluate(host, { source: html, ...options });
    await page.frameLocator("iframe").locator(options.emptyVault || options.emptyThread ? "#empty" : ".tile").first().waitFor();
    const f = page.frames()[1];
    assert.equal(await page.evaluate(() => window.version), version);
    await check(page, f, options, peer);
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.release.push(tag);
    console.log(tag, "ok");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally {
    try { await closeOffline(context); }
    finally { for (const dispose of cleanup.reverse()) await dispose(); }
  }
}

async function checkCustomFolders(page, f, { aux }, peer) {
  const add = f.locator("#new-folder"), home = f.locator("#crumbs > button:first-child");
  const custom = name => f.locator('.tile[data-drop-kind="custom"]').filter({ hasText: name });
  const thread = id => f.locator(".tile").filter({ has: f.locator('.folder-thread[title="' + id + '"]') });
  const agy = thread("A"), codex = thread("B");
  const dialog = f.locator(".alias-dialog[open]");
  const moves = () => page.evaluate(() => window.folderRequests.filter(a => a.action === "moveConversations"));
  async function save(name) {
    await dialog.locator(".alias-input").fill(name);
    await dialog.locator(".alias-save").click();
    await dialog.waitFor({ state: "detached" });
    await custom(name).waitFor();
  }
  async function narrow() {
    await page.setViewportSize({ width: 300, height: 840 });
    await noOverflow(f, ["#trail", "#nav", "#address", "#crumbs"]);
    if (await add.isVisible()) {
      assert.equal(await add.getAttribute("aria-label"), "新建文件夹");
      assert.ok(await add.locator("span").isHidden());
      await add.click({ trial: true });
    }
    await page.setViewportSize({ width: 1100, height: 900 });
  }
  async function openMove(card) {
    await card.locator(".tile-open").click({ button: "right" });
    await f.getByRole("menuitem", { name: "移动到…" }).click();
    await dialog.waitFor();
  }
  async function dragTo(target) {
    const src = await agy.locator(".tile-open").boundingBox(), dest = await target.boundingBox();
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
    await page.mouse.down();
    await page.mouse.move(dest.x + dest.width / 2, dest.y + dest.height / 2, { steps: 14 });
    await f.waitForSelector(".folder-drop-active");
    assert.ok(await target.evaluate(el => el.classList.contains("folder-drop-active")));
    await page.mouse.up();
    await agy.waitFor({ state: "detached" });
    assert.equal(await f.locator(".folder-drop-active").count(), 0);
  }
  await mockClipboard(f);
  await f.evaluate(() => {
    // Observe real shortcuts but suppress native clipboard I/O after the App.
    window.addEventListener("keydown", e => {
      if (e.ctrlKey && ["c", "v", "x"].includes(e.key.toLowerCase())) e.preventDefault();
    });
  });
  async function shortcuts(tile) {
    await selectCard(page, tile);
    const before = await page.evaluate(() => [calls.manage, calls.list, calls.updateModelContext]);
    for (const key of ["c", "v", "x"]) await page.keyboard.press("Control+" + key);
    assert.deepEqual(await page.evaluate(() => [calls.manage, calls.list, calls.updateModelContext]), before);
    assert.equal(await f.evaluate(() => window.copied), undefined);
    assert.equal(await tile.getAttribute("data-selected"), "true");
    assert.ok(await dialog.isHidden());
  }
  if (aux) await home.click();
  await f.locator("#trail > nav + #new-folder").waitFor();
  await narrow();
  await add.click();
  await save("跨端");
  const rootFolder = custom("跨端");
  assert.match(await rootFolder.innerText(), /空文件夹/);
  await shortcuts(rootFolder);
  await page.keyboard.press("F2");
  await save("共享");
  await openCard(custom("共享"));
  await f.locator("#crumbs > .alias-rename").waitFor();
  await page.setViewportSize({ width: 300, height: 840 });
  await noOverflow(f, ["#trail", "#nav", "#address", "#crumbs"]);
  assert.equal(await f.locator("#crumbs").evaluate(el => getComputedStyle(el).flexDirection), "row");
  await page.setViewportSize({ width: 1100, height: 900 });
  await home.click();
  await openCard(f.locator('.tile[data-drop-client="agy"]'));
  await agy.waitFor();
  await add.waitFor();
  await narrow();
  await add.click();
  await save("项目A");
  const project = custom("项目A");
  await shortcuts(agy);
  await dragTo(project);
  await openCard(project);
  await agy.waitFor();
  assert.ok(await add.isHidden());
  await openCard(agy);
  await f.waitForSelector("#crumbs > button:nth-of-type(4)[aria-current]");
  assert.deepEqual(await f.locator("#crumbs button:not(.alias-rename)").allTextContents(),
    ["资料库", "Antigravity", "项目A", "Topic AGY"]);
  await narrow();
  await f.locator("#crumbs > button:nth-of-type(3)").click();
  await agy.waitFor();
  const parent = f.locator('#crumbs [data-drop-kind="client"]');
  await dragTo(parent);
  await f.getByText("此文件夹还没有对话").waitFor();
  await parent.click();
  await agy.waitFor();
  assert.equal((await moves()).length, 2);

  // A different pane changes the directory before listFolders returns.
  await peer.call("manage", { action: "createFolder", parentNodeId: "root", name: "并发",
    vaultEpoch: 1, expectedFolderRevision: (await moves()).at(-1).expectedFolderRevision + 1 });
  await openMove(agy);
  await dialog.locator(".alias-refresh").waitFor();
  assert.match(await dialog.innerText(), /文件夹已更改/);
  assert.equal(await dialog.locator(".folder-targets button").count(), 0);
  await dialog.locator(".alias-refresh").click();
  await agy.waitFor();
  assert.equal((await moves()).length, 2, "refresh never resubmits a stale selection");
  await openMove(agy);
  await dialog.getByRole("button", { name: "项目A" }).click();
  await agy.waitFor({ state: "detached" });
  await openCard(project);
  await openMove(agy);
  assert.ok(await dialog.getByRole("button", { name: "项目A" }).isDisabled());
  await dialog.getByRole("button", { name: "移回原宿主目录" }).click();
  await agy.waitFor({ state: "detached" });
  assert.equal((await moves()).at(-1).targetNodeId, "inbox");
  await home.click();
  await custom("共享").waitFor();
  await f.fill("#query", "Topic");
  await f.press("#query", "Enter");
  await agy.waitFor();
  assert.ok(await add.isHidden());
  await agy.locator(".tile-open").click();
  await codex.locator(".tile-open").click({ modifiers: ["Control"] });
  await openMove(codex);
  await dialog.getByText(/已选多个宿主/).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "项目A" }).count(), 0);
  await dialog.getByRole("button", { name: "共享" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal((await moves()).at(-1).nodeIds.length, 2);
  await f.fill("#query", "");
  await f.press("#query", "Enter");
  const shared = custom("共享");
  await openCard(shared);
  await agy.waitFor();
  await codex.waitFor();
  assert.deepEqual((await f.locator(".folder-host").allTextContents()).sort(), ["Antigravity", "Codex"]);
  await home.click();
  await shared.locator(".tile-open").click();
  await page.keyboard.press("Delete");
  await dialog.waitFor();
  assert.ok(await dialog.locator(".alias-cancel:focus").isVisible());
  assert.match(await dialog.innerText(), /共享[\s\S]*对话将回到各自宿主目录，不会删除任何图片/);
  await dialog.locator(".alias-save").click();
  await shared.waitFor({ state: "detached" });
  await openCard(f.locator('.tile[data-drop-client="agy"]'));
  await agy.waitFor();
}

async function checkHistory(page, f, { sent: [region] }) {
  const toggle = f.locator(".capture-history-toggle"), rail = f.locator(".capture-history");
  const tabs = f.locator(".capture-heading .switch button"), queued = f.locator(".queue-rail .queue-card");
  const sent = "本对话已发 (1图·1选区)";
  const geometry = () => f.locator("#capture").evaluate(el => [el.dataset.mode, el.dataset.tray,
    el.offsetHeight, el.querySelector(".capture-drop").offsetHeight, el.querySelector(".capture-tray").offsetHeight]);
  await toggle.waitFor();
  const origin = await toggle.boundingBox();
  async function empty(open) {
    assert.equal(await toggle.innerText(), sent + (open ? " ▴" : " ▾"));
    assert.equal(await toggle.getAttribute("aria-expanded"), String(open));
    assert.deepEqual(await toggle.boundingBox(), origin);
    assert.deepEqual(await geometry(), open ? ["history", "history", 176, 44, 124] : ["idle", "none", 44, 44, 0]);
    assert.equal(await rail.isVisible(), open);
    assert.equal(await f.isVisible(".capture-tray"), open);
    assert.ok(await f.isVisible(".capture-more") && await f.isHidden(".capture-heading"));
    assert.equal(await f.getByRole("button", { name: "待发送 (0)" }).count(), 0);
    await noOverflow(f, ["#capture"]);
  }
  await empty(false);
  await toggle.click();
  await rail.locator("img").first().waitFor();
  await empty(true);
  assert.ok(await f.isHidden(".capture-history-clear"), "legacy host cannot clear sent history");
  assert.deepEqual(await rail.locator(".queue-name").allTextContents(), ["水岸 · 色彩提案 1"]);
  assert.equal(await rail.locator(".queue-region").innerText(), "1选区");
  assert.equal(await rail.locator(".queue-cover").evaluate(el => el.offsetHeight), 58);
  assert.match(await rail.locator(".history-time").innerText(), /^\d\d[:\-]\d\d$/);
  await toggle.click();
  await empty(false);
  await toggle.click();
  await rail.locator(".queue-open").focus();
  await page.keyboard.press("Escape");
  await empty(false);
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await empty(true);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
  const add = rail.getByRole("button", { name: "加入选区" });
  assert.equal(await add.innerText(), "↺ 选区");
  await tabs.first().evaluate(el => el.addEventListener("animationstart", () => {
    window.pulse = getComputedStyle(el).animationDuration;
  }, { once: true }));
  await add.click();
  await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  assert.deepEqual(await tabs.evaluateAll(nodes => nodes.map(n => n.title)), ["待发送 (1)", sent]);
  assert.equal(await tabs.last().getAttribute("aria-pressed"), "true");
  await f.waitForFunction(() => window.pulse);
  assert.equal(await f.evaluate(() => window.pulse), "0.6s");
  assert.ok(await add.evaluate(el => el === document.activeElement));
  assert.deepEqual(await geometry(), ["history", "history", 216, 44, 164]);
  await tabs.first().click();
  assert.deepEqual(await geometry(), ["queue", "queue", 216, 44, 164]);
  assert.equal(await tabs.first().getAttribute("aria-pressed"), "true");
  assert.ok(await rail.isHidden() && await toggle.isHidden() && await queued.isVisible());
  const sha = "1".padStart(64, "0");
  assert.equal(await queued.getAttribute("data-sha256"), sha);
  assert.equal(await queued.locator(".queue-region").count(), 1);
  assert.ok(await page.evaluate(({ sha, region }) => window.draft.length === 1 &&
    window.draft[0].text.endsWith("ref=" + sha + "\niris_crop boxes=" + JSON.stringify([region])), { sha, region }));
  await tabs.last().click();
  assert.equal(await tabs.last().getAttribute("aria-pressed"), "true");
  assert.ok(await rail.isVisible() && await queued.isHidden());
  assert.deepEqual(await geometry(), ["history", "history", 216, 44, 164]);
  for (const [width, height] of [[300, 720], [360, 480], [760, 540], [360, 900]]) {
    await page.setViewportSize({ width, height });
    for (const mode of ["history", "queue"]) {
      const short = height <= 540;
      assert.deepEqual(await geometry(), [mode, mode, ...short ? [170, 38, 126] : [216, 44, 164]]);
      await noOverflow(f, ["#capture", ".capture-heading", ".capture-tray"]);
      if (mode === "history") {
        assert.deepEqual(await rail.locator(".queue-cover").evaluate(el => [el.offsetWidth, el.offsetHeight]),
          [width >= 620 ? 140 : 132, short ? 44 : 58]);
        if (width === 300) assert.deepEqual(await tabs.allInnerTexts(), ["待发 (1)", "已发 (1)"]);
        assert.ok(await rail.locator(".history-act").evaluate(el =>
          el.getBoundingClientRect().bottom <= el.closest(".capture-history").getBoundingClientRect().bottom));
        await tabs.first().click();
      } else await tabs.last().click();
    }
  }
  await tabs.first().click();
  assert.ok(await queued.isVisible());
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 1, "switching tabs must not resend");
  await queued.locator(".queue-remove").click();
  await toggle.waitFor();
  await empty(false);
  assert.ok(await toggle.evaluate(el => el === document.activeElement));

  await page.setViewportSize({ width: 300, height: 480 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { locale: "en-US" },
  }, "*"));
  await f.getByRole("button", { name: "Sent (1 img · 1 area)" }).click();
  assert.deepEqual(await geometry(), ["history", "history", 144, 38, 100]);
  await noOverflow(f, ["#capture", ".capture-more", ".capture-history-toggle", ".history-row"]);
  await rail.getByRole("button", { name: "Queue area" }).click();
  await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  assert.deepEqual(await tabs.allInnerTexts(), ["Queued (1)", "Sent (1)"]);
  assert.equal(await tabs.first().evaluate(el => getComputedStyle(el).animationName), "none");
  await tabs.first().click();
  assert.deepEqual(await geometry(), ["queue", "queue", 170, 38, 126]);
  await noOverflow(f, ["#capture", ".capture-heading", ".capture-tray"]);
}

async function checkSentViewer(page, f, { sent, locale }) {
  const en = locale === "en-US", mixed = sent.includes(null), regions = sent.filter(Boolean);
  const bar = f.locator(".viewer-sent-bar"), tabs = f.locator(".viewer-tabs [role=tab]");
  const marks = f.locator(".viewer-sent-marks .viewer-sent-mark"), outline = f.locator(".viewer-outline");
  const rail = f.locator(".capture-history");
  await f.click(".capture-history-toggle");
  const badge = mixed ? (en ? "Full+1" : "整+1区") :
    en ? (regions.length === 1 ? "1 area" : regions.length + " areas") : regions.length + "选区";
  assert.equal(await rail.locator(".queue-region").innerText(), badge);
  assert.equal(await rail.locator(".history-act").innerText(), en ? "Areas" : "选区查看");
  await rail.locator(".history-act").click();
  await marks.first().waitFor();
  assert.ok(await outline.isHidden());
  assert.deepEqual(await marks.allTextContents(), regions.map((_, i) => String(i + 1)));
  const overview = bar.locator("button").first();
  assert.deepEqual(await bar.locator("button").allTextContents(),
    [en ? "Overview" : "总览", ...regions.map((_, i) => String(i + 1))]);
  assert.equal(await overview.getAttribute("aria-pressed"), "true");
  assert.equal(await overview.evaluate(el => el.classList.contains("is-full")), mixed);
  await marks.first().click();
  await outline.waitFor();
  await checkView(f, "roi");
  await f.waitForSelector(".viewer-mask");
  assert.equal(await bar.locator("button").nth(1).getAttribute("aria-pressed"), "true");
  await overview.click();
  await outline.waitFor({ state: "hidden" });
  // Container width, not viewport width, is the breakpoint.
  const resize = async width => {
    const extra = await f.evaluate(() => innerWidth - document.querySelector("#viewer").clientWidth);
    await page.setViewportSize({ width: width + extra, height: 800 });
    assert.equal(await f.locator("#viewer").evaluate(el => el.clientWidth), width);
  };
  const picker = bar.locator("select");
  if (mixed) for (const width of [300, 320, 360, 380, 410, 411]) {
    await resize(width);
    await noOverflow(f, ["#viewer", ".viewer-toolbar", ".viewer-views"]);
    assert.ok(await f.locator(".viewer-views button:visible").evaluateAll(buttons =>
      buttons.length === 3 && buttons.every(el => el.offsetTop === buttons[0].offsetTop)));
    const icons = f.locator(".viewer-toolbar .btn:visible:has(svg)");
    assert.ok(await icons.evaluateAll(buttons => buttons.length >= 4 && buttons.every(el =>
      el.offsetWidth >= 26 && el.offsetHeight >= 28 && el.offsetWidth >= el.offsetHeight * .75)),
    locale + " " + width + ": zoom and observation icons must not collapse");
  }
  if (!mixed) {
    const limit = regions.length > 3 ? 510 : 360;
    await resize(limit);
    assert.ok(await picker.isVisible());
    await resize(limit + 1);
    assert.ok(await picker.isHidden());
    if (regions.length > 3) return;
  }
  for (const width of [799, 801, 799]) {
    await resize(width);
    assert.equal(await tabs.first().isVisible(), width === 799);
    assert.equal(await f.isVisible(".viewer-info"), width === 801);
    if (width === 799) {
      await tabs.last().click();
      await f.waitForSelector(".viewer-pane", { state: "hidden" });
      await f.locator(".viewer-card").first().click();
      await f.waitForSelector(".viewer-stage");
      assert.equal(await tabs.first().getAttribute("aria-selected"), "true");
      assert.ok(await f.locator(".viewer-stage img").evaluate(el =>
        el.getBoundingClientRect().width > 0 && !el.style.transform.includes("NaN")));
    }
  }
  await overview.click();
  await page.setViewportSize({ width: 300, height: 720 });
  assert.equal(await picker.isVisible(), !mixed);
  await noOverflow(f, ["#viewer", ".viewer-tabs", ".viewer-toolbar", ".viewer-views"]);
  assert.ok(await f.locator(".viewer-views button:visible").evaluateAll(buttons =>
    buttons.length === 3 && buttons.every(button => {
      const css = getComputedStyle(button);
      return css.fontSize === "11px" && css.paddingInlineStart === "5px" &&
        getComputedStyle(button, "::after").content !== "none" && button.hasAttribute("aria-label");
    })));
  if (!mixed) {
    await picker.selectOption({ index: 2 });
    await outline.waitFor();
    await picker.selectOption({ index: 0 });
    await outline.waitFor({ state: "hidden" });
  }
  await f.click(".viewer-header button:first-child");
  await f.waitForSelector("#gallery");
  await page.setViewportSize({ width: 629, height: 800 });
  const { image, toggle, strip, prompt, paint } = await openModel(f, en);
  await marks.first().waitFor();
  assert.ok(await outline.isHidden(), "gallery starts in overview");
  if (!mixed) {
    await toggle.click();
    const tags = strip.locator(".viewer-tag");
    await tags.first().waitFor();
    const snapshot = async () => [await image.getAttribute("src"), await tags.allTextContents(), await prompt.textContent()];
    const initial = await snapshot();
    assert.ok(await marks.first().isHidden());
    await page.evaluate(() => { window.holdModel = true; });
    await bar.locator("button").nth(1).click();
    await page.waitForFunction(() => !!window.finishModel);
    assert.equal(await strip.getAttribute("aria-busy"), "true");
    assert.deepEqual(await snapshot(), initial);
    await overview.click();
    assert.equal(await strip.getAttribute("aria-busy"), null);
    await page.evaluate(() => { window.holdModel = false; window.finishModel(); });
    await paint();
    assert.deepEqual(await snapshot(), initial);
    assert.equal(await page.evaluate(() => window.modelRequests.length), 2);
    await bar.locator("button").nth(2).click();
    await f.waitForSelector(".viewer-model:not([aria-busy])");
    const changed = await snapshot();
    assert.notEqual(changed[0], initial[0]);
    assert.equal(changed[1][0], en ? "Overview + 1 at 1:1" : "概览 + 1 处 1:1");
    assert.ok(changed[2].endsWith(JSON.stringify([regions[1]])));
    assert.deepEqual(await page.evaluate(() => window.modelRequests.at(-1).focusBoxes), [regions[1]]);
    await page.keyboard.press("Escape");
    await outline.waitFor();
    await checkView(f, "roi");
  }
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
}

async function checkSentFull(page, f) {
  await f.click(".capture-history-toggle");
  const card = f.locator(".capture-history");
  assert.equal(await card.locator(".queue-region").count(), 0);
  const add = card.getByRole("button", { name: "再次加入" });
  assert.equal(await add.innerText(), "↺ 加入");
  await add.click();
  await f.waitForSelector("#capture[data-mode=history][data-queued=true]");
  await page.waitForFunction(() => window.draft?.length === 1);
  assert.match(await page.evaluate(() => window.draft[0].text), /Original image 640×360\.[\s\S]+Use iris_inspect/);
}

async function checkClearCurrent(page, f) {
  const capture = f.locator("#capture"), toggle = capture.locator(".capture-history-toggle");
  const clear = capture.getByRole("button", { name: "清空本对话", exact: true });
  await toggle.click();
  await capture.locator(".capture-history .queue-open").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await capture.locator(".queue-cover:visible").evaluate(el => el.offsetHeight), 58);
  await page.setViewportSize({ width: 300, height: 480 });
  const caption = capture.locator(".capture-history-foot small:visible");
  assert.equal(await caption.innerText(), "按对话保存在本地资料库，跨重启保留");
  assert.equal(await caption.getAttribute("title"), await caption.innerText());
  assert.equal(await caption.evaluate(el => getComputedStyle(el).textOverflow), "ellipsis");
  await noOverflow(f, ["#capture", ".capture-history-foot"]);
  const reads = await page.evaluate(() => window.calls.consumption);
  await clear.click();
  await toggle.waitFor({ state: "hidden" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await capture.locator(".capture-history > *").count(), 0);
  assert.ok(await capture.locator(".capture-tray").isHidden() && await clear.isHidden());
  assert.ok(await capture.locator(".capture-drop").evaluate(el => el === document.activeElement),
    "clearing current history must restore keyboard focus to drop zone");
  assert.deepEqual(await page.evaluate(() => window.historyClears),
    [{ action: "clearHistory", scope: "current", vaultEpoch: 1 }]);
  assert.deepEqual(await page.evaluate(() => [window.calls.consumption, window.calls.updateModelContext]),
    [reads, 0], "the receipt alone collapses history without polling or touching the draft");
}

async function checkClearAll(page, f, { dark }) {
  await f.click("#health-toggle");
  await f.waitForSelector(".health-more:enabled");
  const controls = f.locator("#health .health-history-clear");
  const cell = f.locator('.health-scroll tbody td[title="history.clear"]');
  assert.equal(await cell.count(), 0);
  const trigger = controls.getByRole("button", { name: "清空全部已发历史", exact: true });
  const cancel = controls.locator(".clear-history-cancel"), run = controls.locator(".clear-history-confirm-run");
  const note = controls.locator('#health-history-confirm-note[role=status][aria-atomic=true]');
  await trigger.scrollIntoViewIfNeeded();
  const before = await trigger.boundingBox();
  await trigger.dblclick();
  // The second click can select text in the note, but must never commit.
  assert.ok(await trigger.isHidden() && await cancel.isVisible());
  assert.equal(await page.evaluate(() => window.calls.manage), 0);
  assert.equal(await note.innerText(), "将清空所有对话的已发历史，此操作无法撤销。");
  const after = await run.boundingBox();
  assert.ok(after.y >= before.y + before.height || after.y + after.height <= before.y,
    "the destructive action must not occupy the trigger's hit area");
  await checkContrast(f, ".clear-history-confirm-run");
  await run.hover();
  await run.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  await checkContrast(f, ".clear-history-confirm-run");
  await cancel.click();
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
  assert.equal(await note.textContent(), "");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.ok(await cancel.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  assert.ok(await trigger.isVisible() && await trigger.evaluate(el => el === document.activeElement));
  assert.deepEqual(await page.evaluate(() => window.historyClears), []);
  await trigger.click();
  assert.ok(await cancel.evaluate(el => el === document.activeElement));
  if (dark) {
    // Rebinding labels should neither dismiss the prompt nor send a maintenance request.
    for (const [locale, label] of [["en-US", "Confirm clear"], ["zh-CN", "确认清空"]]) {
      await page.evaluate(locale => document.querySelector("iframe").contentWindow.postMessage({
        jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { locale },
      }, "*"), locale);
      await controls.getByRole("button", { name: label }).waitFor();
      assert.ok(await cancel.evaluate(el => el === document.activeElement));
    }
  }
  assert.deepEqual(await page.evaluate(() => [window.calls.manage, window.calls.health, window.calls.logs]), [0, 1, 1]);
  await run.click();
  await cell.waitFor();
  assert.equal(await f.innerText("#toast"), "已发历史已清空");
  assert.deepEqual(await page.evaluate(() => window.historyClears),
    [{ action: "clearHistory", scope: "all", vaultEpoch: 1 }]);
  assert.deepEqual(await page.evaluate(() => [window.calls.health, window.calls.logs]), [2, 2]);
  assert.equal(await controls.locator('.clear-result[data-tone="ok"]:visible').innerText(),
    "已发历史已清空 · 已清理 2 个对话、7 条记录。");
  await f.selectOption(".health-event", "history.clear");
  assert.equal(await f.locator(".health-scroll tbody tr").count(), 1);
  assert.match(await cell.innerText(), /^清理已发历史/);
  assert.equal(await f.innerText(".health-scroll tbody .health-result"), "成功");
}

async function checkToolbar(page, f, { aux }) {
  if (!aux) {
    await openHost(f);
    await openCard(f.locator(".folder").first());
  }
  const tile = f.locator("#images .tile:not(.folder)").first();
  await tile.waitFor();
  const query = f.locator("#query"), open = f.locator("#search-open"), close = f.locator("#search-close");
  const expanded = async visible => {
    assert.equal(await open.getAttribute("aria-expanded"), String(visible));
    assert.equal(await f.getAttribute("#tools", "data-search-open"), visible ? "true" : null);
    assert.equal(await close.isVisible(), visible);
    assert.equal(await query.isVisible(), visible);
    assert.equal(await open.isVisible(), !visible);
    assert.equal(await f.isVisible("#scope"), !visible);
    assert.equal(await f.isVisible("#layout"), !visible);
    assert.equal(await f.isVisible("#filter-toggle"), !visible);
    assert.ok(await f.isVisible(visible ? "#query:focus" : "#search-open:focus"));
    if (visible) {
      assert.equal((await f.locator("#search-box").boundingBox()).width, (await f.locator("#tools").boundingBox()).width);
      assert.ok(await f.isVisible('#search-close[data-icon="arrow-left"] > svg'));
      const arrow = await close.boundingBox();
      assert.ok(arrow.width >= 28 && arrow.height >= 30 && arrow.x + arrow.width < (await query.boundingBox()).x);
    }
    await noOverflow(f, ["#tools", "#trail", "#gallery"]);
  };
  // Exercise exact container widths in addition to the real viewport matrix.
  for (const width of [300, 360, 439, 440, 629, 779, 780]) {
    await pinWidth(f, "#gallery", width);
    assert.equal(await open.isVisible(), width < 440);
    assert.equal(await query.isVisible(), width >= 440);
    assert.equal(await f.isVisible("#sorting"), width >= 780);
    await noOverflow(f, ["#tools", "#trail", "#gallery"]);
    if (width < 780) {
      await f.click("#filter-toggle");
      assert.ok(await f.isVisible("#sorting") && await f.isVisible("#filters"));
      await noOverflow(f, ["#facets", "#filters"]);
      await page.keyboard.press("Escape");
    }
  }
  await pinWidth(f, "#gallery", 440);
  await query.fill("Committed");
  await query.press("Enter");
  await page.waitForFunction(() => window.lastList.query === "Committed");
  await f.click("#filter-toggle");
  await f.check("#deep");
  await page.waitForFunction(() => window.lastList.searchIn === "all");
  await f.waitForSelector(".tile-hit");
  await query.fill("Unsubmitted");
  assert.ok(await f.isVisible("#query:focus"));
  await pinWidth(f, "#gallery", 439);
  await close.waitFor();
  await expanded(true);
  await query.press("Shift+Tab");
  assert.ok(await f.isVisible("#search-close:focus-visible"));
  await pinWidth(f, "#gallery", 440);
  assert.ok(await f.isVisible("#query:focus"));
  assert.equal(await query.inputValue(), "Unsubmitted");
  assert.equal(await open.getAttribute("aria-expanded"), "false");
  await pinWidth(f, "#gallery");
  await page.setViewportSize({ width: 360, height: 800 });
  await close.waitFor();
  await expanded(true);
  await query.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  assert.equal(await query.inputValue(), "Unsubmitted");
  await query.press("Escape");
  await expanded(false);
  assert.ok(await f.isVisible("#search-open.active"));
  assert.equal(await query.inputValue(), "Committed");
  await page.keyboard.press("/");
  await expanded(true);
  await query.fill("Discard");
  await close.click();
  await expanded(false);
  assert.equal(await query.inputValue(), "Committed");
  await f.click("#filter-toggle");
  await page.keyboard.press("Control+f");
  await expanded(true);
  assert.ok(await f.isHidden("#filters"));
  await query.fill("Submitted");
  await f.click("#run-search");
  await page.waitForFunction(() => window.lastList.query === "Submitted");
  // Click Edge's native cancel glyph on the right; only the left arrow should close the row.
  await query.focus();
  const input = await query.boundingBox();
  await page.mouse.click(input.x + input.width - 8, input.y + input.height / 2);
  assert.equal(await query.inputValue(), "");
  await expanded(true);
  await query.press("Enter");
  await page.waitForFunction(() => !window.lastList.query && !window.lastList.searchIn);
  await query.evaluate(el => el.blur());
  await open.waitFor();
  assert.equal(await f.locator("#search-open.active").count(), 0);
  await open.click();
  await expanded(true);
  await close.click();
  await expanded(false);
  // A committed quick delete retires the opener and all gallery cards.
  // Verify that the replacement focus reaches the *visible* input at 360px.
  const scratch = f.locator('.tile[data-id="' + "3".padStart(64, "0") + '"]');
  await scratch.hover();
  await scratch.locator('.tile-actions [aria-haspopup="dialog"]').click();
  await f.click(".delete-confirm");
  await scratch.waitFor({ state: "detached" });
  await tile.waitFor();
  await expanded(true);
  assert.equal(await page.evaluate(() => window.calls.manage), 2);
}

async function checkView(f, current, backend = true) {
  const labels = await f.getAttribute("html", "lang") === "en"
    ? { original: "Original", roi: "Region", model: "Model view" }
    : { original: "原图", roi: "框选区域", model: "模型视角" };
  const buttons = await f.locator('.switch.viewer-views[role="group"] button:visible').evaluateAll(nodes =>
    nodes.map(el => [el.getAttribute("aria-label"), el.getAttribute("aria-pressed"), el.disabled]));
  assert.deepEqual(buttons, Object.keys(labels).filter(key => backend || key !== "roi")
    .map(key => [labels[key], String(key === current), false]));
  assert.equal(await f.getAttribute(".viewer-stage", "data-view"), current);
}

async function waitZoom(f, percent) {
  await f.waitForFunction(value => document.querySelector(".viewer-reading").textContent === value, percent);
}

// Resize the actual host iframe, not just the outer page. The two orders
// exercise delayed list data and image decode independently of layout.
async function checkColdMount(cold) {
  const context = await offlineContext(1280, 937), page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const observation = { x: 80, y: 40, w: 120, h: 60 };
  const layoutFirst = cold === "layout-first";
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(host, { source: html, aux: true, cold, markRegions: [observation] });
    await page.waitForFunction(() => window.calls.list === 1);
    const f = page.frames()[1], tile = f.locator(".tile").first();
    const resize = async (width, height = 937) => {
      await page.locator("iframe").evaluate((frame, [w, h]) => {
        frame.style.width = w + "px";
        frame.style.height = h + "px";
        return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      }, [width, height]);
      assert.deepEqual(await f.evaluate(() => [innerWidth, innerHeight]), [width, height]);
      if (width && height) await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const restore = async () => {
      await resize(0, 0);
      await resize(1280);
    };
    assert.deepEqual(await page.evaluate(() => window.order.slice(0, 6)), [
      "ui/initialize", "ui/notifications/initialized", "iris_app_open", "iris_app_settings", "iris_app_consumption", "iris_app_list",
    ]);
    assert.equal(await f.getAttribute("body", "data-surface"), "aux_pane");
    assert.equal(await f.locator("#health > *").count(), 0);
    if (!layoutFirst) await tile.waitFor({ state: "attached" });
    await resize(0, 0);
    await resize(0);
    await resize(360);
    if (layoutFirst) await page.evaluate(() => window.releaseList());
    await tile.locator("img").waitFor();
    assert.equal(await f.textContent("#crumbs"), "资料库›Codex›当前对话");
    assert.ok(await f.isVisible("#search-open"));
    await resize(1280);
    await restore();
    assert.ok(await f.isVisible("#query"));
    assert.ok(await f.locator("body").evaluate(el => el.classList.contains("fixed")));
    assert.deepEqual(await page.evaluate(() => [window.calls.open, window.calls.list]), [1, 1]);

    // Enter the Viewer programmatically while the iframe is still invisible.
    await resize(0, 0);
    await tile.locator(".tile-open").dispatchEvent("dblclick");
    const stage = f.locator(".viewer-stage"), image = stage.locator("img");
    await stage.waitFor({ state: "attached" });
    if (layoutFirst) await page.waitForFunction(() => !!window.releasePreview);
    else await image.waitFor({ state: "attached" });
    await resize(0);
    assert.equal(await f.textContent(".viewer-reading"), "");
    await resize(360);
    if (layoutFirst) await page.evaluate(() => window.releasePreview());
    await image.waitFor();
    const checkMark = async () => {
      const [img, mark] = await stage.evaluate(el => ["img", ".viewer-mark"].map(s => el.querySelector(s).getBoundingClientRect().toJSON()));
      const z = img.width / 640;
      assert.ok(z > 0 && Number.isFinite(z));
      for (const k of ["x", "y", "width", "height"]) {
        const actual = k === "x" || k === "y" ? mark[k] - img[k] : mark[k];
        assert.ok(Math.abs(actual - observation[k[0]] * z) < .1, cold + " observation " + k + " " + JSON.stringify({ img, mark }));
      }
    };
    await checkMark();
    await resize(1280);
    await waitZoom(f, "100%");
    await checkMark();
    await f.click('.viewer-toolbar [aria-label="放大"]');
    await waitZoom(f, "125%");
    const box = await stage.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 38, y + 24, { steps: 4 });
    await page.mouse.up();
    await f.click('.viewer-views [aria-label="框选区域"]');
    const before = await image.boundingBox();
    assert.ok(Math.abs(before.x + before.width / 2 - x - 38) < 1);
    const select = async () => {
      const x = Math.round(before.x + 300), y = Math.round(before.y + 150);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 100, y + 75, { steps: 5 });
      await page.mouse.up();
      const left = Math.floor((x - before.x) / 1.25), top = Math.floor((y - before.y) / 1.25);
      const w = Math.ceil((x + 100 - before.x) / 1.25) - left, h = Math.ceil((y + 75 - before.y) / 1.25) - top;
      await f.waitForFunction(text => document.querySelector(".viewer-status").textContent === text,
        "选区 (" + left + ", " + top + ") · " + w + " × " + h);
      await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    await select();
    const outline = await f.locator(".viewer-outline").boundingBox();
    await resize(0, 0);
    await stage.dispatchEvent("wheel", { deltaY: -240 });
    await resize(1280);
    await waitZoom(f, "125%");
    assert.deepEqual(await image.boundingBox(), before);
    assert.deepEqual(await f.locator(".viewer-outline").boundingBox(), outline);
    await checkMark();
    await select();
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.release.push({ tag: "cold-mount-" + cold });
    console.log("Codex cold mount", cold, "Gallery + Viewer, observation, ROI and pan/zoom");
  } catch (error) {
    console.error(cold, errors, await page.evaluate(() => [window.order.slice(0, 12), window.failures]));
    throw error;
  } finally { await closeOffline(context); }
}

async function checkCanvas(page, f) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { stage, image, button, paint } = await openModel(f);
  await image.waitFor();
  await waitZoom(f, "100%");
  await checkView(f, "original");
  const box = await stage.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const marks = stage.locator(".viewer-mark"), full = marks.first(), badge = marks.nth(1).locator("span");
  const small = stage.locator('.viewer-mark[data-small="true"]'), cards = f.locator(".viewer-card");
  assert.equal(await button("观察框").getAttribute("aria-pressed"), "true");
  const rect = await full.boundingBox();
  assert.equal(rect.width, 640);
  // Real hit tests: the full-image button must not swallow the center or the painted border.
  for (const px of [x, rect.x + 1]) {
    assert.ok(await stage.evaluate((el, [x, y]) => document.elementFromPoint(x, y) === el, [px, y]));
    await page.mouse.dblclick(px, y);
    await waitZoom(f, "200%");
    await page.mouse.dblclick(px, y);
    await waitZoom(f, "100%");
  }
  const hit = await badge.boundingBox();
  assert.ok(hit.width >= 24 && hit.height >= 24);
  await page.mouse.move(hit.x - 30, hit.y + 12);
  await page.mouse.down();
  await page.mouse.move(hit.x + hit.width + 30, hit.y + 12, { steps: 6 });
  await page.mouse.up();
  await paint();
  assert.ok((await full.boundingBox()).x > rect.x);
  assert.equal(await f.locator('.viewer-card[aria-pressed="true"]').count(), 0);
  await button("适应窗口").click();
  await paint();
  await badge.click();
  assert.equal(await cards.nth(1).getAttribute("aria-pressed"), "true");
  await badge.dblclick();
  await paint();
  assert.equal(await f.innerText(".viewer-reading"), "100%");
  assert.ok(await small.locator("span").isHidden());
  await small.click();
  assert.equal(await cards.nth(2).getAttribute("aria-pressed"), "true");
  await paint();
  await stage.focus();
  await page.keyboard.press("Tab");
  await paint();
  assert.ok(await full.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el.firstChild).outlineWidth === "2px"));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await paint();
  assert.ok(await small.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineWidth === "2px"));
  await button("取消选区").click();
  await paint();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.mouse.move(x + 80, y);
  await image.evaluate(el => {
    window.framesSeen = [];
    const observer = new MutationObserver(() => window.framesSeen.push(el.getBoundingClientRect().width));
    observer.observe(el, { attributes: true, attributeFilter: ["style"] });
  });
  const zoom = async (act, ratio) => {
    await f.evaluate(() => { window.framesSeen.length = 0; });
    const initial = (await image.boundingBox()).width;
    await act();
    const target = 640 * ratio;
    await f.waitForFunction(width => Math.abs(window.framesSeen.at(-1) - width) < 0.01, target);
    const frames = await f.evaluate(() => window.framesSeen);
    assert.ok(frames.some(w => w > Math.min(initial, target) && w < Math.max(initial, target)),
      "zoom must include intermediate frames: " + frames);
    const result = await image.boundingBox();
    if (ratio !== 1) assert.ok(Math.abs(result.x + 400 * ratio - (x + 80)) < 2, "cursor anchor moved");
  };
  await zoom(() => page.mouse.wheel(0, -120), Math.exp(120 * 0.0022));
  await zoom(() => page.mouse.dblclick(x + 80, y), 1);
  await zoom(() => page.mouse.dblclick(x + 80, y), 2);
  await zoom(() => button("适应窗口").click(), 1);
  await page.keyboard.down("Shift");
  await page.mouse.move(x - 60, y - 40);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 40, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  const mask = stage.locator(".viewer-mask"), outline = stage.locator(".viewer-outline");
  await mask.waitFor();
  await checkView(f, "roi");
  await page.mouse.dblclick(x, y);
  await paint();
  assert.equal(await f.innerText(".viewer-reading"), "100%");
  await page.mouse.move(x + 60, y + 40);
  assert.ok(await mask.evaluate(el => {
    const css = getComputedStyle(el), parent = el.parentElement;
    return css.clipPath.startsWith("polygon(evenodd,") && css.pointerEvents === "none" &&
      el.offsetWidth === parent.clientWidth && el.offsetHeight === parent.clientHeight &&
      getComputedStyle(parent.querySelector(".viewer-outline")).backgroundColor === "rgba(0, 0, 0, 0)";
  }));
  const before = await outline.boundingBox(), status = await f.innerText(".viewer-status");
  await page.keyboard.down("Space");
  assert.equal(await stage.getAttribute("data-pan-hold"), "true");
  await page.mouse.down();
  await page.keyboard.up("Space");
  await page.mouse.move(x + 90, y + 40, { steps: 3 });
  await page.mouse.up();
  await paint();
  assert.equal(await f.innerText(".viewer-status"), status);
  assert.ok(Math.abs((await outline.boundingBox()).x - before.x - 30) < 1);
  assert.notEqual(await stage.getAttribute("data-pan-hold"), "true");
  await button("模型视角").click();
  await f.waitForSelector(".viewer-model .viewer-tag");
  await checkView(f, "model");
  assert.ok(await mask.isHidden());
  for (const [view, selected] of [["roi", true], ["roi", false], ["original", false]]) {
    await page.keyboard.press("Escape");
    await checkView(f, view);
    await paint();
    assert.equal(await mask.isVisible(), selected);
    assert.equal(await outline.isVisible(), selected);
  }
  assert.ok(await mask.isHidden());
  await page.keyboard.press("Escape");
  await f.waitForSelector("#gallery");
}

async function openModel(f, en = false) {
  const tile = f.locator("#images .tile:not(.folder)").first();
  await tile.hover();
  await tile.getByRole("button", { name: en ? "View details" : "查看详情", exact: true }).click();
  const stage = f.locator(".viewer-stage"), image = stage.locator("img:visible");
  const button = name => f.getByRole("button", { name, exact: true });
  const toggle = button(en ? "Model view" : "模型视角"), strip = f.locator(".viewer-model"), prompt = strip.locator("pre");
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await stage.waitFor();
  return { stage, image, button, toggle, strip, prompt, paint };
}

async function checkModel(page, f, { model, metadataOnly }) {
  const { stage, image, button, toggle, strip, prompt, paint } = await openModel(f);
  if (metadataOnly) {
    await checkView(f, "original", false);
    assert.match(await stage.locator(".viewer-hint").innerText(), /超出预览范围/);
    assert.ok(await f.isVisible(".viewer-card") && await f.isHidden(".viewer-marks"));
    await toggle.click();
    await prompt.waitFor();
    assert.match(await strip.innerText(), /仅提供路径与元数据/);
    assert.ok(await image.isHidden() && await f.isHidden(".viewer-marks"));
    await checkView(f, "model", false);
    await button("原图").click();
    await checkView(f, "original", false);
    assert.ok(await strip.isHidden() && await stage.locator(".viewer-hint").isVisible());
    assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
    return;
  }
  await image.waitFor();
  const original = await image.getAttribute("src");
  assert.ok(await strip.isHidden());
  await checkView(f, "original", model !== "unsupported");
  if (model !== "unsupported") await button("框选区域").click();
  await toggle.click();
  await prompt.waitFor();
  await paint();
  await checkView(f, "model", model !== "unsupported");
  await toggle.click();
  assert.ok(await strip.isVisible(), "active view must be idempotent");
  const routes = {
    direct: ["原图直读 · 模型直接无损查看", "640×360"],
    single: ["单图概览", "320×180"],
    fold: ["折叠概览 · 3段", "320×180"],
    unsupported: ["不支持像素裁切 · 仅提供路径与元数据", "640×360"],
  };
  assert.deepEqual(await strip.locator(".viewer-tag").allTextContents(), routes[model]);
  await noOverflow(f, [".viewer-model", ".viewer-model .viewer-anchors"]);
  assert.match(await prompt.evaluate(el => getComputedStyle(el).fontFamily), /monospace/i);
  const full = await prompt.textContent(), sha = "1".padStart(64, "0");
  assert.ok(full.includes("[agy-iris] Original image 640×360.\nref=" + sha + "\nUse iris_inspect"));
  const rendered = model === "single" || model === "fold";
  assert.equal(await image.getAttribute("src") !== original, rendered);
  await f.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { window.copied = text; } } });
  });
  const copy = async () => {
    await button("复制文本").click();
    const value = await prompt.textContent();
    assert.equal(await f.evaluate(() => window.copied), value.slice(value.indexOf("\n") + 1));
  };
  if (model === "direct") {
    // Inspect the live prompt twice *before* pointerup, in original pixels.
    const box = await image.boundingBox();
    await page.mouse.move(box.x + 100, box.y + 60);
    await page.mouse.down();
    const drag = async (x, y) => {
      await page.mouse.move(box.x + x, box.y + y, { steps: 3 });
      const text = await prompt.textContent();
      assert.ok(text.includes("ref=" + sha + "\niris_crop boxes="));
      const [region] = JSON.parse(text.split("boxes=")[1]);
      await paint();
      assert.equal(await f.innerText(".viewer-status"), `选区 (${region.x}, ${region.y}) · ${region.w} × ${region.h}`);
      return region;
    };
    const a = await drag(180, 120), b = await drag(290, 200);
    await page.mouse.up();
    assert.ok(a.x === b.x && a.y === b.y && a.w < b.w && a.h < b.h);
    await copy();
    await button("取消选区").click();
    assert.equal(await prompt.textContent(), full);
    await checkView(f, "model");
  } else if (rendered) {
    // An overview has its own pixel space. Only original-coordinate
    // observations, not gestures on the mosaic, can change this ROI.
    assert.ok(await button("框选区域").isEnabled() && await f.isHidden(".viewer-marks"));
    const cards = f.locator(".viewer-card");
    await cards.first().click();
    assert.ok((await prompt.textContent()).endsWith('iris_crop boxes=[{"x":80,"y":40,"w":120,"h":60}]'));
    await copy();
    await cards.nth(1).click();
    assert.equal(await prompt.textContent(), full);
  } else await copy();
  await page.keyboard.press("Escape");
  await paint();
  await checkView(f, model === "unsupported" ? "original" : "roi", model !== "unsupported");
  assert.ok(await strip.isHidden() && await f.isHidden(".viewer-outline"));
  assert.equal(await image.getAttribute("src"), original);
  if (model !== "unsupported") {
    assert.equal(await stage.getAttribute("data-mode"), "box");
    assert.ok(await button("框选区域").isEnabled() && await f.isVisible(".viewer-marks"));
  }
  assert.deepEqual(await page.evaluate(() => window.modelRequests.map(a => [a.sha256, a.tier, a.offset])), [[sha, "model", 0]]);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
}

async function checkOverviewFocus(page, f) {
  const { image, button, toggle, strip } = await openModel(f);
  const sha = "1".padStart(64, "0"), roi = { x: 80, y: 40, w: 120, h: 60 };
  const cards = f.locator(".viewer-card");
  await image.waitFor();
  await button("加入整图").click();
  await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  await cards.first().click();
  await toggle.click();
  await strip.locator(".viewer-tag").first().waitFor();
  assert.deepEqual(await strip.locator(".viewer-tag").allTextContents(),
    ["概览 + 1 处 1:1", "320×180"]);
  await button("加入选区").click();
  await page.waitForFunction(() => window.draft?.length === 2);
  const [full, part] = await page.evaluate(() => window.draft.map(item => item.text));
  assert.match(full, /Packed overview-focus group 1/);
  assert.ok(full.endsWith("iris_overview ref=" + sha + " focusBoxes=" + JSON.stringify([roi])));
  assert.ok(part.endsWith("ref=" + sha + "\nbox=" + JSON.stringify(roi)));
  await cards.nth(1).click();
  await f.waitForSelector(".viewer-model:not([aria-busy=true])");
  assert.equal(await strip.locator(".viewer-tag").first().innerText(), "单图概览");
  await button("原图").click();
  await strip.waitFor({ state: "hidden" });
  await checkView(f, "original");
  assert.deepEqual(await page.evaluate(() => window.modelRequests.map(a => [a.sha256, a.tier, a.offset, a.focusBoxes])),
    [[sha, "model", 0, [roi]], [sha, "model", 0, undefined]]);
}

async function checkPackedSheet(page, f) {
  const tiles = f.locator("#images .tile:not(.folder)");
  const refs = ["2", "1"].map(n => n.padStart(64, "0"));
  for (const i of [1, 0]) {
    await toggleQueue(tiles.nth(i));
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  }
  const texts = await page.evaluate(() => window.draft.map(item => item.text));
  assert.equal(texts.length, 2);
  assert.ok(texts[0].endsWith("iris_sheet refs=" + JSON.stringify(refs) + ' grid="pack"'));
  assert.ok(texts[1].endsWith("ref=" + refs[1]));
  assert.doesNotMatch(texts[1], /iris_sheet/);
}

async function checkModelLayout(page, f) {
  const { stage, image, button, toggle, strip, prompt, paint } = await openModel(f);
  const collapse = button("展开或收起提示文本"), outline = f.locator(".viewer-outline");
  await image.waitFor();
  await button("100%").click();
  await waitZoom(f, "100%");
  await button("框选区域").click();
  await paint();
  // At 100% the bitmap extends past the stage. Draw a selection near
  // the bottom that the new header alone would otherwise fully clip.
  const before = await stage.boundingBox();
  const x = before.x + before.width / 2, y = before.y + before.height;
  await page.mouse.move(x + 70, y - 24);
  await page.mouse.down();
  await page.mouse.move(x + 110, y - 6, { steps: 3 });
  await page.mouse.up();
  await outline.waitFor();
  const original = await outline.boundingBox(), status = await f.innerText(".viewer-status");
  await toggle.click();
  await strip.locator(".viewer-tag").first().waitFor();
  await paint();
  assert.ok(await prompt.isHidden());
  assert.equal(await collapse.getAttribute("aria-expanded"), "false");
  const area = await stage.boundingBox(), moved = await outline.boundingBox();
  assert.ok(original.y >= area.y + area.height, "fixture must force the selection out of view");
  assert.ok(Math.abs(moved.x + moved.width / 2 - area.x - area.width / 2) <= 1 &&
    Math.abs(moved.y + moved.height / 2 - area.y - area.height / 2) <= 1, "selection was not centered");
  assert.equal(await f.innerText(".viewer-reading"), "100%");
  assert.equal(await f.innerText(".viewer-status"), status);
  await collapse.click();
  await prompt.waitFor();
  assert.equal(await collapse.getAttribute("aria-expanded"), "true");
  const boxes = [], sha = "1".padStart(64, "0");
  async function attach(n) {
    const preview = await prompt.textContent();
    assert.match(preview, /iris_crop boxes=/);
    assert.doesNotMatch(preview, /区域\d/);
    const body = preview.slice(preview.indexOf("\n") + 1);
    boxes.push(JSON.parse(body.split("boxes=")[1])[0]);
    await button("加入选区").click();
    await page.waitForFunction(n => window.draft?.length === n, n);
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
    const draft = await page.evaluate(() => window.draft), item = draft.at(-1);
    const label = item._meta["com.google.antigravity/ui"].label;
    assert.ok(label.endsWith("区域" + n));
    assert.equal(await prompt.textContent(), label + "\n" + body, "Viewer keeps the individual ROI preview");
    if (n === 1) assert.equal(item.text, body);
    else {
      assert.match(draft[0].text, /Packed crop group 1 \(1\/2,/);
      assert.ok(draft[0].text.endsWith("iris_crop ref=" + sha + " boxes=" + JSON.stringify(boxes)));
      assert.match(item.text, /Packed crop group 1 \(2\/2,/);
      assert.ok(item.text.endsWith("ref=" + sha + "\nbox=" + JSON.stringify(boxes[1])));
    }
  }
  await attach(1);
  await page.setViewportSize({ width: 360, height: 800 });
  await paint();
  // Horizontal scroll is necessary for the SHA, but all four lines
  // must fit above the scrollbar. Content changes and reopening reset it.
  async function scrollPrompt() {
    assert.equal(await prompt.evaluate(el => el.scrollHeight - el.clientHeight), 0);
    assert.ok(await prompt.evaluate(el => (el.scrollLeft = 80, el.scrollLeft > 0)));
  }
  await scrollPrompt();
  await collapse.click();
  await collapse.click();
  assert.equal(await prompt.evaluate(el => el.scrollLeft), 0);
  await scrollPrompt();
  await f.locator(".viewer-tabs [role=tab]").last().click();
  await f.locator(".viewer-card").first().click();
  await f.waitForSelector(".viewer-stage");
  assert.equal(await prompt.evaluate(el => el.scrollLeft), 0);
  assert.ok((await prompt.textContent()).endsWith('iris_crop boxes=[{"x":80,"y":40,"w":120,"h":60}]'));
  await attach(2);
  await button("返回图库").click();
  await f.waitForSelector(".queue-rail .queue-region");
  assert.deepEqual(await f.locator(".queue-rail .queue-region").allTextContents(), ["区域 1", "区域 2"]);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 2);
}

async function checkGuide(page, f, { aux, emptyVault, emptyThread }) {
  const dialog = f.locator("#onboarding-dialog[open]");
  const start = dialog.getByRole("button", { name: "开始使用" });
  const close = dialog.getByRole("button", { name: "关闭" });
  async function checkTrap() {
    await dialog.waitFor();
    assert.equal(await dialog.locator("li").count(), 3);
    assert.equal(await dialog.locator("li").nth(1).innerText(),
      "在辅栏中点卡片左上角加入整图，或在详情中框选局部，按 1:1 发给模型。");
    assert.ok(await start.evaluate(el => el === document.activeElement));
    for (const key of ["Tab", "Shift+Tab"]) for (const target of [close, start]) {
      await page.keyboard.press(key);
      assert.ok(await target.evaluate(el => el === document.activeElement), key + " escaped the guide");
    }
  }
  assert.equal(await page.evaluate(() => window.savedSettings.onboardingDismissed), false);
  if (emptyVault || emptyThread) {
    // An empty thread is not proof of an empty vault.
    await page.waitForFunction(() => window.lastList.scope === "all" && window.lastList.limit === 1);
  }
  if (emptyVault) {
    await checkTrap();
    await start.click();
    await page.waitForFunction(() => window.savedSettings.onboardingDismissed === true);
    assert.deepEqual(await page.evaluate(() => window.settingsWrites), [
      { action: "update", expectedRevision: 1, onboardingDismissed: true, vaultEpoch: 1 },
    ]);
    const reads = await page.evaluate(() => {
      const frame = document.querySelector("iframe");
      frame.srcdoc = frame.srcdoc;
      return window.calls.list;
    });
    await page.waitForFunction(n => window.calls.list > n, reads);
    await f.waitForSelector("#empty");
  }
  await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await dialog.isHidden());
  await f.click("#settings-toggle");
  await f.waitForSelector("#settings-back:enabled");
  await checkSettingsTab(f, "display");
  await f.getByRole("button", { name: "重新查看使用引导" }).click();
  await checkTrap();
  assert.equal(await dialog.locator("h2").innerText(), "欢迎使用 IRIS Vault");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.ok(await f.isVisible("#settings"));
  assert.equal(await page.evaluate(() => window.settingsWrites.length), emptyVault ? 1 : 0);
  if (!aux) {
    for (const [id, value] of [["hover-dwell", "200"], ["grid-size-global", "large"], ["grid-size-aux", "small"],
      ["show-seconds", "false"], ["locale", "en"]]) {
      const control = f.locator("#" + id);
      await control.focus();
      await control.selectOption(value);
      await f.waitForSelector("#" + id + ":enabled");
      assert.equal(await control.inputValue(), value);
      assert.ok(await control.evaluate(el => el === document.activeElement), id + " lost focus during save");
    }
    assert.equal(await page.evaluate(() => window.settingsWrites.length), 5);
    await f.click("#replay-guide");
    assert.match(await dialog.locator("li").nth(1).innerText(), /^In the side panel,/);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
}

// Pin the actual query container: viewport padding is fluid on the global surface.
async function pinWidth(f, selector, width) {
  const actual = await f.locator(selector).evaluate(async (el, w) => {
    el.style.width = w ? w + "px" : "";
    // Wait for the new container size, not the previous frame's layout.
    const until = performance.now() + 2000;
    while (w && el.getBoundingClientRect().width !== w && performance.now() < until) {
      await new Promise(done => requestAnimationFrame(done));
    }
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return el.getBoundingClientRect().width;
  }, width);
  if (width) assert.equal(actual, width);
}

function workspaceShot(page, name, locale) {
  const { width, height } = page.viewportSize();
  return page.screenshot({ path: join(out, name + "-" + width + "x" + height + "-" + locale + ".png"), animations: "disabled" });
}

async function checkContrast(f, selector, minimum = 4.5) {
  const ratio = await f.locator(selector).evaluate(el => {
    const luminance = color => {
      const [r, g, b] = color.match(/\d+/g).map(channel => {
        const n = Number(channel) / 255;
        return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
      });
      return r * .2126 + g * .7152 + b * .0722;
    };
    const css = getComputedStyle(el), a = luminance(css.color);
    const b = luminance(css.backgroundColor === "rgba(0, 0, 0, 0)"
      ? getComputedStyle(el.parentElement).backgroundColor : css.backgroundColor);
    return css.opacity === "1" && (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  });
  assert.ok(ratio >= minimum, selector + " contrast " + ratio);
}

async function checkClarityGrid(page, f) {
  await f.selectOption("#grid-size-aux", "auto-4l");
  await f.waitForSelector("#grid-size-aux:enabled");
  assert.deepEqual(await page.evaluate(() => window.settingsWrites),
    [{ action: "update", expectedRevision: 1, gridSizeAux: "auto-4l", vaultEpoch: 1 }]);
  await f.click("#settings-back");
  await f.waitForSelector("body[data-card-size=auto-4l] #images[data-layout=grid] .tile");
  const grid = f.locator("#images");
  const gutter = await f.evaluate(() => innerWidth - document.querySelector("#images").clientWidth);
  const check = async (width, columns, card) => {
    await page.setViewportSize({ width, height: 800 });
    const dimensions = await grid.evaluate(el => {
      const first = el.querySelector(".tile");
      return [getComputedStyle(el).gridTemplateColumns.split(" ").length, first.offsetWidth,
        first.querySelector(".tile-actions button").offsetWidth];
    });
    assert.deepEqual(dimensions, [columns, card, card === 156 ? 24 : 30], "4L at " + width);
  };
  await check(629, 2, 220);
  await check(1024, 4, 220);
  await check(360, ...(360 - gutter < 324 ? [1, 220] : [2, 156]));
  const tiers = [[0, 1, 220], [324, 2, 156], [380, 2, 184], [452, 2, 220],
    [684, 3, 220], [916, 4, 220], [1148, 5, 220]];
  for (const [i, [start, count, card]] of tiers.entries()) {
    if (!i) continue;
    await check(start + gutter - 1, ...tiers[i - 1].slice(1));
    await check(start + gutter, count, card);
    assert.equal((await grid.boundingBox()).width, start);
  }
}

async function checkSettingsTab(f, active) {
  const names = ["display", "vault", "cache"];
  const state = await f.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const header = rect("#settings > .workspace-header"), workspace = rect(".settings-workspace");
    const nav = rect("#settings-nav[role=tablist]"), content = rect("#settings-content");
    const card = rect("#settings-content > [role=tabpanel]:not([hidden])");
    const tabs = [...document.querySelectorAll("#settings-nav [role=tab]")];
    const panels = [...document.querySelectorAll("#settings-content > [role=tabpanel]")];
    const aligned = [header, content].every(el => el.x === workspace.x && el.width === workspace.width) &&
      nav.x === workspace.x && nav.width <= workspace.width &&
      card.x === workspace.x && Math.round(card.width) === document.getElementById("settings-content").clientWidth;
    const widths = tabs.map(el => el.getBoundingClientRect().width);
    const sized = workspace.width > 420 ? nav.width < workspace.width :
      nav.width === workspace.width && Math.max(...widths) - Math.min(...widths) < 1;
    return {
      aligned, sized, stacked: nav.bottom < content.top && tabs.every(el => el.offsetTop === tabs[0].offsetTop),
      tabs: tabs.map(el => [el.id, el.getAttribute("aria-controls"), el.getAttribute("aria-selected"), el.tabIndex]),
      panels: panels.map(el => [el.id, el.getAttribute("aria-labelledby"), el.hidden]),
    };
  });
  assert.deepEqual(state, {
    aligned: true, sized: true, stacked: true,
    tabs: names.map(name => ["settings-nav-" + name, "settings-" + name, String(name === active), name === active ? 0 : -1]),
    panels: names.map(name => ["settings-" + name, "settings-nav-" + name, name !== active]),
  });
}

async function checkPreferences(page, f, { aux, locale, dark }) {
  const content = f.locator("#settings-content");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await f.getAttribute("html", "data-theme"), dark ? "dark" : "light");
  if (!aux) await page.evaluate(() => Object.assign(window.savedSettings, {
    vaultOverridden: true, vaultSource: "explicit", vaultError: "CONFIG_LOCK_RECOVERY",
  }));
  const open = async () => {
    await f.click("#settings-toggle");
    await f.waitForSelector("#settings-back:enabled");
    assert.ok(await f.isHidden("#refresh") && await f.isDisabled("#refresh"));
    await checkSettingsTab(f, "display");
  };
  await open();
  assert.equal(await f.locator("#settings-aux-jump").count(), 0);
  const workspace = await f.locator(".settings-workspace").boundingBox();
  assert.equal(workspace.width, 820);
  assert.ok(Math.abs(workspace.x * 2 + workspace.width - 1440) <= 1);
  for (const width of [821, 820, 421, 420]) {
    await pinWidth(f, "#settings", width);
    await checkSettingsTab(f, "display");
  }
  await pinWidth(f, "#settings");
  await page.setViewportSize({ width: 629, height: 800 });
  if (aux) await workspaceShot(page, "aux-display", locale);
  await f.focus("#settings-nav-display");
  for (const id of ["locale", "hover-dwell", "grid-size-global", "grid-size-aux", "show-seconds", "replay-guide"]) {
    await page.keyboard.press("Tab");
    assert.equal(await f.evaluate(() => document.activeElement.id), id);
  }
  await f.focus("#settings-nav-display");
  for (const [key, name] of [["ArrowLeft", "cache"], ["Home", "display"], ["End", "cache"],
    ["ArrowRight", "display"], ["ArrowRight", "vault"]]) {
    await page.keyboard.press(key);
    await checkSettingsTab(f, name);
    assert.ok(await f.isVisible("#settings-nav-" + name + ":focus"));
    if (name === "cache") assert.equal(await f.isVisible("#settings-health"), !aux);
    if (!aux) assert.ok(await f.isVisible("#settings-content > #settings-status[data-tone=error]"));
  }
  if (!aux) {
    assert.ok(await f.isVisible("#vault-override") && await f.isVisible(".vault-current-card"));
    await checkContrast(f, "#vault-override");
    assert.ok(await f.isHidden("#vault-switch-form") && await f.isHidden("#vault-blocked"));
    assert.ok(await f.locator("#vault-dir[data-overridden=true]").evaluate(el => el.readOnly));
    assert.ok(await f.isDisabled("#vault-switch") && await f.isDisabled("#vault-preview"));
    await page.keyboard.press("Tab");
    assert.ok(await f.isVisible("#vault-copy:focus"));
  } else {
    assert.equal(await f.locator("#health > *").count(), 0);
    assert.ok(await f.isVisible("#vault-switch-form") && await f.isHidden("#vault-override"));
    await checkContrast(f, "#vault-switch:disabled");
  }
  await mockClipboard(f);
  await f.click("#vault-copy");
  assert.equal(await f.evaluate(() => window.copied), "/fixture/vault");
  await f.evaluate(() => { window.deny = true; });
  await f.click("#vault-copy");
  const dialog = f.locator(".copy-dialog[open]");
  assert.equal(await dialog.locator("textarea").inputValue(), "/fixture/vault");
  await dialog.locator("button").click();
  await dialog.waitFor({ state: "detached" });

  await f.click("#settings-nav-display");
  assert.equal(await f.locator(".setting-row .setting-help").count(), 5);
  assert.deepEqual(await f.locator("#grid-size-aux option").evaluateAll(opts => opts.map(o => o.value)),
    ["medium", "auto-4l", "small", "large"]);
  for (const [width, height] of [[1024, 760], [760, 800], [629, 800], [460, 720], [300, 720]]) {
    await page.setViewportSize({ width, height });
    await checkSettingsTab(f, "display");
    await noOverflow(f, ["#settings", "#settings-content", "#settings-display", "#settings-nav"]);
    const row = f.locator(".setting-row").first();
    const help = await row.locator("small").boundingBox(), control = await row.locator("select").boundingBox();
    assert.ok(width <= 460 ? help.y + help.height <= control.y : help.x + help.width <= control.x);
  }
  assert.ok(await f.locator("#settings-nav button").evaluateAll(buttons =>
    buttons.every(el => getComputedStyle(el).whiteSpace === "nowrap")));
  await f.click("#settings-nav-cache");
  assert.equal(await f.innerText("#settings-nav-cache"), locale === "en-US" ? "Cache" : "缓存");
  assert.equal(await f.innerText("#settings-cache h3"), locale === "en-US" ? "Cache & Storage" : "缓存与存储");
  assert.deepEqual(await f.locator("#settings-budget .cache-policy > div").evaluateAll(rows =>
    rows.map(row => getComputedStyle(row).borderTopWidth)), ["0px", "1px", "1px", "1px"]);
  await noOverflow(f, ["#settings-content", "#settings-cache", "#settings-budget .cache-policy"]);
  await f.click("#settings-nav-vault");
  await noOverflow(f, ["#settings-content", "#settings-vault", ".vault-path-box"]);
  if (aux) {
    const input = await f.locator("#vault-dir").boundingBox(), preview = await f.locator("#vault-preview").boundingBox();
    assert.ok(input.y + input.height < preview.y && input.width === preview.width);
    assert.equal(await f.locator("#vault-dir").evaluate(el => getComputedStyle(el).fontFamily), "monospace");
  } else assert.ok(await f.isHidden("#vault-switch-form"));
  await page.setViewportSize({ width: 300, height: 480 });
  await f.click("#settings-nav-display");
  const scroll = await content.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  assert.ok(scroll > 0);
  for (const key of ["Space", "Enter"]) {
    await page.keyboard.press(key);
    assert.equal(await content.evaluate(el => el.scrollTop), scroll);
  }
  await page.keyboard.press("ArrowRight");
  await checkSettingsTab(f, "vault");
  assert.equal(await content.evaluate(el => el.scrollTop), 0);
  await page.keyboard.press("Alt+ArrowLeft");
  await f.waitForSelector("#gallery");
  if (aux) {
    await open();
    await checkClarityGrid(page, f);
    await toggleQueue(f.locator(".tile").first());
    await f.waitForSelector('#capture[data-queued="true"]');
    await open();
    assert.equal(await content.evaluate(el => el.scrollTop), 0);
    assert.equal(await f.inputValue("#grid-size-aux"), "auto-4l");
    await f.click("#settings-nav-vault");
    assert.ok(await f.isVisible("#vault-blocked") && await f.isDisabled("#vault-preview") &&
      await f.isDisabled("#vault-switch") && await f.locator("#vault-dir[data-blocked=true]").evaluate(el =>
        el.readOnly && getComputedStyle(el).cursor === "default" &&
        getComputedStyle(el).backgroundColor === getComputedStyle(document.getElementById("settings-nav")).backgroundColor));
    assert.match(await f.innerText("#vault-blocked span"), locale === "en-US" ? /Clear queued images/ : /先清空待发送队列/);
    assert.equal(await f.innerText("#vault-blocked-back"), locale === "en-US" ? "Back to gallery" : "返回图库");
    await checkContrast(f, "#vault-blocked");
    await checkContrast(f, "#vault-blocked-back", 6);
    await page.setViewportSize({ width: 300, height: 720 });
    await noOverflow(f, ["#settings-content", "#settings-vault", "#vault-blocked"]);
    await f.click("#vault-blocked-back");
    await f.waitForSelector("#gallery");
    assert.ok(await f.isVisible('#capture[data-queued="true"]'));
    // Return to Settings before the host acknowledges clearing the queue.
    await page.evaluate(() => { window.holdQueueClear = true; });
    await f.click('#capture button[title="清空队列"], #capture button[title="Clear queue"]');
    await page.waitForFunction(() => !!window.finishQueueClear);
    await open();
    await f.click("#settings-nav-vault");
    await f.focus("#vault-blocked-back");
    await page.evaluate(() => window.finishQueueClear());
    await f.waitForSelector("#vault-dir:read-write:focus");
    assert.ok(await f.isHidden("#vault-blocked") && await f.isEnabled("#vault-preview"));
    // A fresh host snapshot can lock the form while the path still owns focus.
    await page.evaluate(() => Object.assign(window.savedSettings, { vaultOverridden: true, vaultSource: "env" }));
    await f.dispatchEvent("#hover-dwell", "change");
    await f.waitForSelector("#vault-copy:focus");
    assert.ok(await f.isHidden("#vault-switch-form") && await f.isVisible("#vault-override"));
    assert.equal(await f.locator("#health > *").count(), 0);
  }
  assert.deepEqual(await page.evaluate(() => [window.calls.health, window.calls.logs]), [0, 0]);
}

async function checkHealthLogs(page, f, { locale }) {
  const en = locale === "en-US";
  await page.evaluate(() => {
    window.auditFixture = { ok: false, errorCount: 2, errors: ["bad index", "bad note"] };
    window.summaryFixture = {
      cropsBytes: 320 * 1024 * 1024, cropSlots: { used: 90, limit: 120, protected: 30 },
      expiredUploads: 2, invalidUploads: 1, warnings: ["UPLOADS_NEED_ATTENTION"],
    };
    window.logCode = "VERY_LONG_FIXTURE_ERROR_CODE_FOR_LOG_LAYOUT";
  });
  await f.click("#health-toggle");
  await f.waitForSelector(".health-refresh:enabled");
  const overview = f.locator(".health-overview"), logs = f.locator(".health-scroll");
  for (const selector of ["#health-title", "#health-toggle"]) {
    assert.equal((await f.textContent(selector)).trim(), en ? "Health & Logs" : "健康与日志");
  }
  assert.ok(await overview.locator("h3").isHidden());
  assert.ok(await f.locator(".health-slot-note").evaluate(el => {
    const dot = getComputedStyle(el, "::before");
    return dot.width === "7px" && dot.height === "7px" &&
      dot.backgroundColor === getComputedStyle(document.querySelector(".health-protected")).backgroundColor;
  }));
  assert.ok(await overview.locator(".health-metrics").evaluate(el => el.lastElementChild.clientWidth === el.clientWidth));
  assert.equal(await f.getAttribute("#health", "data-tab"), "overview");
  assert.equal(await f.innerText(".health-tab-logs"), en ? "Activity log (102)" : "操作日志 (102)");
  assert.ok(await f.isHidden(".health-history-clear"), "legacy host cannot clear sent history");
  await checkContrast(f, ".health-notices[data-tone=notice]");
  assert.equal(await f.locator(".health-metrics [data-alert=error]").count(), 1);
  assert.equal(await f.locator(".health-metrics [data-alert=warning]").count(), 1);
  assert.match(await f.innerText(".health-cache"), /125%/);
  assert.deepEqual(await f.locator(".health-track").evaluateAll(tracks => tracks.map(track =>
    [...track.children].map(part => Math.round(100 * part.getBoundingClientRect().width / track.getBoundingClientRect().width)))),
  [[100], [25, 50], [0]]);
  await f.click(".health-verify");
  await f.waitForSelector(".health-report details[open]");
  assert.deepEqual(await f.locator(".health-report details").evaluateAll(list => list.map(el =>
    [el.open, el.querySelector("summary").textContent])), en ?
    [[true, "Errors (2)"], [false, "Warnings (18)"]] : [[true, "错误详情 (2)"], [false, "提醒详情 (18)"]]);
  await overview.evaluate(el => el.scrollTop = 123);
  await f.focus(".health-tab-overview");
  const switchByKey = async (key, tab) => {
    await page.keyboard.press(key);
    assert.equal(await f.getAttribute("#health", "data-tab"), tab);
    assert.equal(await f.getAttribute(".health-tabs :focus", "aria-selected"), "true");
    assert.equal(await logs.isVisible(), tab === "logs");
    assert.equal(await overview.isVisible(), tab === "overview");
  };
  await switchByKey("ArrowRight", "logs");
  await f.waitForSelector(".health-more:enabled");
  assert.ok(await f.isHidden(".health-history h3"));
  assert.equal(await f.getAttribute(".health-history", "aria-label"), en ? "Activity log" : "操作日志");
  assert.equal(await logs.locator("tbody tr").count(), 100);
  await logs.evaluate(el => el.scrollTop = 317);
  await switchByKey("ArrowLeft", "overview");
  assert.equal(await overview.evaluate(el => el.scrollTop), 123);
  await switchByKey("End", "logs");
  assert.equal(await logs.evaluate(el => el.scrollTop), 317);
  await switchByKey("Home", "overview");
  await f.click(".health-tab-logs");
  await f.click(".health-refresh");
  await f.waitForSelector(".health-more:enabled");
  assert.equal(await f.getAttribute("#health", "data-tab"), "logs");

  const search = f.locator(".health-search");
  assert.equal(await search.getAttribute("type"), "search");
  await search.fill(en ? "#ABCD  PREWARM fold error_code" : "#ABCD  预热 折叠 error_code");
  assert.equal(await logs.locator("tbody tr").count(), 1);
  assert.equal(await logs.locator(".health-log-part").count(), 4);
  await search.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert.ok(await search.evaluate(el => el === document.activeElement));
  assert.equal(await logs.locator("tbody tr").count(), 100);
  assert.deepEqual(await page.evaluate(() => [window.calls.health, window.calls.logs]), [3, 2]);

  const checkLayout = async (split, cards, compactFilters) => {
    assert.equal(await f.isVisible(".health-tabs"), !split);
    assert.equal(await overview.isVisible(), split);
    assert.equal(await f.isVisible(".health-history h3"), split);
    assert.equal(await overview.locator("h3").isVisible(), split);
    assert.ok(await search.isVisible());
    await noOverflow(f, ["#health", ".health-history", ".health-scroll", ".health-filters"]);
    assert.equal(await logs.locator("tbody tr").first().evaluate(el => getComputedStyle(el).display === "grid"), cards);
    assert.equal(await f.locator(".health-filters").evaluate(el => getComputedStyle(el).display === "grid"), compactFilters);
    if (split) {
      const left = await overview.boundingBox(), right = await f.locator(".health-history").boundingBox();
      assert.ok(right.width >= 515 && left.x + left.width < right.x && left.height === right.height);
    }
    if (!cards) {
      assert.equal(await logs.locator("colgroup col").count(), 5);
      assert.ok(await logs.locator("thead th").evaluateAll(cells => cells.every(cell => {
        const text = document.createRange();
        text.selectNodeContents(cell);
        return text.getClientRects().length === 1 && cell.scrollWidth <= cell.clientWidth;
      })), "table headings fit on one line");
      assert.ok(await logs.locator(".health-code").first().evaluate(el => {
        const css = getComputedStyle(el), line = parseFloat(css.lineHeight);
        return el.title.includes(el.textContent) && css.webkitLineClamp === "2" &&
          css.overflowWrap === "anywhere" && el.scrollWidth <= el.clientWidth &&
          Math.abs(el.getBoundingClientRect().height - 2 * line) < 2;
      }), "full title and two readable lines, even in the narrowest table");
      assert.ok(await logs.locator("tbody tr").first().locator("td:nth-child(4), td:nth-child(5)").evaluateAll(cells =>
        cells.length === 2 && cells[0].textContent === "4,520 ms" && cells.every(el => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return text.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth;
        })), "duration and size stay on one line");
    }
  };
  for (const [width, height] of [[300, 720], [460, 720], [629, 800], [760, 800], [860, 500], [871, 500],
    [960, 440], [960, 500], [1024, 760], [1440, 900], [1440, 460], [1440, 461]]) {
    await page.setViewportSize({ width, height });
    await checkLayout(width >= 960 && height > 460, width <= 460, width <= 460);
    if (height === 440) {
      const visible = await logs.evaluate(el => {
        const top = el.querySelector("thead th").getBoundingClientRect().bottom;
        const bottom = el.getBoundingClientRect().bottom;
        return [...el.querySelectorAll("tbody tr")].filter(row => {
          const rect = row.getBoundingClientRect();
          return rect.top >= top - 1 && rect.bottom <= bottom + 1;
        }).length;
      });
      assert.ok(visible >= 2, "at least two complete log entries on a 960×440 screen: " + visible);
    } else if (width === 960) {
      await overview.evaluate(el => el.scrollTop = 0);
      await workspaceShot(page, "health-split", locale);
    }
    if (width <= 760) {
      if (width === 300) await workspaceShot(page, "health-logs", locale);
      await f.click(".health-tab-overview");
      await noOverflow(f, ["#health", ".health-header", ".health-tabs", ".health-overview", ".health-cache", ".health-clear"]);
      assert.equal(await f.isVisible(".health-refresh-label"), width !== 300);
      assert.ok(await f.getAttribute(".health-refresh", "aria-label"));
      const counts = await f.locator(".health-legend dd").evaluateAll(items => items.map(item => item.offsetTop));
      assert.equal(new Set(counts).size, 1);
      if (width === 300) {
        await overview.evaluate(el => el.scrollTop = 0);
        await workspaceShot(page, "health-overview", locale);
      }
      await f.click(".health-tab-logs");
    }
  }
  for (const width of [871, 870, 761, 760, 701, 700, 511, 510, 481, 480, 320]) {
    await pinWidth(f, "#health", width);
    await checkLayout(width > 870, width <= 510, width <= 480);
    if (width > 510) {
      const columns = await logs.locator("col").evaluateAll(cols => [0, 2, 3, 4].map(i => cols[i].getBoundingClientRect().width));
      assert.deepEqual(columns, width > 760 && width <= 870 ? [100, 196, 74, 76] : [86, 140, 68, 64]);
    }
  }
  await search.fill("#fedc");
  assert.equal(await logs.locator("tbody tr").count(), 0);
  assert.match(await f.innerText(".health-counter"), /0\D+100\D+102/);
  await f.click(".health-more");
  await logs.locator("tbody tr").first().waitFor();
  assert.equal(await logs.locator("tbody tr").count(), 1);
  assert.match(await f.innerText(".health-counter"), /1\D+102\D+102/);
  assert.ok(await f.isHidden(".health-more"));
  // Opening maintenance from Settings must override both the saved tab and its scroll.
  await f.click("#settings-toggle");
  await f.click("#settings-nav-cache");
  assert.deepEqual(await page.evaluate(() => [window.calls.health, window.calls.logs]), [3, 3]);
  await f.click("#settings-health");
  assert.equal(await f.getAttribute("#health", "data-tab"), "overview");
  assert.ok(await f.isVisible(".health-maintenance:focus"));
  await f.locator(".clear-both").click({ trial: true });
}

try {
  for (const aux of [false, true]) await checkRelease("folders-" + (aux ? "aux" : "global"),
    { aux, width: 1100, customFolders: true }, checkCustomFolders);
  for (const cold of ["data-first", "layout-first"]) await checkColdMount(cold);
  for (const aux of [false, true]) {
    await checkRelease("toolbar-" + (aux ? "aux" : "global"),
      { aux, locale: aux ? "en-US" : "zh-CN", width: 1440, matrix: true }, checkToolbar);
  }
  await checkRelease("canvas", { aux: true, model: "single",
    markRegions: ["full", { x: 80, y: 40, w: 120, h: 60 }, { x: 520, y: 260, w: 18, h: 18 }] }, checkCanvas);
  for (const [locale, dark] of [["zh-CN", false], ["en-US", true]]) {
    for (const aux of [false, true]) {
      await checkRelease("settings-" + (aux ? "aux-" : "global-") + locale,
        { aux, locale, dark, width: 1440, height: 900 }, checkPreferences);
    }
    await checkRelease("health-logs-" + locale, { aux: false, locale, dark, width: 900, height: 800 }, checkHealthLogs);
  }
  const historyROI = { x: 12, y: 24, w: 120, h: 80 };
  for (const locale of ["zh-CN", "en-US"]) {
    await checkRelease("mixed-" + locale, { aux: true, width: 629, locale, sent: [null, historyROI], model: "direct" }, checkSentViewer);
  }
  const sent = [historyROI, { ...historyROI, x: 480 }, { ...historyROI, x: 960 }];
  await checkRelease("sent-model-race", { aux: true, width: 629, model: "overview-focus", sent }, checkSentViewer);
  await checkRelease("sent-model-race-en", { aux: true, locale: "en-US", width: 629, model: "overview-focus", sent }, checkSentViewer);
  await checkRelease("sent-picker", { aux: true, width: 629, model: "overview-focus",
    sent: [...sent, { ...historyROI, x: 1440 }] }, checkSentViewer);
  await checkRelease("sent-full", { aux: true, sent: [null] }, checkSentFull);
  await checkRelease("capture-history", { aux: true, sent: [historyROI, historyROI] }, checkHistory);
  await checkRelease("0.5.2-history-current", { aux: true, historyROI, historyClear: 1 }, checkClearCurrent);
  await checkRelease("0.5.2-history-all", { aux: false, historyClear: 1 }, checkClearAll);
  await checkRelease("history-confirm-dark", { aux: false, historyClear: 1, dark: true }, checkClearAll);
  for (const model of ["direct", "single", "fold", "unsupported"]) {
    await checkRelease("model-preview-" + model, { aux: true, model }, checkModel);
  }
  await checkRelease("model-preview-metadata", { aux: true, model: "unsupported", metadataOnly: true }, checkModel);
  await checkRelease("model-preview-layout", { aux: true, model: "direct", height: 560 }, checkModelLayout);
  await checkRelease("sheet-pack", { aux: true }, checkPackedSheet);
  await checkRelease("overview-focus", { aux: true, model: "overview-focus" }, checkOverviewFocus);
  await checkRelease("guide-empty", { aux: true, emptyVault: true }, checkGuide);
  await checkRelease("guide-nonempty", { aux: false }, checkGuide);
  await checkRelease("guide-empty-thread", { aux: true, emptyThread: true }, checkGuide);
  for (const aux of [true, false]) await checkDesktop(aux);
  for (const [w, h] of [[360, 720], [620, 800], [900, 900], [1280, 800], [360, 480], [1280, 500]]) {
    for (const aux of [true, false]) await check(w, h, aux);
  }
  for (const aux of [true, false]) for (const locale of ["en-US", "zh-CN"]) {
    for (const dark of [false, true]) await checkProvenance(aux, locale, dark);
  }
  for (const aux of [true, false]) for (const locale of ["en-US", "zh-CN"]) for (const canDelete of [true, false]) {
    const tag = [aux ? "aux" : "global", locale, canDelete ? "delete" : "no-delete"].join("-");
    const mode = { aux, locale, canDelete, tag };
    await checkMatrix(mode);
    await checkTouch(mode);
  }
  for (const [w, h] of [[1440, 900], [1920, 1080], [1280, 500]]) await checkWorkspace(w, h);
  assert.deepEqual(report.http, []);
  console.log("Passed:", report.provenance.length, "provenance,", report.matrix.length, "matrix,", report.cases.length, "gallery,", report.touch.length,
    "touch,", report.workspaces.length, "workspace,", report.desktop.length, "desktop,", report.release.length, "release;",
    report.http.length, "HTTP requests,", report.storage.length, "storage accesses");
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
