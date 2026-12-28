import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createGallery } from "../app/explorer.mjs";
import { createFolderManager } from "../app/governance.mjs";
import { createPointer } from "../app/pointer.mjs";
import { dom, fire, hostFolder, openCard, root, rows, selectCard, thread } from "./app-fixture.mjs";

const shared = { kind: "custom", nodeId: "shared", parentClient: null, name: "工作", count: 0, group: "custom" };
const local = { ...shared, nodeId: "local", parentClient: "agy", name: "项目" };
const other = { ...shared, nodeId: "other", parentClient: "codex", name: "草稿" };
const filed = { ...thread, inCustomFolder: true, parentFolderNodeId: shared.nodeId };
const dialog = () => document.querySelector(".alias-dialog");
const control = name => dialog().querySelector(".alias-" + name);
const targets = () => dialog().querySelectorAll(".folder-targets button");

function setup(t) {
  dom(t);
  const state = { revision: 2, writes: [], lists: 0, notices: [], refreshes: 0 };
  const manager = createFolderManager(async (name, args) => {
    assert.equal(name, "manage");
    const { action, expectedFolderRevision } = args;
    if (action === "listFolders") {
      state.lists++;
      return { ok: true, action, folderRevision: state.revision,
        folders: [shared, { ...local, name: "最新名称" }, other] };
    }
    state.writes.push(args);
    if (state.error) throw state.error;
    if (expectedFolderRevision !== state.revision) {
      throw Object.assign(new Error(), { code: "FOLDER_CONFLICT", details: { folderRevision: state.revision } });
    }
    return { ok: true, action, changed: true, name: args.name, nodeId: args.nodeId ?? "new",
      movedConversations: args.nodeIds?.length, releasedConversations: 4, folderRevision: ++state.revision,
      lockReleased: !state.unlockFailed };
  }, message => state.notices.push(message()), () => state.refreshes++);
  t.after(manager.close);
  return { state, manager };
}

for (const create of [true, false]) {
  test((create ? "create" : "rename") + ": only an explicit refresh + resave can adopt a newer folder revision", async t => {
    const { manager, state } = setup(t);
    if (create) manager.create(hostFolder, 1);
    else manager.rename(local, 1);
    const input = control("input");
    assert.equal(input.value, create ? "" : local.name);
    for (const invalid of [" ", "🌱".repeat(81), "../docs", "a\u202Eb"]) {
      input.value = invalid;
      await control("save").click();
      assert.ok(control("status").textContent);
    }
    assert.deepEqual(state.writes, []);
    input.value = " 新草稿 ";
    await control("save").click();
    assert.match(control("status").textContent, /刷新/);
    assert.equal(control("save").disabled, true);
    assert.equal(control("refresh").hidden, false);
    fire(input, "keydown", { key: "Enter" });
    assert.equal(state.writes.length, 1);
    state.revision++;
    await control("refresh").click();
    assert.equal(state.lists, 1);
    assert.equal(input.value, " 新草稿 ");
    if (!create) assert.equal(control("current").textContent, "最新名称");
    assert.equal(control("save").textContent, "重新保存");
    assert.equal(state.writes.length, 1);
    await control("save").click();
    assert.deepEqual(state.writes, [1, 3].map(expectedFolderRevision => ({
      ...(create ? { action: "createFolder", parentNodeId: hostFolder.nodeId } : { action: "renameFolder", nodeId: local.nodeId }),
      expectedFolderRevision, name: "新草稿",
    })));
    assert.equal(dialog(), null);
    assert.equal(state.refreshes, 1);
  });
}

test("delete names its parent, focuses cancel and cannot rebase after conflict", async t => {
  const { manager, state } = setup(t);
  manager.remove(local, 1);
  assert.equal(document.activeElement, control("cancel"));
  assert.match(dialog().querySelector("bdi").textContent, /Antigravity.*项目/);
  assert.match(dialog().querySelector("small").textContent, /各自宿主.*不会删除任何图片/);
  await control("save").click();
  assert.equal(control("save").disabled, true);
  await control("refresh").click();
  assert.equal(dialog(), null);
  assert.equal(state.refreshes, 1);
  assert.deepEqual(state.writes, [{ action: "deleteFolder", nodeId: local.nodeId, expectedFolderRevision: 1 }]);
  manager.remove(local, 2);
  await control("save").click();
  assert.match(state.notices[0], /4 个对话/);
});

test("move checks the original selection revision at both list and submit; mixed hosts keep only valid destinations", async t => {
  const { manager, state } = setup(t);
  await manager.move([filed], null, 1);
  assert.match(control("status").textContent, /刷新/);
  assert.equal(targets().length, 0);
  await control("refresh").click();
  assert.equal(dialog(), null);
  assert.equal(state.refreshes, 1);
  assert.deepEqual(state.writes, []);
  await manager.move([filed], null, 2);
  assert.deepEqual(targets().map(b => [b.textContent, b.disabled]), [["工作", true], ["最新名称", false], ["移回原宿主目录", false]]);
  state.revision++;
  await targets()[1].click();
  assert.match(control("status").textContent, /刷新/);
  await targets()[2].click();
  assert.equal(state.writes.length, 1);
  await control("refresh").click();
  assert.equal(dialog(), null);
  await manager.move([filed, { ...thread, nodeId: "c", client: "codex" }], null, 3);
  assert.deepEqual(targets().map(b => [b.textContent, b.disabled]), [["工作", false], ["移回原宿主目录", false]]);
  await targets()[1].click();
  assert.deepEqual(state.writes.at(-1), { action: "moveConversations", nodeIds: [thread.nodeId, "c"],
    targetNodeId: "inbox", expectedFolderRevision: 3 });
  assert.equal(dialog(), null);
});

