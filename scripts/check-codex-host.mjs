// node scripts/check-codex-host.mjs <absolute codex.exe> <absolute built marketplace>
// Real stdio App Server, two ephemeral threads. No desktop, turn/start or auth.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";

const [exe, market] = process.argv.slice(2);
const server = "iriscope", plugin = "iriscope@iriscope-local", tool = "iris_app_open";
const report = { ok: false, isolatedMcp: false, discovery: [], threads: [], cleaned: false };
let stage = "arguments";
function check(value) {
  if (!value) throw new Error(stage);
}

function setup(root) {
  const dir = name => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  };
  const temp = dir("tmp"), home = dir("codex"), cwd = dir("work");
  const proxy = "http://127.0.0.1:1";
  const isolated = {
    HOME: root, USERPROFILE: root, CODEX_HOME: home,
    APPDATA: dir("roaming"), LOCALAPPDATA: dir("local"), TEMP: temp, TMP: temp,
    IRIS_CONFIG: path.join(dir("settings"), "config.json"), IRIS_VAULT: dir("vault"), IRIS_PREWARM: "0",
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
  };
  const { SystemRoot, ComSpec, PATHEXT } = process.env;
  const env = {
    ...isolated, SystemRoot, WINDIR: SystemRoot, ComSpec, PATHEXT,
    PATH: [path.dirname(process.execPath), path.join(SystemRoot, "System32"), SystemRoot].join(";"),
    HOMEDRIVE: root.slice(0, 2), HOMEPATH: root.slice(2),
  };
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model_provider = "offline"', 'model = "gpt-6.3-astra"',
    'cli_auth_credentials_store = "file"', 'mcp_oauth_credentials_store = "file"',
    'check_for_update_on_startup = false', 'web_search = "disabled"',
    '[analytics]', 'enabled = false', '[model_providers.offline]',
    'name = "Offline transport check"', 'wire_api = "responses"',
    'requires_openai_auth = false', 'base_url = "http://127.0.0.1:1/v1"',
  ].join("\n"));

  // MCP does not necessarily inherit custom environment variables. Instrument only
  // a scratch copy of its launcher, never the built plugin or the adapter code.
  stage = "local-market";
  const copy = dir("market"), meta = ".agents/plugins/marketplace.json";
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const manifest = read(path.join(market, meta));
  const source = manifest.plugins[0]?.source;
  check(manifest.name === "iriscope-local" && manifest.plugins.length === 1 &&
    manifest.plugins[0].name === server && source?.source === "local" && source.path === "./plugins/iriscope");
  dir("market/.agents/plugins");
  fs.copyFileSync(path.join(market, meta), path.join(copy, meta));
  const dest = path.join(copy, source.path);
  fs.cpSync(path.join(market, source.path), dest, {
    recursive: true, filter(file) { check(!fs.lstatSync(file).isSymbolicLink()); return true; },
  });
  const config = path.join(dest, ".mcp.json"), mcp = read(config);
  const spec = mcp.mcpServers[server];
  check(read(path.join(dest, ".codex-plugin/plugin.json")).mcpServers === "./.mcp.json" &&
    Object.keys(mcp.mcpServers).length === 1 && spec.command === "node" && spec.cwd === "." &&
    spec.args.length === 1 && spec.args[0] === "./codex/entry.mjs" && !spec.env);

  // Fail closed inside every MCP child *before* loading the entrypoint. The
  // marker proves a real child ran the guard, not merely that env was requested.
  const guard = path.join(root, "guard.cjs"), marker = path.join(root, "guard.ok");
  fs.writeFileSync(guard, [
    "const expected = " + JSON.stringify(isolated) + ";",
    "if (require('node:os').homedir() !== expected.HOME ||",
    "    Object.entries(expected).some(([k,v]) => process.env[k] !== v)) process.exit(91);",
    "require('node:net').Socket.prototype.connect = () => { throw Error('offline'); };",
    "require('node:fs').appendFileSync(" + JSON.stringify(marker) + ", '1');",
  ].join("\n"));
  spec.env = isolated;
  spec.args.unshift("--require", guard);
  fs.writeFileSync(config, JSON.stringify(mcp));
  const opts = { cwd, env, windowsHide: true };
  const cli = (...args) => execFileSync(exe, args, {
    ...opts, timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
  });
  stage = "marketplace-add";
  cli("plugin", "marketplace", "add", copy);
  stage = "plugin-add";
  cli("plugin", "add", plugin);
  return { opts, marker, version: read(path.join(dest, ".codex-plugin/plugin.json")).version,
    expectedHTML: fs.readFileSync(path.join(dest,"assets/app.html"), "utf8") };
}

