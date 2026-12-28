import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { auditStatus, createHealth, filterOperations, logRow, renderSummary, requestLogPage } from "../app/health.mjs";
import { en, setLocale, t as translate } from "../app/i18n.mjs";
import { dom, find, fire, mountApp } from "./app-fixture.mjs";

test("health renders live bilingual crop slots and distinguishes prewarm capacity from CACHE_BUSY", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  const slots = (used, protectedCount) => ({ used, limit: 120, protected: protectedCount, graceMs: 5000 });
  function check(cropSlots, warnings, zh, en, evictable = false) {
    renderSummary(document.body, { cropSlots, warnings, cropsBytes: cropSlots ? 1024 : null });
    const meter = find(document.body, "health-cache").children[1], alert = find(document.body, "health-notices");
    for (const [locale, slotLabel, protectedLabel, unknown, expected] of [
      ["zh", "裁切缓存槽位", "近 5 秒保护", "未知", zh],
      ["en", "Crop cache slots", "Protected (5s)", "Unknown", en],
    ]) {
      setLocale(locale);
      assert.equal(meter.firstChild.textContent, slotLabel);
      assert.equal(find(meter, "health-value").textContent, cropSlots ?
        `${cropSlots.used} / 120 · ${Math.round(cropSlots.used / 120 * 100)}%` : unknown + " / " + unknown);
      const suffix = locale === "zh" ? " · 冷缓存可自动淘汰" : " · Cold files can be evicted automatically";
      assert.equal(find(meter, "health-slot-note").textContent,
        protectedLabel + " " + (cropSlots?.protected ?? unknown) + (evictable ? suffix : ""));
      assert.equal(alert.dataset.tone, expected.length ? "notice" : "ok");
      assert.deepEqual(alert.children.map(node => node.textContent), expected);
      if (!expected.length) assert.equal(alert.textContent, locale === "zh" ? "无待处理告警" : "No outstanding warnings");
    }
  }
  check(slots(101, 0), [], [], []);
  check(slots(102, 101), [], [], [], true);
  check(slots(117, 0), [], [], [], true);
  check(slots(117, 117), [], [], []);
  check(slots(117, 118), [], [], []);
  check(slots(120, undefined), [], [], []);
  check(slots(120, 119), [], ["无空闲预热槽位，冷缓存仍可淘汰。"], ["No free prewarm slots. Cold files can still be evicted."], true);
  check(slots(121, 120), ["VAULT_LOCK"], ["受保护的槽位已达上限，生成新概览或裁切图时可能遇到 CACHE_BUSY。", "资料库锁占用"],
    ["Protected slots have reached the limit. New overviews or crops may hit CACHE_BUSY.", "Vault locked"]);
  check(null, ["CROPS_UNAVAILABLE"], ["无法统计裁切缓存"], ["Cannot measure crop cache"]);
});

test("Health refreshes exact-byte tooltips in place on locale changes", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  renderSummary(document.body, { totalBlobBytes: 12345, reservedBytes: 1024 });
  const originals = find(document.body, "health-totals").children[1].lastChild;
  const reserved = find(document.body, "health-metrics").children[1].lastChild;
  for (const locale of ["en", "zh"]) {
    // Both locales use the same thousands separator; detect a stale binding explicitly.
    originals.title = reserved.title = "stale";
    setLocale(locale);
    assert.equal(originals.title, "12,345 B");
    assert.equal(reserved.title, "1,024 B");
  }
});

test("Health reports real utilization but clamps byte and protected/evictable rails to their budgets", t => {
  dom(t);
  const root = document.body;
  const render = (used, protectedCount, limit = 100) => {
    renderSummary(root, {
      totalBlobBytes: 12345, cropsBytes: 1536, thumbsBytes: 800, cropSlots: { used, protected: protectedCount, limit },
      cachePolicy: { cropBytes: { limit: 1024 }, thumbBytes: { limit: 1000 }, thumbs: { limit: 12 } },
      activeUploads: 2, reservedBytes: 1024, committingUploads: 1,
      expiredUploads: 1, invalidUploads: 2, pending: 3, droppedEvents: 4,
    });
    const cache = find(root, "health-cache");
    assert.equal(cache.children.length, 3, "no usage meter derived from a thumbnail count limit");
    return cache.children;
  };
  const [crop, slots, thumb] = render(70, 20);
  assert.equal(root.firstChild.className, "health-notices");
  assert.equal(find(root, "health-totals").children[1].lastChild.title, "12,345 B");
  assert.equal(find(crop, "health-value").textContent, "1.5 KiB / 1 KiB · 150%");
  assert.equal(find(crop, "health-value").title, "1,536 B / 1,024 B");
  assert.equal(crop.dataset.alert, "error");
  assert.equal(find(crop, "health-fill").style.width, "100%");
  assert.equal(thumb.dataset.alert, "warning");
  assert.equal(find(thumb, "health-fill").style.width, "80%");
  assert.deepEqual(find(root, "health-metrics").children.map(n => n.dataset.alert),
    [undefined, undefined, undefined, "warning", "error", "error", "warning"]);
  function segments(row, protectedPct, evictablePct, alert) {
    assert.equal(row.dataset.alert, alert);
    const parts = find(row, "health-track").children;
    assert.deepEqual(parts.map(n => n.className), ["health-protected", "health-fill"]);
    parts.forEach((part, i) => {
      assert.equal(part.tagName, "SPAN");
      assert.ok(Math.abs(parseFloat(part.style.width) - [protectedPct, evictablePct][i]) < 1e-8);
    });
  }
  segments(slots, 20, 50);
  segments(render(112, 35)[1], 35, 65, "warning");
  const skewed = render(23, 101)[1];
  segments(skewed, 23, 0, "error");
  assert.equal(skewed.querySelector("small").textContent, "近 5 秒保护 101");
  segments(render(125, 125)[1], 100, 0, "error");
});

