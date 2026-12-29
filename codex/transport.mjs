import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { appendImages } from "./delivery.mjs";

const modern = "2026-07-28";
const prefix = "io.modelcontextprotocol/";
const uiExtension = prefix + "ui";
const appMime = "text/html;profile=mcp-app";
const openTool = "iris_app_open";
const catalogTool = name => !name.startsWith("iris_app_") || name === openTool;
const asObject = value => value && typeof value === "object" && !Array.isArray(value);
const own = (o, key) => Object.hasOwn(o, key);
const aliases = ["threadId", "codex/thread_id", "openai/conversation_id", "iris/conversation_id"];
const attributed = new Set(["iris_inspect", "iris_overview", "iris_crop", "iris_note"]);

// Treat every call as independently routed. Never substitute the session tree's
// root, a PID or a user-controlled conversationId when thread metadata is invalid.
export function codexMeta(meta = {}) {
  if (!asObject(meta)) throw new Error("Invalid call metadata");
  const ids = aliases.filter(k => own(meta, k)).map(k => meta[k]);
  if (!ids.length) return meta;
  if (!ids.every(v => typeof v === "string" && v.trim() && v.trim() === ids[0].trim())) {
    throw new Error("Ambiguous Codex thread");
  }
  return { ...meta, "codex/thread_id": ids[0].trim() };
}

function handshake(params, discover) {
  const meta = params._meta ?? {};
  const caps = params.capabilities ?? meta[prefix + "clientCapabilities"] ?? {};
  const ext = { ...(caps.experimental ?? {}), ...(caps.extensions ?? {}), "openai/ui": {} };
  delete ext["com.google.antigravity/ui"];
  return {
    protocolVersion: discover ? modern : params.protocolVersion,
    clientInfo: params.clientInfo ?? meta[prefix + "clientInfo"] ?? { name: "codex", version: "unknown" },
    capabilities: { ...caps, extensions: ext },
  };
}

const descriptions = {
  iris_inspect: " Metadata and file routes only. For pixels call iris_overview or iris_crop.",
  iris_overview: " In Codex, returns an inline image when available. Use the attached ref.",
  iris_crop: " In Codex, returns the selected original-pixel boxes as inline images when available.",
  iris_sheet: " In Codex, returns inline sheets when available.",
};
function describe(tool) {
  if (tool.name === openTool) {
    return { ...tool, title: "IRIS Vault", _meta: { ...tool._meta,
      "openai/ui": { entrypoints: [{type: "thread"}, {type: "global"}] } } };
  }
  return own(descriptions, tool.name)
    ? { ...tool, description: tool.description + descriptions[tool.name] } : tool;
}

