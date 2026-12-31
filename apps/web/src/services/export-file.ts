/**
 * ── WHERE A FINISHED VIDEO IS KEPT WHILE IT IS MADE (31 Dec 2026) ───────────
 * It was one buffer that doubled as it filled and was then copied twice: a 450 MB export of five minutes needed about
 * 1.4 GB at its end, and iOS closes a page at 2 GB. A phone now writes it to its own storage (the browser's private
 * files, through a worker: the one writer every browser has). Elsewhere, and where that is refused, it is kept in
 * equal pieces that are never copied.
 */
const DIR = "exports";
const PIECE = 4 * 1024 * 1024;
/** Longer than any save takes: what is older was left by a page that closed. */
const LEFT_BEHIND_MS = 6 * 3600_000;

export interface ExportFile {
  writable: FileSystemWritableFileStream;
  /** The finished file, once the writer has closed it; null when nothing was written. */
  file(): Promise<Blob | null>;
  /** Takes it off the device. */
  drop(): Promise<void>;
}

interface Store {
  write(bytes: Uint8Array, at: number): Promise<void> | void;
  truncate(size: number): Promise<void> | void;
  close(): Promise<void>;
  file(size: number): Promise<Blob>;
  drop(): Promise<void>;
}

const WORKER = `let h;onmessage=async(e)=>{const m=e.data;try{
if(m.op==='open'){const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('${DIR}',{create:true});h=await(await d.getFileHandle(m.name,{create:true})).createSyncAccessHandle()}
else if(m.op==='write'){const n=h.write(m.bytes,{at:m.at});if(n!==m.bytes.byteLength)throw new Error('This device is out of space for the video.')}
else if(m.op==='truncate')h.truncate(m.size)
else if(m.op==='close'){h.flush();h.close()}
postMessage({id:m.id})}catch(err){postMessage({id:m.id,error:/quota|space/i.test(err&&(err.name+err.message))?'This device is out of space for the video.':String(err&&err.message||err)})}}`;

async function onDevice(): Promise<Store> {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true });
  for await (const name of (dir as any).keys() as AsyncIterable<string>) {
    if (Date.now() - Number(name.split(".")[0]) > LEFT_BEHIND_MS) await dir.removeEntry(name).catch(() => {});
  }
  const name = `${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const url = URL.createObjectURL(new Blob([WORKER], { type: "text/javascript" }));
  const worker = new Worker(url);
  const waiting = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  let seq = 0;
  const settle = (id: number, error?: string) => {
    const w = waiting.get(id);
    waiting.delete(id);
    if (error) w?.reject(new Error(error));
    else w?.resolve();
  };
  worker.onmessage = (e) => settle(e.data.id, e.data.error);
  worker.onerror = () => [...waiting.keys()].forEach((id) => settle(id, "The video could not be written to this device."));
  const call = (msg: Record<string, unknown>, transfer: Transferable[] = []) => new Promise<void>((resolve, reject) => {
    waiting.set(++seq, { resolve, reject });
    worker.postMessage({ ...msg, id: seq }, transfer);
  });
  try { await call({ op: "open", name }); } catch (e) { worker.terminate(); throw e; } finally { URL.revokeObjectURL(url); }
  return {
    write: (bytes, at) => {
      const own = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
      return call({ op: "write", bytes: own, at }, [own.buffer as ArrayBuffer]);
    },
    truncate: (size) => call({ op: "truncate", size }),
    close: () => call({ op: "close" }).finally(() => worker.terminate()),
    file: async () => (await dir.getFileHandle(name)).getFile(),
    drop: async () => { worker.terminate(); await dir.removeEntry(name).catch(() => {}); },
  };
}

function inPieces(): Store {
  let pieces: Uint8Array[] = [];
  return {
    write(bytes, at) {
      for (let from = 0; from < bytes.byteLength;) {
        const i = Math.floor((at + from) / PIECE), into = (at + from) % PIECE;
        while (pieces.length <= i) pieces.push(new Uint8Array(PIECE));
        const part = bytes.subarray(from, from + PIECE - into);
        pieces[i].set(part, into);
        from += part.byteLength;
      }
    },
    truncate(size) { pieces.length = Math.min(pieces.length, Math.ceil(size / PIECE)); },
    async close() {},
    async file(size) {
      const made = new Blob(pieces.map((p, i) => p.subarray(0, Math.min(PIECE, size - i * PIECE)) as BlobPart));
      pieces = [];
      return made;
    },
    async drop() { pieces = []; },
  };
}

const toBytes = (data: unknown): Uint8Array | null =>
  data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;

export async function openExportFile(mimeType: string, keepOnDevice: boolean): Promise<ExportFile> {
  const store = keepOnDevice
    ? await onDevice().catch((e) => { console.warn("[export-file] kept in memory:", e); return inPieces(); })
    : inPieces();
  let at = 0, size = 0, closed = false;
  const writable = {
    async seek(position: number) { at = position; },
    async write(data: any) {
      const said = data && data.type === "write";
      if (said && typeof data.position === "number") at = data.position;
      const bytes = toBytes(said ? data.data : data);
      if (!bytes) return;
      const from = at, length = bytes.byteLength;
      at += length;
      size = Math.max(size, at);
      await store.write(bytes, from);
    },
    async truncate(to: number) { size = Math.min(size, to); await store.truncate(to); },
    async close() { await store.close(); closed = true; },
    abort: () => store.drop(),
  } as unknown as FileSystemWritableFileStream;
  return {
    writable,
    file: async () => {
      if (!closed || !size) return null;
      const f = await store.file(size);
      return f.slice(0, f.size, mimeType);
    },
    drop: () => store.drop(),
  };
}

/** Video kbps for an export: 12000 at 1080p, by size, and on a phone low enough that a long video stays under 280 MB. */
export function exportKbps(width: number, height: number, seconds: number, phone: boolean): number {
  const area = (width * height) / (1920 * 1080);
  const usual = Math.max(2500, Math.min(12000, Math.round(area * 12000)));
  if (!phone || !(seconds > 0)) return usual;
  // 280 MB: posting takes files up to 300 (the website's post-ready-video.ts). Never below what still looks clean.
  const fits = Math.floor((280 * 8 * 1024 * 1024) / 1000 / seconds) - 200;
  return Math.min(usual, Math.max(fits, Math.round(Math.max(area, 0.3) * 5000)));
}
