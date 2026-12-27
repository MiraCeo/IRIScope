import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { App as OfficialApp, PostMessageTransport as OfficialTransport,
  LATEST_PROTOCOL_VERSION as officialVersion } from "@modelcontextprotocol/ext-apps";
import { App as IrisApp, PostMessageTransport as IrisTransport, LATEST_PROTOCOL_VERSION } from "../app/mcp-client.mjs";
import { openFileView } from "../app/bridge.mjs";

const info = { name: "IRIS Vault", version: "test" };
const capabilities = { experimental: { "test/feature": {} } };
const host = {
  protocolVersion: "2026-01-26", hostInfo: { name: "Host", version: "1" },
  hostCapabilities: { updateModelContext: { text: {} } },
  hostContext: { theme: "light", locale: "en-US", custom: { old: true } },
};
const tool = { name: "iris_app_open", arguments: {} };
const extension = { method: "example/read" };
const standard = validate => ({ "~standard": { version: 1, vendor: "test", validate } });
const invalid = { name: "SdkError", code: "INVALID_RESULT" };
const closed = { name: "SdkError", code: "CONNECTION_CLOSED", message: "Connection closed" };
const timedOut = { name: "SdkError", code: "REQUEST_TIMEOUT" };
const rpc = fields => ({ jsonrpc: "2.0", ...fields });
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// A synchronous peer: even the first response can arrive before send() returns.
function peer(init = host) {
  return {
    sent: [], closes: 0,
    async start() {},
    async close() { this.closes++; this.onclose?.(); },
    send(frame) {
      this.sent.push(structuredClone(frame));
      if (frame.method === "ui/initialize" && init) this.reply(frame.id, init);
      return this.onSend?.(frame) ?? Promise.resolve();
    },
    receive(fields) { this.onmessage(rpc(fields)); },
    reply(id, result) { this.receive({ id, result }); },
    progress(progressToken, progress, rest) {
      this.receive({ method: "notifications/progress", params: { progressToken, progress, ...rest } });
    },
  };
}

function client(t, App = IrisApp) {
  const app = new App(info, capabilities, { autoResize: false, webMcpBridge: false, strict: true });
  const errors = [];
  app.onerror = err => errors.push(err);
  t.after(() => app.close());
  return { app, errors };
}

// Assert the contract on both implementations and compare the entire outbound
// transcript, including IDs, omitted fields and metadata, not private SDK state.
function parity(name, exercise) {
  test("MCP parity: " + name, { timeout: 5000 }, async t => {
    const globals = [Date.now, globalThis.setTimeout, globalThis.clearTimeout, console.log];
    async function run(App) {
      const app = new App(info, capabilities, { autoResize: false, webMcpBridge: false, strict: true });
      const errors = [];
      app.onerror = err => errors.push(err);
      const wire = peer();
      try {
        await exercise({ t, app, errors, wire });
        await app.close();
        assert.deepEqual(errors, [], "unexpected onerror");
        return wire.sent;
      } finally {
        await app.close();
        t.mock.restoreAll();
      }
    }
    const official = await run(OfficialApp);
    assert.deepEqual([Date.now, globalThis.setTimeout, globalThis.clearTimeout, console.log], globals);
    assert.deepEqual(await run(IrisApp), official);
    assert.deepEqual([Date.now, globalThis.setTimeout, globalThis.clearTimeout, console.log], globals);
  });
}

