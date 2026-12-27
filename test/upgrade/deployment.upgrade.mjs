import test from "node:test";
import { assertLegacy012ManifestUpgrade, assertManifestUpgrade } from "../fixtures/upgrade-helpers.mjs";
import { historicalMatrix } from "../upgrade-vault.mjs";

for (const release of historicalMatrix.deployment) {
  if (release.version === "0.1.2") {
    test("7e41dea v0.1.2: migrate the real copier with a busy root, permanent backup and narrow npm lock exception",
      assertLegacy012ManifestUpgrade);
    continue;
  }
  test(`${release.rev.slice(0, 7)}: upgrade real v${release.version} installer manifests by replacement and in-place`,
    t => assertManifestUpgrade(t, release));
}
