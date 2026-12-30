/**
 * BiRefNet_lite (MIT, see LICENSE-BiRefNet), rewritten for browsers by
 * model/convert.py. The file is served by us, named after its checksum, fetched
 * on first use and kept on the person's device.
 */
export const MODEL = {
  file: "cutout-b3a6ae17.onnx",
  bytes: 99_527_062,
  sha256: "b3a6ae17745eb55be17686f8b4d37499188abc299fe4cba94d61eabea4de1753",
  /** What a device downloads the first time: this file and the runtime. */
  firstUse: "about 125 MB",
  /** The picture goes in at this size, whatever its shape. */
  side: 1024,
};

const SHELF = "cutout-model";
/** Null where the browser keeps nothing for the page, as in a private window. */
const openShelf = async (): Promise<Cache | null> => {
  try {
    return await caches.open(SHELF);
  } catch {
    return null;
  }
};

/** Whether the first download is behind this device. */
export const modelHere = async (url: string): Promise<boolean> =>
  !!(await (await openShelf())?.match(url));

const broken = () => new Error("The background removal model could not be downloaded. Check the connection and try again.");

export async function loadModel(url: string, onProgress: (done: number) => void): Promise<ArrayBuffer> {
  const shelf = await openShelf();
  const kept = await shelf?.match(url);
  if (kept) return kept.arrayBuffer();

  // Past the browser's own cache: the shelf keeps it, and a bad copy must not come back on the next try.
  const response = await fetch(url, { cache: "no-store" }).catch(() => null);
  if (!response?.ok || !response.body) throw broken();
  const bytes = new Uint8Array(MODEL.bytes);
  let at = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => { throw broken(); });
    if (done) break;
    if (at + value.length > bytes.length) { at = Infinity; break; }
    bytes.set(value, at);
    at += value.length;
    onProgress(at / bytes.length);
  }
  const sum = at === bytes.length ? new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)) : [];
  if (Array.from(sum, (b) => b.toString(16).padStart(2, "0")).join("") !== MODEL.sha256) {
    throw new Error("The background removal model did not arrive whole. Try again.");
  }
  if (shelf) {
    for (const old of await shelf.keys()) if (old.url !== new URL(url, location.href).href) await shelf.delete(old);
    await shelf.put(url, new Response(bytes)).catch(() => {}); // a full disk: it downloads again next time
  }
  return bytes.buffer;
}