parity("handshake, getters, strict guards, callback chaining and double connect", async ({ app, errors, wire }) => {
  assert.equal(LATEST_PROTOCOL_VERSION, officialVersion);
  assert.equal(LATEST_PROTOCOL_VERSION, "2026-01-26");
  await assert.rejects(app.callServerTool(tool), /before connect/);
  await assert.rejects(async () => app.updateModelContext({}), /before connect/);
  await assert.rejects(app.notification({ method: "example" }), { code: "NOT_CONNECTED" });
  await assert.rejects(app.request({ method: "tools/call", params: tool }), /Not connected/);
  const prior = [];
  wire.onmessage = frame => prior.push(frame.id);
  wire.onerror = err => prior.push(err);
  wire.onclose = () => prior.push("close");
  await app.connect(wire);
  await assert.rejects(app.connect(peer()), /already connected/);
  assert.equal(app.transport, wire);
  assert.deepEqual(wire.sent, [
    rpc({ id: 0, method: "ui/initialize", params: {
      protocolVersion: host.protocolVersion, appInfo: info, appCapabilities: capabilities,
    } }),
    rpc({ method: "ui/notifications/initialized" }),
  ]);
  assert.deepEqual(app.getHostContext(), host.hostContext);
  assert.deepEqual(app.getHostVersion(), host.hostInfo);
  assert.deepEqual(app.getHostCapabilities(), host.hostCapabilities);
  await app.notification({ method: "example/event", params: { sent: true } });
  const fault = new Error("transport");
  wire.onerror(fault);
  assert.equal(errors.shift(), fault);
  await app.close();
  await app.close();
  assert.equal(wire.closes, 1);
  assert.deepEqual(prior, [0, fault, "close"]);
  assert.equal(app.transport, undefined);
});

parity("invalid initialization never announces readiness", async ({ app, wire }) => {
  for (const patch of [
    { protocolVersion: null }, { hostInfo: { name: "Host" } }, { hostInfo: { name: 1, version: "1" } },
    { hostCapabilities: [] }, ...[null, { theme: "red" }, { locale: 5 }, { styles: [] },
      { styles: { variables: false } }].map(hostContext => ({ hostContext })),
  ]) {
    const bad = peer({ ...host, ...patch });
    await assert.rejects(app.connect(bad), invalid);
    assert.equal(bad.closes, 1);
    assert.equal(app.transport, undefined);
    assert.equal(bad.sent.length, 1);
    wire.sent.push(...bad.sent);
  }
});

parity("connection loss during initialize and throwing close handlers", async ({ app, wire }) => {
  const first = peer(null);
  const attempt = assert.rejects(app.connect(first), closed);
  await flush();
  assert.equal(first.sent[0].method, "ui/initialize");
  await first.close();
  await attempt;
  await app.connect(wire);
  const pending = [app.callServerTool(tool), app.updateModelContext({})].map(p => assert.rejects(p, closed));
  app.onclose = () => { throw new Error("close callback"); };
  await assert.rejects(app.close(), /close callback/);
  await Promise.all(pending);
  assert.equal(wire.closes, 1);
  assert.equal(app.transport, undefined);
});

parity("synchronous throw, rejected send, synchronous reply and duplicate reply", async ({ app, wire, errors }) => {
  await app.connect(wire);
  const failure = new Error("failed send");
  for (const send of [() => { throw failure; }, () => Promise.reject(failure)]) {
    wire.onSend = send;
    await assert.rejects(app.callServerTool(tool), err => err === failure);
  }
  wire.onSend = ({ id }) => {
    wire.reply(id, {});
    wire.reply(id, { isError: true });
  };
  assert.deepEqual(await app.callServerTool(tool), { content: [] });
  assert.match(errors.shift().message, /unknown message ID/);
});