test("Health distinguishes disabled from unavailable limits and usage without false alarms or fake bars", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  for (const [used, limit, mode, value] of [
    [0, 0, "disabled", "Disabled (0)"],
    [14, 0, "disabled", "Disabled (0)"],
    [14, undefined, "unknown-limit", "14 B / Unknown"],
    [14, -1, "unknown-limit", "14 B / Unknown"],
    [14, Infinity, "unknown-limit", "14 B / Unknown"],
    [null, 1024, "unknown-usage", "Unknown / 1 KiB"],
    [-1, 1024, "unknown-usage", "Unknown / 1 KiB"],
    [NaN, 1024, "unknown-usage", "Unknown / 1 KiB"],
  ]) {
    setLocale("zh");
    renderSummary(document.body, { cropsBytes: used, thumbsBytes: used, cropSlots: { used, limit, protected: 0 },
      cachePolicy: { cropBytes: { limit }, thumbBytes: { limit } }, pending: 0, invalidUploads: NaN });
    const cache = find(document.body, "health-cache");
    if (mode === "disabled") assert.equal(find(cache, "health-value").textContent, "已禁用 (0)");
    setLocale("en");
    assert.equal(find(document.body, "health-notices").dataset.tone, "ok");
    assert.ok(find(document.body, "health-metrics").children.every(n => !n.dataset.alert));
    for (const [i, row] of cache.children.entries()) {
      assert.equal(row.dataset.mode, mode);
      assert.equal(row.dataset.alert, undefined);
      if (i !== 1) assert.equal(find(row, "health-value").textContent, value);
      assert.equal(find(row, "health-track")?.children.length, mode === "disabled" ? 0 : undefined);
    }
  }
});

test("activity rows translate diagnostics in the event cell in place and leave legacy rows alone", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  const ref = "a83f21cd";
  const samples = [
    [{ event: "overview", source: "prewarm", strategy: "fold", ref, cached: false },
      "预热 · 折叠 · #a83f21cd · 新生成", "Prewarm · Fold · #a83f21cd · Generated"],
    [{ event: "crop", source: "mcp", strategy: "crop", ref, cached: true },
      "MCP · 裁切 · #a83f21cd · 缓存命中", "MCP · Crop · #a83f21cd · Cache hit"],
    [{ event: "inspect", source: "cli", strategy: "single" }, "CLI · 单图", "CLI · Single"],
    [{ event: "overview", strategy: "pages" }, "分页", "Pages"],
    [{ event: "verify", source: "app" }, "App", "App"],
    [{ event: "note", ref }, "#a83f21cd", "#a83f21cd"],
    [{ event: "crop", cached: false }, "新生成", "Generated"],
    [{ event: "reveal" }],
  ];
  for (const [item, zh, en] of samples) {
    setLocale("zh");
    const row = logRow({ recordedAt: "2026-01-01T00:00:00.000Z", ok: true, durationMs: 1, ...item });
    document.body.replaceChildren(row);
    assert.equal(row.children.length, 5);
    const cell = row.children[1];
    assert.equal(cell.title, item.event);
    assert.equal(cell.children.length, zh ? 1 : 0);
    for (const [locale, expected] of [["zh", zh], ["en", en], ["zh", zh]]) {
      setLocale(locale);
      const parts = find(cell, "health-log-detail")?.children;
      assert.deepEqual(parts?.map(part => part.textContent), expected?.split(" · "));
      for (const part of parts ?? []) {
        assert.equal(part.tagName, "SPAN");
        assert.equal(part.className, "health-log-part");
      }
      if (!expected) assert.equal(cell.textContent, locale === "zh" ? "定位原件" : "Reveal original");
    }
  }
});

test("P2-08: Health passes the snapshot cursor and never derives an offset from filtered entries", async () => {
  const requests = [];
  const call = async (tool, args) => {
    requests.push([tool, args]);
    return { nextCursor: "snapshot:anchor", nextOffset: 100, items: [] };
  };
  const page = await requestLogPage(call);
  await requestLogPage(call, page.nextCursor);
  assert.deepEqual(requests, [["logs", { limit: 100 }], ["logs", { cursor: "snapshot:anchor", limit: 100 }]]);
});

