import assert from "node:assert/strict";
import test from "node:test";
import { createCaller } from "../app/bridge.mjs";
import { codexBlock, codexSurface } from "../app/codex-context.mjs";
import { PillSet, makePill, formatModelContext } from "../app/pills.mjs";
import { appendImages } from "../codex/delivery.mjs";
import { codexMeta } from "../codex/transport.mjs";

const image = c => ({sha256:c.repeat(64),width:320,height:180,originalNames:["example.png"],pixelOpsSupported:true});
const icon = {src:"data:image/png;base64,AA==",mimeType:"image/png",sizes:["96x96"]};

test("a Codex attachment change can sample the host during a saturated gallery refresh",async()=>{
  const calls=[], release=[];
  const call=createCaller({callServerTool:({name})=>new Promise(resolve=>{
    calls.push(name);
    release.push(()=>resolve({structuredContent:{ok:true,data:{}}}));
  })},()=>true);
  const reads=Array.from({length:4},()=>call("image"));
  assert.equal(calls.length,3);
  let queued;
  const open=call("open",{},undefined,(_,waiting)=>{queued=waiting});
  assert.equal(calls[3],"iris_app_open");
  release[3]();
  await open;
  assert.equal(queued,false);
  release[0]();
  await reads[0];
  assert.equal(calls[4],"iris_app_image");
  for(const i of [1,2,4]) release[i]();
  await Promise.all(reads);
});

test("Codex single-item blocks never embed neighbour references or image bytes in model text",()=>{
  const item=makePill(image("a"),{x:5,y:2,w:44,h:32});
  const b=codexBlock(item,icon);
  assert.equal(b.type,"text");
  assert.match(b.text,/iris_crop/);
  assert(b.text.includes(item.sha256));
  assert(!b.text.includes("base64"));
  assert.equal(b._meta["openai/thumbnail"],icon);
  const plain=codexBlock(makePill(image("b")));
  assert(!plain._meta["openai/thumbnail"]);
  assert.match(plain.text,/iris_overview/);
  assert(formatModelContext([item])[0]._meta["com.google.antigravity/ui"]);
});

test("Codex host dismissals trim only acknowledged cards without echo or cross-thread side effects",async()=>{
  const sent=[];
  const q=new PillSet({codexIcon:async()=>icon,updateModelContext:async args=>{sent.push(args.content);return {}}});
  q.setConversation("A");
  await q.add(image("a"));await q.add(image("b"));
  assert.equal(sent.length,2);
  assert.equal(sent[1].length,2);
  assert(!sent[1][0].text.includes(image("b").sha256));
  q.hostContext({content:[{type:"text",text:"unexpected"}]});
  assert.equal(q.size,2);
  q.hostContext({content:[sent[1][1]]});
  assert.deepEqual(q.items.map(i=>i.sha256),[image("b").sha256]);
  q.hostContext(null);
  assert.equal(q.size,0);assert.equal(sent.length,2);
  await q.add(image("a"));q.setConversation("B");q.hostContext(null);q.setConversation("A");
  assert.equal(q.size,1);
});

function mockComposer(update) {
  const sent=[];
  const q=new PillSet({codexIcon:async()=>icon,updateModelContext:async ({content})=>{
    sent.push(content);
    if (update) return update(sent.length);
    return { _meta: { "openai/modelContext": { updateId: "ack-"+sent.length } } };
  }});
  q.setConversation("A");
  return {q,sent};
}

for (const mode of ["partial","null","empty"]) {
  test("Codex "+mode+" removal survives A → B → A without replaying old attachments",async()=>{
    const {q,sent}=mockComposer();
    const box={x:0,y:0,w:35,h:24};
    await q.add(image("a"));
    await q.add(image("a"),box);
    q.setConversation("B");
    await q.add(image("b"));
    q.setConversation("A");
    assert.equal(sent.length,3);
    const keep=mode==="partial"?[sent[1][1]]:[];
    q.hostContext(mode==="null"?null:{updateId:"composer-edit",content:keep});
    assert.deepEqual(q.items.map(row=>row.region),mode==="partial"?[box]:[]);
    assert.equal(sent.length,3,"do not write a host removal back");
    await q.add(image("c"));
    assert.deepEqual(sent.at(-1).map(b=>b.text),[...keep.map(b=>b.text),codexBlock(makePill(image("c"))).text]);
    q.setConversation("B");
    assert.deepEqual(q.items.map(x=>x.sha256),[image("b").sha256]);
    q.hostContext(null);
    assert.equal(q.size,0);
    assert.equal(sent.length,4);
  });
}