parity("tools/call metadata, content families, passthrough and protocol errors", async ({ app, wire }) => {
  await app.connect(wire);
  await assert.rejects(app.callServerTool("bad"), /expects an object/);
  const invoke = result => {
    wire.onSend = ({ id }) => wire.reply(id, result);
    return app.callServerTool({ ...tool, _meta: { trace: 3 } });
  };
  const data = { structuredContent: { ok: true }, isError: false, _meta: { x: 1 }, extra: "kept" };
  assert.deepEqual(await invoke(data), { ...data, content: [] });
  assert.deepEqual(wire.sent.at(-1), rpc({ id: 1, method: "tools/call",
    params: { ...tool, _meta: { trace: 3, progressToken: 1 } } }));
  const blocks = [
    { type: "text", text: "ok" }, { type: "image", data: "eA==", mimeType: "image/png" },
    { type: "audio", data: "eQ==", mimeType: "audio/mpeg" },
    { type: "resource", resource: { uri: "file:///a", text: "txt" } },
    { type: "resource_link", uri: "file:///b", name: "b" },
  ];
  assert.deepEqual(await invoke({ content: blocks }), { content: blocks });
  assert.deepEqual(await invoke({ content: [], task: {} }), { content: [], task: {} });
  for (const bad of [{ task: {} }, { inputRequests: {} }, { requestState: "" }, { content: false },
    { content: new Array(1) }, { isError: 1 }, { structuredContent: null }, { structuredContent: [] }]) {
    await assert.rejects(invoke(bad), invalid);
  }
  for (const block of [null, { type: "text", text: 1 }, { type: "image", data: "x" },
    { type: "audio", mimeType: "a" }, { type: "resource", resource: {} },
    { type: "resource_link", uri: "file:///a" }, { type: "other" }]) {
    await assert.rejects(invoke({ content: [block] }), invalid);
  }
  const error = { code: -32601, message: "missing", data: { why: "old host" } };
  wire.onSend = ({ id }) => wire.receive({ id, error });
  await assert.rejects(app.callServerTool(tool), { name: "ProtocolError", ...error });
});

parity("update-model-context only accepts empty results and metadata", async ({ app, wire }) => {
  await app.connect(wire);
  for (const result of [{}, { _meta: { a: 1 } }, { extra: true }]) {
    wire.onSend = ({ id }) => wire.reply(id, result);
    const reply = app.updateModelContext({ content: [] });
    if ("extra" in result) await assert.rejects(reply, invalid);
    else assert.deepEqual(await reply, result);
  }
});

parity("object and callable Standard Schemas, transformations, issues and exceptions", async ({ app, wire }) => {
  await app.connect(wire);
  assert.throws(() => app.request(extension), { name: "TypeError", message: /not a spec method/ });
  wire.onSend = ({ id }) => wire.reply(id, { count: 3 });
  for (const shape of [{}, () => assert.fail("must prefer ~standard.validate")]) {
    const request = validate => app.request(extension, Object.assign(shape, standard(validate)));
    assert.equal(await request(({ count }) => ({ value: count + 1 })), 4);
    assert.equal(await request(async () => ({ issues: [], value: "ok" })), "ok");
    await assert.rejects(request(() => ({ issues: [{ message: "bad result" }] })), invalid);
    await assert.rejects(request(() => { throw new Error("thrown"); }), /thrown/);
    await assert.rejects(request(async () => { throw new Error("rejected"); }), /rejected/);
  }
});

parity("fileView acknowledgement, isError, invalid payload and unsupported host", async ({ app, wire }) => {
  await app.connect(wire);
  const blobUri = "file:///example.png";
  const open = () => openFileView(app, { blobUri });
  for (const result of [{}, { isError: false }, { isError: true }, { isError: "no" }]) {
    wire.onSend = ({ id }) => wire.reply(id, result);
    if (result.isError) await assert.rejects(open(), /打开原图失败/);
    else await open();
    assert.equal(wire.sent.at(-1).method, "com.google.antigravity/toggle-aux-pane");
    assert.deepEqual(wire.sent.at(-1).params, { tabType: "fileView", uri: blobUri });
  }
  wire.onSend = ({ id }) => wire.receive({ id, error: { code: -32601, message: "not supported" } });
  await assert.rejects(open(), /宿主不支持文件视图/);
});

// Use virtual time rather than racing real timers under concurrent CI load.
// Explicit handles also let us check for leaks and replay an already queued expiry.
function clock(t) {
  let now = 1000;
  const timers = new Set();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (fire, delay) => {
    const timer = { fire, due: now + delay };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => timers.delete(timer));
  return {
    timers,
    tick(ms) {
      now += ms;
      for (const timer of [...timers]) if (timer.due <= now && timers.delete(timer)) timer.fire();
    },
    checkClean(signal) {
      assert.equal(timers.size, 0, "leaked request timer");
      assert.deepEqual(getEventListeners(signal, "abort"), []);
    },
  };
}

