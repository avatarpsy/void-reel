/**
 * Records in the browser and keeps the file on the device:
 * compositor (canvas + mixed audio) → MediaRecorder → container splitter →
 * local take (localTakes.ts). Nothing is uploaded while recording; on Stop the
 * take is ready to save, download or delete.
 *
 * Used by the call screen (lib/livekit/callRecording.ts), the lesson recorder
 * (components/recording/SoloRecorder) and, as the same file, the Studio
 * recorder (openreel-video apps/web/src/record/core/recorder.ts); keep the two identical.
 */
import { Compositor, type LiveSource } from './compositor'
import { ContainerSplitter } from './containerSplit'
import { outputFormat, pickMimeType } from './recordingLayout'
import { TakeWriter, freeSpace, takeSummary, type TakeChat, type TakeSummary } from './localTakes'

export type RecorderPhase = 'idle' | 'starting' | 'recording' | 'paused' | 'stopping' | 'done' | 'error'

export interface RecorderState {
  phase: RecorderPhase
  /** When recording began (ms). The timer is `elapsedMs`, which leaves pauses out. */
  startedAt?: number
  message?: string
  /** The finished take (phase 'done'). */
  take?: TakeSummary
}

export interface RecorderOptions {
  title: string
  ref: string
  /** 1080p (a screen is shared or will be). Otherwise 1080p only when a screen is shared at the start. */
  hd?: boolean
  /** width / height of the frame (default 16:9). */
  aspect?: number
  /** Recording alone: the camera floats over the screen. */
  pip?: boolean
  /** Names on tiles (calls). */
  labels?: boolean
  onState: (s: RecorderState) => void
}

/** Below this much free space we do not start; a 1 hour call at 720p is about 0.9 GB. */
const MIN_FREE_TO_START = 400 * 1024 * 1024
const MIN_FREE_WHILE_RECORDING = 120 * 1024 * 1024

export const NOT_ENOUGH_SPACE = 'There is not enough free space on this device to record. Free up some space and try again.'
export const RAN_OUT_OF_SPACE = 'This device ran out of space, so the recording stopped. Everything up to here is kept.'

export function recordingSupport(): { ok: boolean; why?: string } {
  if (typeof window === 'undefined' || typeof (window as any).MediaRecorder === 'undefined') {
    return { ok: false, why: 'This browser cannot record. Use Chrome, Edge, Safari or Firefox on a computer.' }
  }
  const canvas = document.createElement('canvas') as any
  if (typeof canvas.captureStream !== 'function') return { ok: false, why: 'This browser cannot record.' }
  if (!pickMimeType(t => MediaRecorder.isTypeSupported(t))) return { ok: false, why: 'This browser cannot record video.' }
  if (typeof indexedDB === 'undefined') return { ok: false, why: 'This browser cannot keep recordings (storage is turned off).' }
  return { ok: true }
}

export class Recorder {
  state: RecorderState = { phase: 'idle' }
  private opts: RecorderOptions
  private compositor: Compositor | null = null
  private recorder: MediaRecorder | null = null
  private splitter = new ContainerSplitter()
  private writer: TakeWriter | null = null
  private queue: Promise<void> = Promise.resolve()
  private stopping: Promise<TakeSummary | null> | null = null
  private timers: ReturnType<typeof setTimeout>[] = []
  private pausedAt = 0
  private pausedTotal = 0

  constructor(opts: RecorderOptions) {
    this.opts = opts
  }

  /** Recorded time so far, pauses left out. */
  get elapsedMs(): number {
    if (!this.state.startedAt) return 0
    const now = this.pausedAt || Date.now()
    return Math.max(0, now - this.state.startedAt - this.pausedTotal)
  }

  /** The picture being recorded (to show it while recording). */
  get canvas(): HTMLCanvasElement | null {
    return this.compositor?.canvas || null
  }

  get frameCount(): number {
    return this.compositor?.frameCount || 0
  }

  private set(s: Partial<RecorderState>) {
    this.state = { ...this.state, ...s }
    this.opts.onState(this.state)
  }

