import type { Timeline, Track, Clip } from "../types/timeline";
import type { MediaItem, Project } from "../types/project";
import { flattenCompoundAudio } from "../timeline/flatten-compounds";
import type {
  AudioEngineConfig,
  AudioTrackRenderInfo,
  AudioClipRenderInfo,
  RenderedAudio,
  LoudnessMetrics,
  TimeRange,
} from "./types";
import { DEFAULT_AUDIO_CONFIG } from "./types";
import { measureLoudnessOf } from "./loudness";
import { isRetimed, renderRetimedAudio } from "./retimed-audio";
import { activeAudioEffects, processedAudio } from "./audio-effects-engine";
import { clipLevels, clipPan, scheduleGain } from "./clip-levels";
import { assembleAudio, decodeAudio, openAudioTrack, resampleAudio } from "./decode-audio";

const SEGMENTED_AUDIO_DECODE_THRESHOLD_SECONDS = 120;

/**
 * AudioEngine handles audio rendering and mixing for video projects.
 * Manages audio context, multiple tracks, and applies effects.
 *
 * Usage:
 * ```ts
 * const engine = new AudioEngine({ sampleRate: 48000 });
 * await engine.initialize();
 * const audio = await engine.renderAudio(project, 0, 5);
 * ```
 */
export class AudioEngine {
  private audioContext: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private initialized = false;
  private config: AudioEngineConfig;
  private mediaBuffers: Map<string, AudioBuffer> = new Map();
  /**
   * Media known to have no decodable audio (a silent screen recording, a
   * video with no audio track). Without this, every audio chunk of an export
   * re-read and re-demuxed every such video it overlapped, only to fail again.
   */
  private silentMedia: Set<string> = new Set();
  private openTracks: Map<string, NonNullable<Awaited<ReturnType<typeof openAudioTrack>>>> = new Map();

  /**
   * Creates a new AudioEngine instance.
   *
   * @param config - Optional audio configuration
   */
  constructor(config: Partial<AudioEngineConfig> = {}) {
    this.config = { ...DEFAULT_AUDIO_CONFIG, ...config };
  }

