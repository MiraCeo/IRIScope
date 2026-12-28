import { bind, errorLabel, key, languageTag, msg, setText } from "./i18n.mjs";
import { clientDisplayLabel, folderName } from "./gallery.mjs";
import { dismissPreview } from "./hover-preview.mjs";
import { button, composing, el, formatBytes } from "./ui.mjs";

const invalid = /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u;
const pathOrWildcard = /^(?:[a-zA-Z]:[\\/]|(?:\.{1,2})?[\\/]|[?*]+$)/;
const invalidText = msg("请检查长度、空行、换行或控制字符。");
const lockFailure = key("资料库锁释放失败 · 需离线恢复");
const refreshFailed = msg("已保存，详情刷新失败。请重新打开图片。");
export const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const sourceNames = {
  default: key("默认值"), config: key("配置文件"), env: key("环境变量"),
  explicit: key("显式指定"),
};
export const sourceLabel = source => msg(sourceNames[source] ?? key("未知"));
export const number = value => Number.isFinite(value) ? value.toLocaleString(languageTag()) : "—";

// Both surfaces use the same receipt. A post-commit failure must retire
// stale cards, but must never appear to the user as a clean success.
export async function clearSentHistory(call, scope, signal) {
  let receipt, code;
  try {
    receipt = await call("manage", { action: "clearHistory", scope }, signal);
  } catch (err) {
    code = err.code ?? "APP_OPERATION_FAILED";
    receipt = err.details;
  }
  const { clearedConversations, clearedEntries, lockReleased } = receipt ?? {};
  const success = !code && receipt?.ok === true && receipt.action === "clearHistory" &&
    receipt.scope === scope && receipt.changed === true &&
    [clearedConversations, clearedEntries].every(n => Number.isSafeInteger(n) && n >= 0);
  const committed = success || (code === "HISTORY_WRITE_FAILED" && receipt?.committed === true);
  let error;
  if (lockReleased === false || code === "LOCK_RECOVERY_REQUIRED" || code === "LOCK_RELEASE_FAILED") error = msg(lockFailure);
  else if (!success) error = committed ? msg("已清空历史，但目录同步失败，请检查磁盘状态。")
    : () => errorLabel(code, "无法清理已发历史。");
  return { committed, error, clearedConversations, clearedEntries };
}

// Shared read-only projection. Never derive limits from the current usage,
// and preserve a zero thumbnail budget as distinct from an unknown one.
export function cachePolicyBlock(policy) {
  const block = el("section", "cache-policy");
  block.append(el("strong", "", msg("生效缓存上限 · 只读")));
  for (const [field, label] of [
    ["crops", key("切片数量")], ["cropBytes", key("裁切空间")],
    ["thumbs", key("缩略图数量")], ["thumbBytes", key("缩略图空间")],
  ]) {
    if (!policy?.[field]) continue;
    const { limit, source } = policy[field];
    const row = el("div");
    const isBytes = field === "cropBytes" || field === "thumbBytes";
    const value = isBytes ? formatBytes(limit) : String(limit);
    const amount = el("bdi", "", value);
    if (isBytes && limit >= 1024) amount.append(el("small", "", limit + " B"));
    row.append(el("span", "", msg(label)), amount, el("span", "", sourceLabel(source)));
    block.append(row);
  }
  return block;
}

export function cacheReceipt(root, receipt, target) {
  const problem = receipt.lockReleased === false ? lockFailure :
    receipt.partial ? key("部分缓存未清理") : key("缓存清理完成");
  root.dataset.tone = receipt.lockReleased === false ? "error" : receipt.partial ? "notice" : "ok";
  root.replaceChildren(el("strong", "", msg(problem)));
  for (const [field, label] of [["crops", key("裁切缓存")], ["thumbs", key("缩略图缓存")]]) {
    if (field !== target && target !== "both") continue;
    const data = receipt[field];
    if (!data) continue;
    const line = el("p", "", msg("{0}：清理 {1} 项，释放 {2}", msg(label), data.cleared, formatBytes(data.bytesCleared)));
    bind(line, "title", () => number(data.bytesCleared) + " B");
    root.append(line,
      el("small", "", msg("保护中 {0} · 使用中 {1} · 不安全 {2} · 失败 {3}",
        data.skippedProtected, data.skippedActive, data.skippedUnsafe, data.failed)));
  }
}

