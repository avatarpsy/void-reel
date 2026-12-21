/**
 * Splits a MediaRecorder byte stream into a small HEADER and a streamable BODY,
 * and rebuilds the header at the end with what a player needs to know the
 * length and seek (pure, no DOM; unit-tested).
 *
 * Why: MediaRecorder writes its header first, before it knows how long the
 * recording is. Chrome's MP4 is fragmented with a zero duration and no index;
 * WebM has no Duration and no Cues. Played from a link, such files show no
 * length and seek badly (Safari often refuses). The BODY is written to the
 * device as it is recorded (localTakes.ts) and, on Stop (or after a crash,
 * from the saved state), the header is rebuilt and put in front of it: the
 * finished file plays and seeks everywhere, and nothing is re-encoded.
 *
 * Framework-free: the Studio recorder uses the same file
 * (openreel-video apps/web/src/record/core/containerSplit.ts); keep the two identical.
 *
 *   fMP4  header = ftyp + moov (durations patched, mehd added) + sidx (one
 *         entry per fragment). body = moof/mdat pairs as recorded; a trailing
 *         mfra/sidx from the browser is dropped (its offsets would be wrong).
 *   WebM  header = EBML + Segment(unknown size) + Info (Duration added) +
 *         Tracks + Cues (one point per cluster). body = the Clusters.
 *   raw   anything else (a non-fragmented MP4, as some Safari builds write):
 *         passed through untouched, empty header.
 */

export type ContainerKind = 'pending' | 'fmp4' | 'webm' | 'raw'

export interface FragmentEntry {
  /** Byte offset of the fragment / cluster inside the BODY. */
  offset: number
  /** Bytes (fMP4: moof + mdat + anything until the next moof). */
  size: number
  /** fMP4: decode time of the reference track (its timescale). WebM: cluster time (ms). */
  time: number
  /** fMP4: duration in the reference track's timescale. WebM: unused (0). */
  duration: number
}

/** Everything needed to rebuild the header later (also after a crash). */
export interface SplitState {
  kind: ContainerKind
  /** The original header bytes as the browser wrote them. */
  header: Uint8Array | null
  index: FragmentEntry[]
  bodyBytes: number
  /** fMP4: per-track decode end (track id -> ticks). WebM: last block time in ms. */
  ends: Record<string, number>
}

const enc = (s: string) => Array.from(s, c => c.charCodeAt(0))
const typeAt = (b: Uint8Array, o: number) => String.fromCharCode(b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!)

function u32(b: Uint8Array, o: number) { return ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]! }
function u64(b: Uint8Array, o: number) { return u32(b, o) * 0x100000000 + u32(b, o + 4) }
function w32(b: Uint8Array, o: number, v: number) { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255 }
function w64(b: Uint8Array, o: number, v: number) { w32(b, o, Math.floor(v / 0x100000000)); w32(b, o + 4, v >>> 0) }

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

/** Top-level-style box header at `o`: [size, headerLen] or null when not all of it is here. */
function boxAt(b: Uint8Array, o: number, end = b.length): [number, number] | null {
  if (end - o < 8) return null
  const s = u32(b, o)
  if (s === 1) {
    if (end - o < 16) return null
    return [u64(b, o + 8), 16]
  }
  return [s, 8]
}

function* children(b: Uint8Array, start: number, end: number): Generator<{ o: number; size: number; type: string; body: number }> {
  let o = start
  while (o + 8 <= end) {
    const h = boxAt(b, o, end)
    if (!h) return
    const size = h[0] === 0 ? end - o : h[0]
    if (size < 8 || o + size > end) return
    yield { o, size, type: typeAt(b, o), body: o + h[1] }
    o += size
  }
}

function find(b: Uint8Array, start: number, end: number, type: string) {
  for (const c of children(b, start, end)) if (c.type === type) return c
  return null
}

/* ─── fMP4 ──────────────────────────────────────────────────────── */

