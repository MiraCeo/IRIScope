import { composing, formatBytes as bytes, icon, el } from "./ui.mjs";
import { bind, errorLabel, key, languageTag, msg, onLocaleChange, setText, t, translateTemplate } from "./i18n.mjs";
import { cachePolicyBlock, cacheReceipt, clearSentHistory, number } from "./governance.mjs";

const operations = {
  inspect: msg("检查图片"), clip: msg("剪贴板入库"), overview: msg("生成概览"), crop: msg("像素裁切"), note: msg("读写笔记"),
  "ingest.commit": msg("上传入库"), "ingest.cancel": msg("取消上传"), reveal: msg("定位原件"),
  verify: msg("全库校验"), recover: msg("提交恢复"), "rebuild-index": msg("重建索引"), "alias.set": msg("重命名对话"),
  "metadata.patch": msg("编辑元数据"), "record.delete": msg("删除记录"), "cache.clear": msg("清理缓存"),
  "history.clear": msg("清理已发历史"),
  "folder.create": msg("新建文件夹"), "folder.rename": msg("重命名文件夹"),
  "folder.delete": msg("删除文件夹"), "folder.move": msg("移动对话"),
};
const sources = { mcp: "MCP", cli: "CLI", app: "App", prewarm: key("预热") };
const strategies = { single: key("单图"), fold: key("折叠"), pages: key("分页"), crop: key("裁切") };

const notices = {
  VAULT_LOCK: msg("资料库锁占用"), UPLOAD_LOCK: msg("上传锁占用"), THUMB_LOCK: msg("缩略图锁占用"),
  LOG_LOCK: msg("日志锁占用"), PENDING: msg("存在待恢复提交"), PENDING_INVALID: msg("无法读取待恢复提交"),
  INDEX_UNAVAILABLE: msg("索引不可用"), CROPS_UNAVAILABLE: msg("无法统计裁切缓存"),
  THUMBS_UNAVAILABLE: msg("无法统计缩略图缓存"), UPLOADS_UNAVAILABLE: msg("无法读取上传会话"),
  UPLOADS_NEED_ATTENTION: msg("存在过期或异常上传"),
};

const clocks = new Map(["en", "zh-CN"].map(tag => [tag, new Intl.DateTimeFormat(tag, {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
})]));
const clock = date => () => clocks.get(languageTag()).format(date);

// Filters apply to loaded pages only. Continue from the server cursor, not the
// number of visible events (a page can contain no matches).
export function filterOperations(rows, event, result, query = "") {
  const terms = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(row => {
    if ((event && row.event !== event) || (result && row.ok !== (result === "success"))) return false;
    if (!terms.length) return true;
    // Catalog keys are integer indices in the shipped App, not label strings.
    const text = [
      row.event, Object.hasOwn(operations, row.event) ? operations[row.event]() : "",
      row.source, Object.hasOwn(sources, row.source) ? t(sources[row.source]) : "",
      row.strategy, Object.hasOwn(strategies, row.strategy) ? t(strategies[row.strategy]) : "",
      ...(row.ref ? [row.ref, "#" + row.ref] : []),
      ...(row.code ? [row.code, errorLabel(row.code, "")] : []),
    ].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });
}

// Rows can rotate out of both live files while browsing a snapshot.
// Continue only the server-issued snapshot, never the rendered row count.
export function requestLogPage(call, cursor) {
  return call("logs", { ...(cursor && { cursor }), limit: 100 });
}

export function auditStatus(report) {
  const { ok, errorCount = 0, warningCount = 0, lockReleased } = report;
  if (lockReleased === false) return { title: t("资料库锁释放失败 · 需离线恢复"), tone: "error" };
  if (!ok || errorCount) return { title: t("校验未通过"), tone: "error" };
  if (warningCount) return { title: t("原件校验通过 · 有诊断提醒"), tone: "notice" };
  return { title: t("全库校验通过"), tone: "ok" };
}

function metric(label, value, exactBytes) {
  const item = el("div");
  const data = el("dd", "", value);
  if (Number.isFinite(exactBytes)) bind(data, "title", () => number(exactBytes) + " B");
  item.append(el("dt", "", msg(label)), data);
  return item;
}