  /**
   * Initializes the AudioEngine and creates the audio context.
   * Must be called before rendering audio.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      this.audioContext = new AudioContext({
        sampleRate: this.config.sampleRate,
        latencyHint: this.config.latencyHint,
      });

      this.masterGain = this.audioContext.createGain();
      this.masterGain.connect(this.audioContext.destination);

      this.initialized = true;
    } catch (error) {
      throw new Error(
        `AudioEngine initialization failed: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
    }
  }

  /**
   * Checks if the AudioEngine is initialized.
   *
   * @returns true if engine is ready for rendering, false otherwise
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Gets the underlying Web Audio API AudioContext.
   * Useful for advanced audio processing and effects.
   *
   * @returns AudioContext instance
   * @throws Error if engine is not initialized
   */
  getAudioContext(): AudioContext {
    this.ensureInitialized();
    return this.audioContext!;
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.audioContext) {
      throw new Error("AudioEngine not initialized. Call initialize() first.");
    }
  }

  /**
   * Renders audio for a time range, mixing all active audio tracks.
   * Respects muting, solo, and effects on each track.
   *
   * @param project - The project containing timeline and media
   * @param startTime - Start time in seconds
   * @param duration - Duration to render in seconds
   * @returns Rendered audio buffer with metadata
   */
  async renderAudio(
    project: Project,
    startTime: number,
    duration: number,
  ): Promise<RenderedAudio> {
    this.ensureInitialized();

    // `timeline` is deliberately not destructured here: the mixer must read the
    // FLATTENED one (see below), and pulling the raw one into scope is how a
    // later edit reaches for the wrong variable and silently loses nested audio.
    const { mediaLibrary, settings } = project;
    const sampleRate = settings.sampleRate || this.config.sampleRate;
    const channels = settings.channels || this.config.channels;
    const safeDuration = Math.max(duration, 0.001);
    const frameCount = Math.max(1, Math.ceil(safeDuration * sampleRate));
    const offlineContext = new OfflineAudioContext(
      channels,
      frameCount,
      sampleRate,
    );
    /**
     * NESTED SEQUENCES ARE FLATTENED BEFORE THE MIXER SEES THEM.
     *
     * A compound instance is one clip whose `mediaId` names a sequence, not a
     * file — so the mixer below finds no media for it and contributes silence.
     * A nested sequence would play with a picture and no sound.
     *
     * The picture solves this by recursion (the compound's tracks go through a
     * whole `renderFrame`); audio has no equivalent, and teaching the mixer
     * about sequences would put timeline structure inside a thing whose job is
     * to sum samples. `flattenCompoundAudio` hands it a timeline with no
     * sequences in it instead — the inner clips, offset, trimmed and
     * gain-scaled to the instance — so the mixer stays a mixer.
     *
     * Returns the timeline untouched when nothing is nested, so an ordinary
     * project pays nothing.
     */
    const audioTracks = this.getAudioTracksAtTime(
      flattenCompoundAudio(project),
      startTime,
      duration,
    );
    const hasSoloTracks = audioTracks.some((t) => t.solo);
    for (const trackInfo of audioTracks) {
      if (this.isTrackMuted(trackInfo, hasSoloTracks)) continue;

      for (const clipInfo of trackInfo.clips) {
        const mediaItem = mediaLibrary.items.find(
          (m) => m.id === clipInfo.mediaId,
        );
        if (!mediaItem) continue;
        await this.renderClipToContext(
          offlineContext,
          mediaItem,
          clipInfo,
          startTime,
        );
      }
    }
    const renderedBuffer = await offlineContext.startRendering();

    return {
      buffer: renderedBuffer,
      startTime,
      duration,
      channels,
      sampleRate,
    };
  }

  /**
   * Determines if a track should be muted during rendering.
   * Accounts for both explicit muting and solo mode logic.
   *
   * @param trackInfo - Track render information with mute/solo flags
   * @param hasSoloTracks - Whether any tracks have solo enabled
   * @returns true if the track should be muted, false otherwise
   */
  isTrackMuted(
    trackInfo: AudioTrackRenderInfo,
    hasSoloTracks: boolean,
  ): boolean {
    if (trackInfo.muted) return true;
    if (hasSoloTracks && !trackInfo.solo) return true;

    return false;
  }

  /**
   * Gets which tracks are audible based on mute and solo state.
   *
   * @param tracks - Array of tracks to evaluate
   * @returns Map of trackId to audibility boolean
   */
  getEffectiveTrackAudibility(tracks: Track[]): Map<string, boolean> {
    const audibility = new Map<string, boolean>();
    const hasSoloTracks = tracks.some((t) => t.solo);

    for (const track of tracks) {
      // Track is audible if:
      // 1. Not muted AND
      // 2. Either no tracks are soloed OR this track is soloed
      const isAudible = !track.muted && (!hasSoloTracks || track.solo);
      audibility.set(track.id, isAudible);
    }

    return audibility;
  }

  private getAudioTracksAtTime(
    timeline: Timeline,
    startTime: number,
    duration: number,
  ): AudioTrackRenderInfo[] {
    const result: AudioTrackRenderInfo[] = [];
    const endTime = startTime + duration;

    timeline.tracks.forEach((track, index) => {
      if (track.type !== "audio" && track.type !== "video") return;

      const clips = this.getClipsInRange(track, startTime, endTime);
      if (clips.length === 0) return;

      result.push({
        trackId: track.id,
        index,
        muted: track.muted,
        solo: track.solo,
        clips: clips.map((clip) =>
          this.createClipRenderInfo(
            clip,
            startTime,
            endTime,
            // The channel fader, folded in here so the exported file is the
            // same mix the preview plays. Absent on every pre-fader project,
            // which must keep meaning unity/centre.
            track.volume ?? 1,
            track.pan ?? 0,
          ),
        ),
      });
    });

    return result;
  }

  private getClipsInRange(
    track: Track,
    startTime: number,
    endTime: number,
  ): Clip[] {
    return track.clips.filter((clip) => {
      // A muted clip is silent — and not decoded at all. `muted` used to be
      // stored (audio/setMuted, the clip menu, the agent's audio-mix tool)
      // and then ignored here, so a muted clip still played at its volume.
      if (clip.muted) return false;
      const clipEnd = clip.startTime + clip.duration;
      return clip.startTime < endTime && clipEnd > startTime;
    });
  }

  private createClipRenderInfo(
    clip: Clip,
    rangeStart: number,
    rangeEnd: number,
    /**
     * The TRACK's fader and pan, folded into this clip.
     *
     * There is one gain node and one panner per clip in the offline graph, and
     * no separate channel stage, so the channel's contribution is multiplied in
     * here. Gain is linear, so folding it into the clip gain and into every
     * automation point is exactly equivalent to a real fader — but it has to be
     * BOTH, because a volume keyframe REPLACES `clip.volume` rather than
     * scaling it, and scaling only one of them would make the fader stop
     * working the moment a clip had a volume curve on it.
     *
     * Pan is summed and clamped rather than cascaded: two panners in series are
     * not the same as one at the sum, and a single stage is what a channel strip
     * actually is.
     */
    trackVolume: number = 1,
    trackPan: number = 0,
  ): AudioClipRenderInfo {
    const clipStart = Math.max(clip.startTime, rangeStart);
    const clipEnd = Math.min(clip.startTime + clip.duration, rangeEnd);
    const offsetInClip = clipStart - clip.startTime;
    const sourceTime = clip.inPoint + offsetInClip;
    const levels = clipLevels(clip);

    return {
      clipId: clip.id,
      mediaId: clip.mediaId,
      sourceTime,
      timelineStartTime: clipStart,
      duration: clipEnd - clipStart,
      ...levels,
      // A volume line REPLACES clip.volume, so the fader goes on both.
      volume: levels.volume * trackVolume,
      automationVolume: levels.automationVolume?.map((p) => ({ time: p.time, value: p.value * trackVolume })),
      pan: Math.max(-1, Math.min(1, clipPan(clip) + trackPan)),
      speed: clip.speed || 1,
      reversed: clip.reversed || false,
      audioTrackIndex: clip.audioTrackIndex,
      audioEffects: activeAudioEffects(clip),
      clipTimeOffset: offsetInClip,
      inPoint: clip.inPoint,
      clipDuration: clip.duration,
    };
  }

  private async getAudioBuffer(
    mediaItem: MediaItem,
    context: BaseAudioContext,
    audioTrackIndex: number = 0,
  ): Promise<AudioBuffer | null> {
    const cacheKey = audioTrackIndex > 0
      ? `${mediaItem.id}:${audioTrackIndex}`
      : mediaItem.id;
    const cached = this.mediaBuffers.get(cacheKey);
    if (cached) return cached;

    if (!mediaItem.blob) {
      console.warn(`No blob available for media item ${mediaItem.id}`);
      return null;
    }

    const audioBuffer = await decodeAudio(mediaItem.blob, context, audioTrackIndex);
    if (audioBuffer) this.mediaBuffers.set(cacheKey, audioBuffer);
    return audioBuffer;
  }

  private async renderClipToContext(
    context: OfflineAudioContext,
    mediaItem: MediaItem,
    clipInfo: AudioClipRenderInfo,
    renderStartTime: number,
  ): Promise<void> {
    const silentKey = `${mediaItem.id}:${clipInfo.audioTrackIndex ?? 0}`;
    if (this.silentMedia.has(silentKey)) return;
    if (this.shouldUseSegmentedAudioDecoding(mediaItem, clipInfo)) {
      const renderedSegment = await this.renderClipToContextFromSegments(
        context,
        mediaItem,
        clipInfo,
        renderStartTime,
      );
      if (renderedSegment) {
        return;
      }
    }

    const decoded = await this.getAudioBuffer(mediaItem, context, clipInfo.audioTrackIndex ?? 0);
    if (!decoded) {
      if (mediaItem.blob) this.silentMedia.add(silentKey);
      return;
    }
    const audioBuffer = await processedAudio(decoded, clipInfo.audioEffects ?? []);

    const retimed = isRetimed(clipInfo);
    const heard = retimed
      ? renderRetimedAudio(context, audioBuffer, {
          clipId: clipInfo.clipId,
          inPoint: clipInfo.inPoint ?? clipInfo.sourceTime,
          duration: clipInfo.clipDuration ?? clipInfo.duration,
          speed: clipInfo.speed,
          reversed: clipInfo.reversed,
        }, clipInfo.clipTimeOffset ?? 0, clipInfo.duration)
      : audioBuffer;
    this.play(context, heard, retimed ? 0 : clipInfo.sourceTime, clipInfo, renderStartTime);
  }

  /** One clip into the mix: its sound, its gain curve, its place left to right. */
  private play(
    context: OfflineAudioContext,
    buffer: AudioBuffer,
    offset: number,
    clipInfo: AudioClipRenderInfo,
    renderStartTime: number,
  ): void {
    const at = Math.max(0, clipInfo.timelineStartTime - renderStartTime);
    const from = clipInfo.clipTimeOffset ?? 0;
    const source = context.createBufferSource();
    source.buffer = buffer;
    const gain = context.createGain();
    scheduleGain(gain.gain, clipInfo, clipInfo.clipDuration ?? clipInfo.duration, from, from + clipInfo.duration, at);
    const panner = context.createStereoPanner();
    panner.pan.value = clipInfo.pan;
    source.connect(gain).connect(panner).connect(context.destination);
    source.start(at, offset, clipInfo.duration);
  }

  /** Long media is decoded piece by piece, unless its effects or its speed
   *  need all of it. */
  private shouldUseSegmentedAudioDecoding(
    mediaItem: MediaItem,
    clipInfo: AudioClipRenderInfo,
  ): boolean {
    return (
      mediaItem.metadata.duration >= SEGMENTED_AUDIO_DECODE_THRESHOLD_SECONDS &&
      !isRetimed(clipInfo) &&
      (clipInfo.audioEffects?.length ?? 0) === 0
    );
  }

  private async renderClipToContextFromSegments(
    context: OfflineAudioContext,
    mediaItem: MediaItem,
    clipInfo: AudioClipRenderInfo,
    renderStartTime: number,
  ): Promise<boolean> {
    if (!mediaItem.blob) return false;
    const key = `${mediaItem.id}:${clipInfo.audioTrackIndex ?? 0}`;
    const opened = this.openTracks.get(key) ?? (await openAudioTrack(mediaItem.blob, clipInfo.audioTrackIndex ?? 0));
    if (!opened) return false;
    this.openTracks.set(key, opened);

    // A little more on both sides, so the change of rate has its neighbours.
    // Whole seconds, so the pieces line up with each other.
    const from = Math.max(0, Math.floor(clipInfo.sourceTime - 0.1));
    const piece = await assembleAudio(opened.sink, from, clipInfo.sourceTime + clipInfo.duration + 0.1);
    if (!piece) return false;
    this.play(context, resampleAudio(piece, context.sampleRate), clipInfo.sourceTime - from, clipInfo, renderStartTime);
    return true;
  }

  detectSilence(buffer: AudioBuffer, threshold: number = -60): TimeRange[] {
    const silentRanges: TimeRange[] = [];
    const channelData = buffer.getChannelData(0);
    const sampleRate = buffer.sampleRate;
    const thresholdLinear = Math.pow(10, threshold / 20);

    let silenceStart: number | null = null;
    const windowSize = Math.floor(sampleRate * 0.1); // 100ms window

    for (let i = 0; i < channelData.length; i += windowSize) {
      const end = Math.min(i + windowSize, channelData.length);
      let maxAmp = 0;

      for (let j = i; j < end; j++) {
        maxAmp = Math.max(maxAmp, Math.abs(channelData[j]));
      }

      const isSilent = maxAmp < thresholdLinear;
      const currentTime = i / sampleRate;

      if (isSilent && silenceStart === null) {
        silenceStart = currentTime;
      } else if (!isSilent && silenceStart !== null) {
        silentRanges.push({ start: silenceStart, end: currentTime });
        silenceStart = null;
      }
    }
    if (silenceStart !== null) {
      silentRanges.push({
        start: silenceStart,
        end: buffer.duration,
      });
    }

    return silentRanges;
  }

  /**
   * Loudness of a decoded buffer, to BS.1770-4.
   *
   * This used to be `20*log10(rms_of_channel_0) - 0.691` with `range: 10`
   * hard-coded — RMS wearing a LUFS label, which is a different quantity and
   * the wrong one for every "put the bed N dB under the dialogue" decision the
   * mixer makes. The real meter lives in ./loudness.ts and is calibrated
   * against the EBU reference tones.
   */
  measureLoudness(buffer: AudioBuffer): LoudnessMetrics {
    const channels: Float32Array[] = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      channels.push(buffer.getChannelData(c));
    }
    const r = measureLoudnessOf(channels, buffer.sampleRate);
    return {
      integrated: r.integrated,
      shortTerm: r.shortTerm,
      momentary: r.momentary,
      truePeak: r.truePeak,
      range: r.range,
    };
  }

  clearCache(): void {
    this.mediaBuffers.clear();
    this.silentMedia.clear();

    for (const opened of this.openTracks.values()) opened.close();
    this.openTracks.clear();
  }

  async resume(): Promise<void> {
    if (this.audioContext?.state === "suspended") {
      await this.audioContext.resume();
    }
  }

  async suspend(): Promise<void> {
    if (this.audioContext?.state === "running") {
      await this.audioContext.suspend();
    }
  }

  async dispose(): Promise<void> {
    this.clearCache();

    if (this.audioContext) {
      await this.audioContext.close();
      this.audioContext = null;
    }

    this.masterGain = null;
    this.initialized = false;
  }
}

let audioEngineInstance: AudioEngine | null = null;

export function getAudioEngine(): AudioEngine {
  if (!audioEngineInstance) {
    audioEngineInstance = new AudioEngine();
  }
  return audioEngineInstance;
}

export async function initializeAudioEngine(): Promise<AudioEngine> {
  const engine = getAudioEngine();
  await engine.initialize();
  return engine;
}
