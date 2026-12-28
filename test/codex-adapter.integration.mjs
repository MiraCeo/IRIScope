import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { EXPECTED_MODEL_TOOLS, EXPECTED_APP_TOOLS } from "./fixtures/app-protocol-fixtures.mjs";

const mime = "text/html;profile=mcp-app";
const version = "2026-07-28", prefix = "io.modelcontextprotocol/";
const tools = [...EXPECTED_MODEL_TOOLS, ...EXPECTED_APP_TOOLS];

async function fixture(t, modern = true, ui = true, client = "codex") {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "iris-codex-"));
  const entry = fileURLToPath(new URL("../codex/entry.mjs", import.meta.url));
  const vault = path.join(root, "vault");
  const proc = spawn(process.execPath, [entry], { cwd: root, windowsHide: true, env: {
    ...process.env, HOME: root, USERPROFILE: root, IRIS_VAULT: vault, IRIS_CONFIG: path.join(root, "config.json"),
    IRIS_PREWARM: "0",
  } });
  const closed = once(proc, "close");
  proc.stderr.resume();
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    proc.stdin.end();
    const stop = setTimeout(() => proc.kill(), 5000);
    const [code] = await closed;
    clearTimeout(stop);
    assert.equal(fs.realpathSync.native(root), root);
    fs.rmSync(root, { recursive: true, maxRetries: 4 });
    assert.equal(code, 0);
  });
  let seq = 0;
  const send = data => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  async function rpc(method, params = {}, error = false) {
    const id = ++seq;
    send({ id, method, params });
    const { value, done } = await lines.next();
    assert(!done, "early EOF");
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    if (error) return reply.error;
    assert(!reply.error, JSON.stringify(reply.error));
    if (modern) assert.equal(reply.result.resultType, "complete");
    return reply.result;
  }
  const call = (name, args = {}, meta = { threadId: "A" }, error) =>
    rpc("tools/call", { name, arguments: args, _meta: meta }, error);
  const clientInfo = { name: client, version: "1" };
  const caps = ui ? { extensions: { [prefix + "ui"]: { mimeTypes: [ui === true ? mime : ui] } } } : {};
  if (modern) {
    const start = await rpc("server/discover", { _meta: {
      [prefix + "protocolVersion"]: version, [prefix + "clientCapabilities"]: caps, [prefix + "clientInfo"]: clientInfo,
    } });
    assert.deepEqual(start.supportedVersions, [version]);
    assert(start._meta[prefix + "serverInfo"].version);
  } else {
    await rpc("initialize", { clientInfo,
      protocolVersion: "2025-11-25", capabilities: caps });
    send({method:"notifications/initialized"});
  }
  return { rpc, call, root, vault };
}

for (const modern of [true, false]) {
  test("Codex pre-thread catalog advertises both entrypoints but no App management tools: modern=" + modern, {timeout:20000}, async t => {
    const { rpc, call } = await fixture(t, modern, false, "codex-mcp-client");
    const list = (await rpc("tools/list")).tools;
    assert.deepEqual(list.map(t => t.name), [...EXPECTED_MODEL_TOOLS, "iris_app_open"]);
    const open = list.at(-1);
    assert.deepEqual(open._meta.ui.visibility, ["app"]);
    assert.deepEqual(open._meta["openai/ui"].entrypoints.map(e => e.type), ["thread", "global"]);
    const uri = open._meta.ui.resourceUri;
    assert((await rpc("resources/list")).resources.some(r => r.uri === uri));
    const page = (await rpc("resources/read", {uri})).contents[0];
    assert.equal(page.mimeType, mime);
    assert.equal(page.text, fs.readFileSync(new URL("../assets/app.html",import.meta.url),"utf8"));
    assert.equal((await call("iris_app_open", {}, {})).structuredContent.data.conversationId, null);
    assert.equal((await call("iris_app_settings",{action:"get"}, {}, true)).code, -32602);
    const explicit = await fixture(t, modern, "text/plain", "codex-mcp-client");
    assert.deepEqual((await explicit.rpc("tools/list")).tools.map(t=>t.name),EXPECTED_MODEL_TOOLS);
  });
}