test("health filters keep the server order, include later pages and never mutate loaded records", () => {
  const first = Object.freeze([
    { event: "crop", ok: true, durationMs: 3 },
    { event: "inspect", ok: true, durationMs: 2 },
    { event: "crop", ok: false, code: "CACHE_BUSY" },
  ]);
  const second = Object.freeze([
    { event: "ingest.commit", ok: false, code: "SHA256_MISMATCH" },
    { event: "crop", ok: true, durationMs: 1 },
  ]);
  assert.deepEqual(filterOperations(first, "ingest.commit", "failure"), []);
  const both = Object.freeze([...first, ...second]);
  assert.deepEqual(filterOperations(both, "ingest.commit", "failure"), [second[0]]);
  assert.deepEqual(filterOperations(both, "", "failure"), [first[2], second[0]]);
  assert.deepEqual(filterOperations(both, "crop", ""), [first[0], first[2], second[1]]);
  assert.deepEqual(filterOperations(both, "crop", "success"), [first[0], second[1]]);
  assert.deepEqual(filterOperations(both, "", ""), both);
});

test("log search ANDs raw fields, short IDs, localized codes and labels from 1-based catalog keys", t => {
  t.after(() => setLocale("zh"));
  const first = { event: "overview", source: "prewarm", strategy: "fold", ref: "a83f21cd", ok: false, code: "CACHE_BUSY" };
  const legacy = { event: "inspect", ok: true };
  const rows = [first, legacy, { event: "overview", strategy: "pages", source: "cli", ok: true },
    { event: "constructor", strategy: "__proto__", source: "toString", ref: null }];
  const search = query => filterOperations(rows, "", "", query);
  // Match the compiler's numeric key representation; app-bundle also runs
  // the actual minified filter against these translated fields.
  const keys = ["生成概览", "预热", "折叠", "缓存正忙，请稍后重试。"].map(key => Object.keys(en).indexOf(key) + 1);
  assert.ok(keys.every(index => index > 0));
  for (const locale of ["zh", "en"]) {
    setLocale(locale);
    assert.deepEqual(search(keys.map(index => translate(index)).join(" ")), [first]);
    assert.deepEqual(search("  #a83F\tCACHE_BuSy \n FoLd   OVERVIEW prewarm"), [first]);
    assert.deepEqual(search("21cd pages"), []);
    assert.deepEqual(search("#undefined"), []);
    assert.deepEqual(search("#null"), []);
    assert.deepEqual(search("constructor __proto__ toString"), [rows[3]]);
    assert.deepEqual(search("inspect"), [legacy]);
    assert.deepEqual(search(" \t "), rows);
    assert.deepEqual(search(null), rows);
    assert.deepEqual(search("折叠"), locale === "zh" ? [first] : []);
    assert.deepEqual(search("generate busy"), locale === "en" ? [first] : []);
    assert.deepEqual(filterOperations(rows, "overview", "failure", "a83f"), [first]);
    assert.deepEqual(filterOperations(rows, "overview", "success", "a83f"), []);
    assert.deepEqual(filterOperations(rows, "inspect", "", "a83f"), []);
  }
});

test("log search respects IME and Escape and re-filters in place on locale, Back and pagination", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const calls = [];
  const health = createHealth({ root, async call(name, args) {
    calls.push([name, args]);
    if (name === "health") return { warnings: [] };
    const item = { recordedAt: "2026-01-01", event: args.cursor ? "inspect" : "overview", source: "prewarm", ok: true };
    return { items: [item], total: 2, nextCursor: args.cursor ? null : "snapshot:next" };
  } });
  health.show();
  await tick();
  const get = name => find(root, "health-" + name);
  const search = get("search"), counter = get("counter");
  const rows = () => find(root, "tbody").querySelectorAll("tr").map(row => row.children[1].title);
  get("tab-logs").click();
  search.focus();
  search.value = "预";
  fire(search, "input", { isComposing: true });
  assert.doesNotMatch(counter.textContent, /匹配/);
  search.value = "预热";
  fire(search, "compositionend");
  assert.match(counter.textContent, /匹配 1 条.*1 \/ 2/);
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    assert.ok(!fire(search, "keydown", { key: "Escape", ...options }).defaultPrevented);
    assert.equal(search.value, "预热");
  }
  search.selectionStart = 1;
  setLocale("en");
  assert.equal(document.activeElement, search);
  assert.equal(search.selectionStart, 1);
  assert.deepEqual(rows(), []);
  assert.match(counter.textContent, /0 matching.*Loaded 1 of 2/);
  health.hide();
  health.show();
  assert.equal(get("search"), search);
  assert.equal(search.value, "预热");
  assert.equal(calls.length, 2);
  assert.equal(get("more").hidden, false);
  await get("more").onclick();
  assert.deepEqual(calls[2], ["logs", { cursor: "snapshot:next", limit: 100 }]);
  assert.equal(get("more").hidden, true);
  assert.match(counter.textContent, /0 matching.*Loaded 2 of 2/);
  setLocale("zh");
  assert.deepEqual(rows(), ["overview", "inspect"]);
  search.value = "inspect";
  fire(search, "input");
  assert.deepEqual(rows(), ["inspect"]);
  assert.ok(fire(search, "keydown", { key: "Escape" }).defaultPrevented);
  assert.equal(search.value, "");
  assert.deepEqual(rows(), ["overview", "inspect"]);
  assert.ok(!fire(search, "keydown", { key: "Escape" }).defaultPrevented);
  assert.equal(calls.length, 3);
  health.destroy();
});

