import { rewriteToProxy } from "@openreel/core";
import { scheduleJob, type JobHint } from "./media-fetch-scheduler";
import { loadMediaBlobForProject, loadMediaRecord, saveMediaBlob } from "./media-storage";
import { maybeAuthStamp } from "./voidspace-loader";
import { useProjectStore } from "../stores/project-store";

/**
 * REMOTE MEDIA, READ BY BYTE RANGE — the way a desktop NLE reads a file.
 *
 * A remote video used to be downloaded whole before its first frame or first
 * second of sound: 25 MB at 20 Mbps is ten seconds of silence. Now a file is
 * cut into fixed BLOCKs, each fetched with an HTTP Range request when a
 * decoder actually reads it (mediabunny's `StreamSource` asks for exactly the
 * bytes of the samples it needs), queued nearest-the-playhead-first through
 * the one scheduler, and kept:
 *  • in memory (bounded, least-recently-used dropped first), and
 *  • on the device in the editor's existing media store (IndexedDB), keyed by
 *    the media URL, so a block is downloaded once ever, across projects.
 * A host that ignores Range (answers 200) is handled: the whole body is
 * stored as blocks and served from there.
 */
export const BLOCK = 512 * 1024;
const MEM_CAP = 256 * 1024 * 1024;

const sizes = new Map<string, number>();
const mem = new Map<string, Uint8Array>();
let memBytes = 0;

const bkey = (url: string, b: number) => `rng:${url}:${b}`;

function remember(key: string, bytes: Uint8Array): void {
  const old = mem.get(key);
  if (old) { memBytes -= old.byteLength; mem.delete(key); }
  mem.set(key, bytes);
  memBytes += bytes.byteLength;
  while (memBytes > MEM_CAP && mem.size > 1) {
    const [k, v] = mem.entries().next().value as [string, Uint8Array];
    mem.delete(k); memBytes -= v.byteLength;
  }
}

function recall(key: string): Uint8Array | null {
  const v = mem.get(key);
  if (!v) return null;
  mem.delete(key); mem.set(key, v); // most recently used
  return v;
}

function persist(key: string, bytes: Uint8Array): void {
  try { void saveMediaBlob("", key, new Blob([bytes as BlobPart]), {} as never).catch(() => {}); } catch { /* storage optional */ }
}

async function fromDevice(key: string): Promise<Uint8Array | null> {
  try {
    const rec = await loadMediaRecord(key);
    if (!rec?.blob || rec.blob.size === 0) return null;
    return new Uint8Array(await rec.blob.arrayBuffer());
  } catch { return null; }
}

function targets(url: string): string[] {
  const proxied = rewriteToProxy(url);
  return proxied !== url ? [proxied, url] : [url];
}

/** One network read of block `b`. Records the file size from Content-Range. */
async function fetchBlock(url: string, b: number): Promise<Uint8Array | null> {
  for (const t of targets(url)) {
    try {
      const res = await fetch(await maybeAuthStamp(t), {
        mode: "cors",
        cache: "no-store",
        headers: { Range: `bytes=${b * BLOCK}-${Math.min((b + 1) * BLOCK, sizes.get(url) ?? Infinity) - 1}` },
      });
      if (res.status === 206) {
        const total = Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") || "")?.[1]);
        if (Number.isFinite(total) && total > 0) {
          if (!sizes.has(url)) persist(`rng:${url}:size`, new TextEncoder().encode(String(total)));
          sizes.set(url, total);
        }
        return new Uint8Array(await res.arrayBuffer());
      }
      if (res.ok) {
        // No Range support here: keep the whole body, block by block.
        const all = new Uint8Array(await res.arrayBuffer());
        if (all.byteLength === 0) continue;
        sizes.set(url, all.byteLength);
        persist(`rng:${url}:size`, new TextEncoder().encode(String(all.byteLength)));
        for (let i = 0; i * BLOCK < all.byteLength; i++) {
          const part = all.subarray(i * BLOCK, Math.min(all.byteLength, (i + 1) * BLOCK));
          remember(bkey(url, i), part);
          persist(bkey(url, i), part);
        }
        return all.subarray(b * BLOCK, Math.min(all.byteLength, (b + 1) * BLOCK));
      }
    } catch { /* next target */ }
  }
  return null;
}