// No persistence: keep just enough routing data to translate each reply.
// Consumers still use startStdioServer's delivery fences and cancellation.
export function codexTransport(stdin, stdout) {
  const requests = new Map();
  let discovered = false, serverInfo, catalogOnly;
  async function* lines() {
    const lines = createInterface({ input: stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { yield line + "\n"; continue; }
      // Codex uses individual requests. Never let a legacy batch skip metadata
      // normalization, even on a connection negotiated by an older client.
      if (Array.isArray(msg)) {
        yield '{"jsonrpc":"2.0","method":"iris/unsupportedBatch","id":null}\n';
        continue;
      }
      if (!asObject(msg) || typeof msg.method !== "string") { yield line + "\n"; continue; }
      const { id, method, params = {} } = msg;
      const discover = method === "server/discover";
      const v2 = discover || params?._meta?.[prefix + "protocolVersion"] === modern || discovered;
      if (discover || method === "initialize") {
        msg.method = "initialize";
        msg.params = handshake(params ?? {}, discover);
        // The desktop catalog first lists plugins on a separate connection
        // with no UI extension. Let Core supply its canonical open tool and
        // HTML there, without publishing or accepting the other App calls.
        // Never override an explicit MIME list, or upgrade a generic client.
        const { clientInfo, protocolVersion, capabilities } = msg.params;
        catalogOnly ??= clientInfo?.name === "codex-mcp-client" &&
          [modern, "2025-11-25"].includes(protocolVersion) &&
          !own(capabilities.extensions, uiExtension);
        if (catalogOnly) capabilities.extensions[uiExtension] = { mimeTypes: [appMime] };
        discovered = discover;
      }
      if (method === "tools/call" && asObject(params)) {
        if (catalogOnly && typeof params.name === "string" && !catalogTool(params.name)) {
          msg.method = "iris/notInCatalog";
        } else {
          try {
            params._meta = codexMeta(params._meta);
            if (attributed.has(params.name) && own(params.arguments ?? {}, "conversationId") &&
                (!params._meta["codex/thread_id"] || params.arguments.conversationId !== params._meta["codex/thread_id"]))
              throw new Error("Unbound or conflicting conversation");
          } catch {
            // Give the core an invalid method instead of processing any ambiguous write.
            msg.method = "iris/invalidThread";
          }
        }
      }
      if (id != null) {
        if (requests.has(id) || requests.size >= 1024) throw new Error("Duplicate or excess in-flight request");
        requests.set(id, { method, v2, invalid: msg.method === "iris/invalidThread",
          unavailable: msg.method === "iris/notInCatalog",
          name: params?.name, vaultDir: params?.arguments?.vaultDir });
      }
      yield JSON.stringify(msg) + "\n";
      if (discover) yield '{"jsonrpc":"2.0","method":"notifications/initialized"}\n';
    }
  }

  function adapt(reply) {
    const req = requests.get(reply?.id);
    if (!req) return reply;
    requests.delete(reply.id);
    if (req.unavailable) return { jsonrpc: "2.0", id: reply.id,
      error: { code: -32602, message: "App tools require an MCP Apps session" } };
    if (req.invalid) return { jsonrpc: "2.0", id: reply.id,
      error: { code: -32602, message: "Missing or conflicting Codex thread metadata" } };
    const result = reply.result;
    if (!result) return reply;
    if (req.method === "initialize" || req.method === "server/discover") {
      serverInfo = result.serverInfo;
      if (result.capabilities?.resources) {
        result.capabilities.extensions = { ...result.capabilities.extensions, [uiExtension]: {} };
      }
    }
    if (req.method === "server/discover") {
      delete result.protocolVersion;
      delete result.serverInfo;
      result.supportedVersions = [modern];
    } else if (req.method === "tools/list") {
      if (catalogOnly) result.tools = result.tools.filter(t => catalogTool(t.name));
      result.tools = result.tools.map(describe);
    } else if (req.method === "resources/read") {
      for (const content of result.contents) {
        content._meta = { ...content._meta, "openai/ui": { availableDisplayModes: ["inline", "fullscreen"],
          preferredDisplayMode: "fullscreen" } };
      }
    } else if (req.method === "tools/call") {
      // The generic 0.7.x stdio endpoint also recognizes Codex but only
      // returns file routes. Let the UI negotiate inline attachments explicitly.
      if (req.name === openTool && result.structuredContent?.ok) {
        result.structuredContent.data.capabilities.codexAttachments = true;
      }
      appendImages(req.name, result, req.vaultDir);
    }
    if (req.v2) {
      result.resultType = "complete";
      if (serverInfo) result._meta = { ...result._meta, [prefix + "serverInfo"]: serverInfo };
      if (["server/discover", "tools/list", "resources/list", "resources/templates/list"].includes(req.method)) {
        result.ttlMs = 60000;
        result.cacheScope = "private";
      }
    }
    return reply;
  }

  const input = Readable.from(lines(), { objectMode: false });
  const output = new Writable({
    write(chunk, _encoding, done) {
      try {
        const serialized = chunk.toString().trimEnd().split("\n").map(line => {
          const reply = JSON.parse(line);
          return JSON.stringify(Array.isArray(reply) ? reply.map(adapt) : adapt(reply));
        }).join("\n") + "\n";
        // Wait for both the OS write callback and drain before acknowledging
        // delivery to Core, including when the image dwarfs the JSON receipt.
        let written = false, drained = false, finished = false;
        function settle(err) {
          if (finished || (!err && (!written || !drained))) return;
          finished = true;
          stdout.off("drain", drain);
          done(err);
        }
        function drain() { drained = true; settle(); }
        drained = stdout.write(serialized, err => { written = true; settle(err); });
        if (!drained) stdout.once("drain", drain);
        settle();
      } catch (err) { done(err); }
    },
  });
  const fail = err => output.destroy(err);
  stdout.on("error", fail);
  output.once("close", () => stdout.off("error", fail));
  return { input, output };
}