for (const modern of [true, false]) for (const ui of [true, false]) {
  test("Codex " + (modern ? "discover" : "initialize") + " with UI " + ui, {timeout:20000}, async t => {
    const { rpc, call } = await fixture(t, modern, ui);
    const list = (await rpc("tools/list")).tools;
    assert.deepEqual(list.map(x => x.name), ui ? tools : EXPECTED_MODEL_TOOLS);
    if (!ui) return;
    assert(list.slice(6).every(x => x._meta.ui.visibility.join() === "app"));
    const open = list.find(x => x.name === "iris_app_open");
    assert.deepEqual(open._meta["openai/ui"].entrypoints.map(e => e.type), ["thread", "global"]);
    const uri = open._meta.ui.resourceUri;
    const page = (await rpc("resources/read", {uri})).contents[0];
    assert.equal(page.mimeType, mime);
    assert.equal(page.text, fs.readFileSync(new URL("../assets/app.html",import.meta.url),"utf8"));
    assert.equal(page._meta["openai/ui"].preferredDisplayMode, "fullscreen");
    for (const threadId of ["A", "B", "A"]) {
      const result = await call("iris_app_open", {}, { threadId, sessionId: "same-root" });
      assert.equal(result.structuredContent.data.hostClient, "codex");
      assert.equal(result.structuredContent.data.capabilities.codexAttachments, true);
      assert.equal(result.structuredContent.data.conversationId, threadId);
    }
    const unbound = await call("iris_app_open", {}, {sessionId:"not-a-thread"});
    assert.equal(unbound.structuredContent.data.conversationId,null);
    for (const bad of [{threadId:""}, {threadId:"A","iris/conversation_id":"B"}]) {
      const error = await call("iris_app_open", {}, bad, true);
      assert.equal(error.code, -32602);
    }
    const spoof = await call("iris_inspect", {paths:["does-not-exist.png"],conversationId:"B"}, {threadId:"A"}, true);
    assert.equal(spoof.code,-32602);
  });
}

test("Codex reads a real ROI without model paths, keeps originals and isolates thread histories", {timeout:25000}, async t => {
  const {call,root}=await fixture(t);
  const original=new PNG({width:127,height:89});
  for(let i=0;i<original.data.length;i+=4) original.data.set([i%251,(i/4)%253,193,255],i);
  const pathIn=path.join(root,"input.png"), png=PNG.sync.write(original);
  fs.writeFileSync(pathIn,png);
  const ingest=await call("iris_inspect",{paths:[pathIn],overview:false});
  assert.equal(ingest.content.length,1);
  const ref=JSON.parse(ingest.content[0].text).items[0].sha256;
  assert.match(ref,/^[a-f0-9]{64}$/);
  const box={x:18,y:13,w:31,h:19};
  const request={ref,boxes:[box]};
  const result=await call("iris_crop",request);
  assert.deepEqual(result.content.map(b=>b.type),["text","image"]);
  assert.equal(result.content[1]._meta["codex/imageDetail"],"original");
  const roi=PNG.sync.read(Buffer.from(result.content[1].data,"base64"));
  assert.deepEqual([roi.width,roi.height],[box.w,box.h]);
  for(let i=0;i<box.h;i++){
    const offset=((box.y+i)*original.width+box.x)*4;
    assert.deepEqual(roi.data.subarray(i*box.w*4,(i+1)*box.w*4),original.data.subarray(offset,offset+box.w*4));
  }
  const history=async threadId=>(await call("iris_app_consumption",
    {items:[],includeHistory:true},{threadId,sessionId:"one-root"})).structuredContent.data.history;
  assert((await history("A")).some(item=>item.sha256===ref&&item.region?.x===box.x));
  assert.deepEqual(await history("B"),[]);
  const read=async(name,args)=> (await call(name,args)).content.slice(1).map(b=>Buffer.from(b.data,"base64"));
  assert.deepEqual(await read("iris_overview",{ref,ruler:false}),[png]);
  assert.equal((await read("iris_overview",{ref,layout:"pages"})).length,1);
  assert.equal((await read("iris_sheet",{refs:[ref,ref],grid:"pack"})).length,1);
  assert.equal((await read("iris_crop",{ref,pack:false,boxes:[box,{...box,y:41}]})).length,2);
  assert.equal((await call("iris_crop",{ref:"deadbeef",boxes:[box]})).isError,true);
  assert.deepEqual(fs.readFileSync(pathIn),png);
});
