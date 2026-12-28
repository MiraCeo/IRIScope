import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { en, setLocale } from "../app/i18n.mjs";
import { getShowSeconds, setShowSeconds } from "../app/pills.mjs";
import { createSettings } from "../app/settings.mjs";
import { dom, fire } from "./app-fixture.mjs";

const prefs = { revision: 7, vaultDir: "/fixture", vaultSource: "config", vaultOverridden: false,
  locale: "zh", hoverDwellMs: 400 };
const sample = { capabilities: { settings: true }, settingsRevision: 7 };

function fixture(t, reply, aux = false, options = {}) {
  const n = dom(t), calls = [], routes = [];
  const page = createSettings({
    isAux: () => aux, hostLocale: () => "zh", blocked: () => false, ...options,
    call(name, args, signal) {
      assert.equal(name, "settings");
      calls.push(args);
      return reply(args, signal);
    },
    onBack: () => routes.push("back"), onHealth: () => routes.push("health"),
    notify: assert.fail, reload: assert.fail,
  });
  t.after(() => page.destroy());
  t.after(() => setShowSeconds(true));
  return { n, calls, routes, page };
}

test("Display rows use stable option values and translated labels", () => {
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const display = html.match(/<section id="settings-display"[^>]*>([\s\S]*?)<\/section>/)[1];
  const sizes = [["small", "小"], ["medium", "中"], ["large", "大"]];
  const rows = [...display.matchAll(/<label class="setting-row">\s*<span class="setting-label"><span>([^<]+)<\/span><small class="setting-help">([^<]+)<\/small><\/span>\s*<select id="([^"]+)">([\s\S]*?)<\/select>\s*<\/label>/g)];
  assert.deepEqual(rows.map(row => row[3]), ["locale", "hover-dwell", "grid-size-global", "grid-size-aux", "show-seconds"]);
  for (const [, title, help] of rows) {
    assert.match(en[title], /[a-z]/i);
    assert.match(en[help], /[a-z]/i);
  }
  for (const [id, title, choices] of [
    ["grid-size-global", "全页卡片尺寸", sizes],
    ["grid-size-aux", "辅栏卡片尺寸", [
      ["medium", "自动 · 均衡 (5M)"], ["auto-4l", "自动 · 清晰优先 (4L)"], sizes[0], sizes[2],
    ]],
    ["show-seconds", "时间与命名精度", [["true", "显示秒（HH:mm:ss）"], ["false", "精简（HH:mm）"]]],
  ]) {
    const row = rows.find(row => row[3] === id);
    assert.equal(row[1], title);
    assert.deepEqual(Array.from(row[4].matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g),
      ([, value, label]) => [value, label]), choices);
    for (const key of [title, ...choices.map(([, label]) => label)]) assert.match(en[key], /[a-z]/i, key);
  }
});

const displayIds = ["grid-size-global", "grid-size-aux", "show-seconds"];
for (const aux of [false, true]) {
  test("Display changes immediately, saving only the edited preference: " + (aux ? "aux" : "global"), async t => {
    let saved = { ...prefs, gridSizeGlobal: "large", gridSizeAux: "small", showSeconds: false };
    const renders = [];
    const { page, calls, n } = fixture(t, ({ action, expectedRevision, ...patch }) => {
      if (action === "update") saved = { ...saved, ...patch, revision: saved.revision + 1 };
      return saved;
    }, aux, { onDisplayChange: () => renders.push([document.body.dataset.cardSize, getShowSeconds()]) });
    const controls = displayIds.map(id => n[id]);
    const checkDisabled = disabled => controls.forEach(control => assert.equal(control.disabled, disabled));
    checkDisabled(true);
    await page.observe(sample);
    assert.deepEqual(renders, [[aux ? "small" : "large", false]]);
    checkDisabled(true);
    await page.show();
    checkDisabled(false);
    assert.deepEqual(controls.map(control => control.value), ["large", "small", "false"]);

    for (const [control, value, patch, size, seconds] of [
      [controls[0], "medium", { gridSizeGlobal: "medium" }, aux ? "small" : "medium", false],
      [controls[1], "auto-4l", { gridSizeAux: "auto-4l" }, aux ? "auto-4l" : "medium", false],
      [controls[1], "large", { gridSizeAux: "large" }, aux ? "large" : "medium", false],
      [controls[2], "true", { showSeconds: true }, aux ? "large" : "medium", true],
      [controls[2], "false", { showSeconds: false }, aux ? "large" : "medium", false],
    ]) {
      const expectedRevision = saved.revision;
      control.value = value;
      renders.length = 0;
      const pending = control.onchange();
      assert.deepEqual(renders, [[size, seconds]]);
      assert.deepEqual(calls.at(-1), { action: "update", expectedRevision, ...patch });
      checkDisabled(true);
      await pending;
      checkDisabled(false);
      assert.deepEqual(renders.at(-1), [size, seconds]);
      assert.equal(control.value, value);
    }
    page.hide();
    checkDisabled(true);
  });
}

