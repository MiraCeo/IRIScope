import fs from "node:fs";
import path from "node:path";
import { sleepSync } from "../../src/shared.mjs";
import { IrisVault } from "../../src/vault.mjs";

const [, , root, sha, barrier] = process.argv;
const vault = new IrisVault(root); // Default 10s write timeout.
const mkdir = fs.mkdirSync;
let contended = false;
fs.mkdirSync = (dir, ...args) => {
  try { return mkdir(dir, ...args); }
  catch (err) {
    // An existing lock seen by stat() alone does not prove we tried to acquire it.
    if (dir === vault.lockPath && err.code === "EEXIST" && !contended) {
      contended = true;
      fs.writeFileSync(path.join(barrier, "contended"), "");
    }
    throw err;
  }
};

fs.writeFileSync(path.join(barrier, "ready"), "");
const deadline = performance.now() + 5000;
while (!fs.existsSync(path.join(barrier, "go"))) {
  if (performance.now() >= deadline) throw new Error("Timed out waiting for the delivery lock");
  sleepSync(5);
}
const receipt = vault.appendNote(sha, { level: "overview", content: "peer" });
console.log(JSON.stringify({ contended, receipt }));
