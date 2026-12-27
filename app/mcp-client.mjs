// The MCP Apps wire surface used by IRIS. Keep the browser graph dependency-free.
export const LATEST_PROTOCOL_VERSION = "2026-01-26";

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isRequestId = value => typeof value === "string" || Number.isSafeInteger(value);
const hasOnlyKeys = (value, allowed) => Object.keys(value).every(name => allowed.has(name));
const optionalObject = value => value === undefined || isPlainObject(value);
const withMeta = value => isPlainObject(value) && optionalObject(value._meta);

const requestKeys = new Set(["jsonrpc", "id", "method", "params"]);
const notificationKeys = new Set(["jsonrpc", "method", "params"]);
const resultKeys = new Set(["jsonrpc", "id", "result"]);
const errorKeys = new Set(["jsonrpc", "id", "error"]);

function validEnvelope(frame) {
  const { id, method, params, result, error } = frame;
  if (typeof method === "string") {
    if (params !== undefined && !withMeta(params)) return false;
    return "id" in frame ? isRequestId(id) && hasOnlyKeys(frame, requestKeys)
      : hasOnlyKeys(frame, notificationKeys);
  }
  if ("result" in frame) return isRequestId(id) && withMeta(result) && hasOnlyKeys(frame, resultKeys);
  return (id === undefined || isRequestId(id)) && isPlainObject(error) &&
    Number.isSafeInteger(error.code) && typeof error.message === "string" && hasOnlyKeys(frame, errorKeys);
}

export class PostMessageTransport {
  constructor(eventTarget = window.parent, eventSource) {
    this._eventTarget = eventTarget;
    this._eventSource = eventSource;
    this._listener = this._listener.bind(this);
  }

  _listener({ source, data }) {
    if (this._eventSource && source !== this._eventSource) return;
    if (data?.jsonrpc !== "2.0") return;
    if (!isPlainObject(data) || !validEnvelope(data)) {
      const message = "Invalid JSON-RPC message received";
      globalThis.console?.error?.("Failed to parse message", message);
      this.onerror?.(new Error(message));
      return;
    }
    this.onmessage?.(data);
  }

  async start() {
    if (this._started) return;
    window.addEventListener("message", this._listener);
    this._started = true;
  }

  async send(message) {
    this._eventTarget.postMessage(message, "*");
  }

  async close() {
    if (this._started) window.removeEventListener("message", this._listener);
    this._started = false;
    this.onclose?.();
  }
}

function sdkError(code, message, data) {
  return Object.assign(new Error(message), { name: "SdkError", code, ...(data !== undefined && { data }) });
}

function protocolError({ code, message, data }) {
  return Object.assign(new Error(message), { name: "ProtocolError", code, ...(data !== undefined && { data }) });
}

const closed = () => sdkError("CONNECTION_CLOSED", "Connection closed");
const toAbortError = reason => reason?.name === "SdkError" ? reason : sdkError("REQUEST_TIMEOUT", String(reason));

function invalid(method, detail) {
  throw sdkError("INVALID_RESULT", `Invalid result for ${method}: ${detail}`);
}

function validateHostContext(ctx, method) {
  if (!isPlainObject(ctx)) invalid(method, "expected host context");
  const { theme, locale, styles } = ctx;
  if (theme !== undefined && theme !== "light" && theme !== "dark") invalid(method, "invalid theme");
  if (locale !== undefined && typeof locale !== "string") invalid(method, "invalid locale");
  if (!optionalObject(styles) || !optionalObject(styles?.variables)) invalid(method, "invalid styles");
  return ctx;
}

function validateInitializeResult(result) {
  if (!isPlainObject(result) || typeof result.protocolVersion !== "string" || !result.protocolVersion ||
      !isPlainObject(result.hostInfo) || typeof result.hostInfo.name !== "string" ||
      typeof result.hostInfo.version !== "string" || !isPlainObject(result.hostCapabilities)) {
    invalid("ui/initialize", "expected protocolVersion, hostInfo and hostCapabilities");
  }
  validateHostContext(result.hostContext, "ui/initialize");
  return result;
}