test("Codex delayed updates and a reused image cannot clear a later draft",async()=>{
  const {q,sent}=mockComposer();
  await q.add(image("a"));
  const clear=q.prepareHostContext(null);
  const partial={updateId:"new-feedback",content:[]};
  q.hostContext(partial);
  assert.equal(q.size,0);
  await q.add(image("a"));
  await q.add(image("b"));
  clear();
  q.hostContext(partial);
  q.hostContext({updateId:"ack-1",content:sent[0]});
  q.hostContext({updateId:"ack-3"});
  q.hostContext({updateId:"unknown",content:[sent[2][0],sent[2][0]]});
  assert.equal(q.size,2);
  const stale=q.prepareHostContext(null);
  q.setConversation("B");
  q.setConversation("A");
  stale();
  assert.equal(q.size,2);
  q.hostContext({updateId:"remove-1",content:[sent[2][1]]});
  assert.deepEqual(q.items.map(i=>i.sha256),[image("b").sha256]);
});

test("Codex ignores an echo of a superseded update acknowledged in another conversation",async()=>{
  let finish, started;
  const pending=new Promise(r=>{started=r});
  const {q,sent}=mockComposer(n=>n===3?new Promise(r=>{finish=r;started()}):{});
  await q.add(image("a"));
  await q.add(image("b"));
  const removal=q.remove(q.items[0].key);
  await pending;
  q.setConversation("B");
  finish({_meta:{"openai/modelContext":{updateId:"late-A-ack"}}});
  await removal;
  q.setConversation("A");
  await q.add(image("c"));
  q.hostContext({updateId:"late-A-ack",content:sent[2]});
  assert.deepEqual(q.items.map(i=>i.sha256),[image("b").sha256,image("c").sha256]);
});

test("Codex a clear arriving before the first ACK only prunes on success",async()=>{
  for (const success of [true,false]) {
    let resolve, started;
    const ready=new Promise(r=>{started=r});
    const {q,sent}=mockComposer(()=>new Promise(r=>{resolve=r;started()}));
    const add=q.add(image("a"));
    await ready;
    q.hostContext(null);
    q.hostContext({updateId:"ack-before-reply",content:sent[0]});
    assert.equal(q.size,1);
    resolve(success?{_meta:{"openai/modelContext":{updateId:"ack-before-reply"}}}:{isError:true});
    await add;
    assert.equal(q.size,success?0:1);
    assert.equal(sent.length,1);
  }
});

test("Codex composer clear keeps a new unacknowledged addition and never drops an unknown block",async()=>{
  let resolve, started;
  const ready=new Promise(r=>{started=r});
  const {q,sent}=mockComposer(n=>n===2?new Promise(r=>{resolve=r;started()}):{});
  await q.add(image("a"));
  const add=q.add(image("b"));
  await ready;
  q.hostContext({content:[{type:"text",text:"unrelated"}]});
  assert.equal(q.size,2);
  q.hostContext(null);
  resolve({});
  await add;
  assert.deepEqual(q.items.map(row=>row.sha256),[image("b").sha256]);
  assert.equal(sent.length,2);
  q.hostContext({content:[]});
  assert.equal(q.size,0);
});

test("Codex thumbnails cannot delay an attachment into the next conversation",async()=>{
  let resolve, started;
  const wait=new Promise(r=>{resolve=r}), ready=new Promise(r=>{started=r});
  let sends=0;
  const q=new PillSet({codexIcon:()=>{started();return wait},updateModelContext:async()=>{sends++}});
  q.setConversation("one");
  const add=q.add(image("c"));
  await ready;
  q.setConversation("two");resolve(icon);await add;
  assert.equal(sends,0);assert.equal(q.size,0);
});

test("fullscreen is not a surface; metadata never aliases sessionId to threadId",()=>{
  const caps={updateModelContext:{}}, data={hostClient:"codex"};
  assert(codexSurface({displayMode:"fullscreen"},data,caps));
  assert(!codexSurface({"openai/deepLink":{url:"codex://test"}},data,caps));
  assert(!codexSurface({surface:"global"},data,caps));
  assert(codexSurface({}, {...data,surface:"thread"},{}));
  assert.equal(codexMeta({sessionId:"root"})["codex/thread_id"],undefined);
  assert.throws(()=>codexMeta({threadId:"A","openai/conversation_id":"B"}));
});

test("No passive image delivery or arbitrary output files",()=>{
  for (const name of ["iris_inspect","iris_note","iris_overview","iris_sheet","iris_crop","iris_app_image"]){
    const result={content:[{type:"text",text:JSON.stringify({outputPath:"../not-a-vault.png",
      crops:[{outputPath:"../not-a-vault.png"}],sheets:[{outputPath:"../not-a-vault.png"}]})}]};
    appendImages(name,result,process.cwd());
    assert.equal(result.content.length,1);
  }
});
