// Pixel budgets are model properties, not a consequence of host negotiation.
export const DEFAULT_MODEL_PROFILE_ID = "default";
export const MODEL_PROFILES = Object.freeze({
  default: Object.freeze({
    id: DEFAULT_MODEL_PROFILE_ID, maxSide: 2000, minSide: 256,
    maxCropTileSide: 1800, maxPackCanvasSide: 2000,
    defaultOverlapFold: 120, defaultOverlapCrop: 60, tokenBudgetHint: 1120,
  }),
});

export function resolveModelProfile(profileId = DEFAULT_MODEL_PROFILE_ID) {
  return typeof profileId === "string" && Object.hasOwn(MODEL_PROFILES, profileId)
    ? MODEL_PROFILES[profileId] : MODEL_PROFILES[DEFAULT_MODEL_PROFILE_ID];
}

export function resolveOverviewMaxSide(maxSide, { profileId = DEFAULT_MODEL_PROFILE_ID, env = process.env } = {}) {
  const profile = resolveModelProfile(profileId);
  const raw = maxSide === undefined ? env.IRIS_OVERVIEW_MAX_SIDE : maxSide;
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value) || !String(raw ?? "").trim()) return profile.maxSide;
  return Math.min(Math.max(value, profile.minSide), profile.maxSide);
}