async function test({ opts, marker, version, expectedHTML }, mode) {
  stage = "app-server";
  const flags = mode === "default" ? [] : ["--enable", "mcp_2026_07_28", "--enable", "enable_mcp_apps"];
  const child = spawn(exe, [...flags, "app-server", "--stdio"], opts);
  const closed = new Promise(resolve => child.once("close", resolve));
  child.stderr.resume();
  let seq = 0, pending;
  const stop = () => pending?.reject(new Error("closed"));
  child.on("error", stop);
  child.once("close", stop);
  child.stdin.on("error", stop);
  const send = msg => child.stdin.write(JSON.stringify(msg) + "\n");
  createInterface({ input: child.stdout }).on("line", line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg?.id == null) return;
    if (msg.method) return send({ id: msg.id, error: { code: -32601, message: "Unsupported" } });
    if (!pending || msg.id !== seq) return;
    if (msg.error) {
      if (Number.isSafeInteger(msg.error.code)) report.rpcCode = msg.error.code;
      stop();
    } else pending.resolve(msg.result);
  });
  async function rpc(method, params) {
    stage = method;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        timer = setTimeout(stop, 30000);
        send({ id: ++seq, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "iriscope_host_check", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false, extensions: mode === "thread" ? {
        "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] }, "openai/ui": {},
      } : undefined },
    });
    send({ method: "initialized" });
    // The plugin page can discover the app before a thread or UI session exists.
    // Neither a successful plugin/read nor an explicit UI handshake covers this.
    if (mode !== "thread") {
      const row = {mode};
      report.discovery.push(row);
      const status = await rpc("mcpServerStatus/list", { serverName: server, detail: "full" });
      const s = status.data.find(item => item.name === server && item.pluginId === plugin);
      check(s && !s.toolsError && fs.existsSync(marker));
      const tools = Object.values(s.tools);
      row.toolCount = tools.length;
      const open = tools.find(t => t.name === tool);
      row.entrypoints = (open?._meta?.["openai/ui"]?.entrypoints ?? []).map(e => e.type);
      row.modelTools = tools.filter(t => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes("model")).length;
      const uri = open?._meta?.ui?.resourceUri;
      row.resource = !!uri && s.resources.some(r => r.uri === uri);
      if (row.resource) {
        const page = await rpc("mcpServer/resource/read", {server,uri});
        row.html = page.contents.some(c => c.uri === uri && c.mimeType === "text/html;profile=mcp-app" && c.text === expectedHTML);
      }
      return;
    }
    const ids = new Set();
    for (let i = 0; i < 2; i++) {
      const started = await rpc("thread/start", {
        ephemeral: true, cwd: opts.cwd, modelProvider: "offline", approvalPolicy: "never", sandbox: "read-only",
      });
      const threadId = started.thread.id;
      check(started.modelProvider === "offline" && typeof threadId === "string" && threadId && !ids.has(threadId));
      ids.add(threadId);
      const row = {};
      report.threads.push(row);
      const status = await rpc("mcpServerStatus/list", { threadId, serverName: server, detail: "full" });
      stage = "mcp-isolation";
      report.isolatedMcp = fs.existsSync(marker);
      check(report.isolatedMcp);
      stage = "discovery";
      const s = status.data.find(item => item.name === server && item.pluginId === plugin);
      check(s && !s.toolsError);
      const tools = Object.values(s.tools);
      row.toolCount = tools.length;
      const open = tools.find(t => t.name === tool);
      row.openDiscovered = !!open;
      check(open);
      const uri = open._meta?.ui?.resourceUri;
      row.uiResource = !!uri && s.resources.some(r => r.uri === uri);
      row.entrypoints = (open._meta?.["openai/ui"]?.entrypoints ?? []).map(entry => entry.type);
      check(row.toolCount === 21 && row.uiResource && row.entrypoints.includes("global") && row.entrypoints.includes("thread"));
      // No _meta, conversationId argument or guessed host identity: the App
      // Server itself must propagate the thread ID to the plugin.
      const result = await rpc("mcpServer/tool/call", { threadId, server, tool, arguments: {} });
      const data = result.structuredContent?.data;
      row.openOk = !result.isError && result.structuredContent?.ok === true;
      row.hostCodex = data?.hostClient === "codex" && data.capabilities?.codexAttachments === true;
      row.versionMatch = data?.version === version && s.serverInfo?.version === version;
      row.conversation = data?.conversationId === threadId ? "match" :
        data?.conversationId == null ? "absent" : "mismatch";
    }
    stage = "thread-binding";
    check(report.threads.every(r => r.openOk && r.hostCodex && r.versionMatch && r.conversation === "match"));
    const [a,b] = ids;
    const call = (threadId, tool, args) => rpc("mcpServer/tool/call", {threadId,server,tool,arguments:args});
    async function app(thread, name, args) {
      const r = await call(thread,"iris_app_"+name,args);
      stage = name;
      check(!r.isError && r.structuredContent?.ok);
      return r.structuredContent.data;
    }
    // Never use a desktop screenshot or a user path for the transport check.
    const img = new PNG({width: 49, height: 33});
    for (let i=0; i<img.data.length; i+=4) img.data.set([i%241, (i/4)%251, 31, 255], i);
    const png = PNG.sync.write(img), ref = createHash("sha256").update(png).digest("hex");
    const {uploadId} = await app(a,"ingest_begin",{originalName:"synthetic.png",via:"app-drop",bytes:png.length});
    await app(a,"ingest_chunk",{uploadId,offset:0,chunkSha256:ref,base64:png.toString("base64")});
    const commit = await app(a,"ingest_commit",{uploadId,expectedSha256:ref});
    check(commit.sha256===ref && commit.attachAllowed===true);
    report.uploadVerified=true;
    const box = {x:7,y:6,w:21,h:18};
    const crop = await call(a,"iris_crop",{ref, boxes:[box]});
    stage="crop";
    const block = crop.content?.[1];
    check(!crop.isError && block?.type==="image" && block.mimeType==="image/png");
    const roi = PNG.sync.read(Buffer.from(block.data,"base64"));
    check(roi.width===box.w && roi.height===box.h);
    for (let i=0; i<box.h; i++) {
      const off=((box.y+i)*img.width+box.x)*4;
      check(roi.data.subarray(i*box.w*4,(i+1)*box.w*4).equals(img.data.subarray(off,off+box.w*4)));
    }
    report.exactCrop=true;
    const history = async thread => (await app(thread,"consumption",{items:[],includeHistory:true})).history;
    const source = await history(a), other = await history(b);
    stage = "history";
    check(source.some(item => item.sha256===ref && item.region?.x===box.x) && other.length===0);
    report.separateHistories=true;
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 4000);
    await closed;
    clearTimeout(timer);
  }
}

try {
  check(process.platform === "win32" && exe && path.isAbsolute(exe) &&
    path.basename(exe).toLowerCase() === "codex.exe" && market && path.isAbsolute(market));
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "iriscope-host-"));
  try {
    const lab = setup(root);
    for (const mode of ["default", "modern", "thread"]) await test(lab,mode);
    stage = "pre-thread-discovery";
    check(report.discovery.every(r => r.modelTools === 6 && r.html &&
      r.entrypoints.includes("global") && r.entrypoints.includes("thread")));
  }
  finally {
    const last = stage;
    stage = "cleanup";
    check(fs.realpathSync.native(root) === root);
    fs.rmSync(root, { recursive: true, maxRetries: 8, retryDelay: 120 });
    report.cleaned = true;
    stage = last;
  }
  report.ok = true;
} catch {
  report.failedAt = stage;
  process.exitCode = 1;
}
// Never emit raw CLI/RPC errors, IDs, paths, resource contents or tool payloads.
console.log(JSON.stringify(report));
