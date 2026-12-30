import {
  getMasterClock,
  MasterTimelineClock,
} from "../playback/master-timeline-clock";
import type { Effect, AutomationPoint } from "../types/timeline";

export interface AudioClipSchedule {
  clipId: string;
  trackId: string;
  audioBuffer: AudioBuffer;
  startTime: number;
  endTime: number;
  mediaOffset: number;
  volume: number;
  pan: number;
  effects: Effect[];
  speed: number;
  /** Per-clip volume automation (rubber-band) — clip-relative seconds,
   *  value = absolute gain (1 = unity). When present, drives a scheduled
   *  gain envelope instead of the static `volume`. */
  automationVolume?: AutomationPoint[];
  /** Fade-in / fade-out length in seconds (clip-relative). */
  fadeIn?: number;
  fadeOut?: number;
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
  effects: Effect[];
}

interface ScheduledSource {
  clipId: string;
  source: AudioBufferSourceNode;
  // The clip's gain node, kept so a LIVE volume edit (dragging the
  // timeline volume line mid-playback) can re-apply gain to an
  // already-playing source — scheduleClip only snapshots gain once.
  gain: GainNode;
  startedAt: number;
  duration: number;
}

interface ReverbNodes {
  inputGain: GainNode;
  dryGain: GainNode;
  wetGain: GainNode;
  convolver: ConvolverNode;
  outputGain: GainNode;
}

interface DelayNodes {
  inputGain: GainNode;
  delayNode: DelayNode;
  feedbackGain: GainNode;
  wetGain: GainNode;
  dryGain: GainNode;
  outputGain: GainNode;
}

/** Peak and RMS of one meter tap, as linear gain (1 = 0 dBFS). */
export interface AudioLevel {
  peak: number;
  rms: number;
}

interface TrackNodes {
  inputGain: GainNode;
  effectChainInput: AudioNode;
  effectChainOutput: AudioNode;
  panNode: StereoPannerNode;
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
  compressor: DynamicsCompressorNode | null;
  eqFilters: BiquadFilterNode[];
  reverbNodes: ReverbNodes | null;
  delayNodes: DelayNodes | null;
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
  private impulseResponseCache: Map<string, AudioBuffer> = new Map();
  private isPlaying = false;
  private lastScheduledTime = 0;
  private seekPending = false;
  private scheduleAheadTime = 0.2;
  private schedulerIntervalId: number | null = null;
  /** Persist mixer volume/pan so they survive track recreate (e.g. on seek). */
  private trackVolumeOverrides: Map<string, number> = new Map();
  private trackPanOverrides: Map<string, number> = new Map();
  private masterVolumeOverride = 1;
  private previewMuted = false;

