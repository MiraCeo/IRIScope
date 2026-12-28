import { errorLabel, key, msg, resolveLocale, setLocale, setText } from "./i18n.mjs";
import { dismissPreview, setHoverDwellMs } from "./hover-preview.mjs";
import { cachePolicyBlock, sourceLabel } from "./governance.mjs";
import { setShowSeconds } from "./pills.mjs";
import { el } from "./ui.mjs";

const get = id => document.getElementById(id);
const unsafePaste = /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u;

// The host OS owns canonicalization, overlap and access checks. Reject only
// unambiguous input errors here; allow POSIX, drive and UNC paths.
function pathError(value) {
  if (unsafePaste.test(value)) return key("请粘贴单行路径，不含控制字符。");
  if (value.length > 4096) return key("路径过长，最多 4096 个字符。");
  if (!/^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value)) return key("请输入绝对目录路径。");
}

// Dismissal belongs to a version pair, not a vault or a conversation.
export function versionNotice(appVersion) {
  const dismissed = new Set(), banner = get("update-notice");
  return data => {
    const mismatch = typeof data.version !== "string" || data.version !== appVersion;
    const key = JSON.stringify([data.version, appVersion]);
    banner.hidden = !mismatch || dismissed.has(key);
    get("dismiss-update").onclick = () => {
      dismissed.add(key);
      banner.hidden = true;
    };
  };
}