test("health audit distinguishes warnings, failed verification and failed lock release from a clean vault", () => {
  const clean = { ok: true, warningCount: 0, errorCount: 0 };
  assert.equal(auditStatus(clean).tone, "ok");
  assert.equal(auditStatus({ ...clean, warningCount: 2 }).tone, "notice");
  assert.equal(auditStatus({ ...clean, ok: false, code: "VAULT_NOT_FOUND" }).tone, "error");
  assert.equal(auditStatus({ ...clean, warningCount: 2, errorCount: 101 }).tone, "error");
  const unlock = auditStatus({ ...clean, warningCount: 1, lockReleased: false });
  assert.equal(unlock.tone, "error");
  assert.match(unlock.title, /离线恢复/);
  assert.deepEqual(auditStatus({ ...clean, leaseReleased: false }), auditStatus(clean));
});

test("health events, verification and warning counters follow the selected language", t => {
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.equal(auditStatus({ ok: true }).title, "Vault verified");
  assert.match(auditStatus({ ok: true, lockReleased: false }).title, /Offline recovery/);
  assert.equal(translate("已加载 {0} / {1} 条", 5, 39), "Loaded 5 of 39");
  assert.equal(translate("定位原件"), "Reveal original");
  setLocale("zh");
  assert.equal(auditStatus({ ok: false }).title, "校验未通过");
});

test("Health tabs use roving focus, save only visible scroll positions and prioritize the maintenance shortcut", async t => {
  const { health: root } = dom(t);
  const health = createHealth({ root, call: async name => name === "logs" ? { items: [], total: 23 } : { warnings: [] } });
  health.show();
  await tick();
  const get = name => find(root, "health-" + name);
  const tabs = get("tabs"), stats = get("overview"), scroll = get("scroll");
  const overview = get("tab-overview"), logs = get("tab-logs");
  const check = name => {
    assert.equal(root.dataset.tab, name);
    for (const button of [overview, logs]) {
      const selected = button === (name === "overview" ? overview : logs);
      assert.equal(button.getAttribute("aria-selected"), String(selected));
      assert.equal(button.tabIndex, selected ? 0 : -1);
    }
  };
  check("overview");
  stats.scrollTop = 170;
  scroll.offsetHeight = 0;
  logs.click();
  check("logs");
  stats.offsetHeight = stats.scrollTop = 0;
  scroll.offsetHeight = 123;
  scroll.scrollTop = 300;
  health.hide();
  scroll.scrollTop = 0;
  health.show();
  check("logs");
  assert.equal(scroll.scrollTop, 300);
  const press = (key, expected) => {
    assert.ok(fire(tabs, "keydown", { key }).defaultPrevented);
    check(expected);
    assert.equal(document.activeElement, expected === "logs" ? logs : overview);
  };
  press("ArrowRight", "overview");
  assert.equal(stats.scrollTop, 170);
  stats.offsetHeight = 150;
  scroll.offsetHeight = scroll.scrollTop = 0;
  press("ArrowLeft", "logs");
  assert.equal(scroll.scrollTop, 300);
  press("Home", "overview");
  press("End", "logs");
  assert.equal(fire(tabs, "keydown", { key: "Enter" }).defaultPrevented, false);
  assert.equal(fire(tabs, "keydown", { key: "ArrowLeft", altKey: true }).defaultPrevented, false);
  check("logs");
  health.hide();
  health.show({ cache: true });
  check("overview");
  assert.equal(document.activeElement, get("maintenance"));
  assert.deepEqual(get("maintenance").scrolled, { block: "nearest" });
  press("End", "logs");
  health.hide();
  document.hidden = true;
  health.show({ cache: true });
  check("overview");
  document.hidden = false;
  health.destroy();
});

test("Health filters clipboard activity and translates both row and filter in place", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const items = ["inspect", "clip"].map(event => ({ event, recordedAt: "2026-01-01", ok: true, source: "cli" }));
  const health = createHealth({ root, call: async name => name === "logs" ? { items, total: 2 } : { warnings: [] } });
  health.show();
  await tick();
  const filter = find(root, "health-event");
  const option = filter.children.find(item => item.value === "clip");
  filter.value = option.value;
  filter.onchange();
  const rows = find(root, "tbody").querySelectorAll("tr");
  assert.equal(rows.length, 1);
  const cell = rows[0].children[1];
  assert.equal(cell.title, "clip");
  for (const [locale, label] of [["zh", "剪贴板入库"], ["en", "Clip from clipboard"]]) {
    setLocale(locale);
    assert.equal(option.textContent, label);
    assert.equal(cell.textContent, label);
    assert.equal(find(cell, "health-log-part").textContent, "CLI");
  }
  health.destroy();
});

test("the activity badge follows the log snapshot, not filters or a failed refresh", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  let request;
  const health = createHealth({ root, call: name => name === "logs" ?
    new Promise((resolve, reject) => { request = { resolve, reject }; }) : { warnings: [] } });
  health.show();
  const logs = find(root, "health-tab-logs");
  assert.equal(logs.textContent, "操作日志");
  logs.click();
  request.resolve({ items: [{ event: "crop", recordedAt: "2026-01-01", ok: false, code: "SHA256_MISMATCH" }], total: 42 });
  await tick();
  assert.equal(root.dataset.tab, "logs");
  assert.equal(logs.textContent, "操作日志 (42)");
  setLocale("en");
  assert.match(find(root, "health-code").title, /SHA256_MISMATCH/);
  const event = find(root, "health-event");
  event.value = "verify";
  event.onchange();
  assert.equal(logs.textContent, "Activity log (42)");
  const pending = find(root, "health-refresh").onclick();
  assert.equal(logs.textContent, "Activity log");
  request.reject(new Error());
  await pending;
  assert.equal(root.dataset.tab, "logs");
  assert.equal(logs.textContent, "Activity log");
  setLocale("zh");
  assert.equal(logs.textContent, "操作日志");
  assert.match(find(root, "health-log-error").textContent, /无法读取日志/);
  health.destroy();
});

