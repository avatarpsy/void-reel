import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContainerSplitter, readMoov } from './containerSplit'

const fx = (n: string) => new Uint8Array(readFileSync(join(__dirname, '__fixtures__', n)))

/** Feed in odd-sized pieces, as MediaRecorder blobs arrive. */
function run(bytes: Uint8Array, piece = 777) {
  const sp = new ContainerSplitter()
  const body: Uint8Array[] = []
  for (let o = 0; o < bytes.length; o += piece) body.push(...sp.push(bytes.subarray(o, o + piece)))
  body.push(...sp.flush())
  const bodyLen = body.reduce((n, b) => n + b.length, 0)
  return { sp, body, bodyLen }
}

const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!
const type = (b: Uint8Array, o: number) => String.fromCharCode(...b.subarray(o + 4, o + 8))
function topBoxes(b: Uint8Array) {
  const out: string[] = []
  for (let o = 0; o + 8 <= b.length;) { out.push(type(b, o)); o += u32(b, o) }
  return out
}

describe('fragmented MP4', () => {
  const src = fx('tiny-frag.mp4')

  it('keeps every moof/mdat byte in the body and indexes each fragment', () => {
    const { sp, body, bodyLen } = run(src)
    expect(sp.state.kind).toBe('fmp4')
    expect(sp.state.index.length).toBe(3) // 3 s at one keyframe a second
    // ffmpeg ends with an mfra (absolute offsets): dropped on purpose.
    let mfra = 0
    for (let o = 0; o + 8 <= src.length; o += u32(src, o)) if (type(src, o) === 'mfra') mfra = u32(src, o)
    expect(bodyLen).toBe(src.length - sp.state.header!.length - mfra)
    expect(sp.state.index.reduce((n, f) => n + f.size, 0)).toBe(bodyLen)
    expect(topBoxes(body[0]!)[0]).toBe('moof')
  })

  it('writes the real duration, a mehd and a sidx into the header', () => {
    const { sp, body } = run(src, 4096)
    const h = sp.buildHeader()
    expect(topBoxes(h)).toEqual(['ftyp', 'moov', 'sidx'])
    const file = new Uint8Array(h.length + body.reduce((n, b) => n + b.length, 0))
    file.set(h, 0)
    let o = h.length
    for (const b of body) { file.set(b, o); o += b.length }
    // mvhd duration ≈ 3 s in the movie timescale
    const moovAt = topBoxes(h).indexOf('moov')
    let at = 0
    for (let i = 0; i < moovAt; i++) at += u32(h, at)
    const moov = h.subarray(at, at + u32(h, at))
    const info = readMoov(moov)
    const mvhd = 8 + 8 // moov header + mvhd header
    const v = moov[mvhd]
    const dur = v === 1 ? u32(moov, mvhd + 24) * 2 ** 32 + u32(moov, mvhd + 28) : u32(moov, mvhd + 16)
    expect(dur / info.movieTimescale).toBeGreaterThan(2.8)
    expect(dur / info.movieTimescale).toBeLessThan(3.2)
    expect(String.fromCharCode(...moov)).toContain('mehd')
    // sidx: one reference per fragment, sizes walk exactly from moof to moof
    const sidx = h.subarray(at + moov.length)
    expect(type(sidx, 0)).toBe('sidx')
    const count = (sidx[38]! << 8) | sidx[39]!
    expect(count).toBe(sp.state.index.length)
    let pos = h.length
    for (let i = 0; i < count; i++) {
      expect(type(file, pos)).toBe('moof')
      pos += u32(sidx, 40 + i * 12) & 0x7fffffff
    }
    expect(pos).toBe(file.length)
  })

  it('rebuilds the same header from saved state (crash recovery)', () => {
    const { sp } = run(src)
    const again = new ContainerSplitter(JSON.parse(JSON.stringify({ ...sp.state, header: Array.from(sp.state.header!) }), (k, val) => (k === 'header' ? Uint8Array.from(val) : val)))
    expect(Array.from(again.buildHeader())).toEqual(Array.from(sp.buildHeader()))
  })

  it('passes a non-fragmented MP4 through untouched', () => {
    const moov = new Uint8Array([0, 0, 0, 16, ...'moov'.split('').map(c => c.charCodeAt(0)), 0, 0, 0, 8, ...'free'.split('').map(c => c.charCodeAt(0))])
    const ftyp = new Uint8Array([0, 0, 0, 12, ...'ftypisom'.split('').map(c => c.charCodeAt(0))])
    const mdat = new Uint8Array([0, 0, 0, 12, ...'mdat'.split('').map(c => c.charCodeAt(0)), 1, 2, 3, 4])
    const all = new Uint8Array([...ftyp, ...moov, ...mdat])
    const { sp, bodyLen } = run(all, 5)
    expect(sp.state.kind).toBe('raw')
    expect(bodyLen).toBe(all.length)
    expect(sp.buildHeader().length).toBe(0)
  })
})

describe('WebM', () => {
  const src = fx('tiny-live.webm')

  it('splits header from clusters and adds Duration + Cues', () => {
    const { sp, bodyLen } = run(src, 1000)
    expect(sp.state.kind).toBe('webm')
    expect(sp.state.index.length).toBeGreaterThanOrEqual(3)
    expect(sp.state.index[0]!.offset).toBe(0)
    expect(sp.state.index.reduce((n, f) => n + f.size, 0)).toBe(bodyLen)
    expect(Number(sp.state.ends.last)).toBeGreaterThan(2800)
    const h = sp.buildHeader()
    const hex = Array.from(h, b => b.toString(16).padStart(2, '0')).join('')
    expect(hex).toContain('1c53bb6b') // Cues
    expect(hex).toContain('4489') // Duration
    expect(hex).not.toContain('1f43b675') // no cluster in the header
  })

  it('cue positions land on cluster ids', () => {
    const { sp, body } = run(src, 3000)
    const h = sp.buildHeader()
    const file = new Uint8Array(h.length + body.reduce((n, b) => n + b.length, 0))
    file.set(h, 0)
    let o = h.length
    for (const b of body) { file.set(b, o); o += b.length }
    const segData = 0 + (h.indexOf(0x18) >= 0 ? 0 : 0)
    // EBML header length + 12-byte Segment head = segment data start
    const ebmlLen = 4 + 1 + h[4]! - 0x80 // 1-byte size in ffmpeg output
    const start = ebmlLen + 12 + segData
    for (const f of sp.state.index) {
      const at = start + (h.length - start) + f.offset
      expect(Array.from(file.subarray(at, at + 4))).toEqual([0x1f, 0x43, 0xb6, 0x75])
    }
  })
})