test("Older settings default to medium and seconds, and a failed save restores the display", async t => {
  const { page, n } = fixture(t, ({ action }) => {
    if (action === "update") throw new Error("offline");
    return prefs;
  });
  await page.observe(sample);
  await page.show();
  const defaults = () => {
    assert.deepEqual(displayIds.map(id => n[id].value), ["medium", "medium", "true"]);
    assert.equal(document.body.dataset.cardSize, "medium");
    assert.equal(getShowSeconds(), true);
  };
  defaults();
  for (const [id, value] of [["grid-size-global", "large"], ["show-seconds", "false"]]) {
    n[id].value = value;
    await n[id].onchange();
    assert.match(n["settings-status"].textContent, /设置保存失败/);
    assert.equal(n["settings-status"].dataset.tone, "error");
    defaults();
  }
});

test("Settings adopts an outstanding host read and blocks navigation only once visible", async t => {
  let finish;
  const { page, n, calls, routes } = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const background = page.observe(sample);
  assert.equal(page.pending, false);
  const opening = page.show();
  assert.equal(page.pending, true);
  assert.equal(n["settings-status"].dataset.tone, "info");
  assert.equal(n["settings-aux-jump"], undefined);
  assert.deepEqual(n["settings-content"].children.slice(-3).map(el => el.id),
    ["settings-display", "settings-vault", "settings-cache"]);
  assert.equal(n["settings-back"].disabled, true);
  assert.equal(n["vault-blocked-back"].disabled, true);
  n["settings-back"].onclick();
  n["vault-blocked-back"].onclick();
  n["settings-health"].onclick();
  n["settings-nav-cache"].onclick();
  assert.ok(!fire(n["settings-nav-display"], "keydown", { key: "End" }).defaultPrevented);
  assert.equal(n["settings-display"].hidden, false);
  assert.deepEqual(routes, []);
  finish(prefs);
  await Promise.all([background, opening]);
  assert.deepEqual(calls, [{ action: "get" }]);
  assert.equal(page.pending, false);
  assert.equal(n["settings-status"].dataset.tone, "");
  assert.equal(n["settings-back"].disabled, false);
  assert.equal(n["vault-blocked-back"].disabled, false);
  n["settings-nav-cache"].onclick();
  n["settings-health"].onclick();
  assert.deepEqual(routes, ["health"]);
});

test("Suspension aborts an in-flight preview even if the reply arrives after returning to the same path", async t => {
  let release, request;
  const { page, n, calls } = fixture(t, ({ action }, signal) => {
    if (action === "preview") {
      request = signal;
      return new Promise(resolve => { release = resolve; });
    }
    return prefs;
  });
  await page.observe(sample);
  await page.show();
  n["vault-dir"].value = "/draft";
  n["vault-dir"].oninput();
  const pending = n["vault-preview"].onclick();
  n["settings-nav-cache"].onclick();
  n["settings-content"].scrollTop = 35;
  page.hide();
  assert.equal(request.aborted, true);
  n["settings-content"].scrollTop = 0;
  await page.observe({ ...sample, settingsRevision: 8 });
  await page.show();
  assert.equal(n["settings-content"].scrollTop, 35);
  assert.equal(n["settings-nav-cache"].attributes["aria-selected"], "true");
  n["settings-nav-vault"].onclick();
  release({ vaultDir: "/draft", kind: "empty", needsCreate: false });
  await pending;
  assert.equal(n["vault-dir"].value, "/draft");
  assert.equal(n["vault-switch"].disabled, true);
  assert.equal(n["vault-canonical"].textContent, "");
  assert.deepEqual(calls.map(row => row.action), ["get", "get", "preview"]);
  n["settings-nav-display"].onclick();
  n["hover-dwell"].value = "200";
  await n["hover-dwell"].onchange();
  assert.deepEqual(calls.at(-1), { action: "update", expectedRevision: 7, hoverDwellMs: 200 });
  page.hide();
  page.hide({ exit: true });
  await page.show();
  assert.equal(calls.at(-1).action, "get");
  assert.equal(n["vault-dir"].value, "/fixture");
  assert.equal(n["settings-display"].hidden, false);
});