export function editDialog(dialog, title, fields, close, ...controls) {
  dialog.className = "alias-dialog";
  bind(dialog, "aria-label", title);
  const status = el("div", "alias-status");
  status.setAttribute("role", "alert");
  const actions = el("div", "alias-actions");
  const cancel = el("button", "btn alias-cancel", msg("取消"));
  const save = el("button", "btn primary alias-save", msg("保存"));
  actions.append(...controls, cancel, save);
  dialog.append(el("strong", "", title), ...fields, status, actions);
  cancel.onclick = () => { if (!cancel.disabled) close(); };
  dialog.oncancel = e => { e.preventDefault(); cancel.onclick(); };
  document.body.append(dialog);
  dialog.showModal();
  return { status, cancel, save };
}

const revisionValid = n => Number.isSafeInteger(n) && n >= 0;
function pencil(target, title, edit) {
  const rename = button("pencil", title, edit);
  rename.className += " alias-rename";
  rename.setAttribute("aria-haspopup", "dialog");
  target.append(rename);
}

function nameKeys(dialog, input, submit) {
  let held;
  input.onkeyup = e => { if (e.key === "Enter") held = false; };
  input.onblur = () => { held = false; };
  input.onkeydown = e => {
    if (e.key !== "Enter" || composing(e) || e.repeat || held) return;
    held = true;
    return submit();
  };
  // Native button activation also repeats while Enter is held.
  dialog.onkeydown = e => { if (e.key === "Enter" && e.repeat) e.preventDefault(); };
  input.select();
}

// Keep each draft tied to the issued node and the revision of the page that
// displayed it, not the host's current conversation or a later page.
export function createAliasEditor(call, notify, refresh) {
  let active;
  const conversation = item => item.nodeId && (item.kind === "issued" ? item.type : item.kind) === "conversation";
  function close() {
    active?.abort();
  }
  function add(target, item, revision) {
    if (!revisionValid(revision) || item.kind && !conversation(item)) return;
    pencil(target, msg("重命名对话"), () => edit(item, revision));
  }

  function edit(item, expectedAliasRevision) {
    if (active || !conversation(item) || !revisionValid(expectedAliasRevision)) return;
    dismissPreview();
    const { nodeId } = item;
    const controller = active = new AbortController();
    const { signal } = controller;
    const current = el("bdi", "alias-current", () => folderName(item));
    const input = el("input", "alias-input");
    input.autocomplete = "off";
    input.value = item.alias ?? "";
    bind(input, "aria-label", msg("对话别名"));
    bind(input, "placeholder", msg("留空恢复自动命名"));
    const clear = el("button", "btn alias-clear", msg("清空"));
    const latest = el("button", "btn alias-refresh", msg("刷新"));
    latest.hidden = true;
    const dialog = el("dialog");
    const { status, cancel, save } = editDialog(dialog, msg("重命名对话"),
      [current, input, el("small", "", msg("仅用于此资料库，最多 80 个字符。"))], close, clear, latest);
    signal.onabort = () => {
      active = null;
      dialog.close();
      dialog.remove();
    };
    clear.onclick = () => { input.value = ""; input.focus(); };
    latest.onclick = () => run(true);
    save.onclick = () => run(false);
    nameKeys(dialog, input, save.onclick);

    let baseline = (item.alias ?? "").trim();
    async function run(read) {
      if (signal.aborted || save.disabled) return;
      const label = input.value.trim();
      if (!read && baseline !== null && label === baseline) return close();
      // 80 Unicode scalar values imply at most 320 UTF-8 bytes.
      const problem = !read && invalidField(input.value, 80, msg("请使用不超过 80 个字符的单行名称，不含控制字符。"));
      if (problem) return setText(status, problem);
      const busy = value => { save.disabled = cancel.disabled = latest.disabled = clear.disabled = input.readOnly = value; };
      busy(true);
      try {
        if (read) {
          const page = await call("list", { scope: "all", view: "images", nodeId, limit: 1 }, signal);
          const last = page.breadcrumbs.at(-1);
          if (last.nodeId !== nodeId || !revisionValid(page.aliasRevision)) throw new Error();
          expectedAliasRevision = page.aliasRevision;
          baseline = typeof last.alias === "string" ? last.alias.trim() : last.nameKey ? "" : null;
          setText(current, () => folderName(last));
          return;
        }
        const result = await call("manage", { action: "setAlias", nodeId, expectedAliasRevision, label }, signal);
        if (signal.aborted) return;
        if (result.nodeId !== nodeId || result.label !== label) throw new Error();
        close();
        notify?.(msg(result.lockReleased === false ? lockFailure : label ? key("对话别名已保存") : key("已恢复自动命名")));
        return refresh();
      } catch (err) {
        if (signal.aborted) return;
        if (err.code === "ALIAS_CONFLICT") {
          // A conflict never resubmits. The user may inspect the current
          // name without losing the draft, then explicitly save again.
          baseline = null;
          latest.hidden = false;
          if (revisionValid(err.details?.aliasRevision)) expectedAliasRevision = err.details.aliasRevision;
          setText(save, msg("重新保存"));
        }
        setText(status, () => errorLabel(err.code));
      } finally {
        busy(false);
      }
    }
  }
  return { add, edit, close };
}