test("verify opens errors but keeps warnings collapsed and shows totals even when the server truncated rows", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const health = createHealth({ root, call: async (name, { mode }) => name === "logs" ? { items: [], total: 0 } :
    mode === "summary" ? { warnings: [] } :
      { ok: false, errors: ["first", "second"], errorCount: 3, warnings: ["<unsafe>"], warningCount: 1 } });
  health.show();
  await tick();
  await find(root, "health-verify").onclick();
  const groups = find(root, "health-report").querySelectorAll("details");
  assert.deepEqual(groups.map(g => g.open), [true, false]);
  assert.deepEqual(groups.map(g => g.firstChild.textContent), ["错误详情 (3)（前 2 条）", "提醒详情 (1)"]);
  assert.equal(groups[1].querySelector("li").textContent, "<unsafe>");
  setLocale("en");
  assert.deepEqual(groups.map(g => g.firstChild.textContent), ["Errors (3) (first 2)", "Warnings (1)"]);
  health.destroy();
});

test("Health loads lazily and preserves both scroll positions, filters and log cursor on Back", async t => {
  const { health: root } = dom(t);
  const calls = [];
  let backs = 0;
  const health = createHealth({
    root, onBack: () => backs++,
    async call(name, args) {
      calls.push([name, args]);
      if (name === "health") return { warnings: [] };
      const item = { recordedAt: "2026-01-01T00:00:00.000Z", event: args.cursor ? "crop" : "inspect", ok: true };
      return { items: [item], total: 2, nextCursor: args.cursor ? null : "snapshot:anchor" };
    },
  });
  health.setCacheClear(true);
  assert.deepEqual(calls, []);
  assert.equal(root.children.length, 0);
  health.show();
  await tick();
  const get = name => root.querySelector(".health-" + name);
  assert.equal(document.activeElement, get("back"));
  get("event").value = "crop";
  get("outcome").value = "success";
  get("event").onchange();
  assert.match(get("counter").textContent, /匹配 0 条/);
  get("overview").scrollTop = 135;
  get("scroll").scrollTop = 345;
  health.hide();
  assert.equal(root.hidden, true);
  await get("refresh").onclick();
  await get("more").onclick();
  health.show();
  assert.equal(get("event").value, "crop");
  assert.equal(get("outcome").value, "success");
  assert.equal(get("overview").scrollTop, 135);
  assert.equal(get("scroll").scrollTop, 345);
  assert.equal(get("more").hidden, false);
  await get("more").onclick();
  assert.equal(get("more").hidden, true);
  assert.match(get("counter").textContent, /匹配 1 条.*2 \/ 2/);
  assert.deepEqual(calls, [
    ["health", { mode: "summary" }], ["logs", { limit: 100 }], ["logs", { limit: 100, cursor: "snapshot:anchor" }],
  ]);
  get("back").onclick();
  assert.equal(backs, 1);
  health.destroy();
  health.show();
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
  assert.equal(calls.length, 3);
});

test("FE-P2-12: filtering cannot resurrect an expired cursor; refresh starts a new snapshot", async t => {
  const { health: root } = dom(t);
  const cursors = [];
  const health = createHealth({
    root,
    async call(name, { cursor }) {
      if (name === "health") return { warnings: [] };
      cursors.push(cursor);
      if (cursor) throw Object.assign(new Error(), { code: "LOG_CURSOR_EXPIRED" });
      return { items: [{ recordedAt: "2026-01-01", event: "crop", ok: true }], total: 2, nextCursor: "snapshot:anchor" };
    },
  });
  health.show();
  await tick();
  const more = find(root, "health-more"), event = find(root, "health-event");
  await more.onclick();
  event.value = "crop";
  event.onchange();
  assert.match(find(root, "health-counter").textContent, /匹配 1 条/);
  assert.match(find(root, "health-log-error").textContent, /过期/);
  assert.equal(more.hidden, true);
  await more.onclick();
  await find(root, "health-refresh").onclick();
  assert.deepEqual(cursors, [undefined, "snapshot:anchor", undefined]);
  assert.equal(more.hidden, false);
  health.destroy();
});

