// The Codex plugin has its own wire adapter, not a second Vault process.
import { startStdioServer } from "../src/mcp-server.mjs";
import { codexTransport } from "./transport.mjs";

const { input, output } = codexTransport(process.stdin, process.stdout);
try {
  await startStdioServer({ input, output });
} catch {
  process.stderr.write("IRIScope: Codex transport closed before completion.\n");
  process.exitCode = 1;
  process.stdin.destroy();
}