interface Mp4Track { id: number; timescale: number; handler: string; defaultDuration: number }

interface Mp4Info { movieTimescale: number; tracks: Mp4Track[]; fragmented: boolean }

export function readMoov(moov: Uint8Array): Mp4Info {
  const info: Mp4Info = { movieTimescale: 1000, tracks: [], fragmented: false }
  const mvhd = find(moov, 8, moov.length, 'mvhd')
  if (mvhd) info.movieTimescale = u32(moov, mvhd.body + (moov[mvhd.body] === 1 ? 20 : 12)) || 1000
  const trexDefaults = new Map<number, number>()
  const mvex = find(moov, 8, moov.length, 'mvex')
  if (mvex) {
    info.fragmented = true
    for (const c of children(moov, mvex.body, mvex.o + mvex.size)) {
      if (c.type === 'trex') trexDefaults.set(u32(moov, c.body + 4), u32(moov, c.body + 12))
    }
  }
  for (const trak of children(moov, 8, moov.length)) {
    if (trak.type !== 'trak') continue
    const end = trak.o + trak.size
    const tkhd = find(moov, trak.body, end, 'tkhd')
    const mdia = find(moov, trak.body, end, 'mdia')
    if (!tkhd || !mdia) continue
    const id = u32(moov, tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12))
    const mdhd = find(moov, mdia.body, mdia.o + mdia.size, 'mdhd')
    const hdlr = find(moov, mdia.body, mdia.o + mdia.size, 'hdlr')
    const timescale = mdhd ? u32(moov, mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12)) : 1000
    const handler = hdlr ? typeAt(moov, hdlr.body + 4) : ''
    info.tracks.push({ id, timescale: timescale || 1000, handler, defaultDuration: trexDefaults.get(id) || 0 })
  }
  return info
}

/** Per track in one moof: decode start and summed sample durations. */
export function readMoof(moof: Uint8Array, tracks: Mp4Track[]): Map<number, { start: number; duration: number }> {
  const out = new Map<number, { start: number; duration: number }>()
  for (const traf of children(moof, 8, moof.length)) {
    if (traf.type !== 'traf') continue
    const end = traf.o + traf.size
    let id = 0
    let defDur = 0
    let start = 0
    let duration = 0
    for (const c of children(moof, traf.body, end)) {
      if (c.type === 'tfhd') {
        const flags = u32(moof, c.body) & 0xffffff
        id = u32(moof, c.body + 4)
        let p = c.body + 8
        if (flags & 0x01) p += 8
        if (flags & 0x02) p += 4
        defDur = flags & 0x08 ? u32(moof, p) : (tracks.find(t => t.id === id)?.defaultDuration || 0)
      } else if (c.type === 'tfdt') {
        start = moof[c.body] === 1 ? u64(moof, c.body + 4) : u32(moof, c.body + 4)
      } else if (c.type === 'trun') {
        const flags = u32(moof, c.body) & 0xffffff
        const count = u32(moof, c.body + 4)
        let p = c.body + 8
        if (flags & 0x001) p += 4
        if (flags & 0x004) p += 4
        const per = ((flags & 0x100) ? 4 : 0) + ((flags & 0x200) ? 4 : 0) + ((flags & 0x400) ? 4 : 0) + ((flags & 0x800) ? 4 : 0)
        if (flags & 0x100) {
          for (let i = 0; i < count; i++) duration += u32(moof, p + i * per)
        } else {
          duration += count * defDur
        }
      }
    }
    if (id) {
      const prev = out.get(id)
      out.set(id, prev ? { start: Math.min(prev.start, start), duration: prev.duration + duration } : { start, duration })
    }
  }
  return out
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length)
  w32(out, 0, out.length)
  out.set(enc(type), 4)
  out.set(payload, 8)
  return out
}

/** The reference track for the index: video when there is one. */
function refTrack(info: Mp4Info): Mp4Track | undefined {
  return info.tracks.find(t => t.handler === 'vide') || info.tracks[0]
}