test("Health retains a single verify or clear task across navigation without scrolling a hidden page", async t => {
  const { health: root } = dom(t);
  const calls = [];
  let release;
  const health = createHealth({
    root,
    async call(name, args) {
      calls.push(args.mode ?? args.action ?? name);
      if (name === "logs") return { items: [], total: 0 };
      if (args.mode === "summary") return { warnings: [] };
      return new Promise(resolve => { release = resolve; });
    },
  });
  health.setCacheClear(true);
  health.show({ cache: true });
  assert.equal(document.activeElement, root.querySelector(".health-maintenance"));
  await tick();
  const verify = root.querySelector(".health-verify"), report = root.querySelector(".health-report");
  const clear = find(root, "btn clear-both");
  let scrolls = 0;
  report.scrollIntoView = () => scrolls++;
  const pending = verify.onclick();
  assert.equal(scrolls, 1);
  health.hide();
  health.show();
  assert.equal(clear.disabled, true);
  await verify.onclick();
  await clear.onclick();
  health.hide();
  const other = document.createElement("button");
  other.focus();
  release({ ok: true, warnings: [] });
  await pending;
  assert.equal(scrolls, 1);
  assert.equal(document.activeElement, other);
  assert.deepEqual(calls, ["summary", "logs", "verify"]);
  assert.equal(report.children[0].dataset.tone, "ok");
  await clear.onclick();
  health.show();
  const clearing = clear.onclick();
  health.hide();
  health.show();
  assert.equal(verify.disabled, true);
  await clear.onclick();
  await verify.onclick();
  health.hide();
  other.focus();
  release({ partial: false });
  await clearing;
  assert.equal(document.activeElement, other);
  assert.equal(verify.disabled, false);
  assert.deepEqual(calls, ["summary", "logs", "verify", "clearCache", "summary", "logs"]);
  health.destroy();
});

const allReceipt = { ok: true, action: "clearHistory", scope: "all", changed: true,
  clearedConversations: 2, clearedEntries: 15, revision: 5 };

test("Health separates maintenance groups and requires an explicit, cancellable history confirmation", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const calls = [];
  const health = createHealth({ root, async call(name, args) {
    calls.push(args.action ?? args.mode ?? name);
    return name === "logs" ? { items: [], total: 0 } : { ok: true, warnings: [] };
  } });
  health.show();
  await tick();
  const history = find(root, "health-history-clear"), cache = find(root, "health-clear");
  health.setCacheClear(true);
  health.setHistoryClear(true);
  assert.equal(find(cache, "health-subhead").textContent, "缓存维护");
  assert.equal(find(history, "health-subhead").textContent, "已发历史");
  const get = name => find(history, "btn clear-history-" + name);
  const trigger = get("all"), cancel = get("cancel"), execute = get("confirm-run");
  const confirm = find(history, "clear-history-confirm"), note = find(history, "health-confirm-note");
  assert.equal(note.getAttribute("role"), "status");
  assert.equal(note.getAttribute("aria-atomic"), "true");
  assert.equal(execute.getAttribute("aria-describedby"), note.id);
  assert.deepEqual(find(history, "clear-confirm-actions").children, [cancel, execute]);
  const idle = () => {
    assert.equal(trigger.hidden, false);
    assert.equal(confirm.hidden, true);
    assert.equal(note.textContent, "");
    execute.click();
  };
  idle();
  trigger.click();
  trigger.click();
  assert.equal(trigger.hidden, true);
  assert.equal(confirm.hidden, false);
  assert.equal(document.activeElement, cancel);
  assert.equal(note.textContent, "将清空所有对话的已发历史，此操作无法撤销。");
  assert.equal(cancel.textContent, "取消");
  assert.equal(execute.textContent, "确认清空");
  assert.equal(translate("健康与日志"), "健康与日志");
  assert.match(root.innerHTML, /<h2 id="health-title">健康与日志<\/h2>/);
  setLocale("en");
  assert.equal(translate("健康与日志"), "Health & Logs");
  assert.equal(translate("前往健康与日志 →"), "Open Health & Logs →");
  assert.equal(find(history, "health-subhead").textContent, "Sent history");
  assert.match(note.textContent, /all conversations.*cannot be undone/);
  assert.equal(cancel.textContent, "Cancel");
  assert.equal(execute.textContent, "Confirm clear");
  assert.equal(document.activeElement, cancel);
  assert.equal(confirm.hidden, false);
  for (const button of [trigger, cancel, execute]) {
    assert.ok(fire(button, "keydown", { key: "Enter", repeat: true }).defaultPrevented);
  }
  cancel.click();
  idle();
  assert.equal(document.activeElement, trigger);
  assert.ok(!fire(trigger, "keydown", { key: "Escape" }).defaultPrevented);
  trigger.click();
  for (const options of [{ isComposing: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
    assert.ok(!fire(cancel, "keydown", { key: "Escape", ...options }).defaultPrevented);
  }
  cancel.onkeydown = e => e.preventDefault();
  fire(cancel, "keydown", { key: "Escape" });
  cancel.onkeydown = null;
  assert.equal(confirm.hidden, false);
  find(root, "health-back").focus();
  assert.ok(!fire(cancel, "keydown", { key: "Escape" }).defaultPrevented);
  execute.focus();
  assert.ok(fire(execute, "keydown", { key: "Escape" }).defaultPrevented);
  idle();
  assert.equal(document.activeElement, trigger);
  assert.deepEqual(calls, ["summary", "logs"]);
  trigger.click();
  const logs = find(root, "health-tab-logs");
  logs.focus();
  logs.click();
  idle();
  assert.equal(document.activeElement, logs);
  find(root, "health-tab-overview").click();
  trigger.click();
  health.hide();
  trigger.click();
  idle();
  health.show();
  for (const button of [find(root, "health-refresh"), find(root, "health-verify"), find(cache, "btn clear-both")]) {
    trigger.click();
    button.focus();
    const pending = button.click();
    idle();
    assert.equal(document.activeElement, button);
    await pending;
  }
  trigger.click();
  health.setHistoryClear(false);
  assert.equal(history.hidden, true);
  assert.equal(cache.hidden, false);
  idle();
  health.setHistoryClear(true);
  trigger.click();
  execute.click();
  assert.equal(find(history, "clear-history-confirm").hidden, true);
  get("all").click();
  const lastConfirm = find(history, "clear-history-confirm"), lastRun = get("confirm-run");
  health.destroy();
  assert.equal(lastConfirm.hidden, true);
  lastRun.click();
  assert.deepEqual(calls, ["summary", "logs", "summary", "logs", "verify", "clearCache", "summary", "logs"]);
});

test("cache notifications sum only selected numeric details, preserve partial results and suppress revoked replies", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const notifications = [];
  let receipt;
  const health = createHealth({ root, notify: value => notifications.push(value), async call(name) {
    if (name === "logs") return { items: [], total: 0 };
    return name === "manage" ? receipt : { warnings: [] };
  } });
  health.setCacheClear(true);
  health.show();
  await tick();
  const details = { crops: { cleared: 3, bytesCleared: 512 }, thumbs: { cleared: 4, bytesCleared: 512 } };
  const clear = target => find(root, "btn clear-" + target).onclick();
  for (const [target, reply, expected] of [
    ["both", details, "缓存清理完成：清理 7 项，释放 1 KiB"],
    ["crops", details, "缓存清理完成：清理 3 项，释放 512 B"],
    ["thumbs", { ...details, partial: true }, "部分缓存未清理：清理 4 项，释放 512 B"],
    ["both", { partial: false }, "缓存清理完成"],
    ["both", { partial: true, crops: { cleared: 1 } }, "部分缓存未清理"],
    ["both", { ...details, lockReleased: false }, "资料库锁释放失败 · 需离线恢复"],
  ]) {
    receipt = reply;
    await clear(target);
    assert.equal(notifications.at(-1)(), expected);
  }
  receipt = details;
  const pending = clear("both");
  health.setCacheClear(false);
  await pending;
  assert.equal(notifications.length, 6);
  setLocale("en");
  assert.equal(notifications[0](), "Cache cleared: 7 cleared, 1 KiB freed");
  assert.match(notifications.at(-1)(), /Offline recovery/);
  health.destroy();
});

