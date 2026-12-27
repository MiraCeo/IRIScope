import test from "node:test";
import { RELEASE_VERSION } from "../fixtures/app-protocol-fixtures.mjs";
import { interruptedUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { historicalMatrix } from "../upgrade-vault.mjs";

for (const { rev, version, load } of historicalMatrix.recovery) {
  test(`${rev.slice(0, 7)} v${version} → v${RELEASE_VERSION}: interrupted in-place upgrades retain exact historical evidence on either side of manifest publication`,
    t => interruptedUpgrade(t, version, load));
}