parity("pre-abort, in-flight abort, late reply and timeout cancellation", async ({ t, app, wire, errors }) => {
  const time = clock(t);
  await app.connect(wire);
  const before = AbortSignal.abort("before");
  await assert.rejects(app.callServerTool(tool, { signal: before }), { ...timedOut, message: "before" });
  assert.equal(wire.sent.length, 2);
  time.checkClean(before);
  const controller = new AbortController();
  const aborted = app.callServerTool(tool, { signal: controller.signal });
  assert.equal(wire.sent.at(-1).id, 1);
  controller.abort("replaced");
  await assert.rejects(aborted, { ...timedOut, message: "replaced" });
  assert.deepEqual(wire.sent.at(-1), rpc({ method: "notifications/cancelled",
    params: { requestId: 1, reason: "replaced" } }));
  wire.reply(1, {});
  assert.match(errors.shift().message, /unknown message ID/);
  time.checkClean(controller.signal);
  const { signal } = new AbortController();
  const expired = app.callServerTool(tool, { signal });
  time.tick(59_999);
  assert.equal(wire.sent.length, 5);
  time.tick(1);
  await assert.rejects(expired, { ...timedOut, message: "Request timed out", data: { timeout: 60_000 } });
  assert.deepEqual(wire.sent.at(-1), rpc({ method: "notifications/cancelled",
    params: { requestId: 2, reason: "SdkError: Request timed out" } }));
  time.checkClean(signal);
});

parity("progress renews the deadline; malformed and unmatched progress do not", async ({ t, app, wire, errors }) => {
  const time = clock(t);
  await app.connect(wire);
  const { signal } = new AbortController(), seen = [];
  const options = { signal, timeout: 10, onprogress: data => seen.push(data) };
  const pending = app.callServerTool(tool, options);
  for (const n of [1, 2]) {
    time.tick(9);
    wire.progress(1, n, { total: 3, message: "go" });
    await flush();
  }
  time.tick(9);
  wire.reply(1, {});
  assert.deepEqual(await pending, { content: [] });
  assert.deepEqual(seen, [1, 2].map(progress => ({ progress, total: 3, message: "go" })));
  time.checkClean(signal);
  const expires = app.callServerTool(tool, options);
  time.tick(9);
  wire.progress(2, "bad");
  wire.progress(2, Infinity);
  wire.progress(2, 1, { total: "bad" });
  wire.progress(2, 1, { message: 123 });
  wire.progress(999, 1);
  wire.progress({ toString: null }, 1);
  await flush();
  assert.equal(errors.splice(0).length, 6);
  assert.equal(seen.length, 2);
  time.tick(1);
  await assert.rejects(expires, { ...timedOut, data: { timeout: 10 } });
  time.checkClean(signal);
});

parity("maximum total timeout on progress does not send cancellation", async ({ t, app, wire }) => {
  const time = clock(t);
  await app.connect(wire);
  const { signal } = new AbortController(), seen = [];
  const pending = app.callServerTool(tool, { signal, timeout: 10, maxTotalTimeout: 16,
    onprogress: p => seen.push(p.progress) });
  time.tick(8);
  wire.progress(1, 1);
  await flush();
  time.tick(8);
  wire.progress(1, 2);
  await assert.rejects(pending, { ...timedOut, message: "Maximum total timeout exceeded",
    data: { maxTotalTimeout: 16, totalElapsed: 16 } });
  assert.deepEqual(seen, [1]);
  assert.equal(wire.sent.length, 3);
  // The SDK leaves its last handle armed until expiry; IRIS clears it immediately.
  if (app instanceof IrisApp) time.checkClean(signal);
  time.tick(10);
  time.checkClean(signal);
});

