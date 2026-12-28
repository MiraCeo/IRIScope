import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageRuntime } from "./deployment.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const adapter = ["codex/entry.mjs", "codex/transport.mjs", "codex/delivery.mjs"];

function outputDirectory(args) {
  if (!args.length) return path.join(source, "dist", "codex");
  if (args.length !== 2 || args[0] !== "--out" || !args[1].trim() || args[1].startsWith("--")) {
    throw new Error("Usage: node scripts/build-codex.mjs [--out <directory>]");
  }
  return path.resolve(args[1]);
}

function checkOutput(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(dir).length)) {
    throw new Error("Expected an empty or nonexistent output directory, not a file, link or existing build: " + dir);
  }
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
}

function build(out) {
  checkOutput(out);
  const extra = ["LICENSE", ...adapter];
  if (!fs.lstatSync(path.join(source, "codex")).isDirectory() ||
      extra.some(rel => !fs.lstatSync(path.join(source, rel)).isFile())) {
    throw new Error("Expected regular Codex adapter files and LICENSE");
  }

  const stage = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "iris-codex-stage-"));
  try {
    // Reuse the deployer's runtime allowlist, but never run deployment or copy
    // its Antigravity manifests, rules or installer state into the plugin.
    stageRuntime(source, stage);
    const pkg = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
    fs.mkdirSync(out, { recursive: true });
    checkOutput(out);
    const plugin = path.join(out, "plugins", "iriscope");
    fs.mkdirSync(path.join(out, "plugins"));
    fs.mkdirSync(plugin);
    fs.mkdirSync(path.join(plugin, "node_modules"));
    for (const rel of ["assets", "src", "node_modules/jpeg-js", "node_modules/pngjs", "package.json"]) {
      fs.cpSync(path.join(stage, rel), path.join(plugin, rel), {
        recursive: true, force: false, errorOnExist: true,
      });
    }
    fs.mkdirSync(path.join(plugin, "codex"));
    for (const rel of extra) {
      fs.copyFileSync(path.join(source, rel), path.join(plugin, rel), fs.constants.COPYFILE_EXCL);
    }
    fs.mkdirSync(path.join(plugin, ".codex-plugin"));
    writeJSON(path.join(plugin, ".codex-plugin", "plugin.json"), {
      name: "iriscope", version: pkg.version, description: pkg.description, license: pkg.license,
      homepage: pkg.homepage, repository: pkg.repository, mcpServers: "./.mcp.json",
      interface: {
        displayName: "IRIScope", shortDescription: "Archive original images, inspect details and keep reusable notes.",
        capabilities: ["Interactive"], category: "Productivity", developerName: "MiraCeo",
        composerIcon: "./assets/logo.svg", logo: "./assets/logo.svg",
      },
    });
    writeJSON(path.join(plugin, ".mcp.json"), {
      mcpServers: { iriscope: { command: "node", args: ["./codex/entry.mjs"], cwd: "." } },
    });

    // Publish discovery metadata last. Never clean, replace or merge an output.
    fs.mkdirSync(path.join(out, ".agents"));
    fs.mkdirSync(path.join(out, ".agents", "plugins"));
    writeJSON(path.join(out, ".agents", "plugins", "marketplace.json"), {
      name: "iriscope-local", interface: { displayName: "IRIScope Local" },
      plugins: [{
        name: "iriscope", source: { source: "local", path: "./plugins/iriscope" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity",
      }],
    });
    console.log("Built IRIScope " + pkg.version + " local Codex marketplace: " + out);
  } finally {
    if (fs.realpathSync.native(stage) !== stage) throw new Error("Staging directory changed: " + stage);
    fs.rmSync(stage, { recursive: true, maxRetries: 5 });
  }
}

build(outputDirectory(process.argv.slice(2)));