/** ftyp + moov with real durations (+ mehd) + sidx over every fragment. */
export function buildMp4Header(state: SplitState): Uint8Array {
  const src = state.header!
  const parts: Uint8Array[] = []
  let moov: Uint8Array | null = null
  for (const c of children(src, 0, src.length)) {
    if (c.type === 'moov') moov = src.slice(c.o, c.o + c.size)
    else parts.push(src.slice(c.o, c.o + c.size))
  }
  if (!moov) return src
  const info = readMoov(moov)
  const ticks = (t: Mp4Track) => Number(state.ends[String(t.id)] || 0)
  const movieDur = Math.max(0, ...info.tracks.map(t => Math.round(ticks(t) / t.timescale * info.movieTimescale)))

  const setDur = (b: Uint8Array, body: number, v0off: number, v1off: number, v: number) => {
    if (b[body] === 1) w64(b, body + v1off, v)
    else w32(b, body + v0off, Math.min(v, 0xffffffff))
  }
  const mvhd = find(moov, 8, moov.length, 'mvhd')
  if (mvhd) setDur(moov, mvhd.body, 16, 24, movieDur)
  for (const trak of children(moov, 8, moov.length)) {
    if (trak.type !== 'trak') continue
    const end = trak.o + trak.size
    const tkhd = find(moov, trak.body, end, 'tkhd')
    const mdia = find(moov, trak.body, end, 'mdia')
    if (!tkhd || !mdia) continue
    const id = u32(moov, tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12))
    const t = info.tracks.find(x => x.id === id)
    if (!t) continue
    setDur(moov, tkhd.body, 20, 28, Math.round(ticks(t) / t.timescale * info.movieTimescale))
    const mdhd = find(moov, mdia.body, mdia.o + mdia.size, 'mdhd')
    if (mdhd) setDur(moov, mdhd.body, 16, 24, ticks(t))
  }

  // mehd (fragment_duration) inside mvex: patch, or insert one.
  const mvex = find(moov, 8, moov.length, 'mvex')
  if (mvex) {
    const mehd = find(moov, mvex.body, mvex.o + mvex.size, 'mehd')
    if (mehd) {
      setDur(moov, mehd.body, 4, 4, movieDur)
    } else {
      const p = new Uint8Array(12)
      p[0] = 1
      w64(p, 4, movieDur)
      const mehdBox = box('mehd', p)
      const grown = new Uint8Array(moov.length + mehdBox.length)
      grown.set(moov.subarray(0, mvex.body), 0)
      grown.set(mehdBox, mvex.body)
      grown.set(moov.subarray(mvex.body), mvex.body + mehdBox.length)
      w32(grown, 0, grown.length)
      w32(grown, mvex.o, mvex.size + mehdBox.length)
      moov = grown
    }
  }
  parts.push(moov)

  const ref = refTrack(info)
  if (ref && state.index.length) {
    const n = state.index.length
    const p = new Uint8Array(4 + 4 + 4 + 8 + 8 + 2 + 2 + n * 12)
    p[0] = 1 // version 1: 64-bit times
    w32(p, 4, ref.id)
    w32(p, 8, ref.timescale)
    w64(p, 12, state.index[0]!.time)
    w64(p, 20, 0) // first fragment follows the sidx directly
    p[30] = (n >> 8) & 255
    p[31] = n & 255
    for (let i = 0; i < n; i++) {
      const f = state.index[i]!
      const o = 32 + i * 12
      w32(p, o, f.size & 0x7fffffff)
      w32(p, o + 4, Math.min(f.duration, 0xffffffff))
      w32(p, o + 8, 0x90000000) // starts_with_SAP=1, SAP_type=1
    }
    if (n <= 0xffff) parts.push(box('sidx', p))
  }
  return concat(parts)
}

/* ─── EBML / WebM ───────────────────────────────────────────────── */

