/**
 * Recordings are kept ON THE DEVICE first. Nothing is uploaded while recording:
 * afterwards the person saves it to Voidspace, downloads it, or deletes it.
 *
 *   body   the recording as MediaRecorder writes it, minus its header
 *          (containerSplit.ts), appended once a second to a file in the
 *          browser's private storage (OPFS) through a small worker holding a
 *          synchronous handle: the OPFS writer Chrome, Edge, Safari and Firefox
 *          all have, fast enough for 1-2 hour recordings. Where OPFS is missing
 *          (some private windows) the chunks go to IndexedDB instead.
 *   meta   in IndexedDB: title, where it was recorded, duration, the splitter
 *          state and the class chat, written after each body write. A crash
 *          loses at most the last second; the body is cut back to what the
 *          saved state describes and the header is rebuilt from it.
 *
 * The finished file = rebuilt header + body (real duration and a seek index), so
 * it plays and seeks everywhere with no re-encode, on the device (Download) and
 * after upload (Save).
 *
 * Framework-free on purpose: the Studio recorder uses the same file
 * (openreel-video apps/web/src/record/core/localTakes.ts); keep the two identical.
 */
import { ContainerSplitter, type SplitState } from './containerSplit'

export type TakeState = 'recording' | 'ready'

/** One chat line seen during the recording, at its moment in the video. */
export interface TakeChat {
  /** Seconds from the start of the video. */
  t: number
  name: string
  text: string
  isHost?: boolean
  avatarImageUrl?: string
  /** 'chat' | 'reaction' | 'question' … as the live class showed it. */
  kind?: string
}

export interface TakeMeta {
  id: string
  title: string
  /** Where it was recorded: `meet:<id>`, `course:<c>:<s>`, `shot:<board>:<shot>` … */
  ref: string
  ext: 'mp4' | 'webm'
  mime: string
  width: number
  height: number
  createdAt: number
  updatedAt: number
  durationSec: number
  state: TakeState
  store: 'opfs' | 'idb'
  split: SplitState
  /** The rebuilt header, set when the take is finished. */
  header?: Uint8Array
  /** A JPEG (base64, no prefix) for the card. */
  cover?: string
  /** The call's chat, in step with the video (calls only). */
  chat?: TakeChat[]
}

/** What a list shows (no byte arrays). */
export interface TakeSummary {
  id: string
  title: string
  ref: string
  ext: 'mp4' | 'webm'
  createdAt: number
  durationSec: number
  bytes: number
  state: TakeState
  cover?: string
  chatCount: number
}

const DB_NAME = 'vs-takes'
const DIR = 'vs-takes'
const LOCK = (id: string) => `vs-take-${id}`

/* ─── IndexedDB ─────────────────────────────────────────────────── */

let dbp: Promise<IDBDatabase | null> | null = null
function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp
  dbp = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null)
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const d = req.result
        d.createObjectStore('meta', { keyPath: 'id' })
        d.createObjectStore('chunks', { keyPath: ['id', 'start'] })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch { resolve(null) }
  })
  return dbp
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
}

async function putMeta(m: TakeMeta) {
  const d = await db()
  if (!d) throw new Error('This browser cannot keep recordings here (storage is turned off, as in some private windows).')
  const tx = d.transaction('meta', 'readwrite')
  tx.objectStore('meta').put({
    ...m, split: { ...m.split, index: m.split.index.slice(), ends: { ...m.split.ends } }, chat: m.chat ? m.chat.slice() : undefined,
  })
  await done(tx)
}

export async function getTake(id: string): Promise<TakeMeta | null> {
  const d = await db()
  if (!d) return null
  return (await reqP(d.transaction('meta').objectStore('meta').get(id))) || null
}

async function allMeta(): Promise<TakeMeta[]> {
  const d = await db()
  if (!d) return []
  return ((await reqP(d.transaction('meta').objectStore('meta').getAll())) as TakeMeta[]) || []
}

/* ─── OPFS writer (a worker holding a synchronous handle) ───────── */

const WORKER_SRC = `let h=null;onmessage=async(e)=>{const m=e.data;try{
if(m.op==='open'){const r=await navigator.storage.getDirectory();const d=await r.getDirectoryHandle('${DIR}',{create:true});const f=await d.getFileHandle(m.name,{create:true});h=await f.createSyncAccessHandle();postMessage({id:m.id,ok:true,size:h.getSize()})}
else if(m.op==='write'){h.write(m.bytes,{at:m.at});h.flush();postMessage({id:m.id,ok:true})}
else if(m.op==='close'){if(h){h.flush();h.close();h=null}postMessage({id:m.id,ok:true})}
}catch(err){postMessage({id:m.id,ok:false,error:String((err&&err.name)||'')+': '+String((err&&err.message)||err)})}}`

class OpfsWriter {
  private w: Worker
  private seq = 0
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

