import type { EasingType } from "../types/timeline";
import { AnimationEngine } from "./animation-engine";

export interface SpeedKeyframe {
  id: string;
  time: number;
  speed: number;
  easing: EasingType;
}

export interface FreezeFrame {
  id: string;
  clipId: string;
  sourceTime: number;
  startTime: number;
  duration: number;
}

export interface ClipSpeedData {
  clipId: string;
  baseSpeed: number;
  reverse: boolean;
  keyframes: SpeedKeyframe[];
  pitchCorrection: boolean;
  freezeFrames: FreezeFrame[];
  originalDuration: number;
}

export const SPEED_MIN = 0.1;
export const SPEED_MAX = 20;

export class SpeedEngine {
  private clipSpeedData: Map<string, ClipSpeedData> = new Map();
  private animationEngine: AnimationEngine;

  constructor(animationEngine?: AnimationEngine) {
    this.animationEngine = animationEngine || new AnimationEngine();
  }
  // Speed Control (Requirement 19.1)
  /** A clip inside a nested sequence is played as `sequence::clip`; its speed is the clip's. */
  private dataOf(clipId: string): ClipSpeedData | undefined {
    return this.clipSpeedData.get(clipId.split("::").pop() as string);
  }

  setClipSpeed(clipId: string, speed: number, originalDuration: number): void {
    const clampedSpeed = this.clampSpeed(speed);
    const data = this.getOrCreateSpeedData(clipId, originalDuration);
    data.baseSpeed = clampedSpeed;
    this.clipSpeedData.set(clipId, data);
  }

  getClipSpeed(clipId: string): number {
    const data = this.dataOf(clipId);
    return data?.baseSpeed ?? 1;
  }

  getEffectiveDuration(clipId: string): number {
    const data = this.dataOf(clipId);
    if (!data) return 0;
    if (data.keyframes.length > 0) {
      return this.calculateVariableSpeedDuration(data);
    }

    return data.originalDuration / data.baseSpeed;
  }

  private calculateVariableSpeedDuration(data: ClipSpeedData): number {
    const { cum } = this.speedTable(data);
    return cum[cum.length - 1];
  }

  /** Playback time at each step of the source, integrated once per ramp. This
   *  used to be re-integrated from scratch for every frame drawn. */
  private speedTables = new Map<string, { key: string; cum: Float64Array }>();
  private speedTable(data: ClipSpeedData): { cum: Float64Array } {
    const key = `${data.originalDuration}|${data.baseSpeed}|${JSON.stringify(data.keyframes)}`;
    const hit = this.speedTables.get(data.clipId);
    if (hit?.key === key) return hit;
    const steps = Math.max(1000, Math.ceil(data.originalDuration * 100));
    const dt = data.originalDuration / steps;
    const cum = new Float64Array(steps + 1);
    let slow = 1 / this.getSpeedAtSourceTime(data, 0);
    for (let i = 1; i <= steps; i++) {
      const next = 1 / this.getSpeedAtSourceTime(data, i * dt);
      cum[i] = cum[i - 1] + (dt * (slow + next)) / 2;
      slow = next;
    }
    const table = { key, cum };
    this.speedTables.set(data.clipId, table);
    return table;
  }

