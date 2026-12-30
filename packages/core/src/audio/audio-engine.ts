import type { Timeline, Track, Clip, Effect } from "../types/timeline";
import type { MediaItem, Project } from "../types/project";
import { flattenCompoundAudio } from "../timeline/flatten-compounds";
import type {
  AudioEngineConfig,
  AudioTrackRenderInfo,
  AudioClipRenderInfo,
  AudioChannelState,
  RenderedAudio,
  LoudnessMetrics,
  TimeRange,
} from "./types";
import { DEFAULT_AUDIO_CONFIG } from "./types";
import { measureLoudnessOf } from "./loudness";
import { isRetimed, renderRetimedAudio } from "./retimed-audio";

const SEGMENTED_AUDIO_DECODE_THRESHOLD_SECONDS = 120;

type MediaBunnyAudioInput = {
  getPrimaryAudioTrack(): Promise<import("mediabunny").InputAudioTrack | null>;
  getAudioTracks(): Promise<import("mediabunny").InputAudioTrack[]>;
  [Symbol.dispose]?: () => void;
};

class SegmentedAudioDecoder {
  private input: MediaBunnyAudioInput | null = null;
  private sink: InstanceType<typeof import("mediabunny").AudioBufferSink> | null = null;
  private initialized = false;

  constructor(
    private readonly file: File | Blob,
    private readonly audioTrackIndex: number = 0,
  ) {}

  async initialize(): Promise<boolean> {
    if (this.initialized) return true;

    try {
      const { Input, ALL_FORMATS, BlobSource, AudioBufferSink } =
        await import("mediabunny");

      this.input = new Input({
        source: new BlobSource(this.file),
        formats: ALL_FORMATS,
      }) as unknown as MediaBunnyAudioInput;

      const audioTracks = await this.input.getAudioTracks();
      let audioTrack =
        audioTracks[this.audioTrackIndex] ??
        (await this.input.getPrimaryAudioTrack()) ??
        audioTracks[0] ??
        null;

      if (!audioTrack) {
        this.dispose();
        return false;
      }

      const canDecode = await audioTrack.canDecode();
      if (!canDecode) {
        this.dispose();
        return false;
      }

      this.sink = new AudioBufferSink(audioTrack);
      this.initialized = true;
      return true;
    } catch {
      this.dispose();
      return false;
    }
  }

  async *buffers(
    startTime: number,
    endTime: number,
  ): AsyncGenerator<import("mediabunny").WrappedAudioBuffer, void, unknown> {
    if (!this.sink) {
      return;
    }

    for await (const wrapped of this.sink.buffers(startTime, endTime)) {
      yield wrapped;
    }
  }

