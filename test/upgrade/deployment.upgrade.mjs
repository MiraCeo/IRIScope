import test from "node:test";
import { assertLegacy012ManifestUpgrade, assertManifestUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { allDeploymentUpgradeCases } from "../upgrade-vault.mjs";

test("7e41dea v0.1.2: migrate the real copier with a busy root, permanent backup and narrow npm lock exception",
  assertLegacy012ManifestUpgrade);

for (const release of allDeploymentUpgradeCases) {
  test(`${release.rev.slice(0, 7)}: upgrade real v${release.version} installer manifests by replacement and in-place`,
    t => assertManifestUpgrade(t, release));
}