test("direct drops report conflicts and post-commit faults, refresh once and never retry", async t => {
  const { manager, state } = setup(t);
  await manager.moveDirect([thread], shared.nodeId, 1);
  state.unlockFailed = true;
  await manager.moveDirect([thread], shared.nodeId, 2);
  state.error = { code: "FOLDERS_WRITE_FAILED", details: { folderCommitted: true, dirSyncFailed: true } };
  await manager.moveDirect([thread], shared.nodeId, 3);
  assert.equal(state.writes.length, 3);
  assert.equal(state.refreshes, 3);
  assert.match(state.notices[0], /刷新/);
  assert.match(state.notices[1], /锁释放失败/);
  assert.match(state.notices[2], /已保存.*目录同步失败/);
  assert.equal(dialog(), null);
});

test("mixed search cannot lend the image page's newer revision to stale folder rows", async t => {
  let gallery;
  t.after(() => gallery?.destroy());
  const n = dom(t);
  let folders = 0;
  gallery = createGallery({ folders: true, call: async (_, args) => {
    if (args.view === "images") return rows([], { folderRevision: 5 });
    folders++;
    return rows([{ ...shared, name: args.refresh ? "new" : "old" }], { folderRevision: args.refresh ? 5 : 4 });
  } });
  n.query.value = "search";
  await n.query.onkeydown({ key: "Enter" });
  assert.equal(folders, 2);
  assert.equal(n.images.querySelector(".tile-title").textContent, "new");
  assert.equal(n["new-folder"].hidden, true);
});

test("Global pointer never truncates a mixed or oversized selection, scrolls fixed panes, and cleans up highlights", async t => {
  let gallery, pointer;
  t.after(() => { pointer?.destroy(); gallery?.destroy(); });
  const n = dom(t);
  const conversations = Array.from({ length: 65 }, (_, i) => ({ ...thread, nodeId: "c" + i }));
  const notices = [], writes = [];
  gallery = createGallery({ folders: true, notify: text => notices.push(text()), call: async (name, args) => {
    if (name === "manage") {
      writes.push(args);
      return { ok: true, action: args.action, movedConversations: args.nodeIds.length, folderRevision: 5 };
    }
    const atHost = args.nodeId === hostFolder.nodeId;
    return rows(atHost ? [local, ...conversations] : [hostFolder], {
      folderRevision: 4, breadcrumbs: atHost ? [root, hostFolder] : [root],
    });
  } });
  pointer = createPointer({ gallery: gallery.pointer, suppressPreview: () => () => {} });
  gallery.setGesture(pointer);
  await gallery.refresh();
  await openCard(n.images);
  const [folder, ...cards] = n.images.querySelectorAll(".tile");
  document.body.classList.add("fixed");
  document.elementFromPoint = () => folder.querySelector(".tile-title");
  let frame;
  t.mock.method(globalThis, "requestAnimationFrame", fn => { frame = fn; return 1; });
  const source = cards[0].querySelector(".tile-open");
  const pointerEvent = (type, x) => fire(source, type, { isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: 720 });
  function drag() {
    pointerEvent("pointerdown", 20);
    pointerEvent("pointermove", 40);
  }
  for (const last of [folder, cards[64]]) {
    selectCard(cards[0]);
    selectCard(last, { shiftKey: true });
    drag();
    pointerEvent("pointerup", 40);
    assert.match(notices.at(-1), /64/);
    assert.equal(writes.length, 0);
    assert.equal(pointer.isActive(), false);
  }
  assert.equal(notices.length, 2);
  selectCard(cards[0]);
  selectCard(cards[63], { shiftKey: true });
  drag();
  frame();
  assert.ok(n["gallery-scroll"].scrollTop > 0);
  assert.ok(folder.classList.contains("folder-drop-active"));
  pointerEvent("pointerup", 40);
  assert.ok(!folder.classList.contains("folder-drop-active"));
  await tick();
  assert.deepEqual(writes, [{ action: "moveConversations", nodeIds: conversations.slice(0, 64).map(i => i.nodeId),
    targetNodeId: local.nodeId, expectedFolderRevision: 4 }]);
});

test("capability revocation and invalid documents retire creation and all custom folder drafts", async t => {
  let gallery;
  t.after(() => gallery?.destroy());
  const n = dom(t), writes = [];
  let invalid = false;
  gallery = createGallery({ folders: true, call: async (name, args) => {
    if (name === "manage") writes.push(args);
    return rows([shared], { folderRevision: invalid ? null : 0, foldersInvalid: invalid });
  } });
  await gallery.refresh();
  assert.equal(n["new-folder"].hidden, false);
  n["new-folder"].click();
  control("input").value = "lost";
  const stale = control("save");
  await gallery.setFolders(true);
  assert.equal(dialog().open, true);
  await gallery.setFolders(false);
  assert.equal(dialog(), null);
  await stale.click();
  assert.deepEqual(writes, []);
  assert.equal(n.images.querySelector(".alias-rename"), null);
  assert.equal(n["new-folder"].hidden, true);
  invalid = true;
  await gallery.setFolders(true);
  assert.equal(n["new-folder"].hidden, true);
  assert.equal(n.images.querySelector(".alias-rename"), null);
});