export function createSettings({
  isAux = () => false, call, blocked, reload, hostLocale, notify, onBack, onHealth, onChange, onDisplayChange, onCopyPath,
}) {
  const back = get("settings-back"), health = get("settings-health"), content = get("settings-content");
  const categories = ["display", "vault", "cache"].map(name => ({
    button: get("settings-nav-" + name), section: get("settings-" + name),
  }));
  const dir = get("vault-dir"), preview = get("vault-preview"), create = get("vault-create");
  const form = get("vault-switch-form"), blockedBack = get("vault-blocked-back");
  const change = get("vault-switch"), result = get("vault-result"), status = get("settings-status");
  const canonical = get("vault-canonical"), active = get("vault-active"), source = get("vault-source");
  const budget = get("settings-budget"), copy = get("vault-copy");
  const locale = get("locale"), dwell = get("hover-dwell");
  const globalSize = get("grid-size-global"), auxSize = get("grid-size-aux"), seconds = get("show-seconds");
  const displayControls = [locale, dwell, globalSize, auxSize, seconds, get("replay-guide")];
  let enabled = false, pending = false, disposed = false, saved, checked, pref = "auto", timer, check;
  // A suspended edit owns both its draft and its original config revision.
  // Directory confirmation, unlike the draft, only lives while visible.
  let editing = false, visible = false, scrollTop = 0, loading, observed = 0, statusSeq = 0;
  function syncSurface() { health.hidden = isAux(); }
  syncSurface();
  let current;
  function select(tab) {
    if (current === tab) return;
    current = tab;
    for (const category of categories) {
      const active = category === tab;
      category.section.hidden = !active;
      category.button.tabIndex = active ? 0 : -1;
      category.button.setAttribute("aria-selected", String(active));
    }
    content.scrollTop = 0;
  }
  categories.forEach((category, index) => {
    const { button } = category;
    button.onclick = () => { if (visible && !pending) select(category); };
    button.onkeydown = e => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || !visible || pending) return;
      const next = e.key === "Home" ? categories[0] : e.key === "End" ? categories.at(-1)
        : e.key === "ArrowLeft" ? categories.at(index - 1)
        : e.key === "ArrowRight" ? categories[(index + 1) % categories.length] : null;
      if (!next) return;
      e.preventDefault();
      select(next);
      next.button.focus();
    };
  });
  copy.onclick = () => { if (!copy.disabled) return onCopyPath?.(saved.vaultDir, "vault"); };
  back.onclick = () => { if (visible && !pending) return onBack(); };
  blockedBack.onclick = () => { if (visible && !pending && blocked()) return onBack(); };
  health.onclick = () => { if (!isAux() && visible && enabled && !pending) return onHealth(); };
  function applyLanguage() {
    if (setLocale(resolveLocale(pref, hostLocale()))) dismissPreview();
  }
  function applyDisplay(data) {
    const gridSizeGlobal = data.gridSizeGlobal ?? "medium", gridSizeAux = data.gridSizeAux ?? "medium";
    const showSeconds = data.showSeconds ?? true;
    globalSize.value = gridSizeGlobal;
    auxSize.value = gridSizeAux;
    seconds.value = String(showSeconds);
    document.body.dataset.cardSize = isAux() ? gridSizeAux : gridSizeGlobal;
    setShowSeconds(showSeconds);
    onDisplayChange?.();
  }
  function preferences(data) {
    pref = locale.value = data.locale;
    setHoverDwellMs(data.hoverDwellMs);
    dwell.value = String(data.hoverDwellMs);
    applyLanguage();
    applyDisplay(data);
  }
  function refresh() {
    if (disposed) return;
    const overridden = saved?.vaultOverridden === true;
    const locked = !visible || !enabled || !saved || overridden;
    const busy = !locked && blocked();
    if (busy && (check || timer)) clearPreview();
    dir.readOnly = locked || pending || busy;
    dir.dataset.overridden = overridden ? "true" : "";
    dir.dataset.blocked = busy ? "true" : "";
    copy.disabled = !visible || !enabled || !onCopyPath || !saved?.vaultDir;
    for (const category of categories) category.button.disabled = pending;
    if (overridden && form.contains(document.activeElement)) {
      (copy.disabled ? get("settings-nav-vault") : copy).focus({ preventScroll: true });
    } else if (!busy && document.activeElement === blockedBack) {
      (dir.readOnly ? get("settings-nav-vault") : dir).focus({ preventScroll: true });
    }
    form.hidden = overridden;
    get("vault-override").hidden = !overridden;
    get("vault-blocked").hidden = !busy;
    get("create-option").hidden = !checked?.needsCreate;
    create.disabled = pending || locked || busy;
    preview.disabled = pending || locked || busy || !!pathError(dir.value);
    change.disabled = pending || locked || busy || !checked || checked.input !== dir.value ||
      (checked.needsCreate && !create.checked);
    for (const control of displayControls) control.disabled = pending || !visible || !enabled || !saved;
    back.disabled = health.disabled = blockedBack.disabled = pending;
  }
  function clearPreview() {
    clearTimeout(timer);
    timer = null;
    check?.abort();
    check = null;
    checked = null;
    create.checked = false;
    setText(result, "");
    result.dataset.kind = "";
    setText(canonical, "");
  }
  function invalidate() {
    clearPreview();
    refresh();
  }
  function setStatus(text, tone = "") {
    status.dataset.tone = tone;
    setText(status, text);
  }
  function retireRequest() {
    statusSeq++;
    pending = false;
    setStatus("");
  }
  async function run(action, args, done) {
    if (disposed || pending || !enabled) return;
    const request = ++statusSeq;
    pending = true;
    refresh();
    onChange?.();
    if (action === "get" || args.vaultDir) setStatus(action === "get" ? msg("正在读取设置…") : msg("正在切换资料库…"), "info");
    else setStatus("");
    try {
      let data = await call("settings", { action, ...args }), retried;
      // Coalesce newer host samples without flashing stale preferences or replaying writes.
      while (request === statusSeq && (!editing || !saved) && action === "get" && !data.reloadRequired &&
        data.revision < observed && retried !== observed) {
        retried = observed;
        data = await call("settings", { action });
      }
      if (request !== statusSeq) return;
      const diagnostic = data.lockReleased === false
        ? msg("设置已保存，但配置锁释放失败，请离线检查残留配置锁。")
        : data.dirSyncFailed
          ? msg("设置已保存，但目录同步失败，请检查磁盘状态。")
          : null;
      if (data.reloadRequired) return reload(diagnostic);
      setStatus("");
      done(data);
      if (diagnostic) {
        setStatus(diagnostic, "warning");
        if (visible) status.scrollIntoView?.({ block: "nearest" });
        else notify(diagnostic);
      } else if (data.vaultError) setStatus(() => errorLabel(data.vaultError), "error");
    } catch (err) {
      if (request !== statusSeq) return;
      if (saved) preferences(saved);
      const fallback = action === "get" ? key("无法读取设置，请重新打开设置。") : key("设置保存失败，请重试。");
      const lockFailed = err.code !== "CONFIG_LOCK_RECOVERY" &&
        (err.details?.lockReleased === false || err.details?.lockRecovery === "offline-lock-recovery");
      const label = () => {
        const primary = errorLabel(err.code, fallback);
        return lockFailed ? primary + " " + errorLabel("CONFIG_LOCK_RECOVERY") : primary;
      };
      setStatus(label, "error");
      if (visible) status.scrollIntoView?.({ block: "nearest" });
      else notify(label);
    } finally {
      if (request === statusSeq) {
        pending = false;
        refresh();
        onChange?.();
      }
    }
  }
  function describe(data) {
    setText(active, data.vaultDir);
    setText(source, sourceLabel(data.vaultSource));
    setText(get("vault-override"), msg(data.vaultSource === "explicit"
      ? key("启动参数已指定资料库，目录只读。") : key("IRIS_VAULT 已指定资料库，目录只读。")));
    budget.hidden = !data.cachePolicy && !isAux();
    budget.replaceChildren();
    if (data.cachePolicy) budget.append(cachePolicyBlock(data.cachePolicy));
    if (isAux()) budget.append(el("p", "", msg("请在完整版的「健康与日志」中清理缓存。")));
  }
  function accept(data) {
    saved = data;
    preferences(data);
    describe(data);
    dir.value = data.vaultDir;
    invalidate();
  }
  // No automatic retries on a conflict: reopening obtains a fresh revision.
  function update(patch) {
    if (patch.vaultDir && blocked()) return;
    return run("update", { expectedRevision: saved.revision, ...patch }, data => {
      if (patch.vaultDir) accept(data);
      else {
        saved = data;
        preferences(saved);
        describe(data);
      }
    });
  }
  function badge(kind, text) {
    result.dataset.kind = kind;
    setText(result, text);
  }
  dir.oninput = () => {
    if (disposed || !visible || dir.readOnly) return;
    invalidate();
    const invalid = pathError(dir.value);
    if (invalid) return badge("invalid", msg(invalid));
    if (!preview.disabled) timer = setTimeout(preview.onclick, 350);
  };
  dir.onpaste = event => {
    if (disposed || !visible || dir.readOnly) return;
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    // A single-line input silently joins pasted lines. Never validate the
    // resulting different directory. Accept Windows Copy as path quotes.
    if (unsafePaste.test(text)) {
      event.preventDefault();
      invalidate();
      return badge("invalid", msg("请粘贴单行路径，不含控制字符。"));
    }
    if (/^".+"$/.test(text)) {
      event.preventDefault();
      dir.value = text.slice(1, -1);
      dir.oninput();
    }
  };
  create.onchange = refresh;
  preview.onclick = async () => {
    if (disposed || !enabled || !visible || pending) return;
    invalidate();
    if (preview.disabled) return;
    const input = dir.value;
    check = new AbortController();
    const { signal } = check;
    const stale = () => signal.aborted || dir.value !== input || !visible;
    badge("checking", msg("正在检查…"));
    try {
      const data = await call("settings", { action: "preview", vaultDir: input }, signal);
      if (stale()) return;
      if (blocked()) return invalidate();
      const labels = { existing: key("现有资料库"), empty: key("空目录"), missing: key("目录不存在，将新建") };
      if (!Object.hasOwn(labels, data.kind) || !data.vaultDir || data.needsCreate !== (data.kind === "missing")) throw new Error();
      checked = { ...data, input };
      badge(data.kind, msg(labels[data.kind]));
      setText(canonical, data.vaultDir);
    } catch (err) {
      if (!stale()) badge("invalid", () => errorLabel(err.code, "无法检查目录，请核对路径和访问权限。"));
    } finally {
      if (!stale()) refresh();
    }
  };
  change.onclick = () => {
    // Re-check immediately before dispatch, not just when the preview ran.
    if (!visible) return;
    refresh();
    if (change.disabled) return;
    return update({ vaultDir: checked.vaultDir, ...(checked.needsCreate && { createIfMissing: true }) });
  };
  async function changeDisplay(control, patch) {
    if (!visible || control.disabled) return;
    const focused = document.activeElement === control;
    preferences({ ...saved, ...patch });
    await update(patch);
    const current = document.activeElement;
    if (focused && visible && !disposed && !control.disabled && (!current || current === document.body)) {
      control.focus({ preventScroll: true });
    }
  }
  locale.onchange = () => changeDisplay(locale, { locale: locale.value });
  dwell.onchange = () => changeDisplay(dwell, { hoverDwellMs: Number(dwell.value) });
  globalSize.onchange = () => changeDisplay(globalSize, { gridSizeGlobal: globalSize.value });
  auxSize.onchange = () => changeDisplay(auxSize, { gridSizeAux: auxSize.value });
  seconds.onchange = () => changeDisplay(seconds, { showSeconds: seconds.value === "true" });
  async function show() {
    if (disposed || !enabled || visible) return;
    visible = true;
    if (editing) {
      refresh();
      content.scrollTop = scrollTop;
    } else {
      editing = true;
      select(categories[0]);
      saved = null;
      setText(active, "");
      setText(source, "");
      budget.hidden = true;
      dir.value = "";
      invalidate();
      // A read already started by a host notification can serve this entry.
      if (pending) onChange?.();
      const origin = document.activeElement;
      await (pending ? loading : run("get", {}, accept));
      if (document.activeElement !== origin && document.activeElement !== document.body) return;
    }
    if (visible && enabled && !disposed) back.focus({ preventScroll: true });
  }
  function hide({ exit = false } = {}) {
    if (visible) {
      scrollTop = content.scrollTop;
      visible = false;
      invalidate();
    }
    if (exit) {
      retireRequest();
      editing = false;
      current = null;
      dir.value = "";
    }
  }
  refresh();
  return {
    show, hide, syncSurface,
    get enabled() { return enabled; },
    get pending() { return visible && pending; },
    get onboardingDismissed() { return enabled && saved ? saved.onboardingDismissed : undefined; },
    async dismissOnboarding() {
      const initial = saved;
      if (disposed || !enabled || initial?.onboardingDismissed !== false) return;
      try {
        const data = await call("settings", { action: "update", expectedRevision: initial.revision, onboardingDismissed: true });
        if (saved === initial) saved = data;
      } catch { /* Closing the guide never blocks navigation or retries a conflict. */ }
    },
    observe(data) {
      const available = data.capabilities?.settings === true;
      if (enabled !== available) {
        enabled = available;
        if (!enabled) {
          retireRequest();
          invalidate();
        }
        onChange?.();
      }
      // An unchanged revision does not generate another settings read.
      // Never overwrite the revision of an edit already shown to the user.
      if (Number.isSafeInteger(data.settingsRevision)) observed = Math.max(observed, data.settingsRevision);
      if (enabled && !editing && (!saved || observed > saved.revision)) {
        if (!pending) loading = run("get", {}, accept);
        return loading;
      }
    },
    hostChanged() { if (pref === "auto") applyLanguage(); },
    refresh() { if (visible) refresh(); },
    destroy() {
      disposed = true;
      editing = visible = false;
      for (const { button } of categories) button.onkeydown = button.onclick = null;
      blockedBack.onclick = null;
      copy.disabled = true;
      clearTimeout(timer);
      check?.abort();
      create.checked = false;
      change.disabled = true;
      dir.value = "";
      setText(result, "");
      setText(canonical, "");
      setText(active, "");
      setText(source, "");
      budget.hidden = true;
      budget.replaceChildren();
      retireRequest();
    },
  };
}
