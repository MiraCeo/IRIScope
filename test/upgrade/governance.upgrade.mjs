import test from "node:test";
import { allUpgradeCases, upgradeVault } from "../upgrade-vault.mjs";

for (const release of allUpgradeCases) {
  test(`${release.version} vault → 0.5.8 governance → verify, rebuild-index, verify leaves surviving bytes intact`,
    t => upgradeVault(t, release));
}