const known = n => Number.isFinite(n) && n >= 0;

function meterState(used, limit) {
  if (limit === 0) return { mode: "disabled" };
  if (!known(limit)) return { mode: "unknown-limit" };
  if (!known(used)) return { mode: "unknown-usage" };
  const ratio = used / limit;
  return { mode: "bar", pct: Math.round(ratio * 100), fill: Math.min(1, Math.max(0, ratio)) };
}

function meter(label, used, limit, slots) {
  const { mode, pct, fill } = meterState(used, limit);
  const row = el("section", "health-meter");
  row.dataset.mode = mode;
  const amount = (n, format) => known(n) ? format(n) : t("未知");
  const pair = format => amount(used, format) + " / " + amount(limit, format);
  const value = el("span", "health-value", () => mode === "disabled" ? t("已禁用 (0)") :
    pair(slots ? number : bytes) + (mode === "bar" ? " · " + pct + "%" : ""));
  if (!slots) bind(value, "title", () => pair(n => number(n) + " B"));
  row.append(el("span", "", msg(label)), value);
  if (slots) {
    const evictable = mode === "bar" && used >= limit * .85 && known(slots.protected) &&
      slots.protected < used && slots.protected < limit;
    row.append(el("small", "health-slot-note", () => t("近 5 秒保护") + " " + amount(slots.protected, number) +
      (evictable ? " · " + t("冷缓存可自动淘汰") : "")));
  }
  if (mode === "bar" || mode === "disabled") {
    const track = el("span", "health-track");
    const segment = (name, width) => {
      const part = el("span", name);
      part.style.width = width * 100 + "%";
      track.append(part);
    };
    if (mode === "bar") {
      // Keep the counters exact even if a concurrent eviction left the
      // sampled protection count higher than usage, or usage over budget.
      let protectedFill = 0;
      if (slots) {
        if (known(slots.protected)) {
          protectedFill = Math.min(fill, slots.protected / limit);
          segment("health-protected", protectedFill);
        }
        if (known(slots.protected) && slots.protected >= limit) row.dataset.alert = "error";
        else if (used >= limit) row.dataset.alert = "warning";
      } else if (fill >= .8) row.dataset.alert = fill >= .95 ? "error" : "warning";
      segment("health-fill", fill - protectedFill);
    }
    row.append(track);
  }
  return row;
}

export function renderSummary(root, data, policy = root) {
  const { byNoteStatus: counts, totalItems, totalBlobBytes, warnings = [], cropSlots: slots, cachePolicy } = data;
  const totals = el("dl", "health-totals");
  totals.append(metric(key("图片总数"), number(totalItems)), metric(key("原件占用"), bytes(totalBlobBytes), totalBlobBytes));
  const scale = el("div", "health-scale");
  const legend = el("dl", "health-legend");
  for (const [level, label] of [["verified-1:1", key("已核验")], ["overview", key("仅概览")], ["none", key("无记录")]]) {
    const count = counts?.[level];
    const block = el("span");
    block.style.flexGrow = String(count || 0);
    scale.append(block);
    legend.append(metric(label, number(count)));
  }
  const cache = el("div", "health-cache");
  cache.append(
    meter(key("裁切缓存空间"), data.cropsBytes, cachePolicy?.cropBytes?.limit),
    meter(key("裁切缓存槽位"), slots?.used, slots?.limit, slots ?? {}),
    meter(key("缩略图缓存空间"), data.thumbsBytes, cachePolicy?.thumbBytes?.limit),
  );
  const metrics = el("dl", "health-metrics");
  metrics.append(
    metric(key("活动上传"), number(data.activeUploads)),
    metric(key("预留空间"), bytes(data.reservedBytes), data.reservedBytes),
    metric(key("提交中"), number(data.committingUploads)),
  );
  for (const [field, label] of [
    ["expiredUploads", key("过期上传")], ["invalidUploads", key("异常上传")],
    ["pending", key("待恢复提交")], ["droppedEvents", key("丢弃日志")],
  ]) {
    const value = data[field], item = metric(label, number(value));
    if (Number.isFinite(value) && value > 0) {
      item.dataset.alert = field === "pending" || field === "invalidUploads" ? "error" : "warning";
    }
    metrics.append(item);
  }
  const alert = el("div", "health-notices");
  const slotWarning = slots && Number.isFinite(slots.limit) && slots.limit > 0 && (slots.protected >= slots.limit
    ? msg("受保护的槽位已达上限，生成新概览或裁切图时可能遇到 CACHE_BUSY。")
    : known(slots.used) && slots.used >= slots.limit && known(slots.protected) ?
      msg("无空闲预热槽位，冷缓存仍可淘汰。") : null);
  alert.dataset.tone = warnings.length || slotWarning ? "notice" : "ok";
  if (slotWarning) alert.append(el("span", "", slotWarning));
  else if (!warnings.length) setText(alert, msg("无待处理告警"));
  for (const code of warnings) {
    const warning = el("span", "", Object.hasOwn(notices, code) ? notices[code] : code);
    warning.title = code;
    alert.append(warning);
  }
  root.replaceChildren(alert, totals, scale, legend, cache, metrics);
  if (cachePolicy) policy.append(cachePolicyBlock(cachePolicy));
}

