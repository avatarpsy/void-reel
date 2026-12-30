import {
  getMasterClock,
  MasterTimelineClock,
} from "../playback/master-timeline-clock";
import type { Track } from "../types/timeline";
import { scheduleGain, schedulePan, type ClipLevels, type ClipPan } from "./clip-levels";
import { createLimiterNode } from "./master-bus";

export interface AudioClipSchedule extends ClipLevels, ClipPan {
  clipId: string;
  trackId: string;
  /** The media's sound with the clip's effects in it (audio-effects-engine). */
  audioBuffer: AudioBuffer;
  startTime: number;
  endTime: number;
  mediaOffset: number;
  speed: number;
  /**
   * A streamed clip is played as consecutive pieces (one per decoded segment).
   * Each piece carries where it starts inside its clip and the clip's full
   * length, so fades and the volume line are applied once across the clip,
   * not restarted on every piece.
   */
  envelopeOffset?: number;
  envelopeDuration?: number;
}

export interface TrackConfig {
  trackId: string;
  volume: number;
  pan: number;
  muted: boolean;
  solo: boolean;
}

interface ScheduledSource {
  clipId: string;
  source: AudioBufferSourceNode;
  // The clip's gain node, kept so a LIVE volume edit (dragging the
  // timeline volume line mid-playback) can re-apply gain to an
  // already-playing source — scheduleClip only snapshots gain once.
  gain: GainNode;
  panner: StereoPannerNode;
  /** As it was last scheduled: moving the track's pan places its clips again. */
  schedule: AudioClipSchedule;
  startedAt: number;
  duration: number;
}

/** Peak and RMS of one meter tap, as linear gain (1 = 0 dBFS). */
export interface AudioLevel {
  peak: number;
  rms: number;
}

interface TrackNodes {
  inputGain: GainNode;
  outputGain: GainNode;
  /**
   * METER TAP — a dead end hanging off `outputGain`, deliberately.
   *
   * It is not in series with the signal: nothing downstream reads it, so it
   * cannot colour or delay what you hear. It sits AFTER volume, pan and the
   * effect chain, which is the only place a meter is worth reading — it shows
   * what the track actually contributes to the mix, not what went into it.
   */
  analyser: AnalyserNode;
}

/**
 * 1024 samples at 48 kHz is ~21 ms — long enough for a stable RMS on speech and
 * short enough that a transient still shows up on the peak.
 */
const METER_FFT_SIZE = 1024;

/** Read peak + RMS off a meter tap. Reused by the track and master meters. */
function readLevel(analyser: AnalyserNode): AudioLevel {
  const data = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(data);
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < data.length; i++) {
    const s = data[i];
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSquares += s * s;
  }
  return { peak, rms: Math.sqrt(sumSquares / data.length) };
}

export class RealtimeAudioGraph {
  private audioContext: AudioContext;
  private masterClock: MasterTimelineClock;
  private masterGain: GainNode;
  private masterAnalyser: AnalyserNode;
  private trackNodes: Map<string, TrackNodes> = new Map();
  private scheduledSources: Map<string, ScheduledSource[]> = new Map();
  private trackConfigs: Map<string, TrackConfig> = new Map();
  private hasSoloTracks = false;
  private isPlaying = false;
  private lastScheduledTime = 0;
  private seekPending = false;
  private scheduleAheadTime = 0.2;
  private schedulerIntervalId: number | null = null;
  private masterVolume = 1;
  private previewMuted = false;

  constructor(masterClock?: MasterTimelineClock) {
    this.masterClock = masterClock || getMasterClock();
    this.audioContext = this.masterClock.getAudioContext();
    this.masterGain = this.audioContext.createGain();
    this.masterAnalyser = this.audioContext.createAnalyser();
    this.masterAnalyser.fftSize = METER_FFT_SIZE;
    this.masterGain.connect(this.masterAnalyser);
    this.masterAnalyser.connect(this.audioContext.destination);
    void createLimiterNode(this.audioContext).then((limiter) => {
      if (!limiter) return;
      this.masterGain.connect(limiter);
      limiter.connect(this.masterAnalyser);
      this.masterGain.disconnect(this.masterAnalyser);
    });
  }