const ID = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Info: 0x1549a966, Tracks: 0x1654ae6b,
  Cues: 0x1c53bb6b, Cluster: 0x1f43b675, Tags: 0x1254c367, Chapters: 0x1043a770, Attachments: 0x1941a469,
  Void: 0xec, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, TimecodeScale: 0x2ad7b1,
  Duration: 0x4489, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83,
  CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1,
}
const LEVEL1 = new Set([ID.SeekHead, ID.Info, ID.Tracks, ID.Cues, ID.Cluster, ID.Tags, ID.Chapters, ID.Attachments, ID.Void])

/** EBML id at o: [id, length] (marker bits kept). */
function ebmlId(b: Uint8Array, o: number, end: number): [number, number] | null {
  if (o >= end) return null
  const first = b[o]!
  const len = first & 0x80 ? 1 : first & 0x40 ? 2 : first & 0x20 ? 3 : first & 0x10 ? 4 : 0
  if (!len || o + len > end) return null
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + b[o + i]!
  return [v, len]
}

/** EBML size at o: [size (-1 = unknown), length]. */
function ebmlSize(b: Uint8Array, o: number, end: number): [number, number] | null {
  if (o >= end) return null
  const first = b[o]!
  let len = 1
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++
  if (len > 8 || o + len > end) return null
  let v = first & (0xff >> len)
  let allOnes = v === (0xff >> len)
  for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]!; if (b[o + i] !== 0xff) allOnes = false }
  return [allOnes ? -1 : v, len]
}

function ebmlHead(b: Uint8Array, o: number, end: number): { id: number; size: number; head: number } | null {
  const i = ebmlId(b, o, end)
  if (!i) return null
  const s = ebmlSize(b, o + i[1], end)
  if (!s) return null
  return { id: i[0], size: s[0], head: i[1] + s[1] }
}

function idBytes(id: number): number[] {
  const out: number[] = []
  let v = id
  while (v > 0) { out.unshift(v & 255); v = Math.floor(v / 256) }
  return out
}

function el(id: number, payload: Uint8Array | number[]): Uint8Array {
  const p = payload instanceof Uint8Array ? payload : Uint8Array.from(payload)
  const ib = idBytes(id)
  // 8-byte size: fixed width keeps every offset predictable.
  const out = new Uint8Array(ib.length + 8 + p.length)
  out.set(ib, 0)
  out[ib.length] = 0x01
  let v = p.length
  for (let i = 7; i >= 1; i--) { out[ib.length + i] = v & 255; v = Math.floor(v / 256) }
  out.set(p, ib.length + 8)
  return out
}

function uintBytes(v: number, width = 8): number[] {
  const out = new Array(width).fill(0)
  let x = v
  for (let i = width - 1; i >= 0; i--) { out[i] = x % 256; x = Math.floor(x / 256) }
  return out
}

function readUint(b: Uint8Array, o: number, n: number) { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]!; return v }

function float64(v: number): number[] {
  const dv = new DataView(new ArrayBuffer(8))
  dv.setFloat64(0, v)
  return Array.from(new Uint8Array(dv.buffer))
}