  /** Seconds of source played by `time`, whichever way round; straight on beyond both ends of the clip. */
  private playedBy(data: ClipSpeedData, time: number): number {
    if (!data.keyframes.length) return time * data.baseSpeed;
    const { cum } = this.speedTable(data), last = cum.length - 1;
    if (time <= 0) return time * this.getSpeedAtSourceTime(data, 0);
    if (time >= cum[last]) return data.originalDuration + (time - cum[last]) * this.getSpeedAtSourceTime(data, data.originalDuration);
    let low = 0, high = last;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (cum[mid] <= time) low = mid;
      else high = mid;
    }
    return ((low + (time - cum[low]) / (cum[high] - cum[low])) / last) * data.originalDuration;
  }

  /** When that much source has played. */
  private timePlayed(data: ClipSpeedData, played: number): number {
    if (!data.keyframes.length) return played / data.baseSpeed;
    const { cum } = this.speedTable(data), last = cum.length - 1;
    if (played <= 0) return played / this.getSpeedAtSourceTime(data, 0);
    const past = played - data.originalDuration;
    if (past >= 0) return cum[last] + past / this.getSpeedAtSourceTime(data, data.originalDuration);
    const step = (played / data.originalDuration) * last, low = Math.floor(step);
    return cum[low] + (cum[low + 1] - cum[low]) * (step - low);
  }

  /** Where a moment of the clip is now that its speed is no longer `before`: on the same picture. */
  retimed(clipId: string, before: ClipSpeedData, time: number): number {
    const now = this.clipSpeedData.get(clipId);
    if (!now) return time;
    const moved = this.timePlayed(now, this.playedBy(before, time));
    return Math.abs(moved - time) < 1e-6 ? time : moved;
  }

  private clampSpeed(speed: number): number {
    return Math.max(SPEED_MIN, Math.min(SPEED_MAX, speed));
  }
  // Reverse Playback (Requirement 19.2)
  setReverse(
    clipId: string,
    reverse: boolean,
    originalDuration?: number,
  ): void {
    let data = this.clipSpeedData.get(clipId);
    if (!data && originalDuration !== undefined) {
      data = this.getOrCreateSpeedData(clipId, originalDuration);
      this.clipSpeedData.set(clipId, data);
    }
    if (data) {
      data.reverse = reverse;
    } else {
    }
  }

  isReverse(clipId: string): boolean {
    const data = this.dataOf(clipId);
    return data?.reverse ?? false;
  }

  getFrameIndexAtTime(
    clipId: string,
    playbackTime: number,
    frameRate: number,
  ): number {
    const sourceTime = this.getSourceTimeAtPlaybackTime(clipId, playbackTime);
    const frameIndex = Math.floor(sourceTime * frameRate);

    return Math.max(0, frameIndex);
  }

  getFrameIndicesInRange(
    clipId: string,
    startTime: number,
    endTime: number,
    frameRate: number,
  ): number[] {
    const frameDuration = 1 / frameRate;
    const frames: number[] = [];

    for (let t = startTime; t < endTime; t += frameDuration) {
      frames.push(this.getFrameIndexAtTime(clipId, t, frameRate));
    }

    return frames;
  }
  // Speed Ramping (Requirement 19.3)
  addSpeedKeyframe(
    clipId: string,
    time: number,
    speed: number,
    easing: EasingType = "linear",
  ): string {
    const data = this.clipSpeedData.get(clipId);
    if (!data) {
      throw new Error(`No speed data for clip ${clipId}`);
    }

    const id = `speed-kf-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 11)}`;
    const keyframe: SpeedKeyframe = {
      id,
      time,
      speed: this.clampSpeed(speed),
      easing,
    };
    const existingIndex = data.keyframes.findIndex(
      (kf) => Math.abs(kf.time - time) < 0.001,
    );

    if (existingIndex >= 0) {
      data.keyframes[existingIndex] = keyframe;
    } else {
      data.keyframes.push(keyframe);
      data.keyframes.sort((a, b) => a.time - b.time);
    }

    return id;
  }

  removeSpeedKeyframe(clipId: string, keyframeId: string): void {
    const data = this.clipSpeedData.get(clipId);
    if (data) {
      data.keyframes = data.keyframes.filter((kf) => kf.id !== keyframeId);
    }
  }

  getSpeedKeyframes(clipId: string): SpeedKeyframe[] {
    const data = this.dataOf(clipId);
    return data?.keyframes ?? [];
  }

  getSpeedAtTime(clipId: string, sourceTime: number): number {
    const data = this.dataOf(clipId);
    if (!data) return 1;

    return this.getSpeedAtSourceTime(data, sourceTime);
  }

  private getSpeedAtSourceTime(
    data: ClipSpeedData,
    sourceTime: number,
  ): number {
    const keyframes = data.keyframes;

    if (keyframes.length === 0) {
      return data.baseSpeed;
    }

    const sorted = [...keyframes].sort((a, b) => a.time - b.time);

    if (sourceTime <= sorted[0].time) {
      return sorted[0].speed;
    }

    if (sourceTime >= sorted[sorted.length - 1].time) {
      return sorted[sorted.length - 1].speed;
    }
    for (let i = 0; i < sorted.length - 1; i++) {
      if (sourceTime >= sorted[i].time && sourceTime <= sorted[i + 1].time) {
        const kf1 = sorted[i];
        const kf2 = sorted[i + 1];
        const duration = kf2.time - kf1.time;
        const elapsed = sourceTime - kf1.time;
        const linearProgress = duration > 0 ? elapsed / duration : 0;
        const easedProgress = this.animationEngine.applyEasing(
          linearProgress,
          kf1.easing,
        );
        return kf1.speed + (kf2.speed - kf1.speed) * easedProgress;
      }
    }

    return data.baseSpeed;
  }
  // Freeze Frames (Requirement 19.4)
  createFreezeFrame(
    clipId: string,
    sourceTime: number,
    startTime: number,
    duration: number,
  ): FreezeFrame {
    const data = this.clipSpeedData.get(clipId);
    if (!data) {
      throw new Error(`No speed data for clip ${clipId}`);
    }

    const id = `freeze-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 11)}`;
    const freezeFrame: FreezeFrame = {
      id,
      clipId,
      sourceTime,
      startTime,
      duration,
    };

    data.freezeFrames.push(freezeFrame);
    data.freezeFrames.sort((a, b) => a.startTime - b.startTime);

    return freezeFrame;
  }

  removeFreezeFrame(clipId: string, freezeFrameId: string): void {
    const data = this.clipSpeedData.get(clipId);
    if (data) {
      data.freezeFrames = data.freezeFrames.filter(
        (ff) => ff.id !== freezeFrameId,
      );
    }
  }

  getFreezeFrames(clipId: string): FreezeFrame[] {
    const data = this.dataOf(clipId);
    return data?.freezeFrames ?? [];
  }

  getFreezeFrameAtTime(
    clipId: string,
    playbackTime: number,
  ): FreezeFrame | null {
    const data = this.dataOf(clipId);
    if (!data) return null;

    for (const ff of data.freezeFrames) {
      if (
        playbackTime >= ff.startTime &&
        playbackTime < ff.startTime + ff.duration
      ) {
        return ff;
      }
    }

    return null;
  }

  getSourceTimeAtPlaybackTime(clipId: string, playbackTime: number): number {
    const data = this.dataOf(clipId);
    if (!data) return playbackTime;
    const freezeFrame = this.getFreezeFrameAtTime(clipId, playbackTime);
    if (freezeFrame) {
      return freezeFrame.sourceTime;
    }

    let adjustedTime = playbackTime;
    for (const ff of data.freezeFrames) {
      if (ff.startTime + ff.duration <= playbackTime) {
        adjustedTime -= ff.duration;
      } else if (ff.startTime < playbackTime) {
        break;
      }
    }
    if (data.keyframes.length > 0) {
      return this.calculateSourceTimeWithVariableSpeed(data, adjustedTime);
    }

    let sourceTime = adjustedTime * data.baseSpeed;
    if (data.reverse) {
      sourceTime = data.originalDuration - sourceTime;
    }

    return Math.max(0, Math.min(data.originalDuration, sourceTime));
  }

  private calculateSourceTimeWithVariableSpeed(
    data: ClipSpeedData,
    playbackTime: number,
  ): number {
    const sourceTime = Math.max(0, Math.min(data.originalDuration, this.playedBy(data, playbackTime)));
    return data.reverse ? data.originalDuration - sourceTime : sourceTime;
  }
  // Pitch Correction
  setPitchCorrection(clipId: string, enabled: boolean): void {
    const data = this.clipSpeedData.get(clipId);
    if (data) {
      data.pitchCorrection = enabled;
    }
  }

  isPitchCorrectionEnabled(clipId: string): boolean {
    const data = this.clipSpeedData.get(clipId);
    return data?.pitchCorrection ?? true;
  }
  private getOrCreateSpeedData(
    clipId: string,
    originalDuration: number,
  ): ClipSpeedData {
    let data = this.clipSpeedData.get(clipId);
    if (!data) {
      data = {
        clipId,
        baseSpeed: 1,
        reverse: false,
        keyframes: [],
        pitchCorrection: true,
        freezeFrames: [],
        originalDuration,
      };
      this.clipSpeedData.set(clipId, data);
    }
    return data;
  }

  initializeClip(clipId: string, originalDuration: number): void {
    this.getOrCreateSpeedData(clipId, originalDuration);
  }

  /** The clip now uses `span` seconds of source, starting `shift` later into
   *  what it played before (a trim, or one side of a split). A ramp stays on
   *  the action it was set on. */
  respan(clipId: string, span: number, shift = 0): void {
    const data = this.clipSpeedData.get(clipId);
    if (!data) return;
    data.originalDuration = span;
    if (shift) data.keyframes = data.keyframes.map((k) => ({ ...k, time: k.time - shift }));
  }

  setClipSpeedData(clipId: string, data: ClipSpeedData | null): void {
    if (data) this.clipSpeedData.set(clipId, structuredClone(data));
    else this.clipSpeedData.delete(clipId);
  }

  copyClip(fromId: string, toId: string): void {
    const data = this.clipSpeedData.get(fromId);
    if (data) this.clipSpeedData.set(toId, { ...structuredClone(data), clipId: toId });
  }

  removeClip(clipId: string): void {
    this.clipSpeedData.delete(clipId);
  }

  getClipIds(): string[] {
    return Array.from(this.clipSpeedData.keys());
  }

  getClipSpeedData(clipId: string): ClipSpeedData | undefined {
    return this.dataOf(clipId);
  }

  /**
   * Every retime on the timeline, as plain JSON.
   *
   * ── WHY THIS HAS TO EXIST ───────────────────────────────────────────────────
   * Retiming lived ONLY in this map. The Inspector wrote the speed here and
   * wrote the SHORTENED `clip.duration` to the project — so a reload restored
   * half the change: the clip kept its new, shorter length while this engine
   * came back empty and played it at 1x. The result is not "the speed was
   * forgotten", it is the clip playing the wrong part of its source and the
   * rest silently cut off, which is worse than either losing or keeping it.
   *
   * Clips at exactly default (1x, forward, no keyframes, no freeze frames) are
   * omitted: `initializeClip` creates a row for every clip that is merely
   * SELECTED, and saving those would put the whole timeline in the blob to say
   * nothing. `originalDuration` rides along because effective duration is
   * derived from it, and re-deriving it after a trim would give a different
   * answer than the one the user saw.
   */
  serializeAll(): Record<string, ClipSpeedData> {
    const out: Record<string, ClipSpeedData> = {};
    for (const [clipId, data] of this.clipSpeedData) {
      // NOTE the polarity: `pitchCorrection` DEFAULTS TO TRUE
      // (`getOrCreateSpeedData`), so the non-default worth saving is `false`.
      if (
        data.baseSpeed === 1 &&
        !data.reverse &&
        data.keyframes.length === 0 &&
        data.freezeFrames.length === 0 &&
        data.pitchCorrection === true
      ) continue;
      out[clipId] = JSON.parse(JSON.stringify(data)) as ClipSpeedData;
    }
    return out;
  }

  /**
   * Restore a `serializeAll()` payload. Additive on purpose — a load must not
   * wipe the retime of a clip that is already on the timeline and absent from
   * the payload (that is how an older save would silently reset newer work).
   */
  restoreAll(data: Record<string, ClipSpeedData> | null | undefined): void {
    if (!data || typeof data !== "object") return;
    let restored = 0;
    for (const [clipId, raw] of Object.entries(data)) {
      if (!raw || typeof raw !== "object") continue;
      this.clipSpeedData.set(clipId, {
        clipId,
        baseSpeed: this.clampSpeed(Number(raw.baseSpeed) || 1),
        reverse: raw.reverse === true,
        keyframes: Array.isArray(raw.keyframes) ? raw.keyframes : [],
        // Default is TRUE — an absent field must not silently turn it off.
        pitchCorrection: raw.pitchCorrection !== false,
        freezeFrames: Array.isArray(raw.freezeFrames) ? raw.freezeFrames : [],
        originalDuration: Number(raw.originalDuration) || 0,
      });
      restored++;
    }
    if (restored > 0) {
      console.log(`[SpeedEngine] restored retiming for ${restored} clip(s)`);
    }
  }

  clear(): void {
    this.clipSpeedData.clear();
  }
}
let speedEngineInstance: SpeedEngine | null = null;

export function getSpeedEngine(): SpeedEngine {
  if (!speedEngineInstance) {
    speedEngineInstance = new SpeedEngine();
  }
  return speedEngineInstance;
}

export function initializeSpeedEngine(
  animationEngine?: AnimationEngine,
): SpeedEngine {
  speedEngineInstance = new SpeedEngine(animationEngine);
  return speedEngineInstance;
}

/** The moment of its source a clip shows `localTime` seconds after its start. */
export function clipSourceTime(clip: { id: string; inPoint?: number }, localTime: number): number {
  return (clip.inPoint ?? 0) + getSpeedEngine().getSourceTimeAtPlaybackTime(clip.id, localTime);
}
