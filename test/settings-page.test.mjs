import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { en, setLocale } from "../app/i18n.mjs";
import { getShowSeconds, setShowSeconds } from "../app/pills.mjs";
import { createSettings } from "../app/settings.mjs";
import { dom } from "./app-fixture.mjs";

const prefs = { revision: 7, vaultDir: "/fixture", vaultSource: "config", vaultOverridden: false,
  locale: "zh", hoverDwellMs: 400 };
const sample = { capabilities: { settings: true }, settingsRevision: 7 };

function fixture(t, reply, aux = false, options = {}) {
  const n = dom(t), calls = [], routes = [];
  n["settings-content"].append(n["settings-aux-jump"], n["settings-status"],
    n["settings-vault"], n["settings-cache"], n["settings-display"]);
  const page = createSettings({
    aux, hostLocale: () => "zh", blocked: () => false, ...options,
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
  const display = html.match(/<section id="settings-display">([\s\S]*?)<\/section>/)[1];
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
  assert.equal(n["settings-aux-jump"].hidden, true);
  assert.deepEqual(n["settings-content"].children.slice(-3).map(el => el.id),
    ["settings-vault", "settings-cache", "settings-display"]);
  assert.equal(n["settings-back"].disabled, true);
  n["settings-back"].onclick();
  n["settings-health"].onclick();
  n["settings-nav-display"].onclick();
  assert.equal(n["settings-display"].hidden, true);
  assert.deepEqual(routes, []);
  finish(prefs);
  await Promise.all([background, opening]);
  assert.deepEqual(calls, [{ action: "get" }]);
  assert.equal(page.pending, false);
  assert.equal(n["settings-status"].dataset.tone, "");
  assert.equal(n["settings-back"].disabled, false);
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
  assert.equal(n["settings-nav-cache"].attributes["aria-current"], "page");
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
  assert.equal(n["settings-vault"].hidden, false);
});

test("Aux Settings shows all groups and a bilingual cache hint, never a Health route", async t => {
  const { page, n, routes } = fixture(t, () => prefs, true);
  await page.observe(sample);
  await page.show();
  assert.equal(n["settings-nav"].hidden, true);
  for (const id of ["settings-vault", "settings-cache", "settings-display"]) assert.equal(n[id].hidden, false);
  assert.equal(n["settings-health"].hidden, true);
  n["settings-health"].onclick();
  assert.deepEqual(routes, []);
  const hint = n["settings-budget"].children.at(-1);
  assert.match(hint.textContent, /请在完整版的「健康与日志」中清理缓存/);
  setLocale("en");
  assert.match(hint.textContent, /Health & Log in the full-page app/);
  setLocale("zh");
});

test("Aux Settings moves real sections, tracks jump locations and resets on a fresh visit", async t => {
  const { page, n, calls } = fixture(t, () => prefs, true);
  const content = n["settings-content"], names = ["display", "vault", "cache"];
  const jump = name => n["settings-jump-" + name];
  const current = () => names.filter(name => jump(name).getAttribute("aria-current") === "location");
  assert.equal(n["settings-aux-jump"].hidden, false);
  assert.deepEqual(content.children.map(el => el.id), ["settings-aux-jump", "settings-status",
    "settings-display", "settings-vault", "settings-cache"]);
  await page.observe(sample);
  await page.show();
  assert.deepEqual(current(), ["display"]);
  jump("vault").click();
  assert.equal(n["settings-vault"].scrolled.block, "start");
  assert.deepEqual(current(), ["vault"]);
  content.rect = { top: 100 };
  content.scrollHeight = 1200;
  content.scrollTop = 300;
  n["settings-display"].rect = { top: -152 };
  n["settings-vault"].rect = { top: 148 };
  n["settings-cache"].rect = { top: 470 };
  content.onscroll();
  assert.deepEqual(current(), ["vault"]);
  content.scrollTop = 800;
  content.onscroll();
  assert.deepEqual(current(), ["cache"], "a short final section cannot always reach the top");
  // Smooth scroll keeps Vault selected across intermediate and tail deceleration frames until scrollend.
  window.matchMedia = () => ({ matches: true });
  content.scrollTop = 0;
  n["settings-display"].rect = { top: 100 };
  n["settings-vault"].rect = { top: 400 };
  n["settings-cache"].rect = { top: 720 };
  jump("vault").click();
  content.scrollTop = 200;
  content.onscroll();
  assert.deepEqual(current(), ["vault"], "intermediate smooth-scroll frames do not flicker back to Display");
  content.scrollTop = 799.5;
  n["settings-vault"].rect = { top: 180 };
  content.onscroll();
  assert.deepEqual(current(), ["vault"], "penultimate deceleration frame holds explicit Vault destination");
  content.scrollTop = 800;
  content.onscroll();
  assert.deepEqual(current(), ["vault"], "final smooth-scroll frame keeps Vault instead of overwriting with Cache");
  content.onscrollend();
  // A no-op click while already at maxScroll is disarmed by manual scroll intent.
  jump("vault").click();
  content.onwheel();
  content.scrollTop = 800;
  content.onscroll();
  assert.deepEqual(current(), ["cache"], "manual scroll after a no-op click marks Cache at bottom");
  page.hide({ exit: true });
  await page.show();
  assert.deepEqual(current(), ["display"]);
  assert.equal(content.scrollTop, 0);
  assert.ok(calls.every(args => args.action === "get"));
});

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
  copy.click();
  assert.deepEqual(copied, [["/fixture", "vault"], ["/from-env", "vault"]]);
  page.observe({ capabilities: {} });
  assert.equal(copy.disabled, true);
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
  assert.equal(n["vault-blocked"].hidden, false);
  assert.equal(n["vault-canonical"].textContent, "");
  assert.ok(preview.disabled && change.disabled);
  busy = false;
  page.refresh();
  assert.equal(change.disabled, true);
  assert.equal(dir.readOnly, false);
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