/** Video track number and timecode scale from the original WebM header. */
function readWebmHeader(h: Uint8Array): { videoTrack: number; scale: number; level1: Array<{ id: number; bytes: Uint8Array }> } {
  let videoTrack = 1
  let scale = 1_000_000
  const level1: Array<{ id: number; bytes: Uint8Array }> = []
  let o = 0
  const ebml = ebmlHead(h, 0, h.length)
  if (ebml) o = ebml.head + ebml.size
  const seg = ebmlHead(h, o, h.length)
  if (!seg) return { videoTrack, scale, level1 }
  o += seg.head
  while (o < h.length) {
    const e = ebmlHead(h, o, h.length)
    if (!e || e.size < 0) break
    const bytes = h.slice(o, o + e.head + e.size)
    level1.push({ id: e.id, bytes })
    if (e.id === ID.Info) {
      for (let p = e.head; p < bytes.length;) {
        const c = ebmlHead(bytes, p, bytes.length); if (!c || c.size < 0) break
        if (c.id === ID.TimecodeScale) scale = readUint(bytes, p + c.head, c.size)
        p += c.head + c.size
      }
    } else if (e.id === ID.Tracks) {
      for (let p = e.head; p < bytes.length;) {
        const t = ebmlHead(bytes, p, bytes.length); if (!t || t.size < 0) break
        if (t.id === ID.TrackEntry) {
          let num = 0; let type = 0
          for (let q = p + t.head; q < p + t.head + t.size;) {
            const c = ebmlHead(bytes, q, bytes.length); if (!c || c.size < 0) break
            if (c.id === ID.TrackNumber) num = readUint(bytes, q + c.head, c.size)
            if (c.id === ID.TrackType) type = readUint(bytes, q + c.head, c.size)
            q += c.head + c.size
          }
          if (type === 1 && num) { videoTrack = num; break }
        }
        p += t.head + t.size
      }
    }
    o += e.head + e.size
  }
  return { videoTrack, scale: scale || 1_000_000, level1 }
}

export function buildWebmHeader(state: SplitState): Uint8Array {
  const h = state.header!
  const ebml = ebmlHead(h, 0, h.length)
  if (!ebml) return h
  const ebmlBytes = h.slice(0, ebml.head + ebml.size)
  const { videoTrack, scale, level1 } = readWebmHeader(h)
  // Block times are in TimecodeScale units already (ms at the usual 1e6 ns);
  // add about one frame so the last frame is inside the duration.
  const durationTicks = Number(state.ends.last || 0) + Math.round(33_000_000 / scale)

  const keep: Uint8Array[] = []
  for (const e of level1) {
    if (e.id === ID.SeekHead || e.id === ID.Void || e.id === ID.Cues) continue
    if (e.id === ID.Info) {
      const head = ebmlHead(e.bytes, 0, e.bytes.length)!
      const kids: Uint8Array[] = []
      for (let p = head.head; p < e.bytes.length;) {
        const c = ebmlHead(e.bytes, p, e.bytes.length); if (!c || c.size < 0) break
        if (c.id !== ID.Duration) kids.push(e.bytes.slice(p, p + c.head + c.size))
        p += c.head + c.size
      }
      kids.push(el(ID.Duration, float64(durationTicks)))
      keep.push(el(ID.Info, concat(kids)))
    } else {
      keep.push(e.bytes)
    }
  }
  const before = concat(keep)
  // Cue positions are relative to the Segment's data start; Cues sit right
  // before the first cluster, so every position shifts by before + cues.
  const point = (f: FragmentEntry, pos: number) => el(ID.CuePoint, concat([
    el(ID.CueTime, uintBytes(Math.round(f.time))),
    el(ID.CueTrackPositions, concat([el(ID.CueTrack, uintBytes(videoTrack, 1)), el(ID.CueClusterPosition, uintBytes(pos))])),
  ]))
  const pointLen = point({ offset: 0, size: 0, time: 0, duration: 0 }, 0).length
  const cuesLen = state.index.length ? 4 + 8 + pointLen * state.index.length : 0
  const cues = state.index.length
    ? el(ID.Cues, concat(state.index.map(f => point(f, before.length + cuesLen + f.offset))))
    : new Uint8Array(0)
  if (cues.length !== cuesLen) throw new Error('cues length mismatch')
  const segHead = Uint8Array.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
  return concat([ebmlBytes, segHead, before, cues])
}

/* ─── streaming splitter ────────────────────────────────────────── */

export class ContainerSplitter {
  state: SplitState
  private buf: Uint8Array = new Uint8Array(0)
  private mp4: Mp4Info | null = null
  /** WebM: inside an unknown-size cluster. */
  private inCluster = false
  private clusterTime = 0