function folderNotice(receipt, code) {
  if (receipt?.lockReleased === false || code === "LOCK_RECOVERY_REQUIRED" || code === "LOCK_RELEASE_FAILED") return msg(lockFailure);
  if (receipt?.dirSyncFailed) return msg("文件夹更改已保存，但目录同步失败，请检查磁盘状态。");
  if (receipt?.folderCommitted) return msg("文件夹更改已保存，请刷新查看最新结果。");
}

// The selection and revision are one snapshot. Only a named draft can
// explicitly adopt a newer revision; moves and deletes require reselection.
export function createFolderManager(call, notify, refresh) {
  let active;
  const close = () => active?.abort();
  function begin(revision, title, fields, opener, onLock) {
    if (active || !revisionValid(revision)) return;
    dismissPreview();
    const { signal } = active = new AbortController();
    const dialog = title ? el("dialog") : null;
    const input = fields.find(field => field.tagName === "INPUT");
    const latest = el("button", "btn alias-refresh", msg("刷新"));
    latest.hidden = true;
    const ui = dialog && editDialog(dialog, title, fields, close, latest);
    signal.onabort = () => {
      active = null;
      dialog?.close();
      dialog?.remove();
    };
    if (ui) {
      ui.cancel.onclick = () => {
        if (ui.cancel.disabled || signal.aborted) return;
        close();
        opener?.focus({ preventScroll: true });
      };
      latest.onclick = () => {
        if (!signal.aborted && !latest.disabled) {
          close();
          return refresh();
        }
      };
    }
    let busy = false;
    async function run(args, done) {
      const read = args.action === "listFolders";
      if (signal.aborted || busy || !read && !latest.hidden) return;
      busy = true;
      latest.disabled = true;
      if (input) input.readOnly = true;
      if (ui) {
        ui.save.disabled = true;
        ui.cancel.disabled = !read;
      }
      onLock?.(true);
      let notice;
      try {
        const result = await call("manage", args, signal);
        if (signal.aborted) return;
        notice = folderNotice(result);
        if (!notice) {
          if (result.action !== args.action || !revisionValid(result.folderRevision)) throw new Error();
          if (read) return done(result);
          notice = done(result);
        }
      } catch (err) {
        if (signal.aborted) return;
        notice = folderNotice(err.details, err.code);
        if (!notice) {
          const problem = () => errorLabel(err.code);
          if (ui) {
            if (err.code === "FOLDER_CONFLICT") latest.hidden = false;
            return setText(ui.status, problem);
          }
          notice = problem;
        }
      } finally {
        busy = latest.disabled = false;
        if (input) input.readOnly = false;
        if (ui) {
          ui.save.disabled = !latest.hidden;
          ui.cancel.disabled = false;
        }
        onLock?.(!latest.hidden);
      }
      close();
      notify?.(notice);
      return refresh();
    }
    return { ...ui, dialog, latest, run };
  }

  function edit(item, expectedFolderRevision, create) {
    const title = create ? item.client ? msg("在“{0}”中新建文件夹", clientDisplayLabel(item.client))
      : msg("新建文件夹") : msg("重命名文件夹");
    const input = el("input", "alias-input");
    const current = el("bdi", "alias-current", create ? "" : item.name);
    input.autocomplete = "off";
    input.value = create ? "" : item.name;
    bind(input, "aria-label", msg("文件夹名称"));
    const ui = begin(expectedFolderRevision, title, [current, input, el("small", "", msg("仅用于此资料库，最多 80 个字符。"))]);
    if (!ui) return;
    const { latest, status, save, run } = ui;
    latest.onclick = () => run({ action: "listFolders" }, list => {
      if (!create) {
        const folder = list.folders.find(f => f.nodeId === item.nodeId);
        if (!folder) return setText(status, msg("该文件夹已不可用。"));
        setText(current, folder.name);
      }
      expectedFolderRevision = list.folderRevision;
      latest.hidden = true;
      setText(status, msg("已加载最新值。请核对草稿，重新保存将覆盖对应字段。"));
      setText(save, msg("重新保存"));
      input.focus();
    });
    save.onclick = () => {
      if (save.disabled) return;
      const name = input.value.trim();
      const problem = invalidField(input.value, 80, msg("请使用不超过 80 个字符的单行名称，不含控制字符。"));
      if (problem || !name) return setText(status, problem || msg("请使用不超过 80 个字符的单行名称，不含控制字符。"));
      const action = create ? { action: "createFolder", parentNodeId: item.nodeId ?? "root" }
        : { action: "renameFolder", nodeId: item.nodeId };
      return run({ ...action, name, expectedFolderRevision }, () => msg(create ? key("已新建文件夹") : key("已重命名文件夹")));
    };
    nameKeys(ui.dialog, input, save.onclick);
  }
  const rename = (item, revision) => edit(item, revision, false);
  function remove({ nodeId, parentClient, name }, expectedFolderRevision) {
    const question = parentClient ? msg("删除“{0}”内的文件夹“{1}”？", clientDisplayLabel(parentClient), name)
      : msg("删除自定义文件夹“{0}”？", name);
    const ui = begin(expectedFolderRevision, msg("删除文件夹"), [
      el("bdi", "", question), el("small", "", msg("删除后仅移除此文件夹，其中的对话将回到各自宿主目录，不会删除任何图片。")),
    ]);
    if (!ui) return;
    const { save, cancel, run } = ui;
    save.classList.remove("primary");
    save.classList.add("delete-confirm");
    setText(save, msg("删除文件夹"));
    save.onclick = () => run({ action: "deleteFolder", nodeId, expectedFolderRevision }, ({ releasedConversations: count }) =>
      count ? msg("已删除文件夹，{0} 个对话已归还原宿主目录", count) : msg("已删除文件夹"));
    cancel.focus();
  }

  function move(items, opener, expectedFolderRevision, direct) {
    if (!items.length || items.length > 64 || !items.every(i => i.kind === "conversation")) return;
    const targets = el("div", "folder-targets");
    const targetButtons = [];
    const ui = begin(expectedFolderRevision, !direct && msg("移动到文件夹"), [targets], opener, locked => {
      for (const { btn, stayDisabled } of targetButtons) btn.disabled = locked || stayDisabled;
    });
    if (!ui) return;
    const nodeIds = items.map(i => i.nodeId);
    const submit = targetNodeId => ui.run({ action: "moveConversations", nodeIds, targetNodeId, expectedFolderRevision },
      result => msg("已移动 {0} 个对话", result.movedConversations));
    if (direct) return submit(direct);
    ui.save.hidden = true;
    return ui.run({ action: "listFolders" }, list => {
      if (list.folderRevision !== expectedFolderRevision) throw Object.assign(new Error(), { code: "FOLDER_CONFLICT" });
      const hosts = new Set(items.map(i => i.client));
      const anyInCustom = items.some(i => i.inCustomFolder);
      function target({ name, nodeId }) {
        const btn = el("button", "btn", name);
        const stayDisabled = items.every(i => i.parentFolderNodeId === nodeId);
        btn.disabled = stayDisabled;
        btn.onclick = () => !btn.disabled && submit(nodeId);
        targetButtons.push({ btn, stayDisabled });
        targets.append(btn);
      }
      function group(parent, heading) {
        const folders = list.folders.filter(f => f.parentClient === parent);
        if (folders.length) {
          targets.append(el("small", "", heading));
          folders.forEach(target);
        }
        return folders.length;
      }
      let count = group(null, msg("根目录文件夹（跨宿主）"));
      const client = items[0].client;
      if (hosts.size === 1) count += group(client, msg("{0} 内文件夹", clientDisplayLabel(client)));
      else targets.append(el("small", "", msg("已选多个宿主，仅可移入根目录文件夹或移回各自宿主目录")));
      if (anyInCustom) target({ name: msg("移回原宿主目录"), nodeId: "inbox" });
      else if (!count) targets.append(el("small", "", msg("请先在资料库或宿主目录新建文件夹。")));
    });
  }
  return {
    add: (target, item, revision) => pencil(target, msg("重命名文件夹"), () => rename(item, revision)),
    create: (item, revision) => edit(item, revision, true), rename, remove, move,
    moveDirect: (items, target, revision) => move(items, null, revision, target), close,
  };
}