function validateContentBlock(block) {
  if (!isPlainObject(block)) return false;
  switch (block.type) {
    case "text": return typeof block.text === "string";
    case "image":
    case "audio": return typeof block.data === "string" && typeof block.mimeType === "string";
    case "resource": return isPlainObject(block.resource) && typeof block.resource.uri === "string";
    case "resource_link": return typeof block.uri === "string" && typeof block.name === "string";
    default: return false;
  }
}

function validateCallToolResult(result) {
  if (!withMeta(result) || !optionalObject(result.structuredContent) ||
      (result.isError !== undefined && typeof result.isError !== "boolean")) {
    invalid("tools/call", "invalid tool result");
  }
  if (result.content === undefined) {
    if ("task" in result || "inputRequests" in result || "requestState" in result) {
      invalid("tools/call", "expected tool content");
    }
    return { ...result, content: [] };
  }
  if (!Array.isArray(result.content)) invalid("tools/call", "expected an array of content blocks");
  for (const block of result.content) {
    if (!validateContentBlock(block)) invalid("tools/call", "invalid content block");
  }
  return result;
}

const emptyResultKeys = new Set(["_meta"]);
function validateEmptyResult(result, method = "ui/update-model-context") {
  if (!withMeta(result) || !hasOnlyKeys(result, emptyResultKeys)) invalid(method, "expected an empty result");
  return result;
}

const builtins = new Map([
  ["ui/initialize", validateInitializeResult],
  ["tools/call", validateCallToolResult],
  ["ui/update-model-context", validateEmptyResult],
  ["ping", result => validateEmptyResult(result, "ping")],
]);

function isStandardSchema(schema) {
  return (typeof schema === "function" || (schema !== null && typeof schema === "object")) &&
    typeof schema["~standard"]?.validate === "function";
}

async function validateStandard(schema, method, result) {
  const parsed = await schema["~standard"].validate(result);
  if (Array.isArray(parsed?.issues) && parsed.issues.length) {
    invalid(method, parsed.issues.map(issue => issue?.message).join("; "));
  }
  return parsed.value;
}

export class App {
  constructor(appInfo, appCapabilities = {}, options = {}) {
    this._appInfo = appInfo;
    this._appCapabilities = appCapabilities;
    this.options = options;
    this._nextId = 0;
    this._connGen = 0;
    this._pending = new Map();
    this._initialized = false;
  }

  get transport() { return this._transport; }
  getHostContext() { return this._hostContext; }
  getHostCapabilities() { return this._hostCapabilities; }
  getHostVersion() { return this._hostInfo; }

  _assertInitialized(method) {
    if (!this._initialized && this.options?.strict) {
      throw new Error(`App.${method}() called before connect() completed the ui/initialize handshake.`);
    }
  }

  async connect(transport = new PostMessageTransport(window.parent, window.parent), options) {
    if (this._transport) throw new Error("App is already connected. Call close() before connecting again.");
    const gen = ++this._connGen;
    const current = () => this._connGen === gen && this._transport === transport;
    this._initialized = false;
    this._hostCapabilities = this._hostInfo = this._hostContext = undefined;

    const { onmessage, onerror, onclose } = transport;
    transport.onmessage = frame => {
      onmessage?.(frame);
      if (current()) this._onMessage(frame, gen);
    };
    transport.onerror = error => {
      onerror?.(error);
      if (current()) this.onerror?.(error);
    };
    transport.onclose = () => {
      try { onclose?.(); }
      finally { if (current()) this._cleanupClose(gen); }
    };
    this._transport = transport;
    try {
      await transport.start();
      if (!current()) throw closed();
      const init = await this._sendRequest({
        method: "ui/initialize",
        params: { appCapabilities: this._appCapabilities, appInfo: this._appInfo, protocolVersion: LATEST_PROTOCOL_VERSION },
      }, validateInitializeResult, options);
      if (!current()) throw closed();
      this._hostCapabilities = init.hostCapabilities;
      this._hostInfo = init.hostInfo;
      this._hostContext = init.hostContext;
      await this.notification({ method: "ui/notifications/initialized" });
      if (!current()) throw closed();
      this._initialized = true;
    } catch (error) {
      if (current()) await this._closeGeneration(gen).catch(() => {});
      throw error;
    }
  }