  constructor(masterClock?: MasterTimelineClock) {
    this.masterClock = masterClock || getMasterClock();
    this.audioContext = this.masterClock.getAudioContext();
    this.masterGain = this.audioContext.createGain();
    this.masterGain.connect(this.audioContext.destination);
    this.masterAnalyser = this.audioContext.createAnalyser();
    this.masterAnalyser.fftSize = METER_FFT_SIZE;
    this.masterGain.connect(this.masterAnalyser);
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

  /** Peak and RMS of the master bus, post-fader. */
  getMasterLevel(): AudioLevel {
    return readLevel(this.masterAnalyser);
  }

  getAudioContext(): AudioContext {
    return this.audioContext;
  }

  getMasterGain(): GainNode {
    return this.masterGain;
  }

  /** Set master volume from the mixer (1 = 0 dB, 4 = +12 dB). Persists across preview mute. */
  setMasterVolume(volume: number): void {
    this.masterVolumeOverride = Math.max(0, Math.min(4, volume));
    this.applyMasterGain();
  }

  /** Mute/unmute preview without changing mixer master volume. */
  setPreviewMuted(muted: boolean): void {
    this.previewMuted = muted;
    this.applyMasterGain();
  }

  private applyMasterGain(): void {
    const v = this.previewMuted ? 0 : this.masterVolumeOverride;
    this.masterGain.gain.setValueAtTime(v, this.audioContext.currentTime);
  }

  createTrack(config: TrackConfig): void {
    this.removeTrack(config.trackId);
    config.volume = this.trackVolumeOverrides.get(config.trackId) ?? config.volume;
    config.pan = this.trackPanOverrides.get(config.trackId) ?? config.pan;
    this.trackConfigs.set(config.trackId, config);

    const inputGain = this.audioContext.createGain();
    const panNode = this.audioContext.createStereoPanner();
    panNode.pan.value = Math.max(-1, Math.min(1, config.pan));
    const outputGain = this.audioContext.createGain();
    outputGain.gain.value = config.volume;

    const {
      effectChainInput,
      effectChainOutput,
      compressor,
      eqFilters,
      reverbNodes,
      delayNodes,
    } = this.buildEffectChain(config.effects);

    inputGain.connect(effectChainInput);
    effectChainOutput.connect(panNode);
    panNode.connect(outputGain);
    outputGain.connect(this.masterGain);

    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = METER_FFT_SIZE;
    outputGain.connect(analyser);

    const trackNode: TrackNodes = {
      inputGain,
      effectChainInput,
      effectChainOutput,
      panNode,
      outputGain,
      analyser,
      compressor,
      eqFilters,
      reverbNodes,
      delayNodes,
    };

    this.trackNodes.set(config.trackId, trackNode);
    this.scheduledSources.set(config.trackId, []);
    this.updateTrackAudibility(config.trackId);
    this.updateSoloState();
  }

  private buildEffectChain(effects: Effect[]): {
    effectChainInput: AudioNode;
    effectChainOutput: AudioNode;
    compressor: DynamicsCompressorNode | null;
    eqFilters: BiquadFilterNode[];
    reverbNodes: ReverbNodes | null;
    delayNodes: DelayNodes | null;
  } {
    const passthrough = this.audioContext.createGain();
    let compressor: DynamicsCompressorNode | null = null;
    const eqFilters: BiquadFilterNode[] = [];
    let reverbNodes: ReverbNodes | null = null;
    let delayNodes: DelayNodes | null = null;

    const enabledEffects = effects.filter((e) => e.enabled);
    if (enabledEffects.length === 0) {
      return {
        effectChainInput: passthrough,
        effectChainOutput: passthrough,
        compressor,
        eqFilters,
        reverbNodes,
        delayNodes,
      };
    }

    let currentNode: AudioNode = passthrough;
    let firstNode: AudioNode = passthrough;

    for (const effect of enabledEffects) {
      switch (effect.type) {
        case "compressor": {
          compressor = this.createCompressorNode(effect);
          currentNode.connect(compressor);
          currentNode = compressor;
          break;
        }
        case "eq": {
          const filters = this.createEQFilters(effect);
          if (filters.length > 0) {
            currentNode.connect(filters[0]);
            for (let i = 1; i < filters.length; i++) {
              filters[i - 1].connect(filters[i]);
            }
            currentNode = filters[filters.length - 1];
            eqFilters.push(...filters);
          }
          break;
        }
        case "reverb": {
          reverbNodes = this.createReverbNodes(effect);
          currentNode.connect(reverbNodes.inputGain);
          currentNode = reverbNodes.outputGain;
          break;
        }
        case "delay": {
          delayNodes = this.createDelayNodes(effect);
          currentNode.connect(delayNodes.inputGain);
          currentNode = delayNodes.outputGain;
          break;
        }
      }
    }

    return {
      effectChainInput: firstNode,
      effectChainOutput: currentNode,
      compressor,
      eqFilters,
      reverbNodes,
      delayNodes,
    };
  }

  private createCompressorNode(effect: Effect): DynamicsCompressorNode {
    const params = effect.params as Record<string, number>;
    const compressor = this.audioContext.createDynamicsCompressor();
    compressor.threshold.value = params.threshold ?? -24;
    compressor.ratio.value = params.ratio ?? 4;
    compressor.attack.value = params.attack ?? 0.003;
    compressor.release.value = params.release ?? 0.25;
    compressor.knee.value = params.knee ?? 30;
    return compressor;
  }

  private createEQFilters(effect: Effect): BiquadFilterNode[] {
    const params = effect.params as {
      bands?: Array<{
        type: string;
        frequency: number;
        gain: number;
        q: number;
      }>;
    };
    const bands = params.bands || [];
    const filters: BiquadFilterNode[] = [];

    for (const band of bands) {
      const filter = this.audioContext.createBiquadFilter();
      filter.type = band.type as BiquadFilterType;
      filter.frequency.value = Math.max(20, Math.min(20000, band.frequency));
      filter.gain.value = Math.max(-24, Math.min(24, band.gain));
      filter.Q.value = Math.max(0.1, Math.min(18, band.q));
      filters.push(filter);
    }

    return filters;
  }

  private createReverbNodes(effect: Effect): ReverbNodes {
    const params = effect.params as Record<string, number>;
    const roomSize = params.roomSize ?? 0.5;
    const damping = params.damping ?? 0.5;
    const wetLevel = params.wetLevel ?? 0.5;
    const dryLevel = params.dryLevel ?? 0.7;

    const inputGain = this.audioContext.createGain();
    const dryGain = this.audioContext.createGain();
    const wetGain = this.audioContext.createGain();
    const convolver = this.audioContext.createConvolver();
    const outputGain = this.audioContext.createGain();

    dryGain.gain.value = dryLevel;
    wetGain.gain.value = wetLevel;

    const impulseResponse = this.getOrCreateImpulseResponse(roomSize, damping);
    convolver.buffer = impulseResponse;

    inputGain.connect(dryGain);
    dryGain.connect(outputGain);
    inputGain.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(outputGain);

    return { inputGain, dryGain, wetGain, convolver, outputGain };
  }

  private getOrCreateImpulseResponse(
    roomSize: number,
    damping: number,
  ): AudioBuffer {
    const key = `${roomSize.toFixed(2)}_${damping.toFixed(2)}`;

    if (this.impulseResponseCache.has(key)) {
      return this.impulseResponseCache.get(key)!;
    }

    const sampleRate = this.audioContext.sampleRate;
    const duration = 0.5 + roomSize * 3.5;
    const length = Math.floor(sampleRate * duration);
    const channels = 2;

    const impulseBuffer = this.audioContext.createBuffer(
      channels,
      length,
      sampleRate,
    );

    for (let channel = 0; channel < channels; channel++) {
      const channelData = impulseBuffer.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        const t = i / sampleRate;
        const decay = Math.exp((-3 * t) / duration);
        const noise = (Math.random() * 2 - 1) * decay;
        const dampingFactor = 1 - (damping * t) / duration;
        channelData[i] = noise * dampingFactor;
      }
    }

    this.impulseResponseCache.set(key, impulseBuffer);
    return impulseBuffer;
  }