  /**
   * Peak and RMS of one track, as it currently sounds.
   *
   * Returns silence for a track with no meter tap rather than throwing: the
   * mixer polls this for every track on the timeline, and a track the graph has
   * not built yet (before the first play, or mid-seek while tracks are being
   * recreated) is a normal state, not an error.
   */
  getTrackLevel(trackId: string): AudioLevel {
    const nodes = this.trackNodes.get(trackId);
    if (!nodes) return { peak: 0, rms: 0 };
    return readLevel(nodes.analyser);
  }

  /** Peak and RMS of the finished mix, as it is heard. */
  getMasterLevel(): AudioLevel {
    return readLevel(this.masterAnalyser);
  }

  getAudioContext(): AudioContext {
    return this.audioContext;
  }

  getMasterGain(): GainNode {
    return this.masterGain;
  }

  /** The saved master fader (1 = 0 dB, 4 = +12 dB). Persists across preview mute. */
  setMasterVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(8, volume));
    this.applyMasterGain();
  }

  /** Mute/unmute preview without changing mixer master volume. */
  setPreviewMuted(muted: boolean): void {
    this.previewMuted = muted;
    this.applyMasterGain();
  }

  private applyMasterGain(): void {
    const v = this.previewMuted ? 0 : this.masterVolume;
    this.masterGain.gain.setValueAtTime(v, this.audioContext.currentTime);
  }

  /** Take faders, pans, mutes and solos from the project, on play and on every
   *  edit, so undo and a reload sound like what is on screen. */
  syncMix(tracks: ReadonlyArray<Pick<Track, "id" | "volume" | "pan" | "muted" | "solo">>, masterVolume: number): void {
    for (const t of tracks) {
      const config = { trackId: t.id, volume: t.volume ?? 1, pan: t.pan ?? 0, muted: !!t.muted, solo: !!t.solo };
      const old = this.trackConfigs.get(t.id);
      if (!old) { this.createTrack(config); continue; }
      if (old.volume !== config.volume) this.updateTrackVolume(t.id, config.volume);
      if (old.pan !== config.pan) this.updateTrackPan(t.id, config.pan);
      if (old.muted !== config.muted) this.setTrackMuted(t.id, config.muted);
      if (old.solo !== config.solo) this.setTrackSolo(t.id, config.solo);
    }
    for (const id of [...this.trackConfigs.keys()]) if (!tracks.some((t) => t.id === id)) this.removeTrack(id);
    if (masterVolume !== this.masterVolume) this.setMasterVolume(masterVolume);
  }

  createTrack(config: TrackConfig): void {
    this.removeTrack(config.trackId);
    this.trackConfigs.set(config.trackId, { ...config });

    const inputGain = this.audioContext.createGain();
    const outputGain = this.audioContext.createGain();
    outputGain.gain.value = config.volume;
    inputGain.connect(outputGain);
    outputGain.connect(this.masterGain);

    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = METER_FFT_SIZE;
    outputGain.connect(analyser);

    this.trackNodes.set(config.trackId, { inputGain, outputGain, analyser });
    this.scheduledSources.set(config.trackId, []);
    this.updateSoloState();
  }

  removeTrack(trackId: string): void {
    const sources = this.scheduledSources.get(trackId);
    if (sources) {
      for (const scheduled of sources) {
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
      }
    }
    this.scheduledSources.delete(trackId);

    const nodes = this.trackNodes.get(trackId);
    if (nodes) {
      nodes.inputGain.disconnect();
      nodes.outputGain.disconnect();
      nodes.analyser.disconnect();
    }
    this.trackNodes.delete(trackId);
    this.trackConfigs.delete(trackId);
    this.updateSoloState();
  }

  updateTrackVolume(trackId: string, volume: number): void {
    const clamped = Math.max(0, Math.min(4, volume));
    const nodes = this.trackNodes.get(trackId);
    const config = this.trackConfigs.get(trackId);
    if (nodes && config) {
      config.volume = clamped;
      this.updateTrackAudibility(trackId);
    }
  }

  updateTrackPan(trackId: string, pan: number): void {
    const config = this.trackConfigs.get(trackId);
    if (config) config.pan = Math.max(-1, Math.min(1, pan));
    for (const s of this.scheduledSources.get(trackId) ?? []) this.applyClipSound(s.gain.gain, s.panner.pan, s.schedule);
  }

  setTrackMuted(trackId: string, muted: boolean): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.muted = muted;
      this.updateTrackAudibility(trackId);
    }
  }

  setTrackSolo(trackId: string, solo: boolean): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.solo = solo;
      this.updateSoloState();
    }
  }

  private updateSoloState(): void {
    this.hasSoloTracks = Array.from(this.trackConfigs.values()).some(
      (c) => c.solo,
    );
    for (const trackId of this.trackNodes.keys()) {
      this.updateTrackAudibility(trackId);
    }
  }

  private updateTrackAudibility(trackId: string): void {
    const nodes = this.trackNodes.get(trackId);
    const config = this.trackConfigs.get(trackId);
    if (!nodes || !config) return;

    let audible = true;
    if (config.muted) {
      audible = false;
    } else if (this.hasSoloTracks && !config.solo) {
      audible = false;
    }

    const targetGain = audible ? config.volume : 0;
    nodes.outputGain.gain.setValueAtTime(
      targetGain,
      this.audioContext.currentTime,
    );
  }

  scheduleClip(schedule: AudioClipSchedule): void {
    if (!this.trackNodes.has(schedule.trackId)) {
      this.createTrack({ trackId: schedule.trackId, volume: 1, pan: 0, muted: false, solo: false });
    }
    const trackNodes = this.trackNodes.get(schedule.trackId)!;

    const source = this.audioContext.createBufferSource();
    source.buffer = schedule.audioBuffer;
    source.playbackRate.value = schedule.speed;

    const clipGain = this.audioContext.createGain();
    const panner = this.audioContext.createStereoPanner();

    source.connect(clipGain);
    clipGain.connect(panner);
    panner.connect(trackNodes.inputGain);

    const contextStartTime =
      this.audioContext.currentTime +
      schedule.startTime -
      this.masterClock.currentTime;
    const duration = schedule.endTime - schedule.startTime;

    // Static gain unless the clip has a volume rubber-band / fades — then
    // schedule a gain envelope. Gated so untouched clips behave exactly
    // as before (zero regression).
    this.applyClipSound(clipGain.gain, panner.pan, schedule);

    if (contextStartTime > this.audioContext.currentTime) {
      // start()'s offset and duration count BUFFER seconds: at 2x, one
      // timeline second uses up two of them.
      source.start(contextStartTime, schedule.mediaOffset, duration * schedule.speed);
    } else {
      const offset =
        (this.masterClock.currentTime - schedule.startTime) * schedule.speed +
        schedule.mediaOffset;
      const remainingDuration =
        duration - (this.masterClock.currentTime - schedule.startTime);
      if (remainingDuration > 0 && offset < schedule.audioBuffer.duration) {
        source.start(0, offset, remainingDuration * schedule.speed);
      }
    }

    const scheduled: ScheduledSource = {
      clipId: schedule.clipId,
      source,
      gain: clipGain,
      panner,
      schedule,
      startedAt: schedule.startTime,
      duration,
    };

    const sources = this.scheduledSources.get(schedule.trackId) || [];
    sources.push(scheduled);
    this.scheduledSources.set(schedule.trackId, sources);

    source.onended = () => {
      const trackSources = this.scheduledSources.get(schedule.trackId);
      if (trackSources) {
        const index = trackSources.indexOf(scheduled);
        if (index > -1) {
          trackSources.splice(index, 1);
        }
      }
    };
  }

  /** The clip's gain curve and pan line from the playhead on (clip-levels.ts). */
  private applyClipSound(gain: AudioParam, pan: AudioParam, schedule: AudioClipSchedule): void {
    const now = this.audioContext.currentTime;
    const start = now + schedule.startTime - this.masterClock.currentTime;
    const played = Math.max(0, now - start);
    const offset = schedule.envelopeOffset ?? 0;
    const length = schedule.endTime - schedule.startTime;
    if (played >= length) return;
    const span = [offset + played, offset + length, start + played] as const;
    scheduleGain(gain, schedule, schedule.envelopeDuration ?? length, ...span);
    schedulePan(pan, schedule, this.trackConfigs.get(schedule.trackId)?.pan ?? 0, ...span);
  }

  /**
   * Re-apply gain and pan (static or a line) to an ALREADY-SCHEDULED clip — the
   * live path for editing the timeline volume line / clip volume / fades
   * DURING playback. scheduleClip snapshots gain once at schedule time;
   * without this, volume edits are inaudible until the next play.
   */
  updateClipGain(schedule: AudioClipSchedule): boolean {
    let updated = false;
    for (const [, sources] of this.scheduledSources) {
      for (const s of sources) {
        if (s.clipId !== schedule.clipId) continue;
        try {
          this.applyClipSound(s.gain.gain, s.panner.pan, schedule);
          s.schedule = schedule;
          updated = true;
        } catch { /* keep playing with the previous gain */ }
      }
    }
    return updated;
  }

  scheduleClips(schedules: AudioClipSchedule[]): void {
    for (const schedule of schedules) {
      this.scheduleClip(schedule);
    }
  }

  stopAllClips(): void {
    for (const [, sources] of this.scheduledSources) {
      for (const scheduled of sources) {
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
      }
      sources.length = 0;
    }
  }

  stopClip(clipId: string): void {
    for (const [, sources] of this.scheduledSources) {
      const index = sources.findIndex((s) => s.clipId === clipId);
      if (index > -1) {
        const scheduled = sources[index];
        try {
          scheduled.source.stop();
          scheduled.source.disconnect();
        } catch {}
        sources.splice(index, 1);
        break;
      }
    }
  }

  async resume(): Promise<void> {
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
  }

  async suspend(): Promise<void> {
    this.stopAllClips();
    if (this.audioContext.state === "running") {
      await this.audioContext.suspend();
    }
  }

  startScheduler(getClipsAtTime: (time: number) => AudioClipSchedule[]): void {
    if (this.schedulerIntervalId !== null) return;

    this.isPlaying = true;
    if (!this.seekPending) {
      this.lastScheduledTime = this.masterClock.currentTime;
    }
    this.seekPending = false;

    const scheduleAudio = () => {
      if (!this.isPlaying) return;

      const currentTime = this.masterClock.currentTime;
      const scheduleUntil = currentTime + this.scheduleAheadTime;

      if (scheduleUntil > this.lastScheduledTime) {
        const clips = getClipsAtTime(this.lastScheduledTime);
        for (const clip of clips) {
          if (
            clip.startTime <= scheduleUntil &&
            clip.endTime > this.lastScheduledTime
          ) {
            const existingSources =
              this.scheduledSources.get(clip.trackId) || [];
            const playing = existingSources.find((s) => s.clipId === clip.clipId);
            // An effect was changed while it plays: carry on in the new sound.
            const outdated = playing && playing.source.buffer !== clip.audioBuffer;
            if (outdated) this.stopClip(clip.clipId);
            // A clip goes from streamed pieces ("id~k") to its whole sound, or
            // back, when an effect is switched on or off: never both at once.
            const [id, piece] = clip.clipId.split("~");
            for (const s of [...existingSources]) {
              const [otherId, otherPiece] = s.clipId.split("~");
              if (otherId === id && (piece === undefined) !== (otherPiece === undefined)) this.stopClip(s.clipId);
            }
            if (!playing || outdated) {
              this.scheduleClip(clip);
            }
          }
        }
        this.lastScheduledTime = scheduleUntil;
      }
    };

    this.schedulerIntervalId = window.setInterval(scheduleAudio, 100);
    scheduleAudio();
  }

  stopScheduler(): void {
    this.isPlaying = false;
    if (this.schedulerIntervalId !== null) {
      window.clearInterval(this.schedulerIntervalId);
      this.schedulerIntervalId = null;
    }
    this.stopAllClips();
  }

  seekTo(time: number): void {
    this.stopAllClips();
    this.lastScheduledTime = time;
    this.seekPending = true;
  }

  dispose(): void {
    this.stopScheduler();
    for (const trackId of Array.from(this.trackNodes.keys())) {
      this.removeTrack(trackId);
    }
    this.masterGain.disconnect();
  }
}

let realtimeAudioGraphInstance: RealtimeAudioGraph | null = null;

export function getRealtimeAudioGraph(): RealtimeAudioGraph {
  if (!realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance = new RealtimeAudioGraph();
  }
  return realtimeAudioGraphInstance;
}

export function initializeRealtimeAudioGraph(
  masterClock?: MasterTimelineClock,
): RealtimeAudioGraph {
  if (realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance.dispose();
  }
  realtimeAudioGraphInstance = new RealtimeAudioGraph(masterClock);
  return realtimeAudioGraphInstance;
}

export function disposeRealtimeAudioGraph(): void {
  if (realtimeAudioGraphInstance) {
    realtimeAudioGraphInstance.dispose();
    realtimeAudioGraphInstance = null;
  }
}