// Snapshot witnesses, never cards or their signals. The first occurrence
// of a record in visual order owns the operation across duplicate groups.
export function targets(items) {
  const unique = new Map();
  for (const { sha256, item, recordId = item?.recordId } of items) {
    if (!unique.has(sha256)) unique.set(sha256, { sha256, recordId });
  }
  return [...unique.values()];
}

export function mustStop(r, code = r.code) {
  return r.pendingRecovery || r.lockReleased === false ||
    /RECOVERY|LOCK_|VAULT_CHANGED|HOST_CHANGED|GOVERNANCE_DISABLED|CAPABILITY_|DELETE_PENDING|UNSUPPORTED_ACTION/.test(code);
}

export function savedNotice(receipt, fresh) {
  if (receipt.lockReleased === false) return msg(lockFailure);
  if (receipt.indexUpdated === false || mustStop(receipt)) return msg("笔记已保存，索引待恢复。请重建索引，无需再次保存。");
  if (!fresh) return refreshFailed;
}

export function invalidField(raw, length, problem = invalidText) {
  const value = raw.trim();
  if (invalid.test(raw) || value.length > 2 * length || [...value].length > length) return problem;
  if (pathOrWildcard.test(value)) return msg("请使用名称，而非路径或通配符。");
}

export async function patchMetadata(call, sha256, expectedRev, patch, signal) {
  try {
    const r = await call("manage", { action: "patchMetadata", sha256, expectedRev, patch }, signal);
    if (r?.noteCommitted === true || r?.ok === true || r?.changed === false) return r;
    throw r ?? new Error();
  } catch (err) {
    if (err.details?.noteCommitted !== true) throw err;
    return { code: err.code, ...err.details };
  }
}