/** Block `b` of `url`: memory, then this device, then the network (queued). */
export async function readBlock(url: string, b: number, hint: JobHint): Promise<Uint8Array | null> {
  const key = bkey(url, b);
  const hit = recall(key);
  if (hit) return hit;
  return scheduleJob(key, hint, async () => {
    const t0 = performance.now();
    const dbg = (globalThis as { __rangeLog?: unknown[] }).__rangeLog;
    const again = recall(key);
    if (again) return again;
    let bytes = await fromDevice(key);
    if (!bytes) {
      bytes = await fetchBlock(url, b);
      if (bytes) persist(key, bytes);
    }
    if (bytes) remember(key, bytes);
    if (dbg) dbg.push([url.slice(-6), b, Math.round(t0), Math.round(performance.now()), hint.kind, hint.at, hint.audible ? 1 : 0]);
    return bytes;
  });
}

/** File size in bytes (reads block 0 if not yet known). */
export async function mediaSize(url: string, hint: JobHint): Promise<number | null> {
  const known = sizes.get(url);
  if (known) return known;
  const stored = await fromDevice(`rng:${url}:size`);
  if (stored) {
    const n = Number(new TextDecoder().decode(stored));
    if (n > 0) { sizes.set(url, n); return n; }
  }
  await readBlock(url, 0, hint);
  return sizes.get(url) ?? null;
}

/** Bytes [start, end) of `url`. */
export async function readRange(url: string, start: number, end: number, hint: JobHint): Promise<Uint8Array> {
  const size = (await mediaSize(url, hint)) ?? end;
  end = Math.min(end, size);
  if (end <= start) return new Uint8Array(0);
  const b0 = Math.floor(start / BLOCK), b1 = Math.floor((end - 1) / BLOCK);
  const blocks = await Promise.all(Array.from({ length: b1 - b0 + 1 }, (_, i) => readBlock(url, b0 + i, hint)));
  if (blocks.some((x) => !x)) throw new Error(`range read failed: ${url} [${start}, ${end})`);
  if (b0 === b1) return blocks[0]!.subarray(start - b0 * BLOCK, end - b0 * BLOCK);
  const out = new Uint8Array(end - start);
  let o = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    const from = i === 0 ? start - b0 * BLOCK : 0;
    const to = i === blocks.length - 1 ? end - (b0 + i) * BLOCK : blk.byteLength;
    out.set(blk.subarray(from, to), o);
    o += to - from;
  }
  return out;
}

/**
 * A mediabunny Source over a remote media file. `hint` is read on every
 * request, so a decoder that follows the playhead keeps its reads ranked by
 * where the playhead is now.
 */
export async function streamSourceFor(
  item: { originalUrl?: string | null },
  hint: () => JobHint,
): Promise<unknown | null> {
  const url = item.originalUrl;
  if (!url) return null;
  const { StreamSource } = await import("mediabunny");
  return new StreamSource({
    getSize: async () => {
      const n = await mediaSize(url, hint());
      if (!n) throw new Error(`no size for ${url}`);
      return n;
    },
    read: (start: number, end: number) => readRange(url, start, end, hint()),
    maxCacheSize: 16 * 1024 * 1024,
  } as never);
}

/**
 * The whole file as a Blob (thumbnails, waveforms, images, export): the
 * device's stored copy if there is one, else every block, in queue order.
 */
export async function readWholeMedia(
  item: { id: string; originalUrl?: string | null; blob?: Blob | null; type?: string },
  opts: JobHint & { projectId?: string },
): Promise<Blob | null> {
  if (item.blob instanceof Blob) return item.blob;
  const projectId = opts.projectId ?? useProjectStore.getState().project.id ?? "";
  const stored = projectId ? await loadMediaBlobForProject(projectId, item.id).catch(() => null) : null;
  let blob = stored;
  if (!blob) {
    const url = item.originalUrl;
    if (!url) return null;
    const size = await mediaSize(url, opts);
    if (!size) return null;
    try {
      const bytes = await readRange(url, 0, size, opts);
      const type = item.type === "audio" ? "audio/mpeg" : item.type === "image" ? "" : "video/mp4";
      blob = new Blob([bytes as BlobPart], type ? { type } : {});
    } catch { return null; }
  }
  try { useProjectStore.getState().setMediaBlob(item.id, blob); } catch { /* store gone */ }
  return blob;
}

/** For tests. */
export function _resetRanges(): void { sizes.clear(); mem.clear(); memBytes = 0; }
