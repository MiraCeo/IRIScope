import test from "node:test";
import { assertLegacy012Rollback, rollbackUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { allUpgradeCases } from "../upgrade-vault.mjs";

test("7e41dea v0.1.2: both publish paths roll back, retry and retain the original runtime and caret declaration",
  assertLegacy012Rollback);

for (const { rev, version, load } of allUpgradeCases) {
  test(`${rev.slice(0, 7)} v${version} → v0.5.8: both publish paths roll back byte-for-byte and retry with a complete manifest`,
    t => rollbackUpgrade(t, version, load));
}