  constructor(state?: SplitState) {
    this.state = state
      ? { ...state, index: state.index.slice(), ends: { ...state.ends } }
      : { kind: 'pending', header: null, index: [], bodyBytes: 0, ends: {} }
    if (this.state.kind === 'fmp4' && this.state.header) {
      const moov = find(this.state.header, 0, this.state.header.length, 'moov')
      if (moov) this.mp4 = readMoov(this.state.header.slice(moov.o, moov.o + moov.size))
    }
  }

  /** Feed recorder bytes; returns body bytes that may be uploaded now. */
  push(chunk: Uint8Array): Uint8Array[] {
    if (!chunk.length) return []
    this.buf = this.buf.length ? concat([this.buf, chunk]) : chunk
    const out: Uint8Array[] = []
    for (;;) {
      const before = this.buf.length
      const piece = this.step()
      if (piece) out.push(piece)
      if (this.buf.length === before && !piece) break
    }
    return out
  }

  /** End of stream: whatever is left is body (or header for an odd tiny file). */
  flush(): Uint8Array[] {
    const rest = this.buf
    this.buf = new Uint8Array(0)
    if (!rest.length) return []
    if (this.state.kind === 'pending') this.state.kind = 'raw'
    if (this.state.kind === 'fmp4') {
      // A partial box at the very end would confuse players: drop it.
      return []
    }
    return [this.emit(rest)]
  }

  /** The header to send on finish (empty for raw). */
  buildHeader(): Uint8Array {
    if (this.state.kind === 'fmp4' && this.state.header) return buildMp4Header(this.state)
    if (this.state.kind === 'webm' && this.state.header) return buildWebmHeader(this.state)
    return new Uint8Array(0)
  }

  private emit(bytes: Uint8Array): Uint8Array {
    this.state.bodyBytes += bytes.length
    return bytes
  }

  private take(n: number): Uint8Array {
    const head = this.buf.slice(0, n)
    this.buf = this.buf.slice(n)
    return head
  }

  private step(): Uint8Array | null {
    const b = this.buf
    const s = this.state
    if (s.kind === 'pending') {
      if (b.length < 8) return null
      if (u32(b, 0) === ID.EBML) { s.kind = 'webm'; s.header = new Uint8Array(0); return null }
      if (typeAt(b, 0) === 'ftyp') { s.kind = 'fmp4'; s.header = new Uint8Array(0); return null }
      s.kind = 'raw'
      return null
    }
    if (s.kind === 'raw') return b.length ? this.emit(this.take(b.length)) : null
    if (s.kind === 'fmp4') return this.stepMp4()
    return this.stepWebm()
  }

  private stepMp4(): Uint8Array | null {
    const h = boxAt(this.buf, 0)
    if (!h) return null
    const [size] = h
    if (size === 0 || size < 8) {
      // An open-ended box: we cannot index it, pass the rest through as is.
      if (!this.mp4) { this.toRaw(); return null }
      return this.emit(this.take(this.buf.length))
    }
    if (this.buf.length < size) return null
    const type = typeAt(this.buf, 0)
    const bytes = this.take(size)
    const s = this.state
    if (!this.mp4) {
      // Still in the header.
      s.header = concat([s.header || new Uint8Array(0), bytes])
      if (type === 'moov') {
        this.mp4 = readMoov(bytes)
        if (!this.mp4.fragmented) {
          // A plain MP4 that happens to have moov first: no fragments to index.
          const all = s.header
          s.kind = 'raw'
          s.header = null
          return this.emit(all)
        }
      } else if (type === 'mdat' || type === 'moof') {
        this.toRaw()
        const all = s.header
        s.header = null
        return this.emit(all)
      }
      return null
    }
    if (type === 'mfra' || type === 'sidx') return null // offsets would be wrong after our header
    if (type === 'moof') {
      const per = readMoof(bytes, this.mp4.tracks)
      const ref = refTrack(this.mp4)
      const r = ref ? per.get(ref.id) : undefined
      for (const [id, v] of per) s.ends[String(id)] = Math.max(Number(s.ends[String(id)] || 0), v.start + v.duration)
      s.index.push({ offset: s.bodyBytes, size: bytes.length, time: r?.start ?? 0, duration: r?.duration ?? 0 })
    } else if (s.index.length) {
      s.index[s.index.length - 1]!.size += bytes.length
    }
    return this.emit(bytes)
  }

