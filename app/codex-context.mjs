// Presentation and model input are deliberately separate. Each block is
// independently removable, with no neighbouring item's SHA or batch recipe.
export function codexBlock(item, thumbnail) {
  const source = "[IRIScope] ref=" + item.sha256 + "\n";
  const text = source + (item.region
    ? "Use iris_crop with this ref and original pixel boxes=" + JSON.stringify([item.region])
    : "Original " + item.width + "×" + item.height + ". For visual questions use iris_overview with this ref. For metadata use iris_inspect.");
  const meta = { "openai/title": item.label || "IRIS" };
  if (thumbnail) meta["openai/thumbnail"] = thumbnail;
  return { type: "text", text, _meta: meta };
}

// Reuse the existing cropped queue preview. A locator includes pixels outside
// a tiny selection: keep that in the local UI rather than attaching it.
export async function composerIcon(preview) {
  const result = await preview;
  if (!result?.blob || result.located) return;
  const bitmap = await createImageBitmap(result.blob);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(96 / bitmap.width, 96 / bitmap.height, 1);
    canvas.width = Math.max(1, Math.round(scale * bitmap.width));
    canvas.height = Math.max(1, Math.round(scale * bitmap.height));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL("image/png");
    if (src.startsWith("data:image/png;base64,") && src.length <= 51200)
      return { src, mimeType: "image/png", sizes: [canvas.width + "x" + canvas.height] };
  } finally { bitmap.close(); }
}

export function codexSurface(ctx, data, caps) {
  for (const surface of [ctx?.surface, data.surface]) {
    if (surface === "thread" || surface === "aux_pane") return true;
    if (surface === "global") return false;
  }
  // Both Codex surfaces reported fullscreen in the desktop probe. Its global
  // launcher, unlike a thread panel, also supplied the deep-link URL.
  if (data.hostClient === "codex" && ctx?.["openai/deepLink"]?.url) return false;
  return Boolean(caps?.updateModelContext);
}