  constructor() {
    const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }))
    this.w = new Worker(url)
    URL.revokeObjectURL(url)
    this.w.onmessage = (e) => {
      const p = this.waiting.get(e.data.id)
      if (!p) return
      this.waiting.delete(e.data.id)
      if (e.data.ok) p.resolve(e.data)
      else p.reject(Object.assign(new Error(e.data.error), { quota: /Quota/i.test(e.data.error) }))
    }
  }

  private call(msg: any, transfer: Transferable[] = []): Promise<any> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      this.w.postMessage({ ...msg, id }, transfer)
    })
  }

  open(name: string) { return this.call({ op: 'open', name }) }
  write(bytes: Uint8Array, at: number) { return this.call({ op: 'write', bytes, at }, [bytes.buffer]) }
  async close() {
    try { await this.call({ op: 'close' }) } finally { this.w.terminate() }
  }
}

function opfsAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator.storage as any)?.getDirectory && typeof Worker !== 'undefined'
}

async function opfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await (navigator.storage as any).getDirectory()
  return await root.getDirectoryHandle(DIR, { create: true })
}

const fileName = (m: { id: string; ext: string }) => `${m.id}.${m.ext}.body`

/* ─── space ─────────────────────────────────────────────────────── */

/** Free space this site may use, in bytes (null when the browser does not say). */
export async function freeSpace(): Promise<number | null> {
  try {
    const e = await navigator.storage?.estimate?.()
    if (!e || !e.quota) return null
    return Math.max(0, e.quota - (e.usage || 0))
  } catch { return null }
}

/** Ask the browser to keep our storage when the disk runs low (no prompt in Chrome). */
export function keepStorage() {
  try { void (navigator.storage as any)?.persist?.() } catch { /* not offered */ }
}

/* ─── writing a take ────────────────────────────────────────────── */

export interface TakeInit { title: string; ref: string; ext: 'mp4' | 'webm'; mime: string; width: number; height: number }

/** Appends one recording's body to the device, with its state, as it is recorded. */
export class TakeWriter {
  meta: TakeMeta
  private opfs: OpfsWriter | null = null
  private queue: Promise<void> = Promise.resolve()
  private releaseLock: () => void = () => {}
  /** A write failed (usually: the disk is full). The recorder stops and keeps what it has. */
  onFail: ((e: Error & { quota?: boolean }) => void) | null = null
  failed: (Error & { quota?: boolean }) | null = null

  private constructor(meta: TakeMeta) { this.meta = meta }

  static async create(init: TakeInit): Promise<TakeWriter> {
    const id = typeof crypto !== 'undefined' && (crypto as any).randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    const meta: TakeMeta = {
      id, ...init, createdAt: Date.now(), updatedAt: Date.now(), durationSec: 0, state: 'recording', store: 'idb',
      split: { kind: 'pending', header: null, index: [], bodyBytes: 0, ends: {} },
    }
    const w = new TakeWriter(meta)
    if (opfsAvailable()) {
      try {
        const o = new OpfsWriter()
        await o.open(fileName(meta))
        w.opfs = o
        meta.store = 'opfs'
      } catch { w.opfs = null }
    }
    await putMeta(meta)
    w.releaseLock = holdLock(id)
    keepStorage()
    return w
  }

  /** New body bytes (already split) and the state that covers them. */
  append(parts: Uint8Array[], split: SplitState, durationSec: number) {
    const total = parts.reduce((n, p) => n + p.length, 0)
    const bytes = total ? join(parts, total) : null
    const state: SplitState = { ...split, index: split.index.slice(), ends: { ...split.ends } }
    this.queue = this.queue.then(async () => {
      if (this.failed) return
      // Bytes first, then the state that describes them: after a crash the
      // state may be one write behind the file, never ahead of it.
      if (bytes) {
        const at = this.written
        // Read the length first: the OPFS write transfers the buffer to the
        // worker, which leaves `bytes` empty (length 0) afterwards.
        const n = bytes.length
        if (this.opfs) await this.opfs.write(bytes, at)
        else await putChunk(this.meta.id, at, bytes)
        this.written += n
      }
      this.meta.split = state
      this.meta.durationSec = durationSec
      this.meta.updatedAt = Date.now()
      await putMeta(this.meta)
    }).catch((e) => {
      this.failed = e
      this.onFail?.(e)
    })
  }

  private written = 0

  setCover(cover: string) {
    this.meta.cover = cover
    this.queue = this.queue.then(() => putMeta(this.meta)).catch(() => {})
  }

  /** A chat line seen during the recording (kept with the next write). */
  addChat(line: TakeChat) {
    ;(this.meta.chat ||= []).push(line)
  }