  private toRaw() {
    this.state.kind = 'raw'
  }

  private stepWebm(): Uint8Array | null {
    const s = this.state
    const b = this.buf
    const e = ebmlHead(b, 0, b.length)
    if (!e) return null
    if (!s.index.length && !this.inCluster && e.id !== ID.Cluster) {
      // Header part: EBML, the Segment's own head, then level-1 elements.
      if (e.id === ID.Segment) {
        s.header = concat([s.header!, this.take(e.head)])
        return null
      }
      if (e.size < 0) { this.toRawWithHeader(); return null }
      if (b.length < e.head + e.size) return null
      s.header = concat([s.header!, this.take(e.head + e.size)])
      return null
    }
    if (e.id === ID.Cluster) {
      this.inCluster = e.size < 0
      if (e.size >= 0) {
        if (b.length < e.head + e.size) return null
        const bytes = this.take(e.head + e.size)
        this.indexCluster(bytes, e.head, bytes.length)
        return this.emit(bytes)
      }
      this.clusterTime = 0
      s.index.push({ offset: s.bodyBytes, size: 0, time: 0, duration: 0 })
      const head = this.take(e.head)
      s.index[s.index.length - 1]!.size += head.length
      return this.emit(head)
    }
    if (this.inCluster && !LEVEL1.has(e.id) && e.id !== ID.Segment && e.id !== ID.EBML) {
      if (e.size < 0) { return this.emit(this.take(b.length)) }
      if (b.length < e.head + e.size) return null
      const bytes = this.take(e.head + e.size)
      this.noteClusterChild(bytes, e.id, e.head)
      s.index[s.index.length - 1]!.size += bytes.length
      return this.emit(bytes)
    }
    // Any other level-1 element after the clusters (Cues, Tags, Void): drop it.
    this.inCluster = false
    if (e.size < 0) { this.take(b.length); return null }
    if (b.length < e.head + e.size) return null
    this.take(e.head + e.size)
    return null
  }

  private toRawWithHeader() {
    // Not a layout we can rebuild: send what we held as body, carry on raw.
    const held = this.state.header || new Uint8Array(0)
    this.state.kind = 'raw'
    this.state.header = null
    this.buf = concat([held, this.buf])
  }

  private indexCluster(bytes: Uint8Array, head: number, end: number) {
    this.clusterTime = 0
    this.state.index.push({ offset: this.state.bodyBytes, size: bytes.length, time: 0, duration: 0 })
    for (let p = head; p < end;) {
      const c = ebmlHead(bytes, p, end); if (!c || c.size < 0) break
      this.noteClusterChild(bytes.subarray(p, p + c.head + c.size), c.id, c.head)
      p += c.head + c.size
    }
  }

  private noteClusterChild(bytes: Uint8Array, id: number, head: number) {
    const s = this.state
    if (id === ID.Timecode) {
      this.clusterTime = readUint(bytes, head, bytes.length - head)
      s.index[s.index.length - 1]!.time = this.clusterTime
    } else if (id === ID.SimpleBlock || id === ID.BlockGroup) {
      let p = head
      if (id === ID.BlockGroup) {
        const blk = ebmlHead(bytes, p, bytes.length)
        if (!blk || blk.id !== ID.Block) return
        p += blk.head
      }
      const track = ebmlSize(bytes, p, bytes.length)
      if (!track || p + track[1] + 2 > bytes.length) return
      let rel = (bytes[p + track[1]]! << 8) | bytes[p + track[1] + 1]!
      if (rel & 0x8000) rel -= 0x10000
      const t = this.clusterTime + rel
      if (t > Number(s.ends.last || 0)) s.ends.last = t
    }
  }
}
