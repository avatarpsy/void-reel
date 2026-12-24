/**
 * Where each person goes on the recorded picture (pure; unit-tested).
 *
 *   1 person      full frame
 *   2-16 people   equal tiles (1:1 = side by side), the speaker ringed
 *   17+ people    the 16 who spoke most recently, the speaker always in
 *   screen share  the newest share on the stage, up to 4 cameras in a strip
 *                 on the right (the speaker first)
 *   pip           (recording alone) the screen full frame, the one camera as a
 *                 round-cornered picture in the bottom-right corner
 *
 * The caller decides WHO is in the picture (a webinar passes only the stage:
 * hosts and people publishing), in the order it wants, newest share first.
 *
 * Framework-free: the Studio recorder uses the same file
 * (openreel-video apps/web/src/record/core/recordingLayout.ts); keep the two identical.
 */

/** Columns x rows that make the biggest tiles of `aspect` in the area. */
function bestGrid(n: number, width: number, height: number, gap = 10, aspect = 16 / 9) {
  if (n <= 0 || width <= 0 || height <= 0) return { cols: 1, rows: 1, w: 0, h: 0 }
  let best = { cols: 1, rows: n, w: 0, h: 0 }
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const maxW = (width - gap * (cols - 1)) / cols
    const maxH = (height - gap * (rows - 1)) / rows
    if (maxW <= 0 || maxH <= 0) continue
    let w = maxW
    let h = w / aspect
    if (h > maxH) { h = maxH; w = h * aspect }
    if (w > best.w) best = { cols, rows, w, h }
  }
  return { ...best, w: Math.floor(best.w), h: Math.floor(best.h) }
}

export interface RecSource {
  key: string
  identity: string
  name: string
  isScreen: boolean
  isLocal?: boolean
  isHost?: boolean
}

export interface Rect { x: number; y: number; w: number; h: number }

export interface DrawItem {
  key: string
  rect: Rect
  role: 'full' | 'tile' | 'stage' | 'strip' | 'pip'
  /** The active speaker (ring). */
  speaking: boolean
}

export const MAX_TILES = 16
export const MAX_STRIP = 4
const GAP = 8

export function planRecording(
  sources: RecSource[],
  opts: { width: number; height: number; speakerIdentity?: string | null; recentSpeakers?: string[]; pip?: boolean },
): DrawItem[] {
  const { width: W, height: H } = opts
  const speaker = opts.speakerIdentity || null
  const recent = opts.recentSpeakers || []
  const rank = (s: RecSource) => {
    if (speaker && s.identity === speaker) return -2
    const i = recent.indexOf(s.identity)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  const screens = sources.filter(s => s.isScreen)
  const cams = sources.filter(s => !s.isScreen)

  if (!sources.length) return []

  if (screens.length) {
    const stage = screens[0]!
    const strip = [...cams].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_STRIP)
    if (!strip.length) return [{ key: stage.key, rect: { x: 0, y: 0, w: W, h: H }, role: 'full', speaking: false }]
    // Alone (or a portrait frame): the screen fills the frame, the camera floats in the corner.
    if ((opts.pip && strip.length === 1) || H > W) {
      const cam = strip[0]!
      const short = Math.min(W, H)
      const pw = Math.round(H > W ? short * 0.42 : W * 0.22)
      const ph = Math.round(H > W ? pw * 4 / 3 : pw * 9 / 16)
      const m = Math.round(short * 0.03)
      return [
        { key: stage.key, rect: { x: 0, y: 0, w: W, h: H }, role: 'full', speaking: false },
        { key: cam.key, rect: { x: W - pw - m, y: H - ph - m, w: pw, h: ph }, role: 'pip', speaking: false },
      ]
    }
    const stripW = Math.round(W * 0.2)
    const tileH = Math.round(stripW * 9 / 16)
    const stageRect = { x: 0, y: 0, w: W - stripW - GAP, h: H }
    const total = strip.length * tileH + (strip.length - 1) * GAP
    const top = Math.max(0, Math.round((H - total) / 2))
    return [
      { key: stage.key, rect: stageRect, role: 'stage', speaking: false },
      ...strip.map((s, i) => ({
        key: s.key,
        rect: { x: W - stripW, y: top + i * (tileH + GAP), w: stripW, h: tileH },
        role: 'strip' as const,
        speaking: !!speaker && s.identity === speaker,
      })),
    ]
  }

  if (cams.length === 1) {
    return [{ key: cams[0]!.key, rect: { x: 0, y: 0, w: W, h: H }, role: 'full', speaking: false }]
  }

  // Keep the join order on screen (tiles do not jump around), but when there
  // are too many, the ones who spoke most recently win the seats.
  let shown = cams
  if (cams.length > MAX_TILES) {
    const keep = new Set([...cams].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_TILES).map(s => s.key))
    shown = cams.filter(s => keep.has(s.key))
  }
  const n = shown.length
  const g = bestGrid(n, W, H, GAP)
  const rows = g.rows
  const cols = g.cols
  const gridH = rows * g.h + (rows - 1) * GAP
  const top = Math.round((H - gridH) / 2)
  const items: DrawItem[] = []
  for (let r = 0; r < rows; r++) {
    const inRow = Math.min(cols, n - r * cols)
    const rowW = inRow * g.w + (inRow - 1) * GAP
    const left = Math.round((W - rowW) / 2)
    for (let c = 0; c < inRow; c++) {
      const s = shown[r * cols + c]!
      items.push({
        key: s.key,
        rect: { x: left + c * (g.w + GAP), y: top + r * (g.h + GAP), w: g.w, h: g.h },
        role: 'tile',
        speaking: !!speaker && s.identity === speaker,
      })
    }
  }
  return items
}

export interface OutputFormat { width: number; height: number; fps: number; videoBitsPerSecond: number; audioBitsPerSecond: number }

/**
 * Output size and bitrate, fixed when recording starts (an encoder cannot change
 * size midway in MP4): 1080p with a screen (text stays sharp), 720p for cameras.
 * `aspect` (width / height, default 16:9) for a portrait or square frame.
 */
export function outputFormat(opts: { screenShare: boolean; aspect?: number }): OutputFormat {
  const hd = opts.screenShare
  const long = hd ? 1920 : 1280
  const a = opts.aspect && opts.aspect > 0 ? opts.aspect : 16 / 9
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const size = a >= 1 ? { width: long, height: even(long / a) } : { width: even(long * a), height: long }
  return { ...size, fps: 30, videoBitsPerSecond: hd ? 3_000_000 : 2_000_000, audioBitsPerSecond: 128_000 }
}

/** The best container this browser records: MP4 (H.264 + AAC) first, WebM after. */
export function pickMimeType(isSupported: (t: string) => boolean): { mimeType: string; ext: 'mp4' | 'webm' } | null {
  const mp4 = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.4d0028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4']
  for (const t of mp4) if (isSupported(t)) return { mimeType: t, ext: 'mp4' }
  const webm = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
  for (const t of webm) if (isSupported(t)) return { mimeType: t, ext: 'webm' }
  return null
}
