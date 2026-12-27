import test from "node:test";
import { interruptedUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { allUpgradeCases } from "../upgrade-vault.mjs";

for (const { rev, version, load } of allUpgradeCases) {
  test(`${rev.slice(0, 7)} v${version} → v0.5.8: interrupted in-place upgrades retain exact historical evidence on either side of manifest publication`,
    t => interruptedUpgrade(t, version, load));
}