test("Aux Settings shows a bilingual cache hint, never a Health route", async t => {
  const { page, n, routes } = fixture(t, () => prefs, true);
  await page.observe(sample);
  await page.show();
  n["settings-nav-cache"].click();
  assert.equal(n["settings-cache"].hidden, false);
  assert.equal(n["settings-health"].hidden, true);
  n["settings-health"].onclick();
  assert.deepEqual(routes, []);
  const hint = n["settings-budget"].children.at(-1);
  assert.match(hint.textContent, /请在完整版的「健康与日志」中清理缓存/);
  setLocale("en");
  assert.match(hint.textContent, /Health & Logs in the full-page app/);
  setLocale("zh");
});

test("Settings markup pairs tabs and panels in reading order, with status outside them", () => {
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const keys = ["display", "vault", "cache"];
  assert.match(html, /<nav id="settings-nav" role="tablist"/);
  assert.doesNotMatch(html, /settings-aux-jump|settings-jump-/);
  assert.match(html, /id="settings-content">\s*<p id="settings-status" role="alert"><\/p>\s*<section/);
  const tabs = [...html.matchAll(/id="settings-nav-(\w+)" role="tab" aria-selected="(\w+)" aria-controls="settings-\1" tabindex="(-?\d+)"/g)];
  assert.deepEqual(tabs.map(m => m.slice(1)), keys.map((key, i) => [key, String(!i), i ? "-1" : "0"]));
  const panels = [...html.matchAll(/<section id="settings-(\w+)" role="tabpanel" aria-labelledby="settings-nav-\1"( hidden)?>/g)];
  assert.deepEqual(panels.map(m => [m[1], !!m[2]]), keys.map((key, i) => [key, !!i]));
});

for (const aux of [false, true]) {
  test("Settings activates one tab, preserves status and respects modified keys: " + (aux ? "aux" : "global"), async t => {
    const { page, n, calls } = fixture(t, () => prefs, aux);
    const content = n["settings-content"], names = ["display", "vault", "cache"];
    const tab = name => n["settings-nav-" + name];
    function selected(current) {
      for (const name of names) {
        assert.equal(tab(name).getAttribute("aria-selected"), String(current === name));
        assert.equal(tab(name).tabIndex, current === name ? 0 : -1);
        assert.equal(n["settings-" + name].hidden, current !== name);
      }
    }
    await page.observe(sample);
    await page.show();
    selected("display");
    assert.equal(n["settings-health"].hidden, aux);
    tab("display").focus();
    n["settings-status"].textContent = "error";
    for (const [key, dest] of [["ArrowLeft", "cache"], ["ArrowRight", "display"], ["ArrowRight", "vault"],
      ["End", "cache"], ["Home", "display"]]) {
      content.scrollTop = 42;
      assert.ok(fire(document.activeElement, "keydown", { key }).defaultPrevented);
      selected(dest);
      assert.equal(document.activeElement, tab(dest));
      assert.equal(content.scrollTop, 0);
      assert.equal(content.firstChild.textContent, "error");
    }
    content.scrollTop = 21;
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "defaultPrevented"]) {
      tab("display").onkeydown({ key: "ArrowLeft", [modifier]: true, preventDefault: assert.fail });
    }
    for (const key of ["Home", "Enter", " "]) {
      fire(tab("display"), "keydown", { key });
      tab("display").click();
    }
    selected("display");
    assert.equal(content.scrollTop, 21);
    tab("vault").click();
    selected("vault");
    page.hide({ exit: true });
    assert.ok(!fire(tab("vault"), "keydown", { key: "End" }).defaultPrevented);
    await page.show();
    selected("display");
    // One host sample and two fresh visits; tab changes never read Health or Logs.
    assert.deepEqual(calls, Array(3).fill({ action: "get" }));
  });
}