  async close() {
    if (this._transport) await this._closeGeneration(this._connGen);
  }

  async _closeGeneration(gen) {
    if (this._connGen !== gen || !this._transport) return;
    const transport = this._transport;
    try { this._cleanupClose(gen); }
    finally { await transport.close(); }
  }

  _cleanupClose(gen) {
    if (this._connGen !== gen) return;
    this._connGen++;
    this._transport = undefined;
    this._initialized = false;
    // Retire all work before invoking a hook that can throw or reconnect.
    for (const entry of this._pending.values()) entry.settle(false, closed());
    this.onclose?.();
  }

  async notification({ method, params }) {
    if (!this._transport) throw sdkError("NOT_CONNECTED", "Not connected");
    await this._transport.send({ jsonrpc: "2.0", method, ...(params !== undefined && { params }) });
  }

  request(req, schemaOrOptions, maybeOptions) {
    let validator, options = maybeOptions;
    if (isStandardSchema(schemaOrOptions)) {
      validator = result => validateStandard(schemaOrOptions, req.method, result);
    } else if (typeof schemaOrOptions === "function") {
      validator = schemaOrOptions;
    } else {
      validator = builtins.get(req.method);
      if (schemaOrOptions !== undefined) options = schemaOrOptions;
    }
    if (!validator) {
      throw new TypeError(`'${req.method}' is not a spec method; pass a result schema as the second argument to request().`);
    }
    return this._sendRequest(req, validator, options);
  }

  async callServerTool(params, options) {
    this._assertInitialized("callServerTool");
    if (typeof params === "string") {
      throw new Error(`callServerTool() expects an object as its first argument, but received a string ("${params}").`);
    }
    return this._sendRequest({ method: "tools/call", params }, validateCallToolResult,
      { onprogress: () => {}, resetTimeoutOnProgress: true, ...options });
  }

  updateModelContext(params, options) {
    this._assertInitialized("updateModelContext");
    return this._sendRequest({ method: "ui/update-model-context", params }, validateEmptyResult, options);
  }

