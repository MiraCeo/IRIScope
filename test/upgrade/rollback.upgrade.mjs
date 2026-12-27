import test from "node:test";
import { RELEASE_VERSION } from "../fixtures/app-protocol-fixtures.mjs";
import { assertLegacy012Rollback, rollbackUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { historicalMatrix } from "../upgrade-vault.mjs";

for (const { rev, version, load } of historicalMatrix.rollback) {
  if (version === "0.1.2") {
    test("7e41dea v0.1.2: both publish paths roll back, retry and retain the original runtime and caret declaration",
      assertLegacy012Rollback);
    continue;
  }
  test(`${rev.slice(0, 7)} v${version} → v${RELEASE_VERSION}: both publish paths roll back byte-for-byte and retry with a complete manifest`,
    t => rollbackUpgrade(t, version, load));
}