parity("FIFO notifications, omitted params, shallow merge and validation", async ({ app, wire, errors }) => {
  const changes = [], results = [];
  app.onhostcontextchanged = data => changes.push(data);
  app.ontoolresult = data => results.push(data);
  await app.connect(wire);
  const context = "ui/notifications/host-context-changed", result = "ui/notifications/tool-result";
  wire.receive({ method: context });
  wire.receive({ method: context, params: { theme: "dark", custom: { next: true } } });
  wire.receive({ method: context, params: { locale: "zh-CN" } });
  wire.receive({ method: context, params: { locale: false } });
  wire.receive({ method: context, params: { theme: "red" } });
  wire.receive({ method: result });
  wire.receive({ method: result, params: { isError: true, content: [] } });
  wire.receive({ method: result, params: { content: "bad" } });
  wire.receive({ method: "notifications/cancelled", params: { requestId: 77 } });
  wire.receive({ method: "example/unknown" });
  assert.deepEqual([changes, results], [[], []]);
  await flush();
  assert.deepEqual(changes, [{}, { theme: "dark", custom: { next: true } }, { locale: "zh-CN" }]);
  assert.deepEqual(app.getHostContext(), { theme: "dark", custom: { next: true }, locale: "zh-CN" });
  assert.deepEqual(results, [{ content: [] }, { content: [], isError: true }]);
  assert.equal(errors.splice(0).length, 3);
  assert.equal(wire.sent.length, 2);
});

parity("ping, method not found, teardown result and errors", async ({ t, app, wire }) => {
  t.mock.method(console, "log", () => {}); // The SDK logs every ping.
  await app.connect(wire);
  const teardown = "ui/resource-teardown";
  const ask = async (id, method, expected) => {
    const before = wire.sent.length;
    wire.receive({ id, method });
    await flush();
    assert.deepEqual(wire.sent.slice(before), [rpc({ id, ...expected })]);
  };
  const missing = { error: { code: -32601, message: "Method not found" } };
  await ask(0, "ping", { result: {} });
  await ask("", "example/unknown", missing);
  await ask("unset", teardown, missing);
  const custom = { code: -32033, message: "teardown failed", data: { id: 9 } };
  let failure;
  app.onteardown = async params => {
    if (failure) throw failure;
    return { done: true, params };
  };
  await ask("set", teardown, { result: { done: true, params: {} } });
  failure = Object.assign(new Error(), custom);
  await ask(2, teardown, { error: custom });
  failure = Object.assign(new Error("internal"), { code: 3.5 });
  await ask(3, teardown, { error: { code: -32603, message: "internal" } });
});

function messageWindow(t) {
  const listeners = new Set(), posts = [];
  const parent = { postMessage: (...args) => posts.push(args) };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else delete globalThis.window;
  });
  globalThis.window = {
    parent,
    addEventListener(type, fn) { assert.equal(type, "message"); listeners.add(fn); },
    removeEventListener(type, fn) { assert.equal(type, "message"); listeners.delete(fn); },
  };
  t.mock.method(console, "debug", () => {});
  const diagnostics = t.mock.method(console, "error", () => {});
  function emit(data, source = parent) {
    for (const fn of listeners) fn({ data, source });
  }
  return { parent, listeners, posts, emit, diagnostics };
}

