import type { ClipPan } from "./clip-levels";
import type { HeardClip } from "./heard-timeline";

export interface AudioWaveformData {
  readonly peaks: Float32Array;
  readonly rms: Float32Array;
  readonly sampleRate: number;
  readonly samplesPerPixel: number;
  readonly duration: number;
}

export interface LoudnessMetrics {
  readonly integrated: number; // LUFS
  readonly shortTerm: number; // LUFS
  readonly momentary: number; // LUFS
  readonly truePeak: number; // dBTP
  readonly range: number; // LU
}

export interface TimeRange {
  readonly start: number;
  readonly end: number;
}

export interface AudioTrackRenderInfo {
  readonly trackId: string;
  readonly index: number;
  readonly muted: boolean;
  readonly solo: boolean;
  readonly clips: AudioClipRenderInfo[];
}

export interface AudioClipRenderInfo extends Readonly<ClipPan> {
  readonly clipId: string;
  readonly mediaId: string;
  readonly sourceTime: number;
  readonly timelineStartTime: number;
  readonly duration: number;
  readonly volume: number;
  /** The track's pan, added to the clip's own. */
  readonly trackPan: number;
  readonly fadeIn?: number;
  readonly fadeOut?: number;
  readonly speed?: number;
  readonly reversed?: boolean;
  /** Zero-based index of the audio track within the source media file to use. */
  readonly audioTrackIndex?: number;
  /**
   * Volume automation breakpoints (from the clip's native "volume"
   * keyframes; time = CLIP-local seconds from the clip's own start,
   * value = gain). Rendered as linear gain ramps so exports match the
   * preview's volume line.
   */
  readonly automationVolume?: ReadonlyArray<{ time: number; value: number }>;
  /** The clip this is a part of, from the heard timeline. */
  readonly clip: HeardClip;
  readonly via?: HeardClip["via"];
  /** How far into the clip the render range starts (clip-local seconds). */
  readonly clipTimeOffset?: number;
  /** The clip's own in point and full length, for a retimed clip. */
  readonly inPoint?: number;
  readonly clipDuration?: number;
}

export interface RenderedAudio {
  readonly buffer: AudioBuffer;
  readonly startTime: number;
  readonly duration: number;
  readonly channels: number;
  readonly sampleRate: number;
}

export interface AudioEngineConfig {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bufferSize: number;
  readonly latencyHint: "interactive" | "balanced" | "playback";
}

export const DEFAULT_AUDIO_CONFIG: AudioEngineConfig = {
  sampleRate: 48000,
  channels: 2,
  bufferSize: 4096,
  latencyHint: "interactive",
};