  private createDelayNodes(effect: Effect): DelayNodes {
    const params = effect.params as Record<string, number>;
    const time = params.time ?? 0.5;
    const feedback = params.feedback ?? 0.3;
    const wetLevel = params.wetLevel ?? 0.5;

    const inputGain = this.audioContext.createGain();
    const delayNode = this.audioContext.createDelay(2);
    const feedbackGain = this.audioContext.createGain();
    const wetGain = this.audioContext.createGain();
    const dryGain = this.audioContext.createGain();
    const outputGain = this.audioContext.createGain();

    delayNode.delayTime.value = Math.max(0, Math.min(2, time));
    feedbackGain.gain.value = Math.max(0, Math.min(0.95, feedback));
    wetGain.gain.value = wetLevel;
    dryGain.gain.value = 1 - wetLevel;

    inputGain.connect(dryGain);
    dryGain.connect(outputGain);
    inputGain.connect(delayNode);
    delayNode.connect(feedbackGain);
    feedbackGain.connect(delayNode);
    delayNode.connect(wetGain);
    wetGain.connect(outputGain);

    return { inputGain, delayNode, feedbackGain, wetGain, dryGain, outputGain };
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
      nodes.panNode.disconnect();
      nodes.outputGain.disconnect();
      nodes.analyser.disconnect();
      if (nodes.compressor) nodes.compressor.disconnect();
      for (const filter of nodes.eqFilters) filter.disconnect();
      if (nodes.reverbNodes) {
        nodes.reverbNodes.inputGain.disconnect();
        nodes.reverbNodes.dryGain.disconnect();
        nodes.reverbNodes.wetGain.disconnect();
        nodes.reverbNodes.convolver.disconnect();
        nodes.reverbNodes.outputGain.disconnect();
      }
      if (nodes.delayNodes) {
        nodes.delayNodes.inputGain.disconnect();
        nodes.delayNodes.delayNode.disconnect();
        nodes.delayNodes.feedbackGain.disconnect();
        nodes.delayNodes.wetGain.disconnect();
        nodes.delayNodes.dryGain.disconnect();
        nodes.delayNodes.outputGain.disconnect();
      }
    }
    this.trackNodes.delete(trackId);
    this.trackConfigs.delete(trackId);
    this.updateSoloState();
  }

  updateTrackVolume(trackId: string, volume: number): void {
    const clamped = Math.max(0, Math.min(4, volume));
    this.trackVolumeOverrides.set(trackId, clamped);
    const nodes = this.trackNodes.get(trackId);
    const config = this.trackConfigs.get(trackId);
    if (nodes && config) {
      config.volume = clamped;
      this.updateTrackAudibility(trackId);
    }
  }

  updateTrackPan(trackId: string, pan: number): void {
    const clamped = Math.max(-1, Math.min(1, pan));
    this.trackPanOverrides.set(trackId, clamped);
    const nodes = this.trackNodes.get(trackId);
    if (nodes) {
      nodes.panNode.pan.setValueAtTime(
        clamped,
        this.audioContext.currentTime,
      );
    }
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.pan = clamped;
    }
  }

  getTrackVolume(trackId: string): number {
    const config = this.trackConfigs.get(trackId);
    return this.trackVolumeOverrides.get(trackId) ?? config?.volume ?? 1;
  }

  getTrackPan(trackId: string): number {
    const config = this.trackConfigs.get(trackId);
    return this.trackPanOverrides.get(trackId) ?? config?.pan ?? 0;
  }

  getMasterVolume(): number {
    return this.masterVolumeOverride;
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

  updateTrackEffects(trackId: string, effects: Effect[]): void {
    const config = this.trackConfigs.get(trackId);
    if (config) {
      config.effects = effects;
      this.createTrack(config);
    }
  }

  scheduleClip(schedule: AudioClipSchedule): void {
    const existingNodes = this.trackNodes.get(schedule.trackId);
    const existingConfig = this.trackConfigs.get(schedule.trackId);

    if (!existingNodes) {
      this.createTrack({
        trackId: schedule.trackId,
        volume: schedule.volume,
        pan: schedule.pan,
        muted: false,
        solo: false,
        effects: schedule.effects,
      });
    } else if (
      existingConfig &&
      JSON.stringify(existingConfig.effects) !==
        JSON.stringify(schedule.effects)
    ) {
      this.updateTrackEffects(schedule.trackId, schedule.effects);
    }

    const trackNodes = this.trackNodes.get(schedule.trackId);
    if (!trackNodes) return;

    const source = this.audioContext.createBufferSource();
    source.buffer = schedule.audioBuffer;
    source.playbackRate.value = schedule.speed;

    const clipGain = this.audioContext.createGain();

    source.connect(clipGain);
    clipGain.connect(trackNodes.inputGain);

    const contextStartTime =
      this.audioContext.currentTime +
      schedule.startTime -
      this.masterClock.currentTime;
    const duration = schedule.endTime - schedule.startTime;

    // Static gain unless the clip has a volume rubber-band / fades — then
    // schedule a gain envelope. Gated so untouched clips behave exactly
    // as before (zero regression).
    const hasEnvelope =
      (schedule.automationVolume && schedule.automationVolume.length > 0) ||
      !!schedule.fadeIn ||
      !!schedule.fadeOut;
    if (hasEnvelope) {
      this.applyClipGainEnvelope(clipGain.gain, schedule, contextStartTime, duration);
    } else {
      clipGain.gain.value = schedule.volume;
    }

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

  /**
   * Schedule a time-varying gain envelope for a clip from its volume
   * automation (rubber-band) + fades. Combines automation × fade into a
   * single curve and schedules linear ramps through the breakpoints,
   * anchored at the clip's timeline t=0 (`clipContextStart`). Handles
   * starting mid-clip (playhead inside the clip) by seeding the value at
   * the current clip-relative time.
   */
  private applyClipGainEnvelope(
    gain: AudioParam,
    schedule: AudioClipSchedule,
    clipContextStart: number,
    duration: number,
  ): void {
    const now = this.audioContext.currentTime;
    const base = Number.isFinite(schedule.volume) ? schedule.volume : 1;
    // Defensive: a non-finite / non-positive duration can't carry an
    // envelope — fall back to static gain rather than schedule garbage.
    if (!Number.isFinite(duration) || duration <= 0) {
      gain.value = Math.max(0, Math.min(4, base));
      return;
    }
    // Drop non-finite automation points so a stray NaN/Infinity can't
    // throw inside setValueAtTime / linearRampToValueAtTime (which would
    // abort scheduling of every later clip in the batch and kill audio).
    const points = (schedule.automationVolume ?? [])
      .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.value))
      .slice()
      .sort((a, b) => a.time - b.time);
    const fadeIn = Math.max(0, Number.isFinite(schedule.fadeIn) ? (schedule.fadeIn as number) : 0);
    const fadeOut = Math.max(0, Number.isFinite(schedule.fadeOut) ? (schedule.fadeOut as number) : 0);
    const clamp = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(4, v)) : base);

    const autoAt = (t: number): number => {
      if (points.length === 0) return base;
      if (t <= points[0].time) return points[0].value;
      const last = points[points.length - 1];
      if (t >= last.time) return last.value;
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (t >= a.time && t <= b.time) {
          const span = Math.max(1e-6, b.time - a.time);
          return a.value + (b.value - a.value) * ((t - a.time) / span);
        }
      }
      return base;
    };
    // Envelope time is CLIP time; a streamed piece starts `off` into its clip.
    const off = Number.isFinite(schedule.envelopeOffset) ? (schedule.envelopeOffset as number) : 0;
    const full = Number.isFinite(schedule.envelopeDuration) ? (schedule.envelopeDuration as number) : duration;
    const fadeAt = (t: number): number => {
      let g = 1;
      if (fadeIn > 0 && t < fadeIn) g *= t / fadeIn;
      if (fadeOut > 0 && t > full - fadeOut)
        g *= Math.max(0, (full - t) / fadeOut);
      return g;
    };
    const gainAt = (t: number) => clamp(autoAt(t + off) * fadeAt(t + off));

    const bset = new Set<number>([0, duration]);
    if (fadeIn > 0) bset.add(fadeIn - off);
    if (fadeOut > 0) bset.add(full - fadeOut - off);
    for (const p of points) bset.add(p.time - off);
    const breaks = Array.from(bset)
      .filter((t) => t >= 0 && t <= duration)
      .sort((a, b) => a - b);

    const startCtx = Math.max(now, clipContextStart);
    const t0 = Math.max(0, startCtx - clipContextStart);
    try {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gainAt(t0), startCtx);
      for (const tb of breaks) {
        if (tb <= t0) continue;
        gain.linearRampToValueAtTime(gainAt(tb), clipContextStart + tb);
      }
    } catch {
      // Never let a bad envelope abort scheduling of later clips.
      gain.value = clamp(base);
    }
  }

  /**
   * Re-apply gain (static or envelope) to an ALREADY-SCHEDULED clip — the
   * live path for editing the timeline volume line / clip volume / fades
   * DURING playback. scheduleClip snapshots gain once at schedule time;
   * without this, volume edits are inaudible until the next play.
   */
  updateClipGain(schedule: AudioClipSchedule): boolean {
    let updated = false;
    for (const [, sources] of this.scheduledSources) {
      for (const s of sources) {
        if (s.clipId !== schedule.clipId) continue;
        const contextStart =
          this.audioContext.currentTime +
          schedule.startTime -
          this.masterClock.currentTime;
        const duration = schedule.endTime - schedule.startTime;
        const hasEnvelope =
          (schedule.automationVolume && schedule.automationVolume.length > 0) ||
          !!schedule.fadeIn ||
          !!schedule.fadeOut;
        try {
          if (hasEnvelope) {
            this.applyClipGainEnvelope(s.gain.gain, schedule, contextStart, duration);
          } else {
            s.gain.gain.cancelScheduledValues(this.audioContext.currentTime);
            s.gain.gain.value = Number.isFinite(schedule.volume) ? schedule.volume : 1;
          }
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
            const alreadyScheduled = existingSources.some(
              (s) => s.clipId === clip.clipId,
            );
            if (!alreadyScheduled) {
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
    this.impulseResponseCache.clear();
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