test("Vault copy stays disabled without a copy handler even after loading a valid path", async t => {
  const { page, n } = fixture(t, () => prefs);
  const copy = n["vault-copy"];
  await page.observe(sample);
  await page.show();
  assert.equal(n["vault-active"].textContent, prefs.vaultDir);
  assert.equal(copy.disabled, true);
  copy.disabled = false;
  assert.doesNotThrow(() => copy.onclick());
  page.refresh();
  assert.equal(copy.disabled, true);
});

test("Vault copy delegates only the active directory, even under a launch override", async t => {
  let data = prefs;
  const copied = [];
  const { page, n } = fixture(t, () => data, false, { onCopyPath: (...args) => copied.push(args) });
  const copy = n["vault-copy"], dir = n["vault-dir"];
  await page.observe(sample);
  assert.equal(copy.disabled, true);
  await page.show();
  assert.equal(dir.dataset.overridden, "");
  dir.value = "/unsaved";
  copy.click();
  page.hide({ exit: true });
  assert.equal(copy.disabled, true);
  data = { ...prefs, vaultOverridden: true, vaultDir: "/from-env", vaultSource: "env" };
  await page.show();
  assert.equal(dir.readOnly, true);
  assert.equal(dir.dataset.overridden, "true");
  assert.equal(n["vault-override"].hidden, false);
  assert.equal(n["vault-switch-form"].hidden, true);
  copy.click();
  assert.deepEqual(copied, [["/fixture", "vault"], ["/from-env", "vault"]]);
  page.observe({ capabilities: {} });
  assert.equal(copy.disabled, true);
});

for (const canCopy of [true, false]) {
  test("A new vault override takes precedence over the queue and moves focus to " + (canCopy ? "copy" : "the tab"), async t => {
    let data = prefs;
    const { page, n } = fixture(t, () => data, true, { blocked: () => true, onCopyPath: canCopy ? assert.fail : null });
    await page.observe(sample);
    await page.show();
    n["settings-nav-vault"].click();
    const form = n["vault-switch-form"], blocked = n["vault-blocked"], dir = n["vault-dir"];
    assert.ok(!form.hidden && !blocked.hidden && dir.readOnly);
    (canCopy ? n["vault-blocked-back"] : dir).focus();
    data = { ...prefs, vaultOverridden: true, vaultSource: "explicit" };
    await n["hover-dwell"].onchange();
    assert.equal(document.activeElement, n[canCopy ? "vault-copy" : "settings-nav-vault"]);
    assert.ok(form.hidden && blocked.hidden && !n["vault-override"].hidden);
    assert.ok(dir.readOnly && n["vault-preview"].disabled && n["vault-switch"].disabled);
    assert.equal(dir.dataset.overridden, "true");
    assert.equal(dir.dataset.blocked, "");
    data = prefs;
    await n["hover-dwell"].onchange();
    assert.ok(!form.hidden && !blocked.hidden && n["vault-override"].hidden);
  });
}

test("The queue shortcut requires visible, blocked and idle Settings, and retires with its panel", async t => {
  let busy = true;
  const { page, n, routes } = fixture(t, () => prefs, true, { blocked: () => busy });
  const shortcut = n["vault-blocked-back"], dir = n["vault-dir"];
  await page.observe(sample);
  shortcut.onclick();
  await page.show();
  n["settings-nav-vault"].click();
  const saving = n["hover-dwell"].onchange();
  assert.equal(shortcut.disabled, true);
  shortcut.onclick();
  await saving;
  assert.deepEqual(routes, []);
  assert.equal(shortcut.disabled, false);
  shortcut.click();
  assert.deepEqual(routes, ["back"]);
  shortcut.focus();
  busy = false;
  shortcut.onclick();
  page.refresh();
  assert.equal(document.activeElement, dir);
  assert.ok(!dir.readOnly && n["vault-blocked"].hidden);
  busy = true;
  page.refresh();
  shortcut.focus();
  page.observe({ capabilities: {} });
  assert.equal(document.activeElement, n["settings-nav-vault"]);
  assert.deepEqual(routes, ["back"]);
  page.destroy();
  assert.equal(shortcut.onclick, null);
});