  dispose(): void {
    if (this.input) {
      this.input[Symbol.dispose]?.();
      this.input = null;
    }

    this.sink = null;
    this.initialized = false;
  }
}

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
  private trackNodes: Map<string, AudioTrackNodes> = new Map();
  private mediaBuffers: Map<string, AudioBuffer> = new Map();
  /**
   * Media known to have no decodable audio (a silent screen recording, a
   * video with no audio track). Without this, every audio chunk of an export
   * re-read and re-demuxed every such video it overlapped, only to fail again.
   */
  private silentMedia: Set<string> = new Set();
  private segmentedAudioDecoders: Map<string, SegmentedAudioDecoder> = new Map();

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
    const panEffect = clip.effects.find((e) => e.type === "pan");
    const pan =
      panEffect && typeof panEffect.params.value === "number"
        ? panEffect.params.value
        : 0;

    return {
      clipId: clip.id,
      mediaId: clip.mediaId,
      sourceTime,
      timelineStartTime: clipStart,
      duration: clipEnd - clipStart,
      volume: clip.volume * trackVolume,
      pan: Math.max(-1, Math.min(1, pan + trackPan)),
      effects: clip.effects,
      fadeIn: clip.fade?.fadeIn,
      fadeOut: clip.fade?.fadeOut,
      speed: (clip as any).speed || 1,
      reversed: (clip as any).reversed || false,
      audioTrackIndex: clip.audioTrackIndex,
      // The volume line (native "volume" keyframes) — without this the
      // export rendered flat clip.volume and the preview's automation was
      // silently missing from the final MP4.
      automationVolume: (clip.keyframes ?? [])
        .filter((k) => k.property === "volume" && typeof k.value === "number" && Number.isFinite(k.value as number))
        // × trackVolume: a volume keyframe REPLACES clip.volume, so the fader
        // has to be applied to the curve as well or it stops working on exactly
        // the clips that carry a fade or a duck.
        .map((k) => ({ time: k.time, value: (k.value as number) * trackVolume }))
        .sort((a, b) => a.time - b.time),
      // The AUDIO chain, which nothing used to read — see AudioClipRenderInfo.
      // Only ENABLED effects travel: a disabled effect must cost nothing, and
      // the presence of this array is what decides whether a clip takes the
      // slower processed path at all.
      audioEffects: (clip.audioEffects ?? []).filter((e) => e.enabled !== false),
      clipTimeOffset: offsetInClip,
      inPoint: clip.inPoint,
      clipDuration: clip.duration,
    };
  }

  /**
   * Run the clip's audio effect chain over its decoded buffer.
   *
   * ── WHY HERE ────────────────────────────────────────────────────────────────
   * This is the ONE place every clip's audio passes through on its way to both
   * the preview and the export, so an effect applied here cannot be honoured in
   * one and missing from the other — the failure mode this codebase has already
   * been bitten by with captions and with blend modes.
   *
   * ── WHY IT IS CACHED ────────────────────────────────────────────────────────
   * `applyEffectChain` renders the buffer through an OfflineAudioContext, which
   * is far too expensive to repeat for every scrub and every export chunk of the
   * same clip. The key includes the effect chain itself, so changing a parameter
   * invalidates it and nothing has to remember to.
   *
   * A clip with no enabled effects returns its buffer untouched and never
   * allocates — which is almost every clip.
   */
  private processedAudioCache: Map<string, AudioBuffer> = new Map();

  private async withAudioEffects(
    buffer: AudioBuffer,
    clipInfo: AudioClipRenderInfo,
  ): Promise<AudioBuffer> {
    const effects = clipInfo.audioEffects ?? [];
    if (effects.length === 0) return buffer;

    const key = `${clipInfo.mediaId}:${clipInfo.audioTrackIndex ?? 0}:${JSON.stringify(
      effects.map((e) => [e.type, e.params]),
    )}`;
    const cached = this.processedAudioCache.get(key);
    if (cached) return cached;

    try {
      const { getAudioEffectsEngine } = await import("./audio-effects-engine");
      const engine = getAudioEffectsEngine();
      if (!engine.isInitialized()) await engine.initialize();
      const result = await engine.applyEffectChain(buffer, effects as Effect[]);
      const out = result.buffer ?? buffer;
      // Bound the cache: a long session must not hold every processed take.
      if (this.processedAudioCache.size > 24) {
        const oldest = this.processedAudioCache.keys().next().value;
        if (oldest !== undefined) this.processedAudioCache.delete(oldest);
      }
      this.processedAudioCache.set(key, out);
      return out;
    } catch (error) {
      // Unprocessed audio is far better than silence: a failed reverb should
      // cost the reverb, not the clip.
      console.warn(
        `[AudioEngine] audio effect chain failed for clip ${clipInfo.clipId}:`,
        error,
      );
      return buffer;
    }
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

    try {
      if (audioTrackIndex === 0) {
        const arrayBuffer = await mediaItem.blob.arrayBuffer();
        const audioBuffer = await context.decodeAudioData(arrayBuffer);
        this.mediaBuffers.set(cacheKey, audioBuffer);
        return audioBuffer;
      }
    } catch {
      // Fall through to mediabunny extraction
    }

    if (mediaItem.type === "video" || audioTrackIndex > 0) {
      try {
        const audioBuffer = await this.extractAudioFromVideo(
          mediaItem,
          context,
          audioTrackIndex,
        );
        if (audioBuffer) {
          this.mediaBuffers.set(cacheKey, audioBuffer);
          return audioBuffer;
        }
      } catch {
        // Video audio extraction failed
      }
    }
    return null;
  }

  private async extractAudioFromVideo(
    mediaItem: MediaItem,
    context: BaseAudioContext,
    audioTrackIndex: number = 0,
  ): Promise<AudioBuffer | null> {
    if (!mediaItem.blob) return null;

    try {
      const mediabunny = await import("mediabunny");
      const { Input, ALL_FORMATS, BlobSource, AudioSampleSink } = mediabunny;

      const input = new Input({
        source: new BlobSource(mediaItem.blob),
        formats: ALL_FORMATS,
      });

      const audioTracks = await input.getAudioTracks();
      let audioTrack =
        audioTracks[audioTrackIndex] ??
        (await input.getPrimaryAudioTrack()) ??
        audioTracks[0] ??
        null;

      // A video with NO audio track: this used to throw on `null.canDecode()`
      // past the dispose, leaking a whole demuxer (and its reads of the file)
      // on every call — and a long export calls this once per audio chunk per
      // silent video. 25 minutes of nested sequences grew the tab past 6 GB.
      if (!audioTrack) {
        input[Symbol.dispose]?.();
        return null;
      }

      const canDecode = await audioTrack.canDecode();
      if (!canDecode) {
        input[Symbol.dispose]?.();
        return null;
      }

      const duration = await audioTrack.computeDuration();
      if (!duration || duration <= 0) {
        input[Symbol.dispose]?.();
        return null;
      }

      const sampleRate = context.sampleRate;
      const channels = 2;
      const samplesPerSecond = 1000;
      const totalSamplePoints = Math.ceil(duration * samplesPerSecond);

      const sink = new AudioSampleSink(audioTrack);
      const timestamps = Array.from(
        { length: totalSamplePoints },
        (_, i) => i / samplesPerSecond,
      );

      const allSamples: Float32Array[] = [];

      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) {
          allSamples.push(new Float32Array(0));
          continue;
        }
        const bytesNeeded = sample.allocationSize({
          format: "f32",
          planeIndex: 0,
        });
        const floats = new Float32Array(bytesNeeded / 4);
        sample.copyTo(floats, { format: "f32", planeIndex: 0 });
        allSamples.push(floats);
        sample.close();
      }

      input[Symbol.dispose]?.();

      const totalFrames = Math.ceil(duration * sampleRate);
      const leftChannel = new Float32Array(totalFrames);
      const rightChannel = new Float32Array(totalFrames);

      let frameIndex = 0;
      for (const sampleData of allSamples) {
        if (sampleData.length === 0) continue;
        const numChannels = sampleData.length >= 2 ? 2 : 1;
        const framesInSample = Math.floor(sampleData.length / numChannels);

        for (let i = 0; i < framesInSample && frameIndex < totalFrames; i++) {
          if (numChannels === 2) {
            leftChannel[frameIndex] = sampleData[i * 2] || 0;
            rightChannel[frameIndex] = sampleData[i * 2 + 1] || 0;
          } else {
            leftChannel[frameIndex] = sampleData[i] || 0;
            rightChannel[frameIndex] = sampleData[i] || 0;
          }
          frameIndex++;
        }
      }

      if (frameIndex === 0) {
        return null;
      }

      const audioBuffer = context.createBuffer(channels, frameIndex, sampleRate);
      audioBuffer.copyToChannel(leftChannel.subarray(0, frameIndex), 0);
      audioBuffer.copyToChannel(rightChannel.subarray(0, frameIndex), 1);

      return audioBuffer;
    } catch (error) {
      return null;
    }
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
    const audioBuffer = await this.withAudioEffects(decoded, clipInfo);

    const { gainNode } = this.createClipOutputNodes(context, clipInfo);
    const source = context.createBufferSource();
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
    source.buffer = heard;

    source.connect(gainNode);
    const contextStartTime = Math.max(
      0,
      clipInfo.timelineStartTime - renderStartTime,
    );
    this.applyFades(gainNode, clipInfo, contextStartTime);

    source.start(contextStartTime, retimed ? 0 : clipInfo.sourceTime, clipInfo.duration);
  }

  private shouldUseSegmentedAudioDecoding(
    mediaItem: MediaItem,
    clipInfo: AudioClipRenderInfo,
  ): boolean {
    return (
      mediaItem.metadata.duration >= SEGMENTED_AUDIO_DECODE_THRESHOLD_SECONDS &&
      !isRetimed(clipInfo) &&
      // A clip with an effect chain takes the whole-buffer path, because the
      // chain is applied to a decoded buffer and the segmented path never
      // produces one. Without this the effect would be honoured on short media
      // and silently dropped on long media — which is worse than not having it,
      // since the difference only shows up on the clips people care most about.
      (clipInfo.audioEffects?.length ?? 0) === 0
    );
  }

  private async renderClipToContextFromSegments(
    context: OfflineAudioContext,
    mediaItem: MediaItem,
    clipInfo: AudioClipRenderInfo,
    renderStartTime: number,
  ): Promise<boolean> {
    const decoder = await this.getSegmentedAudioDecoder(mediaItem, clipInfo.audioTrackIndex ?? 0);
    if (!decoder) {
      return false;
    }

    const rangeStart = Math.max(0, clipInfo.sourceTime);
    const rangeEnd = rangeStart + clipInfo.duration;
    if (rangeEnd <= rangeStart) {
      return false;
    }

    const { gainNode } = this.createClipOutputNodes(context, clipInfo);
    const contextStartTime = Math.max(
      0,
      clipInfo.timelineStartTime - renderStartTime,
    );
    this.applyFades(gainNode, clipInfo, contextStartTime);

    let rendered = false;

    for await (const wrapped of decoder.buffers(rangeStart, rangeEnd)) {
      const bufferStart = wrapped.timestamp;
      const bufferEnd = wrapped.timestamp + wrapped.duration;
      const overlapStart = Math.max(rangeStart, bufferStart);
      const overlapEnd = Math.min(rangeEnd, bufferEnd);

      if (overlapEnd <= overlapStart) {
        continue;
      }

      const source = context.createBufferSource();
      source.buffer = wrapped.buffer;
      source.connect(gainNode);
      source.start(
        contextStartTime + (overlapStart - rangeStart),
        overlapStart - bufferStart,
        overlapEnd - overlapStart,
      );
      rendered = true;
    }

    return rendered;
  }

  private createClipOutputNodes(
    context: OfflineAudioContext,
    clipInfo: AudioClipRenderInfo,
  ): {
    gainNode: GainNode;
    pannerNode: StereoPannerNode;
  } {
    const gainNode = context.createGain();
    gainNode.gain.value = clipInfo.volume;

    const pannerNode = context.createStereoPanner();
    pannerNode.pan.value = Math.max(-1, Math.min(1, clipInfo.pan));

    gainNode.connect(pannerNode);
    pannerNode.connect(context.destination);

    return { gainNode, pannerNode };
  }

  private async getSegmentedAudioDecoder(
    mediaItem: MediaItem,
    audioTrackIndex: number = 0,
  ): Promise<SegmentedAudioDecoder | null> {
    if (!mediaItem.blob) {
      return null;
    }

    const cacheKey = audioTrackIndex > 0
      ? `${mediaItem.id}:${audioTrackIndex}`
      : mediaItem.id;
    const cached = this.segmentedAudioDecoders.get(cacheKey);
    if (cached) {
      return cached;
    }

    const decoder = new SegmentedAudioDecoder(mediaItem.blob, audioTrackIndex);
    const initialized = await decoder.initialize();
    if (!initialized) {
      // Release what initialize opened before deciding there was no audio.
      try { decoder.dispose(); } catch { /* nothing to release */ }
      return null;
    }

    this.segmentedAudioDecoders.set(cacheKey, decoder);
    return decoder;
  }

  private applyFades(
    gainNode: GainNode,
    clipInfo: AudioClipRenderInfo,
    startTime: number,
  ): void {
    const { fadeIn, fadeOut, duration, volume } = clipInfo;
    const points = (clipInfo.automationVolume ?? []).filter(
      (p) => Number.isFinite(p.time) && Number.isFinite(p.value),
    );

    if (points.length === 0) {
      // No volume automation — legacy static gain + fades, unchanged.
      if (fadeIn && fadeIn > 0) {
        gainNode.gain.setValueAtTime(0, startTime);
        gainNode.gain.linearRampToValueAtTime(volume, startTime + fadeIn);
      }
      if (fadeOut && fadeOut > 0) {
        const fadeOutStart = startTime + duration - fadeOut;
        gainNode.gain.setValueAtTime(volume, fadeOutStart);
        gainNode.gain.linearRampToValueAtTime(0, startTime + duration);
      }
      return;
    }

    // Volume line present → render the automation × fade envelope as linear
    // ramps, mirroring the realtime graph's applyClipGainEnvelope so the
    // export sounds exactly like the preview. Automation times are
    // CLIP-local; the rendered segment may start mid-clip (clipTimeOffset).
    const offset = clipInfo.clipTimeOffset ?? 0;
    const base = Number.isFinite(volume) ? volume : 1;
    const clamp = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(4, v)) : base);
    const autoAt = (clipLocalT: number): number => {
      if (clipLocalT <= points[0].time) return points[0].value;
      const last = points[points.length - 1];
      if (clipLocalT >= last.time) return last.value;
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (clipLocalT >= a.time && clipLocalT <= b.time) {
          const span = Math.max(1e-6, b.time - a.time);
          return a.value + (b.value - a.value) * ((clipLocalT - a.time) / span);
        }
      }
      return base;
    };
    const fi = Math.max(0, fadeIn ?? 0);
    const fo = Math.max(0, fadeOut ?? 0);
    const fadeAt = (t: number): number => {
      let g = 1;
      if (fi > 0 && t < fi) g *= t / fi;
      if (fo > 0 && t > duration - fo) g *= Math.max(0, (duration - t) / fo);
      return g;
    };
    const gainAt = (t: number) => clamp(autoAt(t + offset) * fadeAt(t));

    const bset = new Set<number>([0, duration]);
    if (fi > 0) bset.add(Math.min(duration, fi));
    if (fo > 0) bset.add(Math.max(0, duration - fo));
    for (const p of points) {
      const t = p.time - offset;
      if (t > 0 && t < duration) bset.add(t);
    }
    const breaks = Array.from(bset).sort((a, b) => a - b);
    try {
      gainNode.gain.setValueAtTime(gainAt(0), startTime);
      for (const tb of breaks) {
        if (tb <= 0) continue;
        gainNode.gain.linearRampToValueAtTime(gainAt(tb), startTime + tb);
      }
    } catch {
      // A bad breakpoint must never abort the render — fall back to flat.
      gainNode.gain.value = clamp(base);
    }
  }

  async mixTracks(
    buffers: AudioBuffer[],
    volumes: number[],
    pans: number[],
  ): Promise<AudioBuffer> {
    this.ensureInitialized();

    if (buffers.length === 0) {
      return this.audioContext!.createBuffer(
        this.config.channels,
        this.config.sampleRate,
        this.config.sampleRate,
      );
    }
    const maxLength = Math.max(...buffers.map((b) => b.length));
    const sampleRate = buffers[0].sampleRate;
    const offlineContext = new OfflineAudioContext(
      this.config.channels,
      maxLength,
      sampleRate,
    );
    for (let i = 0; i < buffers.length; i++) {
      const source = offlineContext.createBufferSource();
      source.buffer = buffers[i];

      const gain = offlineContext.createGain();
      gain.gain.value = volumes[i] ?? 1;

      const panner = offlineContext.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pans[i] ?? 0));

      source.connect(gain);
      gain.connect(panner);
      panner.connect(offlineContext.destination);

      source.start(0);
    }

    return offlineContext.startRendering();
  }

  getChannelStates(timeline: Timeline): AudioChannelState[] {
    return timeline.tracks
      .filter((track) => track.type === "audio" || track.type === "video")
      .map((track) => ({
        trackId: track.id,
        volume: 1, // Default volume, would be stored in track
        pan: 0, // Default pan
        muted: track.muted,
        solo: track.solo,
        peakLevel: 0,
        rmsLevel: 0,
      }));
  }

  async applyEffect(buffer: AudioBuffer, effect: Effect): Promise<AudioBuffer> {
    this.ensureInitialized();

    if (!effect.enabled) return buffer;

    const offlineContext = new OfflineAudioContext(
      buffer.numberOfChannels,
      buffer.length,
      buffer.sampleRate,
    );

    const source = offlineContext.createBufferSource();
    source.buffer = buffer;
    const effectNode = this.createEffectNode(offlineContext, effect);

    if (effectNode) {
      source.connect(effectNode);
      effectNode.connect(offlineContext.destination);
    } else {
      source.connect(offlineContext.destination);
    }

    source.start(0);
    return offlineContext.startRendering();
  }

  private createEffectNode(
    context: BaseAudioContext,
    effect: Effect,
  ): AudioNode | null {
    const params = effect.params as Record<string, number>;

    switch (effect.type) {
      case "gain":
        const gainNode = context.createGain();
        gainNode.gain.value = params.value ?? 1;
        return gainNode;

      case "pan":
        const pannerNode = context.createStereoPanner();
        pannerNode.pan.value = Math.max(-1, Math.min(1, params.value ?? 0));
        return pannerNode;

      case "eq":
        return this.createEQNode(context, effect);

      case "compressor":
        const compressor = context.createDynamicsCompressor();
        compressor.threshold.value = params.threshold ?? -24;
        compressor.ratio.value = params.ratio ?? 4;
        compressor.attack.value = params.attack ?? 0.003;
        compressor.release.value = params.release ?? 0.25;
        compressor.knee.value = params.knee ?? 30;
        return compressor;

      case "delay":
        const delay = context.createDelay(2);
        delay.delayTime.value = params.time ?? 0.5;
        return delay;

      default:
        return null;
    }
  }

  private createEQNode(
    context: BaseAudioContext,
    effect: Effect,
  ): AudioNode | null {
    const bands = (
      effect.params as {
        bands?: Array<{
          type: string;
          frequency: number;
          gain: number;
          q: number;
        }>;
      }
    ).bands;
    if (!bands || bands.length === 0) return null;

    let firstNode: BiquadFilterNode | null = null;
    let lastNode: BiquadFilterNode | null = null;

    for (const band of bands) {
      const filter = context.createBiquadFilter();
      filter.type = band.type as BiquadFilterType;
      filter.frequency.value = band.frequency;
      filter.gain.value = band.gain;
      filter.Q.value = band.q;

      if (!firstNode) {
        firstNode = filter;
      }
      if (lastNode) {
        lastNode.connect(filter);
      }
      lastNode = filter;
    }

    return firstNode;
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

    for (const decoder of this.segmentedAudioDecoders.values()) {
      decoder.dispose();
    }
    this.segmentedAudioDecoders.clear();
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
    this.trackNodes.clear();

    if (this.audioContext) {
      await this.audioContext.close();
      this.audioContext = null;
    }

    this.masterGain = null;
    this.initialized = false;
  }
}

interface AudioTrackNodes {
  gainNode: GainNode;
  pannerNode: StereoPannerNode;
  effectNodes: AudioNode[];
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