  _sendRequest({ method, params }, validator, options) {
    const transport = this._transport, gen = this._connGen;
    if (!transport) return Promise.reject(new Error("Not connected"));
    const { signal, onprogress, resetTimeoutOnProgress, maxTotalTimeout } = options ?? {};
    if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
    const id = this._nextId++;
    if (typeof onprogress === "function") {
      params = { ...params, _meta: { ...params?._meta, progressToken: id } };
    }
    const outbound = { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) };
    const timeout = options?.timeout ?? 60_000, startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let timer;
      const entry = {
        validator, onprogress, settled: false, responseReceived: false,
        settle: (ok, value) => {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          this._pending.delete(id);
          if (ok) resolve(value);
          else reject(value);
        },
        resetTimeout: () => {
          if (!resetTimeoutOnProgress || entry.responseReceived || entry.settled) return;
          const totalElapsed = Date.now() - startedAt;
          if (maxTotalTimeout !== undefined && totalElapsed >= maxTotalTimeout) {
            entry.settle(false, sdkError("REQUEST_TIMEOUT", "Maximum total timeout exceeded", { maxTotalTimeout, totalElapsed }));
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(expire, timeout);
        },
      };
      const cancel = reason => {
        if (entry.settled) return;
        entry.settle(false, toAbortError(reason));
        if (!entry.responseReceived && method !== "initialize") {
          this.notification({ method: "notifications/cancelled", params: { requestId: id, reason: String(reason) } })
            .catch(error => { if (this._connGen === gen) this.onerror?.(error); });
        }
      };
      const abort = () => cancel(signal.reason);
      const expire = () => cancel(sdkError("REQUEST_TIMEOUT", "Request timed out", { timeout }));
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(expire, timeout);
      this._pending.set(id, entry); // A transport may reply inside send().
      const onSendError = error => entry.settle(false, error);
      try { Promise.resolve(transport.send(outbound)).catch(onSendError); }
      catch (error) { onSendError(error); }
    });
  }

  _onMessage(frame, gen) {
    if ("result" in frame || "error" in frame) {
      const entry = this._pending.get(frame.id);
      if (!entry || entry.responseReceived) {
        this.onerror?.(new Error(`Received a response for an unknown message ID: ${JSON.stringify(frame)}`));
        return;
      }
      if ("error" in frame) return entry.settle(false, protocolError(frame.error));
      // A reply consumes the wire ID, not the timeout/abort/close budget.
      entry.responseReceived = true;
      Promise.resolve().then(() => {
        if (!entry.settled) return entry.validator(frame.result);
      }).then(value => entry.settle(true, value), error => entry.settle(false, error));
    } else if ("id" in frame) {
      this._onRequest(frame, gen);
    } else {
      this._onNotification(frame, gen);
    }
  }

  _onNotification({ method, params = {} }, gen) {
    if (method === "notifications/progress") {
      if (!isPlainObject(params) || !Number.isFinite(params.progress) ||
          (params.total !== undefined && !Number.isFinite(params.total)) ||
          (params.message !== undefined && typeof params.message !== "string")) {
        this.onerror?.(new Error("Invalid progress notification"));
        return;
      }
      const { progressToken, ...progress } = params;
      const entry = this._pending.get(progressToken);
      if (typeof entry?.onprogress !== "function") {
        this.onerror?.(new Error("Received progress for an unknown token"));
        return;
      }
      entry.resetTimeout();
      if (!entry.settled) {
        try { entry.onprogress(progress); }
        catch (error) { this.onerror?.(error); }
      }
      return;
    }
    const context = method === "ui/notifications/host-context-changed";
    if (!context && method !== "ui/notifications/tool-result") return; // Includes notifications/cancelled.
    Promise.resolve().then(() => {
      if (this._connGen !== gen) return;
      if (context) {
        const change = validateHostContext(params ?? {}, method);
        this._hostContext = { ...this._hostContext, ...change };
        return this.onhostcontextchanged?.(change);
      }
      const result = validateCallToolResult(params ?? {});
      return this.ontoolresult?.(result);
    }).catch(error => { if (this._connGen === gen) this.onerror?.(error); });
  }

  _onRequest({ method, id, params }, gen) {
    const transport = this._transport;
    const reply = async payload => {
      if (this._connGen !== gen || this._transport !== transport) return;
      try { await transport.send({ jsonrpc: "2.0", id, ...payload }); }
      catch (error) { if (this._connGen === gen) this.onerror?.(error); }
    };
    if (method === "ping") return reply({ result: {} });
    if (method !== "ui/resource-teardown" || typeof this.onteardown !== "function") {
      return reply({ error: { code: -32601, message: "Method not found" } });
    }
    Promise.resolve().then(() => {
      if (this._connGen === gen) return this.onteardown(params ?? {});
    }).then(result => reply({ result: isPlainObject(result) ? result : {} }), error => reply({
      error: {
        code: Number.isSafeInteger(error?.code) ? error.code : -32603,
        message: error?.message ?? "Internal error",
        ...(error?.data !== undefined && { data: error.data }),
      },
    }));
  }
}