test("Blocked vault keeps the draft but rejects pre-dispatch and in-flight confirmations", async t => {
  let busy = false, finish;
  const { page, n, calls } = fixture(t, ({ action }) => action === "preview"
    ? new Promise(resolve => { finish = resolve; }) : prefs, true, { blocked: () => busy });
  const dir = n["vault-dir"], preview = n["vault-preview"], change = n["vault-switch"];
  await page.observe(sample);
  await page.show();
  dir.value = "/draft";
  const reply = { vaultDir: "/draft", kind: "empty", needsCreate: false };
  const checking = preview.onclick();
  busy = true;
  finish(reply);
  await checking;
  assert.equal(dir.readOnly, true);
  assert.equal(dir.dataset.overridden, "");
  assert.equal(dir.dataset.blocked, "true");
  assert.equal(n["vault-blocked"].hidden, false);
  assert.equal(n["vault-canonical"].textContent, "");
  assert.ok(preview.disabled && change.disabled);
  busy = false;
  page.refresh();
  assert.equal(change.disabled, true);
  assert.equal(dir.readOnly, false);
  assert.equal(dir.dataset.blocked, "");
  const second = preview.onclick();
  finish(reply);
  await second;
  assert.equal(change.disabled, false);
  busy = true;
  await change.onclick();
  await preview.onclick();
  busy = false;
  page.refresh();
  assert.equal(change.disabled, true);
  assert.equal(dir.value, "/draft");
  assert.deepEqual(calls.map(row => row.action), ["get", "get", "preview", "preview"]);
});

test("Settings distinguishes switching, saved warnings, errors and a clean reply", async t => {
  let data = prefs;
  const { page, n } = fixture(t, ({ action }) => action === "preview"
    ? { vaultDir: "/next", kind: "existing", needsCreate: false } : data);
  const status = n["settings-status"];
  await page.observe(sample);
  data = { ...prefs, vaultError: "VAULT_INVALID" };
  await page.show();
  assert.equal(status.dataset.tone, "error");
  assert.match(status.textContent, /不可用/);
  await n["hover-dwell"].onchange();
  assert.equal(status.dataset.tone, "error", "saving a display preference cannot repair the vault");
  n["vault-dir"].value = "/next";
  await n["vault-preview"].onclick();
  data = { ...prefs, vaultDir: "/next", lockReleased: false };
  const switching = n["vault-switch"].onclick();
  assert.equal(status.dataset.tone, "info");
  assert.match(status.textContent, /正在切换/);
  await switching;
  assert.equal(status.dataset.tone, "warning");
  assert.match(status.textContent, /配置锁释放失败/);
  data = { ...prefs, dirSyncFailed: true };
  const saving = n["hover-dwell"].onchange();
  assert.equal(n["vault-dir"].readOnly, true);
  assert.equal(n["vault-dir"].dataset.overridden, "");
  assert.equal(n["vault-dir"].dataset.blocked, "");
  await saving;
  assert.equal(status.dataset.tone, "warning");
  assert.match(status.textContent, /目录同步失败/);
  data = prefs;
  await n["hover-dwell"].onchange();
  assert.equal(status.dataset.tone, "");
  assert.equal(status.textContent, "");
});

test("Retired host replies cannot release another request or replace its diagnostic", async t => {
  const reads = [];
  const { page, n } = fixture(t, () => new Promise((resolve, reject) => reads.push({ resolve, reject })));
  const old = page.observe(sample);
  page.observe({ capabilities: {} });
  const stale = page.observe(sample);
  page.observe({ capabilities: {} });
  const fresh = page.observe(sample);
  const opening = page.show();
  reads[0].resolve({ ...prefs, vaultError: "VAULT_INVALID" });
  await old;
  assert.equal(page.pending, true);
  assert.equal(n["settings-status"].dataset.tone, "info");
  reads[2].resolve({ ...prefs, dirSyncFailed: true });
  await Promise.all([opening, fresh]);
  reads[1].reject(new Error("retired"));
  await stale;
  assert.equal(n["settings-status"].dataset.tone, "warning");
  assert.match(n["settings-status"].textContent, /目录同步失败/);
  assert.equal(page.pending, false);
});