test("Global Health clears all history without a conversation only for numeric governance capability 1", async t => {
  const writes = [];
  let historyClear = true;
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const { n, change } = await mountApp(t, { initial: null, server: {
    version: "0.5.4",
    settings: { vaultDir: "/fixture", vaultSource: "config", locale: "zh", hoverDwellMs: 0, revision: 1, vaultEpoch: 7 },
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open") result._meta = { "agy-iris/governance": { historyClear } };
      if (name === "iris_app_health") return ok({ warnings: [] });
      if (name === "iris_app_logs") return ok({ items: [], total: 0 });
      if (name === "iris_app_manage") {
        writes.push(args);
        return ok({ ...allReceipt, clearedConversations: 0, clearedEntries: 0 });
      }
      return result;
    },
  } });
  n["health-toggle"].onclick();
  await tick();
  const clear = () => find(n.health, "btn clear-history-all");
  assert.equal(clear(), undefined);
  for (historyClear of ["1", 0, 1, undefined]) {
    change(null, "focus");
    await tick();
    assert.equal(!!clear(), historyClear === 1);
    if (!clear()) continue;
    assert.equal(find(n.health, "btn clear-both"), undefined);
    await clear().onclick();
    assert.deepEqual(writes, []);
    await find(n.health, "btn clear-history-confirm-run").onclick();
    assert.match(find(n.health, "clear-result").textContent, /0 个对话、0 条记录/);
  }
  assert.deepEqual(writes, [{ action: "clearHistory", scope: "all", vaultEpoch: 7 }]);
});