  /** All bytes written: store the rebuilt header and mark it ready. */
  async finish(header: Uint8Array, durationSec: number): Promise<TakeMeta> {
    await this.queue
    if (this.opfs) { await this.opfs.close().catch(() => {}); this.opfs = null }
    this.meta.header = header
    this.meta.durationSec = durationSec
    this.meta.state = 'ready'
    this.meta.updatedAt = Date.now()
    await putMeta(this.meta)
    this.releaseLock()
    return this.meta
  }

  /** Nothing worth keeping: remove it. */
  async discard() {
    await this.queue.catch(() => {})
    if (this.opfs) { await this.opfs.close().catch(() => {}); this.opfs = null }
    this.releaseLock()
    await deleteTake(this.meta.id)
  }
}

function join(parts: Uint8Array[], total: number) {
  if (parts.length === 1) return parts[0]!.slice()
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

async function putChunk(id: string, start: number, bytes: Uint8Array) {
  const d = await db()
  if (!d) throw new Error('no storage')
  const tx = d.transaction('chunks', 'readwrite')
  tx.objectStore('chunks').put({ id, start, bytes })
  await done(tx)
}

function holdLock(id: string): () => void {
  let release: () => void = () => {}
  const locks = (typeof navigator !== 'undefined' && (navigator as any).locks) || null
  if (!locks) return release
  const p = new Promise<void>(r => { release = r })
  locks.request(LOCK(id), () => p).catch(() => {})
  return release
}

/** No tab is recording this take any more (it was closed or crashed). */
async function ownerGone(m: TakeMeta): Promise<boolean> {
  const locks = (typeof navigator !== 'undefined' && (navigator as any).locks) || null
  if (!locks) return Date.now() - m.updatedAt > 30_000
  return await locks.request(LOCK(m.id), { ifAvailable: true }, async (lock: unknown) => !!lock)
}

/* ─── reading, listing, removing ────────────────────────────────── */

function summary(t: TakeMeta): TakeSummary {
  return {
    id: t.id, title: t.title, ref: t.ref, ext: t.ext, createdAt: t.createdAt, durationSec: t.durationSec,
    bytes: (t.header?.length || 0) + t.split.bodyBytes, state: t.state, cover: t.cover, chatCount: t.chat?.length || 0,
  }
}

/**
 * Every finished take on this device, newest first. A take whose tab closed or
 * crashed mid-recording is finished here (header rebuilt from its saved state).
 */
export async function listTakes(): Promise<TakeSummary[]> {
  const out: TakeSummary[] = []
  for (const m of await allMeta()) {
    let t: TakeMeta | null = m
    if (t.state === 'recording') {
      if (!(await ownerGone(t))) continue // still being recorded in another tab
      t = await recoverTake(t)
      if (!t) continue
    }
    out.push(summary(t))
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

export async function takeSummary(id: string): Promise<TakeSummary | null> {
  const m = await getTake(id)
  return m && m.state === 'ready' ? summary(m) : null
}

async function recoverTake(m: TakeMeta): Promise<TakeMeta | null> {
  if (!m.split.bodyBytes) { await deleteTake(m.id); return null }
  m.header = new ContainerSplitter(m.split).buildHeader()
  m.state = 'ready'
  m.updatedAt = Date.now()
  await putMeta(m)
  return m
}

/** The finished file, header + body, backed by the device's storage (not memory). */
export async function takeFile(id: string): Promise<{ meta: TakeMeta; blob: Blob } | null> {
  const meta = await getTake(id)
  if (!meta || meta.state !== 'ready') return null
  let body: Blob
  if (meta.store === 'opfs') {
    const f = await (await (await opfsDir()).getFileHandle(fileName(meta))).getFile()
    body = f.slice(0, meta.split.bodyBytes)
  } else {
    const d = await db()
    const rows: { start: number; bytes: Uint8Array }[] = d
      ? await reqP(d.transaction('chunks').objectStore('chunks').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])))
      : []
    rows.sort((a, b) => a.start - b.start)
    body = new Blob(rows.map(r => r.bytes as BlobPart)).slice(0, meta.split.bodyBytes)
  }
  const type = meta.ext === 'mp4' ? 'video/mp4' : 'video/webm'
  return { meta, blob: new Blob([(meta.header || new Uint8Array(0)) as BlobPart, body], { type }) }
}

export async function deleteTake(id: string): Promise<void> {
  const m = await getTake(id)
  if (!m || m.store === 'opfs') {
    try { await (await opfsDir()).removeEntry(fileName(m || { id, ext: 'mp4' })) } catch { /* gone */ }
  }
  const d = await db()
  if (!d) return
  const tx = d.transaction(['meta', 'chunks'], 'readwrite')
  tx.objectStore('meta').delete(id)
  tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]))
  await done(tx)
}

/** A file name a person recognises: "Weekly sync · 21 Dec 2026, 4:30 PM.mp4". */
export function takeFileName(t: { title: string; ext: string }): string {
  const clean = t.title.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Recording'
  return `${clean}.${t.ext}`
}