test("PostMessageTransport parity: source, noise, strict envelopes, diagnostics and close", async t => {
  const { parent, listeners, posts, emit, diagnostics } = messageWindow(t);
  const error = { code: -32601, message: "missing" };
  const valid = [
    { method: "event" }, { method: "ping", id: 0 }, { method: "ping", id: "", params: { _meta: {} } },
    { id: "1", result: {} }, { id: 1, result: { _meta: {} } }, { error }, { id: 0, error },
  ].map(rpc);
  const malformed = [
    ...[1.5, NaN, Infinity, 2 ** 53, null, undefined, {}].map(id => ({ method: "ping", id })),
    { method: 0 }, { method: "a", params: [] }, { method: "a", params: { _meta: null } },
    { method: "a", id: 0, params: { _meta: [] } }, { id: 0, result: { _meta: [] } },
    { result: {} }, { id: 0, result: [] }, { id: 1, result: {}, error }, { id: null, error },
    { id: 1, error: { ...error, code: 0.5 } }, { error: { ...error, message: false } },
    ...valid.map(frame => ({ ...frame, extra: true })),
  ].map(rpc);
  malformed.push(Object.assign(new Date(), { jsonrpc: "2.0" }));
  async function run(Transport) {
    const received = [], faults = [];
    const transport = new Transport();
    transport.onmessage = frame => received.push(frame);
    transport.onerror = err => faults.push(err);
    await transport.start();
    await transport.start();
    assert.equal(listeners.size, 1);
    await transport.send(valid[0]);
    assert.deepEqual(posts.pop(), [valid[0], "*"]);
    for (const data of [null, [], "noise", {}, { jsonrpc: "1.0" }]) emit(data);
    for (const data of valid) emit(data, {});
    assert.deepEqual(received, valid);
    assert.deepEqual(faults, []);
    const before = diagnostics.mock.callCount();
    for (const data of malformed) emit(data);
    assert.equal(faults.length, malformed.length);
    assert.equal(diagnostics.mock.callCount() - before, malformed.length);
    for (const fault of faults) assert.match(fault.message, /Invalid JSON-RPC message received/);
    assert.deepEqual(received, valid);
    await transport.close();
    assert.equal(listeners.size, 0);
    const filtered = new Transport(parent, parent);
    filtered.onmessage = frame => received.push(frame);
    filtered.onerror = err => assert.fail(err);
    await filtered.start();
    emit(valid[1], {});
    emit(malformed[0], {});
    emit(valid[2]);
    await filtered.close();
    emit(valid[1]);
    assert.equal(listeners.size, 0);
    assert.deepEqual(received, [...valid, valid[2]]);
    return received;
  }
  assert.deepEqual(await run(IrisTransport), await run(OfficialTransport));
});

test("PostMessageTransport parity: App.connect() pins window.parent for the handshake", async t => {
  const { emit, posts, listeners } = messageWindow(t);
  for (const App of [OfficialApp, IrisApp]) {
    const { app, errors } = client(t, App);
    const connecting = app.connect();
    await flush();
    assert.equal(posts.shift()[0].method, "ui/initialize");
    emit(rpc({ id: 0, result: {} }), {});
    emit(rpc({ id: 0, result: host }));
    await connecting;
    assert.deepEqual(posts.shift(), [rpc({ method: "ui/notifications/initialized" }), "*"]);
    await app.close();
    assert.equal(listeners.size, 0);
    assert.deepEqual(errors, []);
  }
});

// Beyond SDK parity: reject exotic records instead of coercing them to {},
// keep IDs type-sensitive and bind callbacks and validation to one connection.
test("IRIS rejects non-plain envelope members and accepts null-prototype objects", async t => {
  const { emit } = messageWindow(t);
  const transport = new IrisTransport(), errors = [], received = [];
  transport.onmessage = data => received.push(data);
  transport.onerror = err => errors.push(err);
  await transport.start();
  for (const bad of [new Map(), new Date(), /pattern/]) {
    emit(rpc({ method: "event", params: bad }));
    emit(rpc({ method: "ping", id: 0, params: { _meta: bad } }));
    emit(rpc({ id: 1, result: bad }));
    emit(rpc({ id: 1, result: { _meta: bad } }));
  }
  assert.equal(errors.length, 12);
  const good = Object.assign(Object.create(null), rpc({ id: 0, result: Object.create(null) }));
  emit(good);
  assert.deepEqual(received, [good]);
  await transport.close();
});

