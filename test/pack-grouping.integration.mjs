import assert from "node:assert/strict";
import test from "node:test";
import { planOverviewArtifact } from "../src/imaging.mjs";
import { canPlanOverviewFocus } from "../src/pack-grouping.mjs";

test("10,000 seeded large-image queues agree with backend auto composite feasibility", () => {
  let seed = 0x1f056;
  const rand = n => Math.floor(n * ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32));
  const outcomes = new Set();
  let mismatches = 0, first;
  for (let i = 0; i < 10_000; i++) {
    const maxSide = [256, 512, 1024, 2000, 256 + rand(1745)][i % 5];
    const long = maxSide + 1 + rand(6000), short = 1 + rand(long);
    const [width, height] = rand(2) ? [long, short] : [short, long];
    const focusBoxes = Array.from({ length: 1 + rand(8) }, () => {
      const span = i % 3 === 0 ? maxSide : Math.ceil(maxSide / 8);
      const w = 1 + rand(span), h = 1 + rand(span);
      return { x: rand(width + w - 1) - w + 1, y: rand(height + h - 1) - h + 1, w, h };
    });
    const predicted = canPlanOverviewFocus(width, height, focusBoxes, { maxSide });
    const { plan } = planOverviewArtifact({ width, height }, { maxSide, focusBoxes });
    outcomes.add(plan.focusBand ?? plan.focusFallbackReason);
    if (predicted !== (plan.composite === "overview-focus")) {
      first ??= { i, width, height, maxSide, focusBoxes, predicted, plan };
      mismatches++;
    }
  }
  assert.equal(mismatches, 0, JSON.stringify(first));
  assert.deepEqual(outcomes, new Set(["bottom", "right", "INSUFFICIENT_SPACE", "FOLD_LAYOUT"]));
});