function renderAudit(root, report) {
  const status = auditStatus(report);
  const { checkedBlobs, checkedNotes, totalBytes, errorCount, warningCount, temporaryFileCount } = report;
  const header = el("strong", "", () => auditStatus(report).title);
  header.dataset.tone = status.tone;
  root.replaceChildren(header, el("p", "", msg("上次校验 {0}", clock(new Date()))),
    el("p", "", msg("原件 {0} · 笔记 {1} · {2}", number(checkedBlobs), number(checkedNotes), bytes(totalBytes))),
    el("p", "", msg("错误 {0} · 提醒 {1} · 临时文件 {2}", number(errorCount), number(warningCount), number(temporaryFileCount))));
  if (report.lockError) root.append(el("p", "", report.lockError));
  for (const [name, rows, total, open] of [
    [key("错误详情 ({0})"), report.errors, errorCount, true],
    [key("提醒详情 ({0})"), report.warnings, warningCount, false],
  ]) {
    if (!rows?.length) continue;
    const group = el("details");
    group.open = open;
    group.append(el("summary", "", () => t(name, total ?? rows.length) + (rows.length < total ? t("（前 {0} 条）", rows.length) : "")));
    const list = el("ul");
    for (const row of rows) list.append(el("li", "", row));
    group.append(list);
    root.append(group);
  }
}

export function logRow(item) {
  const row = el("tr");
  const date = new Date(item.recordedAt);
  const time = el("time", "", clock(date));
  time.dateTime = item.recordedAt;
  bind(time, "title", () => date.toLocaleString(languageTag()));
  const event = el("td", "", Object.hasOwn(operations, item.event) ? operations[item.event] : item.event);
  event.title = item.event;
  const source = Object.hasOwn(sources, item.source) && sources[item.source];
  const strategy = Object.hasOwn(strategies, item.strategy) && strategies[item.strategy];
  const cache = typeof item.cached === "boolean" && (item.cached ? key("缓存命中") : key("新生成"));
  if (source || strategy || item.ref || cache) {
    const detail = el("small", "health-log-detail");
    for (const part of [source && msg(source), strategy && msg(strategy), item.ref && "#" + item.ref, cache && msg(cache)]) {
      if (part) detail.append(el("span", "health-log-part", part));
    }
    event.append(detail);
  }
  const status = el("span", "health-result", msg(item.ok ? key("成功") : key("失败")));
  status.dataset.tone = item.ok ? "ok" : "error";
  const outcome = el("td");
  outcome.append(status);
  if (item.code) {
    const code = el("small", "health-code", item.code);
    bind(code, "title", () => {
      const label = errorLabel(item.code, item.code);
      return item.code === label ? label : item.code + " · " + label;
    });
    outcome.append(code);
  }
  const timestamp = el("td");
  timestamp.append(time);
  row.append(timestamp, event, outcome, el("td", "", number(item.durationMs) + " ms"), el("td", "", bytes(item.bytes)));
  return row;
}