test("History shares the Health lock through refresh, renders a bilingual receipt and logs history.clear", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const calls = [], notices = [];
  let release, finishLogs;
  const health = createHealth({
    root, notify: value => notices.push(value),
    async call(name, args, signal) {
      calls.push([name, args]);
      if (name === "health") return { warnings: [] };
      if (name === "logs") {
        if (!release) return { items: [], total: 0 };
        return new Promise(resolve => { finishLogs = resolve; });
      }
      assert.equal(signal.aborted, false);
      return new Promise(resolve => { release = resolve; });
    },
  });
  health.setCacheClear(true);
  health.setHistoryClear(true);
  health.show();
  const clear = find(root, "btn clear-history-all");
  assert.equal(clear.disabled, true);
  await tick();
  assert.equal(clear.textContent, "清空全部已发历史");
  const result = find(find(root, "health-history-clear"), "clear-result");
  const execute = find(root, "btn clear-history-confirm-run");
  const controls = [clear, execute, find(root, "btn clear-both"), find(root, "health-refresh"), find(root, "health-verify")];
  clear.click();
  const pending = execute.onclick();
  assert.equal(clear.hidden, false);
  assert.equal(find(root, "clear-history-confirm").hidden, true);
  assert.equal(result.textContent, "正在清理已发历史…");
  for (const button of controls) {
    assert.equal(button.disabled, true);
    await button.onclick();
  }
  release({ ...allReceipt, lockReleased: true });
  await tick();
  assert.match(result.textContent, /已发历史已清空.*2 个对话、15 条记录/);
  assert.deepEqual(notices.map(value => value()), ["已发历史已清空"]);
  assert.ok(controls.every(button => button.disabled));
  assert.deepEqual(calls, [
    ["health", { mode: "summary" }], ["logs", { limit: 100 }],
    ["manage", { action: "clearHistory", scope: "all" }],
    ["health", { mode: "summary" }], ["logs", { limit: 100 }],
  ]);
  finishLogs({ items: [{ recordedAt: "2026-01-01", event: "history.clear", ok: true }], total: 1 });
  await pending;
  assert.ok(controls.every(button => !button.disabled));
  assert.equal(result.dataset.tone, "ok");
  assert.match(result.textContent, /已发历史已清空.*已清理 2 个对话、15 条记录。/);
  const option = find(root, "health-event").children.find(item => item.value === "history.clear");
  const cell = find(root, "tbody").querySelector("tr").children[1];
  assert.equal(cell.title, "history.clear");
  assert.equal(cell.textContent, "清理已发历史");
  assert.equal(option.textContent, cell.textContent);
  setLocale("en");
  assert.equal(notices[0](), "Sent history cleared");
  assert.equal(clear.textContent, "Clear all sent history");
  assert.match(result.textContent, /Sent history cleared.*Cleared 2 conversations and 15 entries\./);
  assert.equal(cell.textContent, "Clear sent history");
  assert.equal(option.textContent, cell.textContent);
  health.destroy();
});

test("a failed summary and logs refresh cannot overwrite the committed history receipt", async t => {
  const { health: root } = dom(t);
  let committed = false;
  const health = createHealth({ root, async call(name) {
    if (name === "manage") {
      committed = true;
      return allReceipt;
    }
    if (committed) throw new Error();
    return name === "logs" ? { items: [], total: 0 } : { warnings: [] };
  } });
  health.setHistoryClear(true);
  health.show();
  await tick();
  find(root, "btn clear-history-all").click();
  await find(root, "btn clear-history-confirm-run").click();
  assert.match(find(root, "health-log-error").textContent, /无法读取日志/);
  assert.match(find(root, "health-stats").textContent, /无法获取统计/);
  assert.equal(find(root, "clear-result").dataset.tone, "ok");
  assert.match(find(root, "clear-result").textContent, /已发历史已清空.*2 个对话、15 条记录/);
  health.destroy();
});

test("Health reports lock and history errors, retires stale clear writes independently of cache", async t => {
  const { health: root } = dom(t);
  const calls = [], notices = [];
  let respond, active;
  const health = createHealth({
    root, notify: value => notices.push(value()),
    async call(name, args, signal) {
      calls.push(name);
      if (name === "health") return { warnings: [] };
      if (name === "logs") return { items: [], total: 0 };
      active = signal;
      return respond();
    },
  });
  health.show();
  await tick();
  health.setHistoryClear(true);
  const clear = find(root, "btn clear-history-all"), result = find(root, "clear-result");
  const execute = find(root, "btn clear-history-confirm-run");
  for (const [reply, message] of [
    [() => ({ ...allReceipt, scope: "current" }), /无法清理/],
    [() => ({ ...allReceipt, changed: false }), /无法清理/],
    [() => ({ ...allReceipt, clearedEntries: -1 }), /无法清理/],
    [() => ({ ...allReceipt, clearedConversations: 1.5 }), /无法清理/],
    [() => ({ ...allReceipt, lockReleased: false }), /锁释放失败/],
    [() => { throw { code: "HISTORY_UNREADABLE" }; }, /访问权限/],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { committed: true, dirSyncFailed: true } }; }, /目录同步失败/],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { lockReleased: false } }; }, /锁释放失败/],
    [() => { throw { code: "HISTORY_WRITE_FAILED" }; }, /无法清理已发历史/],
  ]) {
    respond = reply;
    calls.length = 0;
    clear.click();
    await execute.onclick();
    assert.equal(result.dataset.tone, "error");
    assert.match(result.textContent, message);
    assert.deepEqual(notices.splice(0), [result.textContent]);
    assert.deepEqual(calls, ["manage", "health", "logs"]);
  }
  calls.length = 0;
  let release;
  respond = () => new Promise(resolve => { release = resolve; });
  clear.click();
  const pending = execute.onclick();
  health.setCacheClear(true);
  const cache = find(root, "btn clear-both");
  assert.equal(cache.disabled, true);
  assert.equal(active.aborted, false);
  health.setHistoryClear(false);
  assert.equal(active.aborted, true);
  assert.equal(find(root, "btn clear-history-all"), undefined);
  health.setHistoryClear(true);
  release(allReceipt);
  await pending;
  await clear.onclick();
  await execute.onclick();
  assert.deepEqual(notices, []);
  assert.deepEqual(calls, ["manage"]);
  assert.equal(cache.disabled, false);
  assert.equal(find(find(root, "health-history-clear"), "clear-result").textContent ?? "", "");
  health.destroy();
});