  async start(sources: LiveSource[], speaker: string | null): Promise<void> {
    if (this.state.phase === 'starting' || this.state.phase === 'recording' || this.state.phase === 'paused') return
    const support = recordingSupport()
    if (!support.ok) { this.set({ phase: 'error', message: support.why }); return }
    const picked = pickMimeType(t => MediaRecorder.isTypeSupported(t))!
    const fmt = outputFormat({ screenShare: !!this.opts.hd || sources.some(s => s.isScreen), aspect: this.opts.aspect })
    this.set({ phase: 'starting', message: undefined, take: undefined })
    this.splitter = new ContainerSplitter()
    this.pausedAt = 0
    this.pausedTotal = 0
    try {
      // The compositor first: its AudioContext must be made inside the click.
      this.compositor = new Compositor({ ...fmt, pip: this.opts.pip, labels: this.opts.labels })
      this.compositor.setSources(sources, speaker)
      const free = await freeSpace()
      if (free !== null && free < MIN_FREE_TO_START) throw new Error(NOT_ENOUGH_SPACE)
      this.writer = await TakeWriter.create({
        title: this.opts.title, ref: this.opts.ref, ext: picked.ext, mime: picked.mimeType, width: fmt.width, height: fmt.height,
      })
      this.writer.onFail = (e) => {
        this.set({ message: e.quota ? RAN_OUT_OF_SPACE : 'The recording could not be written to this device, so it stopped. Everything up to here is kept.' })
        void this.stop()
      }
      const stream = this.compositor.start()
      const rec = new MediaRecorder(stream, {
        mimeType: picked.mimeType,
        videoBitsPerSecond: fmt.videoBitsPerSecond,
        audioBitsPerSecond: fmt.audioBitsPerSecond,
        // A keyframe (a seek point, and an MP4 fragment) every 2 s.
        videoKeyFrameIntervalDuration: 2000,
      } as any)
      rec.ondataavailable = (e) => {
        const blob = e.data
        if (!blob || !blob.size) return
        this.queue = this.queue.then(async () => {
          const parts = this.splitter.push(new Uint8Array(await blob.arrayBuffer()))
          this.writer?.append(parts, this.splitter.state, this.elapsedMs / 1000)
        }).catch((err) => console.warn('[recording] chunk failed', err))
      }
      rec.onerror = () => { void this.stop() }
      this.recorder = rec
      rec.start(1000)
      this.set({ phase: 'recording', startedAt: Date.now() })
      // A picture for the card, a few seconds in.
      this.timers.push(setTimeout(() => {
        this.compositor?.snapshotJpeg().then(c => { if (c) this.writer?.setCover(c) }).catch(() => {})
      }, 4000))
      // Keep an eye on free space: stop cleanly before the disk is full.
      const watch = () => {
        this.timers.push(setTimeout(async () => {
          if (this.state.phase !== 'recording' && this.state.phase !== 'paused') return
          const left = await freeSpace()
          if (left !== null && left < MIN_FREE_WHILE_RECORDING) {
            this.set({ message: RAN_OUT_OF_SPACE })
            void this.stop()
            return
          }
          watch()
        }, 30_000))
      }
      watch()
    } catch (e: any) {
      this.compositor?.stop()
      this.compositor = null
      if (this.writer) { await this.writer.discard().catch(() => {}); this.writer = null }
      this.set({ phase: 'error', message: e?.message || 'Recording could not start.' })
    }
  }

  /** The people and screens in the picture changed (or someone else is speaking). */
  update(sources: LiveSource[], speaker: string | null) {
    this.compositor?.setSources(sources, speaker)
  }

  pause() {
    if (this.state.phase !== 'recording' || !this.recorder) return
    try { this.recorder.pause() } catch { return }
    this.pausedAt = Date.now()
    this.set({ phase: 'paused' })
  }

  resume() {
    if (this.state.phase !== 'paused' || !this.recorder) return
    try { this.recorder.resume() } catch { return }
    this.pausedTotal += Date.now() - this.pausedAt
    this.pausedAt = 0
    this.set({ phase: 'recording' })
  }

  /** A chat line, placed at this moment of the video. */
  addChat(line: Omit<TakeChat, 't'>) {
    if (this.state.phase !== 'recording' || !this.writer) return
    this.writer.addChat({ ...line, t: Math.round(this.elapsedMs / 100) / 10 })
  }

  /** Stop and keep the take on this device. Safe to call more than once. */
  stop(): Promise<TakeSummary | null> {
    if (this.stopping) return this.stopping
    if ((this.state.phase !== 'recording' && this.state.phase !== 'paused') || !this.recorder) return Promise.resolve(null)
    this.stopping = this.doStop().finally(() => { this.stopping = null })
    return this.stopping
  }

  private async doStop(): Promise<TakeSummary | null> {
    const rec = this.recorder!
    if (this.pausedAt) { this.pausedTotal += Date.now() - this.pausedAt; this.pausedAt = 0 }
    const durationSec = this.elapsedMs / 1000
    const message = this.state.message
    this.set({ phase: 'stopping' })
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    await new Promise<void>((resolve) => {
      if (rec.state === 'inactive') return resolve()
      rec.addEventListener('stop', () => resolve(), { once: true })
      try { rec.stop() } catch { resolve() }
    })
    await this.queue
    this.compositor?.stop()
    this.compositor = null
    this.recorder = null
    const writer = this.writer!
    this.writer = null
    writer.append(this.splitter.flush(), this.splitter.state, durationSec)
    try {
      if (!this.splitter.state.bodyBytes) {
        await writer.discard()
        this.set({ phase: 'error', message: 'Nothing was recorded.' })
        return null
      }
      const meta = await writer.finish(this.splitter.buildHeader(), durationSec)
      const take = await takeSummary(meta.id)
      this.set({ phase: 'done', take: take || undefined, message })
      return take
    } catch (e: any) {
      this.set({ phase: 'error', message: e?.message || 'The recording could not be kept on this device.' })
      return null
    }
  }
}
