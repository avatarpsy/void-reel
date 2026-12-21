/**
 * Draws the call (or one person and their screen) onto one canvas and mixes
 * every voice into one audio track: the two tracks the recorder records.
 *
 * Background tabs: Chrome throttles timers and stops painting hidden tabs, so
 *   - the clock is a Worker posting ticks (worker timers keep their rate),
 *   - frames come from MediaStreamTrackProcessor where the browser has it
 *     (Chrome, Edge: reads every frame of a track, visible or not), else from
 *     a muted <video> per track,
 *   - the canvas track is captureStream(0) + requestFrame() on each tick, so a
 *     frame goes out on every tick even when nothing on the page repaints.
 *
 * Framework-free: the Studio recorder uses the same file
 * (openreel-video apps/web/src/record/core/compositor.ts); keep the two identical.
 */
import { planRecording, type DrawItem, type RecSource } from './recordingLayout'

export interface LiveSource extends RecSource {
  video?: MediaStreamTrack | null
  /** Voices: the mic, and a shared tab's sound. */
  audio?: MediaStreamTrack[]
  micMuted?: boolean
  avatarUrl?: string
}

const COLORS = ['#7c3aed', '#2563eb', '#0d9488', '#c026d3', '#ea580c', '#4f46e5', '#0891b2', '#be185d']
const BG = '#050616'
const TILE = '#11152a'
const ACCENT = '#8b5cf6'
const MIC_OFF_D = 'M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3L3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.55-.9l4.17 4.18L21 19.73 4.27 3z'
const SCREEN_D = 'M21 3H3c-1.11 0-2 .89-2 2v14c0 1.11.89 2 2 2h18c1.11 0 2-.89 2-2V5c0-1.11-.89-2-2-2zm0 16.02H3V4.98h18v14.04zM10 12H8l4-4 4 4h-2v4h-4v-4z'
const paths: Record<string, Path2D> = {}
const path = (d: string) => (paths[d] ||= new Path2D(d))

function colorOf(name: string) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = name.charCodeAt(i) + ((h << 5) - h)
  return COLORS[Math.abs(h) % COLORS.length]!
}
function initials(name: string) {
  return (name || '').split(/\s+/).filter(Boolean).map(w => w[0]).join('').toUpperCase().slice(0, 2) || '?'
}

/** The newest frame of one track. */
interface FrameSource {
  track: MediaStreamTrack
  /** Something drawImage takes, with its size. */
  current(): { image: CanvasImageSource; w: number; h: number } | null
  close(): void
}

function processorSource(track: MediaStreamTrack): FrameSource | null {
  const MSTP = (globalThis as any).MediaStreamTrackProcessor
  if (!MSTP) return null
  let latest: any = null
  let stopped = false
  const clone = track.clone()
  let reader: any
  try { reader = new MSTP({ track: clone }).readable.getReader() } catch { clone.stop(); return null }
  ;(async () => {
    // After close() the loop keeps draining until the stream ends, closing every
    // frame still queued (a cancel would leave those to the garbage collector).
    for (;;) {
      let r: any
      try { r = await reader.read() } catch { break }
      if (r.done) break
      if (stopped) { r.value?.close(); continue }
      latest?.close()
      latest = r.value
    }
  })()
  return {
    track,
    current: () => (latest ? { image: latest, w: latest.displayWidth, h: latest.displayHeight } : null),
    close: () => {
      if (stopped) return
      stopped = true
      latest?.close(); latest = null
      clone.stop() // ends the stream, so the loop above finishes
      setTimeout(() => { try { reader.cancel() } catch { /* done */ } }, 3000)
    },
  }
}