for (const phase of ["start", "initialize", "initialized"]) {
  test("IRIS close during " + phase + " cannot retire an immediate reconnect", async t => {
    const { app, errors } = client(t);
    const old = peer(phase === "initialize" ? null : host), gate = deferred();
    if (phase === "start") old.start = () => gate.promise;
    if (phase === "initialized") {
      old.onSend = frame => frame.method === "ui/notifications/initialized" ? gate.promise : undefined;
    }
    const attempt = assert.rejects(app.connect(old), closed);
    await flush();
    const count = { start: 0, initialize: 1, initialized: 2 }[phase];
    assert.equal(old.sent.length, count);
    const closing = app.close();
    const next = peer(null), connecting = app.connect(next);
    assert.equal(app.getHostVersion(), undefined);
    assert.equal(app.getHostCapabilities(), undefined);
    assert.equal(app.getHostContext(), undefined);
    gate.resolve();
    await Promise.all([attempt, closing]);
    const id = phase === "start" ? 0 : 1;
    assert.equal(next.sent[0].id, id);
    old.reply(id, {});
    old.onerror(new Error("stale"));
    old.onclose();
    next.reply(id, host);
    await connecting;
    assert.equal(old.sent.length, count);
    assert.equal(old.closes, 1);
    assert.equal(next.closes, 0);
    assert.equal(app.transport, next);
    assert.deepEqual(app.getHostContext(), host.hostContext);
    assert.deepEqual(errors, []);
  });
}

