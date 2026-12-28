// Codex allows data: images but not object URLs. Encode only the local
// display copy, never the model context or the original in the Vault.
export function imageDataURL(blob, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const cancel = () => reader.abort();
    const done = () => signal.removeEventListener("abort", cancel);
    reader.onload = () => { done(); resolve(reader.result); };
    reader.onerror = () => { done(); reject(reader.error); };
    reader.onabort = () => { done(); reject(signal.reason); };
    signal.addEventListener("abort", cancel, { once: true });
    try { reader.readAsDataURL(blob); }
    catch (error) { done(); reject(error); }
  });
}

export function releaseImageURL(url) {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}
