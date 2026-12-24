/**
 * The devices of someone recording alone: camera, microphone, screen, which
 * ones are on and which device each uses. Hands the recorder its sources: the
 * screen full frame with the camera in the corner, or the camera alone.
 *
 * Framework-free: the lesson recorder (components/recording/SoloRecorder.client.vue)
 * and the Studio recorder (openreel-video apps/web/src/record/core/soloCapture.ts,
 * an identical copy) both drive it. Keep the two identical.
 */
import type { LiveSource } from './compositor'

export interface DeviceChoice { id: string; label: string }

export interface SoloSnapshot {
  camOn: boolean
  micOn: boolean
  cam: MediaStreamTrack | null
  mic: MediaStreamTrack | null
  screen: MediaStreamTrack | null
  cameras: DeviceChoice[]
  mics: DeviceChoice[]
  camId: string
  micId: string
  /** A plain sentence when a device would not open. */
  problem: string
}

export const CAMERA_BLOCKED = 'Your camera is blocked or in use by another app. Allow it in the address bar, or record your screen.'
export const MIC_BLOCKED = 'Your microphone is blocked. Allow it in the address bar to record your voice.'

export class SoloCapture {
  camOn = true
  micOn = true
  cam: MediaStreamTrack | null = null
  mic: MediaStreamTrack | null = null
  screen: MediaStreamTrack | null = null
  screenAudio: MediaStreamTrack | null = null
  cameras: DeviceChoice[] = []
  mics: DeviceChoice[] = []
  camId = ''
  micId = ''
  problem = ''
  /** Called after anything changes. */
  onChange: (s: SoloSnapshot) => void = () => {}
  private disposed = false
  private onDevices = () => { void this.listDevices() }

  constructor(private camSize: { width: number; height: number } = { width: 1280, height: 720 }) {}

  get canShare(): boolean {
    return typeof navigator !== 'undefined' && !!(navigator.mediaDevices as any)?.getDisplayMedia
  }

  snapshot(): SoloSnapshot {
    return {
      camOn: this.camOn, micOn: this.micOn, cam: this.cam, mic: this.mic, screen: this.screen,
      cameras: this.cameras, mics: this.mics, camId: this.camId, micId: this.micId, problem: this.problem,
    }
  }

  private changed() { if (!this.disposed) this.onChange(this.snapshot()) }

  /** Open the camera and microphone (asks for permission once). */
  async open(opts: { camera?: boolean; mic?: boolean } = {}) {
    this.camOn = opts.camera !== false
    this.micOn = opts.mic !== false
    await Promise.all([this.camOn ? this.openCam() : null, this.micOn ? this.openMic() : null])
    await this.listDevices()
    navigator.mediaDevices?.addEventListener?.('devicechange', this.onDevices)
    this.changed()
  }

  async listDevices() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices()
      const pick = (kind: MediaDeviceKind, word: string) => all.filter(d => d.kind === kind && d.deviceId)
        .map((d, i) => ({ id: d.deviceId, label: d.label || `${word} ${i + 1}` }))
      this.cameras = pick('videoinput', 'Camera')
      this.mics = pick('audioinput', 'Microphone')
    } catch { /* no device list */ }
    this.changed()
  }

  private async openCam() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { ...(this.camId ? { deviceId: { exact: this.camId } } : {}), width: { ideal: this.camSize.width }, height: { ideal: this.camSize.height }, frameRate: { ideal: 30 } },
        audio: false,
      })
      this.cam?.stop()
      this.cam = s.getVideoTracks()[0] || null
      this.camId = this.cam?.getSettings().deviceId || this.camId
      if (this.problem === CAMERA_BLOCKED) this.problem = ''
    } catch {
      this.camOn = false
      this.cam = null
      this.problem = CAMERA_BLOCKED
    }
  }

  private async openMic() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { ...(this.micId ? { deviceId: { exact: this.micId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      })
      this.mic?.stop()
      this.mic = s.getAudioTracks()[0] || null
      this.micId = this.mic?.getSettings().deviceId || this.micId
      if (this.problem === MIC_BLOCKED) this.problem = ''
    } catch {
      this.micOn = false
      this.mic = null
      this.problem = MIC_BLOCKED
    }
  }

  async setCamera(on: boolean) {
    if (on === this.camOn && (!on || this.cam)) return
    this.camOn = on
    if (on) await this.openCam()
    else { this.cam?.stop(); this.cam = null }
    this.changed()
  }

  /** Muting keeps the track (no new prompt); the recording hears silence. */
  async setMic(on: boolean) {
    this.micOn = on
    if (on && !this.mic) await this.openMic()
    if (this.mic) this.mic.enabled = on
    this.changed()
  }

  async chooseCamera(id: string) {
    this.camId = id
    if (this.camOn) await this.openCam()
    this.changed()
  }

  async chooseMic(id: string) {
    this.micId = id
    const wasOn = this.micOn
    await this.openMic()
    if (this.mic) this.mic.enabled = wasOn
    this.changed()
  }

  /** Share a screen, window or tab (with its sound where the browser offers it). */
  async share(): Promise<boolean> {
    if (!this.canShare) return false
    try {
      const s = await (navigator.mediaDevices as any).getDisplayMedia({
        video: { frameRate: 30, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: true, selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'include',
      }) as MediaStream
      this.stopShare(false)
      const v = s.getVideoTracks()[0] || null
      if (v) {
        ;(v as any).contentHint = 'detail'
        v.addEventListener('ended', () => this.stopShare(), { once: true })
      }
      this.screen = v
      this.screenAudio = s.getAudioTracks()[0] || null
      this.changed()
      return !!v
    } catch (e: any) {
      if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') { this.problem = 'Your screen could not be shared.'; this.changed() }
      return false
    }
  }

  stopShare(notify = true) {
    this.screen?.stop()
    this.screenAudio?.stop()
    this.screen = null
    this.screenAudio = null
    if (notify) this.changed()
  }

  /** Something is there to record. */
  get ready(): boolean {
    return !!(this.camOn && this.cam) || !!this.screen || !!(this.micOn && this.mic)
  }

  /**
   * What the recorder draws: the screen (full frame) with the camera in the
   * corner, or the camera alone (initials when it is off). Every voice is
   * mixed in either way.
   */
  sources(name: string, avatarUrl?: string): LiveSource[] {
    const voices = [this.micOn ? this.mic : null, this.screenAudio].filter(Boolean) as MediaStreamTrack[]
    const list: LiveSource[] = []
    if (this.screen) {
      list.push({ key: 'me:screen_share', identity: 'me', name, isScreen: true, isLocal: true, video: this.screen, audio: [] })
      if (this.camOn && this.cam) {
        list.push({ key: 'me:camera', identity: 'me', name, isScreen: false, isLocal: true, video: this.cam, audio: voices, micMuted: !this.micOn })
      } else {
        list[0]!.audio = voices
      }
      return list
    }
    list.push({
      key: 'me:camera', identity: 'me', name, isScreen: false, isLocal: true,
      video: this.camOn ? this.cam : null, audio: voices, micMuted: !this.micOn, avatarUrl,
    })
    return list
  }

  dispose() {
    this.disposed = true
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDevices)
    for (const t of [this.cam, this.mic, this.screen, this.screenAudio]) t?.stop()
    this.cam = this.mic = this.screen = this.screenAudio = null
  }
}