function videoElementSource(track: MediaStreamTrack): FrameSource {
  const v = document.createElement('video')
  v.muted = true
  v.playsInline = true
  v.autoplay = true
  v.srcObject = new MediaStream([track])
  v.play().catch(() => {})
  return {
    track,
    current: () => (v.readyState >= 2 && v.videoWidth ? { image: v, w: v.videoWidth, h: v.videoHeight } : null),
    close: () => { v.pause(); v.srcObject = null },
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

const CLOCK_SRC = `let t=null;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}`

export interface CompositorOptions {
  width: number
  height: number
  fps: number
  /** Recording alone: screen full frame, camera in the corner. */
  pip?: boolean
  /** Names on tiles and "X is presenting" (calls). Off for a talking clip. */
  labels?: boolean
}

export class Compositor {
  readonly canvas: HTMLCanvasElement
  readonly width: number
  readonly height: number
  readonly fps: number
  private ctx: CanvasRenderingContext2D
  private frames = new Map<string, FrameSource>()
  private images = new Map<string, HTMLImageElement | null>()
  private sources: LiveSource[] = []
  private plan: DrawItem[] = []
  private speaker: string | null = null
  private recent: string[] = []
  private clock: Worker | null = null
  private fallbackTimer: ReturnType<typeof setInterval> | null = null
  private videoTrack: MediaStreamTrack | null = null
  private audio: AudioContext
  private dest: MediaStreamAudioDestinationNode
  private voices = new Map<string, MediaStreamAudioSourceNode>()
  /** Ticks drawn (for the background-tab check). */
  frameCount = 0

  private pip: boolean
  private labels: boolean

  constructor(fmt: CompositorOptions) {
    this.pip = !!fmt.pip
    this.labels = fmt.labels !== false
    this.width = fmt.width
    this.height = fmt.height
    this.fps = fmt.fps
    this.canvas = document.createElement('canvas')
    this.canvas.width = fmt.width
    this.canvas.height = fmt.height
    this.ctx = this.canvas.getContext('2d', { alpha: false })!
    const AC = (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext
    this.audio = new AC({ latencyHint: 'playback', sampleRate: 48000 })
    this.dest = this.audio.createMediaStreamDestination()
  }

  /** The tracks to record: canvas video + mixed audio. */
  start(): MediaStream {
    this.audio.resume().catch(() => {})
    const stream = (this.canvas as any).captureStream(0) as MediaStream
    this.videoTrack = stream.getVideoTracks()[0] || null
    if (this.videoTrack && typeof (this.videoTrack as any).requestFrame !== 'function') {
      // Browsers without requestFrame: let the canvas pace itself.
      this.videoTrack.stop()
      this.videoTrack = ((this.canvas as any).captureStream(this.fps) as MediaStream).getVideoTracks()[0] || null
    }
    const tick = () => this.tick()
    try {
      const url = URL.createObjectURL(new Blob([CLOCK_SRC], { type: 'text/javascript' }))
      this.clock = new Worker(url)
      URL.revokeObjectURL(url)
      this.clock.onmessage = tick
      this.clock.postMessage(Math.round(1000 / this.fps))
    } catch {
      this.fallbackTimer = setInterval(tick, Math.round(1000 / this.fps))
    }
    this.tick()
    return new MediaStream([...(this.videoTrack ? [this.videoTrack] : []), ...this.dest.stream.getAudioTracks()])
  }

  stop() {
    this.clock?.postMessage(0)
    this.clock?.terminate()
    this.clock = null
    if (this.fallbackTimer) clearInterval(this.fallbackTimer)
    this.fallbackTimer = null
    for (const f of this.frames.values()) f.close()
    this.frames.clear()
    for (const v of this.voices.values()) v.disconnect()
    this.voices.clear()
    this.videoTrack?.stop()
    this.audio.close().catch(() => {})
  }

  /** Who is in the picture now (in screen order), and who is speaking. */
  setSources(list: LiveSource[], speakerIdentity: string | null) {
    this.sources = list
    if (speakerIdentity && speakerIdentity !== this.speaker) {
      this.recent = [speakerIdentity, ...this.recent.filter(x => x !== speakerIdentity)].slice(0, 32)
    }
    if (speakerIdentity) this.speaker = speakerIdentity
    else if (this.speaker && !list.some(s => s.identity === this.speaker)) this.speaker = null

    // Video readers: one per live track.
    const wanted = new Map<string, MediaStreamTrack>()
    for (const s of list) if (s.video && s.video.readyState === 'live') wanted.set(s.key, s.video)
    for (const [key, f] of this.frames) {
      if (wanted.get(key) !== f.track) { f.close(); this.frames.delete(key) }
    }
    for (const [key, track] of wanted) {
      if (!this.frames.has(key)) this.frames.set(key, processorSource(track) || videoElementSource(track))
    }

    // Voices: everyone's mic and shared-tab sound, whatever is on screen.
    const voices = new Map<string, MediaStreamTrack>()
    for (const s of list) for (const a of s.audio || []) if (a.readyState === 'live') voices.set(a.id, a)
    for (const [id, node] of this.voices) {
      if (!voices.has(id)) { node.disconnect(); this.voices.delete(id) }
    }
    for (const [id, track] of voices) {
      if (this.voices.has(id)) continue
      try {
        const node = this.audio.createMediaStreamSource(new MediaStream([track]))
        node.connect(this.dest)
        this.voices.set(id, node)
      } catch { /* a track that cannot be mixed is left out */ }
    }

    for (const s of list) if (s.avatarUrl && !this.images.has(s.avatarUrl)) this.loadImage(s.avatarUrl)
    this.plan = planRecording(list, { width: this.width, height: this.height, speakerIdentity: this.speaker, recentSpeakers: this.recent, pip: this.pip })
  }

  /** A JPEG of the current picture (base64, no prefix), for the Library poster. */
  async snapshotJpeg(maxWidth = 640): Promise<string> {
    const scale = Math.min(1, maxWidth / this.width)
    const c = document.createElement('canvas')
    c.width = Math.round(this.width * scale)
    c.height = Math.round(this.height * scale)
    c.getContext('2d')!.drawImage(this.canvas, 0, 0, c.width, c.height)
    const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', 0.75))
    if (!blob) return ''
    const buf = new Uint8Array(await blob.arrayBuffer())
    let s = ''
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000))
    return btoa(s)
  }

  private loadImage(url: string) {
    this.images.set(url, null)
    const img = new Image()
    // CORS, or the canvas becomes unreadable and the recording stops: a
    // picture without CORS headers shows initials instead.
    img.crossOrigin = 'anonymous'
    img.onload = () => this.images.set(url, img)
    img.onerror = () => this.images.set(url, null)
    img.src = url
  }

  private tick() {
    this.draw()
    this.frameCount++
    ;(this.videoTrack as any)?.requestFrame?.()
  }

  private draw() {
    const ctx = this.ctx
    ctx.fillStyle = BG
    ctx.fillRect(0, 0, this.width, this.height)
    const byKey = new Map(this.sources.map(s => [s.key, s]))
    for (const item of this.plan) {
      const s = byKey.get(item.key)
      if (s) this.drawTile(s, item)
    }
  }

  private drawTile(s: LiveSource, item: DrawItem) {
    const ctx = this.ctx
    const { x, y, w, h } = item.rect
    const full = item.role === 'full' || item.role === 'stage'
    const pip = item.role === 'pip'
    const r = item.role === 'full' ? 0 : Math.max(6, Math.round(Math.min(w, h) * (pip ? 0.08 : 0.03)))
    if (pip) {
      // Lifted off the screen beneath it.
      ctx.save()
      ctx.shadowColor = 'rgba(0,0,0,.45)'
      ctx.shadowBlur = Math.round(Math.min(w, h) * 0.08)
      ctx.fillStyle = TILE
      roundRect(ctx, x, y, w, h, r)
      ctx.fill()
      ctx.restore()
    }
    ctx.save()
    roundRect(ctx, x, y, w, h, r)
    ctx.clip()
    ctx.fillStyle = s.isScreen ? '#000' : TILE
    ctx.fillRect(x, y, w, h)
    const frame = this.frames.get(s.key)?.current()
    if (frame && frame.w && frame.h) {
      // Cameras fill their tile (cropped); a shared screen is shown whole.
      const scale = s.isScreen ? Math.min(w / frame.w, h / frame.h) : Math.max(w / frame.w, h / frame.h)
      const dw = frame.w * scale
      const dh = frame.h * scale
      try { ctx.drawImage(frame.image, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh) } catch { /* a frame that closed meanwhile */ }
    } else if (!s.isScreen) {
      const d = Math.round(Math.min(w, h) * 0.36)
      const cx = x + w / 2
      const cy = y + h / 2
      const img = s.avatarUrl ? this.images.get(s.avatarUrl) : null
      ctx.save()
      ctx.beginPath()
      ctx.arc(cx, cy, d / 2, 0, Math.PI * 2)
      ctx.clip()
      if (img) {
        const sc = Math.max(d / img.naturalWidth, d / img.naturalHeight)
        ctx.drawImage(img, cx - img.naturalWidth * sc / 2, cy - img.naturalHeight * sc / 2, img.naturalWidth * sc, img.naturalHeight * sc)
      } else {
        ctx.fillStyle = colorOf(s.name)
        ctx.fillRect(cx - d / 2, cy - d / 2, d, d)
        ctx.fillStyle = '#fff'
        ctx.font = `600 ${Math.round(d * 0.38)}px Inter, system-ui, -apple-system, Segoe UI, sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(initials(s.name), cx, cy + 1)
      }
      ctx.restore()
    }
    ctx.restore()

    if (pip) {
      ctx.save()
      ctx.strokeStyle = 'rgba(255,255,255,.22)'
      ctx.lineWidth = 2
      roundRect(ctx, x + 1, y + 1, w - 2, h - 2, r)
      ctx.stroke()
      ctx.restore()
    }

    if (!this.labels) return

    if (item.speaking) {
      ctx.save()
      ctx.strokeStyle = ACCENT
      ctx.lineWidth = Math.max(3, Math.round(h * 0.012))
      roundRect(ctx, x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, w - ctx.lineWidth, h - ctx.lineWidth, r)
      ctx.stroke()
      ctx.restore()
    }

    // Name label, bottom left (as on the call screen).
    const fs = Math.max(12, Math.min(22, Math.round(h * (full ? 0.032 : 0.07))))
    const pad = Math.round(fs * 0.55)
    const icon = s.isScreen || s.micMuted ? fs : 0
    const label = s.isScreen ? `${s.name} is presenting` : s.name
    ctx.save()
    ctx.font = `600 ${fs}px Inter, system-ui, -apple-system, Segoe UI, sans-serif`
    const maxText = w - pad * 4 - icon
    let text = label
    while (text.length > 1 && ctx.measureText(text).width > maxText) text = text.slice(0, -2) + '…'
    const tw = ctx.measureText(text).width
    const lh = Math.round(fs * 1.7)
    const lx = x + pad
    const ly = y + h - lh - pad
    ctx.fillStyle = 'rgba(0,0,0,.55)'
    roundRect(ctx, lx, ly, tw + pad * 2 + (icon ? icon + pad * 0.6 : 0), lh, Math.round(lh / 2.6))
    ctx.fill()
    let tx = lx + pad
    if (icon) {
      ctx.save()
      ctx.translate(tx, ly + (lh - icon) / 2)
      ctx.scale(icon / 24, icon / 24)
      ctx.fillStyle = s.isScreen ? '#fff' : '#fca5a5'
      ctx.fill(path(s.isScreen ? SCREEN_D : MIC_OFF_D))
      ctx.restore()
      tx += icon + pad * 0.6
    }
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, tx, ly + lh / 2 + 1)
    ctx.restore()
  }
}
