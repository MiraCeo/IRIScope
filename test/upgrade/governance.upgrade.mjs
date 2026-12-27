import test from "node:test";
import { RELEASE_VERSION } from "../fixtures/app-protocol-fixtures.mjs";
import { historicalMatrix, upgradeVault } from "../upgrade-vault.mjs";

for (const release of historicalMatrix.governance) {
  test(`${release.version} vault → ${RELEASE_VERSION} governance → verify, rebuild-index, verify leaves surviving bytes intact`,
    t => upgradeVault(t, release));
}