function mount({ root, call, onBack, visible, notify }) {
  // Static shell only. User-supplied data and diagnostics always use textContent.
  root.innerHTML = `
    <header class="workspace-header health-header">
      <button type="button" class="btn health-back">返回</button>
      <h2 id="health-title">健康与日志</h2>
      <button type="button" class="btn health-refresh" aria-label="刷新" title="刷新"><span class="health-refresh-label">刷新</span></button>
    </header>
    <div class="health-tabs" role="tablist" aria-labelledby="health-title">
      <button type="button" class="health-tab-overview" role="tab" aria-selected="true" aria-controls="health-overview">概览与维护</button>
      <button type="button" class="health-tab-logs" role="tab" aria-selected="false" aria-controls="health-history">操作日志</button>
    </div>
    <div class="health-body">
      <section id="health-overview" class="health-overview" tabindex="0" aria-label="资料库概览">
        <h3>资料库概览</h3>
        <div class="health-stats" role="status"></div>
        <section class="health-maintenance" tabindex="-1" aria-label="资料库维护">
          <div class="health-policy"></div>
          <section class="health-clear" aria-label="缓存维护" hidden></section>
          <section class="health-history-clear" aria-label="已发历史" hidden></section>
        </section>
        <button type="button" class="btn health-verify">执行全库校验</button>
        <p class="health-hint">只读检查原件、笔记和索引，不自动修复。</p>
        <div class="health-report" role="status"></div>
      </section>
      <section id="health-history" class="health-history" aria-label="操作日志">
        <div class="health-filters">
          <h3>操作日志</h3>
          <select class="health-event" aria-label="按事件筛选"><option value="">全部事件</option></select>
          <select class="health-outcome" aria-label="按结果筛选">
            <option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option>
          </select>
          <input type="search" class="health-search" aria-label="搜索日志" placeholder="筛选短 ID、错误码或来源" autocomplete="off">
        </div>
        <p class="health-counter" role="status"></p>
        <div class="health-scroll" tabindex="0" role="region" aria-label="操作记录">
          <table aria-label="最近的操作">
            <colgroup><col><col><col><col><col></colgroup>
            <thead><tr><th>时间</th><th>事件</th><th>结果</th><th>耗时</th><th>大小</th></tr></thead>
            <tbody></tbody>
          </table>
          <p class="health-empty"></p>
        </div>
        <p class="health-log-error" role="alert"></p>
        <button type="button" class="btn health-more" hidden>加载更多</button>
      </section>
    </div>`;
  translateTemplate(root);
  const get = selector => root.querySelector(selector);
  const back = get(".health-back"), maintenance = get(".health-maintenance"), policy = get(".health-policy");
  const overview = get(".health-overview"), tabs = get(".health-tabs");
  const tabOverview = get(".health-tab-overview"), tabLogs = get(".health-tab-logs");
  const stats = get(".health-stats"), report = get(".health-report"), scroll = get(".health-scroll");
  const verify = get(".health-verify"), refresh = get(".health-refresh"), more = get(".health-more");
  const event = get(".health-event"), outcome = get(".health-outcome"), table = get("tbody");
  const search = get(".health-search");
  const logError = get(".health-log-error"), counter = get(".health-counter"), empty = get(".health-empty");
  back.prepend(icon("arrow-left", 16));
  back.onclick = onBack;
  refresh.prepend(icon("refresh", 16));
  verify.prepend(icon("shield", 16));
  for (const [id, label] of Object.entries(operations)) {
    const option = new Option("", id);
    setText(option, label);
    event.add(option);
  }

  let entries = [], next = null, total = 0, invalid = 0, logGeneration = 0;
  let query = "", lastLang, resetHistory;
  const badge = () => setText(tabLogs, () => total > 0 ? t("操作日志 ({0})", total) : t("操作日志"));
  const saved = { overview: 0, scroll: 0 };
  function saveScroll() {
    // display:none reports zero even though the other pane has not moved.
    if (overview.offsetHeight > 0) saved.overview = overview.scrollTop;
    if (scroll.offsetHeight > 0) saved.scroll = scroll.scrollTop;
  }
  function restoreScroll() {
    overview.scrollTop = saved.overview;
    scroll.scrollTop = saved.scroll;
  }
  function setTab(next) {
    saveScroll();
    if (next === "logs") resetHistory?.();
    root.dataset.tab = next;
    for (const [tab, name] of [[tabOverview, "overview"], [tabLogs, "logs"]]) {
      tab.setAttribute("aria-selected", String(next === name));
      tab.tabIndex = next === name ? 0 : -1;
    }
    restoreScroll();
  }
  setTab("overview");
  tabOverview.onclick = () => setTab("overview");
  tabLogs.onclick = () => setTab("logs");
  tabs.onkeydown = e => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
    let next;
    if (e.key === "Home") next = "overview";
    else if (e.key === "End") next = "logs";
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") next = root.dataset.tab === "logs" ? "overview" : "logs";
    else return;
    e.preventDefault();
    setTab(next);
    (next === "logs" ? tabLogs : tabOverview).focus({ preventScroll: true });
  };
  function renderLogs(append = false) {
    if (lastLang !== languageTag()) append = false;
    lastLang = languageTag();
    const matches = filterOperations(entries, event.value, outcome.value, query);
    const filtering = event.value || outcome.value || query.trim();
    setText(counter, () => (filtering ? t("匹配 {0} 条 · ", matches.length) : "") +
      t("已加载 {0} / {1} 条", entries.length, total) + (invalid ? t(" · 已跳过 {0} 条异常记录", invalid) : ""));
    if (!append) {
      table.replaceChildren();
      scroll.scrollTop = 0;
      saved.scroll = 0;
    }
    const fragment = document.createDocumentFragment();
    for (const item of matches.slice(table.rows.length)) fragment.append(logRow(item));
    table.append(fragment);
    setText(empty, matches.length ? "" :
      msg(entries.length ? key("已加载的记录中没有匹配项") : key("暂无操作记录")));
    more.hidden = next == null;
  }
  event.onchange = outcome.onchange = () => renderLogs();
  function applySearch() {
    query = search.value;
    renderLogs();
  }
  search.oninput = e => { if (!composing(e)) applySearch(); };
  search.oncompositionend = applySearch;
  search.onkeydown = e => {
    if (e.key === "Escape" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.defaultPrevented && !composing(e) && search.value) {
      e.preventDefault();
      search.value = "";
      applySearch();
    }
  };
  onLocaleChange(search, () => {
    if (lastLang !== languageTag() && query.trim() && entries.length) renderLogs();
  });

  async function summary() {
    setText(stats, msg("正在读取统计…"));
    policy.replaceChildren();
    try {
      renderSummary(stats, await call("health", { mode: "summary" }), policy);
    } catch (err) {
      setText(stats, () => errorLabel(err.code, "无法获取统计，请刷新重试。"));
    }
    // First load expands the metrics above the explicit Settings destination.
    if (visible() && !document.hidden && document.activeElement === maintenance) maintenance.scrollIntoView({ block: "nearest" });
  }
  async function logs(append) {
    const generation = append ? logGeneration : ++logGeneration;
    setText(logError, "");
    if (!append) {
      setText(counter, msg("正在读取最近 100 条记录…"));
      setText(empty, "");
      table.replaceChildren();
      next = null;
      entries = [];
      total = invalid = 0;
      badge();
      more.hidden = true;
    }
    try {
      const page = await requestLogPage(call, next);
      if (generation !== logGeneration) return;
      entries.push(...page.items);
      next = page.nextCursor;
      total = page.total;
      invalid = page.invalid;
      badge();
      renderLogs(append);
    } catch (err) {
      if (generation !== logGeneration) return;
      if (err.code === "LOG_CURSOR_EXPIRED") {
        next = null;
        more.hidden = true;
        setText(logError, msg("日志快照已过期，请刷新后重新浏览。"));
        return;
      }
      if (!append) setText(counter, "");
      setText(logError, () => errorLabel(err.code, append ? key("加载失败，请重试。") : key("无法读取日志，请刷新重试。")));
    }
  }
  async function audit() {
    setText(report, msg("正在核对全部原件，请稍候…"));
    if (!document.hidden) report.scrollIntoView({ block: "nearest" });
    try {
      renderAudit(report, await call("health", { mode: "verify" }));
    } catch (err) {
      setText(report, () => errorLabel(err.code, "校验未完成，请稍后重试。"));
    }
    if (visible() && !document.hidden && overview.offsetHeight > 0) report.scrollIntoView({ block: "nearest" });
  }

  const reload = () => Promise.all([summary(), logs(false)]);
  const buttons = new Set([refresh, verify, more]);
  // Each capability retires its own controls and queued writes. Both use the
  // same busy lock through the post-write summary and log refresh.
  function clearGroup(controls, title, setup) {
    let permission;
    return enabled => {
      if (enabled === !!permission) return;
      permission?.abort();
      permission = enabled ? new AbortController() : null;
      for (const button of controls.querySelectorAll("button")) buttons.delete(button);
      controls.hidden = !enabled;
      controls.replaceChildren();
      if (!enabled) return;
      const { signal } = permission;
      const result = el("div", "clear-result");
      result.setAttribute("role", "status");
      function action(name, label) {
        const button = el("button", "btn clear-" + name, msg(label));
        button.type = "button";
        button.disabled = busy;
        buttons.add(button);
        return button;
      }
      function submit(button, clear, target) {
        if (signal.aborted) return;
        return run(button, async () => {
          // Publish the write receipt before either independent read settles.
          await clear(result, signal, target);
          if (!signal.aborted) await reload();
        });
      }
      controls.append(el("h4", "health-subhead", msg(title)));
      setup(controls, action, submit, signal);
      controls.append(result);
    };
  }
  const setCacheClear = clearGroup(get(".health-clear"), key("缓存维护"), (controls, action, submit) => {
    const actions = el("div", "clear-actions");
    for (const [target, label] of [
      ["crops", key("清理切片缓存")], ["thumbs", key("清理缩略图缓存")], ["both", key("清理全部缓存")],
    ]) {
      const button = action(target, label);
      button.onclick = () => submit(button, clearCache, target);
      actions.append(button);
    }
    controls.append(actions, el("p", "health-hint", msg("跳过使用中或近 5 秒内的缓存，保留原件和笔记。")));
  });
  const setHistoryClear = clearGroup(get(".health-history-clear"), key("已发历史"), (controls, action, submit, signal) => {
    const trigger = action("history-all", key("清空全部已发历史"));
    const confirm = el("div", "clear-history-confirm");
    const note = el("p", "health-confirm-note");
    note.id = "health-history-confirm-note";
    note.setAttribute("role", "status");
    note.setAttribute("aria-atomic", "true");
    const actions = el("div", "clear-confirm-actions");
    const cancel = action("history-cancel", key("取消"));
    const execute = action("history-confirm-run", key("确认清空"));
    execute.setAttribute("aria-describedby", note.id);
    actions.append(cancel, execute);
    confirm.append(note, actions);
    controls.append(trigger, confirm);

    function reset(returnFocus = false) {
      confirm.hidden = true;
      trigger.hidden = false;
      setText(note, "");
      if (returnFocus) trigger.focus();
    }
    resetHistory = reset;
    reset();
    trigger.onclick = e => {
      if (!visible() || busy || signal.aborted || !confirm.hidden) return;
      trigger.hidden = true;
      confirm.hidden = false;
      setText(note, msg("将清空所有对话的已发历史，此操作无法撤销。"));
      // A pointer double-click must not scroll the second button under the pointer.
      cancel.focus({ preventScroll: e?.detail > 0 });
    };
    cancel.onclick = () => { if (!confirm.hidden) reset(true); };
    controls.onkeydown = e => {
      if (e.key === "Enter" && e.repeat) e.preventDefault();
      if (e.key === "Escape" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
          !e.defaultPrevented && !composing(e) && !confirm.hidden && controls.contains(document.activeElement)) {
        e.preventDefault();
        reset(true);
      }
    };
    execute.onclick = () => {
      if (!confirm.hidden) return submit(trigger, clearHistory);
    };
    signal.onabort = () => {
      reset();
      resetHistory = controls.onkeydown = null;
    };
  });

  async function clearCache(result, signal, target) {
    result.dataset.tone = "notice";
    setText(result, msg("正在清理缓存…"));
    let receipt;
    try {
      receipt = await call("manage", { action: "clearCache", target }, signal);
    } catch (err) {
      if (signal.aborted) return;
      if (err.details?.crops || err.details?.thumbs || err.details?.lockReleased === false) receipt = err.details;
      else {
        result.dataset.tone = "error";
        const problem = () => errorLabel(err.code, "无法清理缓存。");
        setText(result, problem);
        notify?.(problem);
        return;
      }
    }
    if (signal.aborted) return;
    cacheReceipt(result, receipt, target);
    if (receipt.lockReleased === false) return notify?.(msg("资料库锁释放失败 · 需离线恢复"));
    const problem = receipt.partial ? key("部分缓存未清理") : key("缓存清理完成");
    const details = (target === "both" ? [receipt.crops, receipt.thumbs] : [receipt[target]])
      .filter(item => known(item?.cleared) && known(item.bytesCleared));
    if (!details.length) return notify?.(msg(problem));
    const cleared = details.reduce((sum, item) => sum + item.cleared, 0);
    const bytesCleared = details.reduce((sum, item) => sum + item.bytesCleared, 0);
    notify?.(msg("{0}：清理 {1} 项，释放 {2}", msg(problem), cleared, bytes(bytesCleared)));
  }
  async function clearHistory(result, signal) {
    result.dataset.tone = "notice";
    setText(result, msg("正在清理已发历史…"));
    const { committed, clearedConversations, clearedEntries, error } = await clearSentHistory(call, "all", signal);
    if (signal.aborted) return;
    result.dataset.tone = error ? "error" : "ok";
    setText(result, error ?? (() => t("已发历史已清空") + " · " +
      t("已清理 {0} 个对话、{1} 条记录。", number(clearedConversations), number(clearedEntries))));
    if (error) notify?.(error);
    else if (committed) notify?.(msg("已发历史已清空"));
  }

  // Navigation never cancels a committed task or starts another one.
  let busy = false;
  async function run(task, execute) {
    if (busy || !visible()) return;
    resetHistory?.();
    busy = true;
    for (const button of buttons) button.disabled = true;
    task.setAttribute("aria-busy", "true");
    try {
      await execute();
    } finally {
      task.removeAttribute("aria-busy");
      busy = false;
      for (const button of buttons) button.disabled = false;
    }
  }
  refresh.onclick = () => run(refresh, reload);
  verify.onclick = () => run(verify, audit);
  more.onclick = () => next != null && run(more, () => logs(true));
  function focus(cache) {
    if (!visible()) return;
    if (cache) setTab("overview");
    if (document.hidden) return;
    (cache ? maintenance : back).focus({ preventScroll: true });
    if (cache) maintenance.scrollIntoView({ block: "nearest" });
  }
  return { focus, refresh: refresh.onclick, restoreScroll, hide() { saveScroll(); resetHistory?.(); }, setCacheClear, setHistoryClear };
}

export function createHealth({ root, call, onBack, notify }) {
  let panel, cacheClear = false, historyClear = false, destroyed = false;
  const visible = () => !destroyed && !root.hidden;
  return {
    show({ cache = false } = {}) {
      if (destroyed) return;
      root.hidden = false;
      // Keep the actual DOM, log snapshot and both scroll containers on Back.
      if (!panel) {
        panel = mount({ root, call, onBack, visible, notify });
        panel.setCacheClear(cacheClear);
        panel.setHistoryClear(historyClear);
        panel.refresh();
      } else panel.restoreScroll();
      panel.focus(cache);
    },
    hide() {
      if (!root.hidden) panel?.hide();
      root.hidden = true;
    },
    setCacheClear(enabled) {
      cacheClear = enabled === true;
      panel?.setCacheClear(cacheClear);
    },
    setHistoryClear(enabled) {
      historyClear = enabled === true;
      panel?.setHistoryClear(historyClear);
    },
    destroy() {
      destroyed = root.hidden = true;
      panel?.setCacheClear(false);
      panel?.setHistoryClear(false);
      root.replaceChildren();
      panel = undefined;
    },
  };
}
