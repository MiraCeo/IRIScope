import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWriteFile } from "../src/shared.mjs";

const root = new URL("../", import.meta.url);
const cwd = fileURLToPath(root);
const read = rel => readFileSync(new URL(rel, root), "utf8");
const ALLOWED_BUILTINS = new Set(["assert", "buffer", "stream", "util", "zlib"]);
const bridge = "iris-node-builtin";
const builtin = spec => spec.startsWith("node:") && ALLOWED_BUILTINS.has(spec.slice(5));

function codecVersions() {
  const pkg = JSON.parse(read("package.json"));
  const { packages } = JSON.parse(read("package-lock.json"));
  if (pkg.dependencies !== undefined || packages[""].dependencies !== undefined) {
    throw new Error("Expected no runtime dependencies");
  }
  const versions = {};
  for (const [name, range] of [["jpeg-js", "0.4.4"], ["pngjs", "^7.0.0"]]) {
    const installed = JSON.parse(read("node_modules/" + name + "/package.json"));
    const locked = packages["node_modules/" + name];
    const version = installed.version;
    if (installed.name !== name || pkg.devDependencies?.[name] !== range ||
        packages[""].devDependencies?.[name] !== range || locked?.dev !== true ||
        typeof version !== "string" || version !== locked.version ||
        (name === "jpeg-js" ? version !== range : !/^7\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))) {
      throw new Error("Unexpected codec version or lock entry: " + name);
    }
    // jpeg-js@0.4.4 declares an empty dependencies object.
    if (Object.hasOwn(installed, "exports") || Object.keys(installed.dependencies ?? {}).length) {
      throw new Error("Unexpected codec exports or dependencies: " + name);
    }
    versions[name] = version;
  }
  return versions;
}

function codecPath(rel) {
  const parts = rel.replaceAll("\\", "/").split("/");
  if (parts[0] === "node_modules" && (parts[1] === "jpeg-js" || parts[1] === "pngjs") &&
      parts.length > 2 && parts.slice(2).every(p => p && p !== "." && p !== ".." && p !== "node_modules")) {
    return parts[1];
  }
}

export function codecsPlugin() {
  return {
    name: "iris-codecs",
    setup({ onResolve, onLoad }) {
      // Only the stdin entry may open packages. Route CommonJS builtin requires
      // through compiler-managed modules so every external edge stays visible.
      onResolve({ filter: /.*/ }, args => {
        const spec = args.path;
        if (args.kind === "entry-point") return;
        if (args.importer === "<stdin>" && (spec === "jpeg-js" || spec === "pngjs")) return;
        if (ALLOWED_BUILTINS.has(spec)) return { path: spec, namespace: bridge };
        if (args.namespace === bridge && builtin(spec)) return { path: spec, external: true };
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const owner = codecPath(path.relative(cwd, args.importer));
          const resolved = path.resolve(args.resolveDir, spec);
          if (owner && codecPath(path.relative(cwd, resolved)) === owner) return;
        }
        throw new Error("Forbidden codec import: " + spec);
      });
      onLoad({ filter: /.*/, namespace: bridge }, args => {
        if (!ALLOWED_BUILTINS.has(args.path)) throw new Error("Forbidden builtin: " + args.path);
        return { contents: 'import mod from "node:' + args.path + '"; module.exports = mod;', loader: "js" };
      });
      // Check the resolved path too, including symlinks and package main fields.
      onLoad({ filter: /(?:^|[\\/])node_modules[\\/]/ }, args => {
        if (!codecPath(path.relative(cwd, args.path))) throw new Error("Forbidden codec file: " + args.path);
      });
    },
  };
}

function group(input) {
  const rel = input.replaceAll("\\", "/");
  if (rel === "<stdin>" || (rel.startsWith(bridge + ":") && ALLOWED_BUILTINS.has(rel.slice(bridge.length + 1)))) {
    return "Bundler overhead";
  }
  const name = codecPath(rel);
  if (!name) throw new Error("Unexpected codec input: " + rel);
  return name;
}

export function attribution(metafile, headerBytes) {
  // Include tree-shaken inputs in the containment check even if they emit 0 B.
  for (const input of Object.keys(metafile.inputs)) group(input);
  const groups = { "jpeg-js": 0, pngjs: 0, "Bundler overhead": 0, "License header": headerBytes };
  for (const output of Object.values(metafile.outputs)) {
    for (const edge of output.imports) {
      if (edge.external !== true || edge.kind !== "import-statement" || !builtin(edge.path)) {
        throw new Error("Unexpected codec output import: " + edge.path);
      }
    }
    groups["Bundler overhead"] += output.bytes;
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      groups[group(input)] += bytesInOutput;
      groups["Bundler overhead"] -= bytesInOutput;
    }
  }
  return Object.entries(groups).map(([name, bytes]) => name + ": " + bytes + " B").join("\n");
}

function license(name, id) {
  const text = read("node_modules/" + name + "/LICENSE").replace(/\r\n?/g, "\n");
  if (!text.trim() || text.includes("*/")) throw new Error("Invalid license: " + name);
  return "/* " + name + " (" + id + ")\n" + text + (text.endsWith("\n") ? "" : "\n") + "*/\n";
}

async function buildCodecs(check) {
  const versions = codecVersions();
  const { build } = await import("esbuild");
  const { outputFiles, metafile } = await build({
    absWorkingDir: cwd,
    stdin: {
      resolveDir: cwd,
      loader: "js",
      contents: 'import jpeg from "jpeg-js";\nimport { PNG } from "pngjs";\nexport { jpeg, PNG };\n' +
        "export const CODEC_VERSIONS = Object.freeze(" + JSON.stringify(versions) + ");\n",
    },
    platform: "node", format: "esm", target: "node20",
    bundle: true, minify: true, charset: "utf8", sourcemap: false,
    legalComments: "none", metafile: true, write: false, plugins: [codecsPlugin()],
  });
  const code = outputFiles[0]?.text;
  if (outputFiles.length !== 1 || !code || /createRequire|__require|sourceMappingURL|https?:\/\/|\bimport\s*\(|\brequire\b/i.test(code)) {
    throw new Error("Expected a single static ESM codec bundle");
  }
  const header = "// Generated by scripts/build-codecs.mjs — do not edit manually.\n" +
    license("pngjs", "MIT") + license("jpeg-js", "BSD-3-Clause");
  const report = attribution(metafile, Buffer.byteLength(header));
  const data = Buffer.from(header + code);
  if (data.length > 256 * 1024) throw new Error("Codec bundle exceeds 256 KiB");
  const file = fileURLToPath(new URL("src/vendor-codecs.mjs", root));
  if (check) {
    if (!readFileSync(file).equals(data)) throw new Error("Stale src/vendor-codecs.mjs; run npm run build:codecs");
  } else atomicWriteFile(file, data);
  const hash = createHash("sha256").update(data).digest("hex");
  const bytes = data.length;
  console.log(`${check ? "Verified" : "Built"} src/vendor-codecs.mjs (${bytes} bytes, ${(bytes / 1024).toFixed(2)} KiB)`);
  console.log(`SHA-256: ${hash}\n${report}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--check")) {
    console.error("Usage: node scripts/build-codecs.mjs [--check]");
    process.exitCode = 1;
  } else await buildCodecs(args.length === 1);
}