const metadataFields = [
  ["userTitle", key("自定义标题"), 160],
  ["summary", key("摘要"), 240],
  ["tags", key("标签"), 48, 64],
  ["projects", key("项目"), 80, 32],
];

// Only this panel owns the draft. A capability change retires both the
// visible controls and any save still queued behind a host identity sample.
export function createMetadataPanel({ call, signal, metadata, notify, onMetadataSaved }, detail, update) {
  const { sha256 } = detail;
  const panel = el("div", "metadata-panel");
  let editor, notice, latest = detail;

  function show(draft = null) {
    editor?.abort();
    editor = null;
    if (!draft && !notice) detail = latest;
    const heading = el("h3", "", msg("图像信息"));
    const status = el("div", "metadata-status");
    status.setAttribute("role", "alert");
    panel.replaceChildren(heading);
    if (detail.aiTitle) {
      const ai = el("div", "metadata-ai", msg("AI 标题 · 只读"));
      ai.append(el("bdi", "", detail.aiTitle));
      panel.append(ai);
    }
    if (detail.summaryOwner === "user") panel.append(el("small", "metadata-owner", msg("手动摘要 · AI 不会覆盖")));
    if (draft) return edit(draft, status);
    if (metadata && detail.noteRev && detail.metadataTruncated && !notice) {
      const start = el("button", "btn metadata-edit", msg("编辑"));
      start.onclick = () => { if (metadata && !signal.aborted && !editor && !notice) show({}); };
      heading.append(start);
    } else heading.append(el("small", "viewer-sub", msg("只读")));
    const summary = el("p", "viewer-summary", detail.summary || msg("暂无摘要"));
    summary.classList.toggle("is-empty", !detail.summary);
    panel.append(summary);
    for (const [key, label, , count] of metadataFields) {
      if (!count || !detail[key]?.length) continue;
      const tags = el("div", "viewer-tags");
      tags.append(el("span", "viewer-sub", msg(label)));
      for (const text of detail[key]) {
        const tag = el("bdi", "viewer-tag", text);
        if (key === "projects") tag.classList.add("viewer-tag-project");
        tags.append(tag);
      }
      panel.append(tags);
    }
    if (detail.truncated) panel.append(el("div", "viewer-sub", msg("元数据较长，仅展示部分内容。")));
    if (notice) {
      setText(status, notice);
      panel.append(status);
    }
  }

  function edit(draft, status) {
    editor = new AbortController();
    const active = AbortSignal.any([signal, editor.signal]);
    const expectedRev = detail.noteRev;
    const form = el("div", "metadata-form");
    const fields = [];
    for (const [key, name, length, count] of metadataFields) {
      const label = el("label", "", msg(name));
      // Textareas also preserve illegal pasted line breaks in single-line
      // fields for explicit validation. Commas and slashes are literal data.
      const input = el("textarea", "metadata-" + key);
      input.rows = key === "userTitle" ? 1 : 3;
      input.autocomplete = "off";
      input.value = count ? (detail[key] ?? []).join("\n") : detail[key] ?? "";
      const base = input.value;
      input.disabled = !!detail.metadataTruncated[key];
      label.append(input);
      if (input.disabled) label.append(el("small", "metadata-blocked", msg("内容已截断，此项只读，不会保存。")));
      else label.append(el("small", "", count ? msg("每行一项，最多 {0} 项，每项 {1} 字。", count, length)
        : msg("单行，最多 {0} 字。", length)));
      if (Object.hasOwn(draft, key)) {
        input.value = draft[key];
        label.append(el("small", "metadata-current", msg("当前值：{0}", base || "—")));
      }
      fields.push({ key, input, base, length, count });
      form.append(label);
    }
    const actions = el("div", "metadata-actions");
    const reload = el("button", "btn metadata-reload", msg("重新加载"));
    const cancel = el("button", "btn metadata-cancel", msg("取消"));
    const resave = Object.keys(draft).length > 0;
    if (resave) setText(status, msg("已加载最新值。请核对草稿，重新保存将覆盖对应字段。"));
    const save = el("button", "btn primary metadata-save", msg(resave ? key("重新保存") : key("保存")));
    actions.append(reload, cancel, save);
    panel.append(form, status, actions);
    reload.hidden = true;
    cancel.onclick = () => { if (!active.aborted && !cancel.disabled) show(); };
    save.onclick = () => run(false);
    reload.onclick = () => run(true);
    fields.find(f => !f.input.disabled)?.input.focus({ preventScroll: true });

    async function run(read) {
      if (active.aborted || cancel.disabled || (read ? reload.hidden : save.disabled)) return;
      const changes = {};
      for (const { key, input, base, length, count } of fields) {
        const value = input.value;
        if (input.disabled || value === base) continue;
        if (read) {
          changes[key] = value;
          continue;
        }
        const parts = !count ? [value] : value ? value.split("\n", count + 1) : [];
        const trimmed = parts.map(s => s.trim());
        const problem = count && (parts.length > count || trimmed.includes("")) ?
          invalidText : parts.map(s => invalidField(s, length)).find(Boolean);
        if (problem) {
          setText(status, problem);
          input.focus();
          return;
        }
        changes[key] = count ? trimmed : trimmed[0];
      }
      if (!read && !Object.keys(changes).length) return show();
      cancel.disabled = save.disabled = reload.disabled = true;
      for (const { input } of fields) input.readOnly = true;
      try {
        const receipt = !read && await patchMetadata(call, sha256, expectedRev, changes, active);
        let fresh;
        try {
          // Once committed, refresh the queue and gallery even if the viewer
          // closes. The bridge still binds this read to its original vault.
          const next = await call("detail", { sha256 }, read ? active : undefined);
          if (next.sha256 !== sha256 || !next.noteRev || !next.metadataTruncated) throw new Error();
          fresh = next;
        } catch (err) {
          if (read) throw err;
        }
        const warning = !read && savedNotice(receipt, fresh);
        if (!active.aborted) {
          notice = warning;
          if (fresh) {
            detail = latest = fresh;
            update(detail);
          }
          show(read ? changes : null);
        } else if (warning) notify?.(warning);
        if (!read) await onMetadataSaved?.(fresh ?? { sha256 });
      } catch (err) {
        if (active.aborted) return;
        if (err.code === "NOTE_CONFLICT") reload.hidden = false;
        setText(status, () => errorLabel(err.code));
      } finally {
        if (!active.aborted) {
          cancel.disabled = reload.disabled = false;
          save.disabled = !reload.hidden;
          for (const { input } of fields) input.readOnly = false;
        }
      }
    }
  }

  show();
  return { panel, sync(fresh) {
    latest = fresh;
    if (!editor && !notice) show();
  }, setMetadata(enabled) {
    if (metadata !== enabled) {
      metadata = enabled;
      show();
    }
  } };
}