test("IRIS discards pending notifications and teardown replies after close", async t => {
  const { app, errors } = client(t);
  const old = peer(), next = peer(), gate = deferred(), seen = [];
  app.onhostcontextchanged = app.ontoolresult = data => seen.push(data);
  app.onteardown = () => gate.promise;
  await app.connect(old);
  old.receive({ id: 1, method: "ui/resource-teardown" });
  await flush();
  old.receive({ method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
  old.receive({ method: "ui/notifications/tool-result" });
  await app.close();
  await app.connect(next);
  gate.resolve({ done: true });
  await flush();
  assert.deepEqual(seen, []);
  assert.deepEqual(errors, []);
  assert.equal(old.sent.length, 2);
  assert.equal(next.sent.length, 2);
});

test("IRIS always cleans up a failed handshake, even when the transport's close callback throws", async t => {
  const { app } = client(t);
  const failure = new Error("handshake failure");
  for (const phase of ["start", "initialized"]) {
    const wire = peer();
    if (phase === "start") wire.start = () => { throw failure; };
    else wire.onSend = frame => {
      if (frame.method === "ui/notifications/initialized") return Promise.reject(failure);
    };
    wire.onclose = () => { throw new Error("secondary failure"); };
    await assert.rejects(app.connect(wire), err => err === failure);
    assert.equal(wire.closes, 1);
    assert.equal(app.transport, undefined);
  }
  const wire = peer(null);
  wire.onclose = () => { throw failure; };
  const attempt = assert.rejects(app.connect(wire), closed);
  await flush();
  assert.throws(() => wire.onclose(), err => err === failure);
  await attempt;
  assert.equal(app.transport, undefined);
});

test("IRIS forwards handler and reply failures and normalizes non-object teardown results", async t => {
  const { app, errors } = client(t);
  const wire = peer();
  await app.connect(wire);
  const failure = new Error("handler failed");
  const fail = () => { throw failure; };
  app.onhostcontextchanged = fail;
  app.ontoolresult = async () => fail();
  wire.receive({ method: "ui/notifications/host-context-changed" });
  wire.receive({ method: "ui/notifications/tool-result" });
  const pending = app.callServerTool(tool, { onprogress: fail });
  wire.progress(1, 1);
  wire.reply(1, {});
  await pending;
  app.onteardown = () => [];
  wire.receive({ id: "", method: "ui/resource-teardown" });
  await flush();
  assert.deepEqual(wire.sent.at(-1), rpc({ id: "", result: {} }));
  wire.onSend = fail;
  wire.receive({ id: 0, method: "ping" });
  wire.onSend = async () => fail();
  wire.receive({ id: "other", method: "unknown" });
  await flush();
  assert.deepEqual(errors, Array(5).fill(failure));
});

test("IRIS bounds async validation by signal, timeout and close without cancelling a received response", async t => {
  const time = clock(t);
  for (const cause of ["abort", "timeout", "close"]) {
    const { app, errors } = client(t);
    const wire = peer(), controller = new AbortController(), gate = deferred();
    await app.connect(wire);
    let validations = 0;
    const pending = app.request(extension, standard(() => {
      validations++;
      return gate.promise;
    }), { timeout: 10, signal: controller.signal });
    wire.reply(1, {});
    wire.reply(1, {});
    assert.equal(validations, 0);
    await flush();
    assert.equal(validations, 1);
    assert.match(errors.shift().message, /unknown message ID/);
    const rejection = assert.rejects(pending, cause === "close" ? closed : timedOut);
    if (cause === "abort") controller.abort("stop");
    if (cause === "timeout") time.tick(10);
    if (cause === "close") await app.close();
    await rejection;
    time.checkClean(controller.signal);
    gate.reject(new Error("stale validator failure"));
    await flush();
    assert.equal(wire.sent.length, 3);
    assert.deepEqual(errors, []);
  }
});

test("IRIS preserves third-argument options, ID types and at-most-once settlement", async t => {
  const { app, errors } = client(t);
  const wire = peer(), time = clock(t), controller = new AbortController();
  await app.connect(wire);
  const pending = app.request({ method: "tools/call", params: tool }, undefined,
    { signal: controller.signal, timeout: 10, onprogress: () => assert.fail("wrong token") });
  assert.equal(wire.sent.at(-1).params._meta.progressToken, 1);
  wire.reply("1", {});
  wire.progress("1", 1);
  assert.match(errors.shift().message, /unknown message ID/);
  assert.match(errors.shift().message, /unknown token/);
  const [timer] = time.timers;
  controller.abort("first");
  timer.fire();
  wire.reply(1, {});
  await assert.rejects(pending, { ...timedOut, message: "first" });
  assert.match(errors.shift().message, /unknown message ID/);
  assert.deepEqual(wire.sent.slice(3), [rpc({ method: "notifications/cancelled",
    params: { requestId: 1, reason: "first" } })]);
  time.checkClean(controller.signal);
  wire.onSend = ({ id }) => wire.reply(id, { count: 7 });
  assert.equal(await app.request(extension, data => data.count), 7);
  assert.equal(time.timers.size, 0);
});

test("IRIS keeps the original deadline without reset opt-in or after a wire response", async t => {
  const { app, errors } = client(t);
  const wire = peer(), time = clock(t), values = [];
  const options = { signal: new AbortController().signal, timeout: 10, onprogress: value => values.push(value) };
  await app.connect(wire);
  const pending = app.request({ method: "tools/call", params: tool }, options);
  time.tick(9);
  wire.progress(1, 1);
  time.tick(1);
  await assert.rejects(pending, timedOut);
  time.checkClean(options.signal);
  const validating = app.request(extension, standard(() => new Promise(() => {})),
    { ...options, resetTimeoutOnProgress: true });
  wire.reply(2, {});
  await flush();
  time.tick(9);
  wire.progress(2, 2);
  time.tick(1);
  await assert.rejects(validating, timedOut);
  time.checkClean(options.signal);
  assert.deepEqual(values, [{ progress: 1 }, { progress: 2 }]);
  assert.deepEqual(wire.sent.filter(frame => frame.method === "notifications/cancelled").map(frame => frame.params.requestId), [1]);
  assert.deepEqual(errors, []);
});

test("IRIS rejects empty protocol versions, malformed metadata and foreign tool notifications", async t => {
  const { app, errors } = client(t);
  await assert.rejects(app.connect(peer({ ...host, protocolVersion: "" })), invalid);
  const wire = peer();
  await app.connect(wire);
  wire.onSend = ({ id }) => wire.reply(id, { _meta: [] });
  await assert.rejects(app.callServerTool(tool), invalid);
  await assert.rejects(app.updateModelContext({}), invalid);
  const seen = [];
  app.ontoolresult = data => seen.push(data);
  for (const params of [{ _meta: [] }, { task: {} }, { structuredContent: new Map() }]) {
    wire.receive({ method: "ui/notifications/tool-result", params });
  }
  await flush();
  assert.deepEqual(seen, []);
  assert.equal(errors.length, 3);
});
