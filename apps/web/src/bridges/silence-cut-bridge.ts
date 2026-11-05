import { getAudioEngine, getSpeedEngine } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

export interface SilenceSettings {
  threshold: number;
  minSilenceDuration: number;
  paddingBefore: number;
  paddingAfter: number;
}

export interface SilentRegion {
  /** TIMELINE seconds. */
  start: number;
  end: number;
  duration: number;
  /** The piece of the take this silence is in. */
  clipId?: string;
}

/** Which take an analysis is about: one file on one track. */
export interface TakeRef {
  trackId: string;
  mediaId: string;
}

export interface SilenceAnalysisResult {
  /**
   * Every silence found, on every piece of the take, in timeline seconds AT THE
   * TIME OF THE ANALYSIS. For showing; the cut recomputes them (see `cutSilence`).
   */
  silentRegions: SilentRegion[];
  totalSilenceDuration: number;
  /** Timeline length of all the pieces analysed together. */
  clipDuration: number;
  /** How many clips of the take were analysed (1 for an uncut clip). */
  pieceCount: number;
  /** Clips of the take left alone because they are sped up, slowed, ramped or reversed. */
  skipped: number;
  take: TakeRef;
  /** The silences in the SOURCE file, which do not move when the timeline does. */
  sourceSilences: Array<{ start: number; end: number }>;
  settings: SilenceSettings;
}

export const DEFAULT_SILENCE_SETTINGS: SilenceSettings = {
  threshold: -40,
  minSilenceDuration: 0.5,
  paddingBefore: 0.1,
  paddingAfter: 0.1,
};

export type SilenceProgressCallback = (
  progress: number,
  message: string,
) => void;

/** What a silence pass needs to know about one clip. */
export interface TakePiece {
  id: string;
  mediaId: string;
  startTime: number;
  duration: number;
  inPoint: number;
  speed?: number;
  reversed?: boolean;
}

interface TrackLike {
  id: string;
  clips: readonly TakePiece[];
}

/** True when a clip does not play its source forwards at 1x. */
export type IsRetimed = (clip: TakePiece) => boolean;

const near1 = (s: number | undefined) => s === undefined || Math.abs(s - 1) < 1e-6;

/** Retimed by its own fields. The editor's speed engine is checked by `isRetimedNow`. */
export const retimedByFields: IsRetimed = (c) => !near1(c.speed) || !!c.reversed;

/**
 * Retimed anywhere the editor keeps it: the clip's own `speed`/`reversed`, or
 * the speed engine (base speed, reverse, a ramp or a freeze frame), which is
 * where the Speed inspector writes.
 */
export const isRetimedNow: IsRetimed = (c) => {
  if (retimedByFields(c)) return true;
  try {
    const data = getSpeedEngine().getClipSpeedData(c.id);
    if (!data) return false;
    return !near1(data.baseSpeed) || data.reverse
      || (data.keyframes?.length ?? 0) > 0 || (data.freezeFrames?.length ?? 0) > 0;
  } catch {
    return false;
  }
};

/**
 * ── THE WHOLE TAKE, NOT THE ONE PIECE THAT IS SELECTED ─────────────────────
 *
 * After the agent cuts a take by its words, the take is several clips of ONE
 * file side by side on one track. Analysing only the selected clip left every
 * pause in the other pieces in place, so a student pressing Auto Cut Silence
 * once got a fraction of the job (captions had the same gap; see
 * `services/caption-pieces.ts`).
 *
 * A piece is a clip of the same file on the same track. The same track because
 * a cut ripples only its own track: cutting a piece somewhere else would edit a
 * different layer than the one the person is looking at.
 *
 * ONLY PIECES THAT PLAY THE FILE FORWARDS AT 1x, the selected one included.
 * Every cut goes through `clip/split`, which moves the in and out points by the
 * TIMELINE offset and knows nothing of speed or direction. On a 2x piece a
 * silence at source 4-6 s left the next piece starting at source 3, and a
 * reversed piece was cut at mirrored times. Those pieces are left alone and
 * counted in `skipped`, so the result can say so.
 */
export function takePieces(
  tracks: readonly TrackLike[],
  clipId: string,
  isRetimed: IsRetimed = retimedByFields,
): { trackId: string; mediaId: string; pieces: TakePiece[]; skipped: number } | null {
  const track = tracks.find((t) => t.clips.some((c) => c.id === clipId));
  const clip = track?.clips.find((c) => c.id === clipId);
  if (!track || !clip) return null;
  const same = track.clips.filter((c) => c.mediaId === clip.mediaId);
  const pieces = same.filter((c) => !isRetimed(c)).sort((a, b) => a.startTime - b.startTime);
  return { trackId: track.id, mediaId: clip.mediaId, pieces, skipped: same.length - pieces.length };
}

/** The take's pieces as the timeline has them NOW. */
function livePieces(tracks: readonly TrackLike[], take: TakeRef, isRetimed: IsRetimed): TakePiece[] | null {
  const track = tracks.find((t) => t.id === take.trackId);
  if (!track) return null;
  return track.clips
    .filter((c) => c.mediaId === take.mediaId && !isRetimed(c))
    .slice()
    .sort((a, b) => a.startTime - b.startTime);
}

const speedOf = (p: TakePiece) => (p.speed && p.speed > 0 ? p.speed : 1);

/**
 * Silences found in the SOURCE file, placed on every piece that plays them.
 *
 * Padding keeps a breath beside speech: it comes off the ends of a silence
 * where it touches sound, not at a piece's own edge, where the sound was
 * already cut away. Lengths are compared in timeline seconds, which is what
 * the viewer hears. Sorted by timeline position.
 */
export function silenceOnPieces(
  sourceSilences: ReadonlyArray<{ start: number; end: number }>,
  pieces: readonly TakePiece[],
  settings: SilenceSettings,
): SilentRegion[] {
  const out: SilentRegion[] = [];
  for (const p of pieces) {
    const speed = speedOf(p);
    const from = p.inPoint;
    const to = p.inPoint + p.duration * speed;
    for (const s of sourceSilences) {
      const cutFrom = Math.max(from, s.start + settings.paddingBefore);
      const cutTo = Math.min(to, s.end - settings.paddingAfter);
      if (!(cutTo > cutFrom)) continue;
      const start = p.startTime + (cutFrom - from) / speed;
      const end = Math.min(p.startTime + p.duration, p.startTime + (cutTo - from) / speed);
      const duration = end - start;
      if (duration <= 0 || duration < settings.minSilenceDuration) continue;
      out.push({ start, end, duration, clipId: p.id });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** A split closer than this to a clip edge is skipped: the edge already is the cut. */
const EDGE_EPS = 0.01;
/** How close the split pieces must land for the middle one to count as the silence. */
const MATCH_TOL = 0.05;

export interface CutResult {
  success: boolean;
  error?: string;
  /** Silences actually removed. */
  cut: number;
  /** Timeline seconds actually removed. */
  removed: number;
  /** Silences the cut was asked for, as placed on the take at cut time. */
  planned: number;
}

export class SilenceCutBridge {
  private audioContext: AudioContext | null = null;

  /** Overridable for tests; the editor always asks the speed engine too. */
  constructor(private readonly isRetimed: IsRetimed = isRetimedNow) {}

  private getAudioContext(): AudioContext {
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
    }
    return this.audioContext;
  }

  /**
   * Find the silences in every piece of the take `clipId` belongs to.
   *
   * The file is decoded ONCE: every piece plays a stretch of the same source,
   * so one waveform answers for all of them.
   */
  async analyzeClip(
    clipId: string,
    settings: SilenceSettings,
    onProgress?: SilenceProgressCallback,
  ): Promise<SilenceAnalysisResult> {
    const store = useProjectStore.getState();
    const clip = store.getClip(clipId);

    if (!clip) {
      throw new Error("Clip not found");
    }

    const take = takePieces(store.project.timeline.tracks, clipId, this.isRetimed);
    if (!take) {
      throw new Error("Clip is not on any track");
    }
    if (!take.pieces.length) {
      throw new Error(
        "Auto Cut Silence works on clips that play at normal speed, forwards. "
          + "This take is sped up, slowed down or reversed: reset its speed first.",
      );
    }

    const mediaItem = store.getMediaItem(clip.mediaId);
    if (!mediaItem?.blob) {
      throw new Error("Media blob not found");
    }

    onProgress?.(10, "Loading audio...");

    const audioContext = this.getAudioContext();
    const arrayBuffer = await mediaItem.blob.arrayBuffer();
    const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

    onProgress?.(30, "Detecting silence...");

    const audioEngine = getAudioEngine();
    const sourceSilences = audioEngine
      .detectSilence(audioBuffer, settings.threshold)
      .map((r) => ({ start: r.start, end: r.end }));

    onProgress?.(60, "Processing results...");

    const silentRegions = silenceOnPieces(sourceSilences, take.pieces, settings);

    onProgress?.(90, "Finalizing...");

    const totalSilenceDuration = silentRegions.reduce(
      (sum, region) => sum + region.duration,
      0,
    );
    const clipDuration = take.pieces.reduce((sum, p) => sum + p.duration, 0);

    onProgress?.(100, "Complete");

    return {
      silentRegions,
      totalSilenceDuration,
      clipDuration,
      pieceCount: take.pieces.length,
      skipped: take.skipped,
      take: { trackId: take.trackId, mediaId: take.mediaId },
      sourceSilences,
      settings: { ...settings },
    };
  }

  /**
   * Cut the silences an analysis found out of its take, as the timeline is NOW.
   *
   * The analysis keeps SOURCE times, and they are placed on the take's pieces
   * again here. Placing them once at analysis time and cutting those timeline
   * seconds later went wrong as soon as anything moved in between (a trim or a
   * move earlier on the track): the cuts landed in speech, or on another clip.
   */
  async cutSilence(
    analysis: Pick<SilenceAnalysisResult, "take" | "sourceSilences" | "settings">,
    onProgress?: SilenceProgressCallback,
  ): Promise<CutResult> {
    const tracks = useProjectStore.getState().project.timeline.tracks;
    const pieces = livePieces(tracks, analysis.take, this.isRetimed);
    if (!pieces || !pieces.length) {
      return {
        success: false,
        error: "That take is no longer on its track. Analyse it again.",
        cut: 0,
        removed: 0,
        planned: 0,
      };
    }
    const regions = silenceOnPieces(analysis.sourceSilences, pieces, analysis.settings);
    return this.cutRegions(analysis.take, regions, onProgress);
  }

  /**
   * Cut timeline `regions` out of the take's own clips and ripple the rest
   * left, as one undo group.
   *
   * Back to front, so each ripple moves only what comes AFTER it and every
   * earlier region keeps its time. Split times are timeline seconds, because
   * `clip/split` takes the moment on the timeline, not an offset into the clip.
   * (The first version passed the offset, which only matched for a clip that
   * starts at 0: on every later piece the split was refused and the cut
   * skipped, while the toast said the silence was removed.)
   *
   * Every lookup is scoped to the take's TRACK and its FILE. Without the track
   * the cuts landed on whatever shared the timecode on another track (normally
   * the picture); without the file, on a neighbouring clip of something else.
   */
  async cutRegions(
    take: TakeRef,
    regions: SilentRegion[],
    onProgress?: SilenceProgressCallback,
  ): Promise<CutResult> {
    const planned = regions.length;
    if (!planned) return { success: true, cut: 0, removed: 0, planned };

    const store = useProjectStore.getState();
    if (!store.project.timeline.tracks.some((t) => t.id === take.trackId)) {
      return { success: false, error: "Clip is not on any track", cut: 0, removed: 0, planned };
    }

    const sortedRegions = [...regions].sort((a, b) => b.start - a.start);

    onProgress?.(0, "Preparing cuts...");

    const actionHistory = store.actionHistory;
    actionHistory.beginGroup("Cut silence");

    let cut = 0;
    let removed = 0;
    try {
      for (let i = 0; i < sortedRegions.length; i++) {
        const { start, end } = sortedRegions[i];
        const progress = Math.round(((i + 1) / sortedRegions.length) * 100);
        onProgress?.(progress, `Cutting section ${i + 1}/${sortedRegions.length}`);

        const inside = (t: number) => (c: { startTime: number; duration: number }) =>
          c.startTime < t - EDGE_EPS && c.startTime + c.duration > t + EDGE_EPS;

        const atEnd = this.takeClips(take).find(inside(end));
        if (atEnd) {
          const r = await useProjectStore.getState().splitClip(atEnd.id, end);
          if (!r.success) continue;
        }
        const atStart = this.takeClips(take).find(inside(start));
        if (atStart) {
          const r = await useProjectStore.getState().splitClip(atStart.id, start);
          if (!r.success) continue;
        }
        const silent = this.takeClips(take).find(
          (c) => Math.abs(c.startTime - start) < MATCH_TOL
            && Math.abs(c.startTime + c.duration - end) < MATCH_TOL,
        );
        if (!silent) continue;
        const length = silent.duration;
        const r = await useProjectStore.getState().rippleDeleteClip(silent.id);
        if (r.success) {
          cut++;
          removed += length;
        }
      }

      onProgress?.(100, "Complete");
      return { success: true, cut, removed, planned };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown error occurred";
      return { success: false, error: message, cut, removed, planned };
    } finally {
      actionHistory.endGroup();
    }
  }

  /**
   * The clips of ONE take, read live (every split and ripple changes them):
   * its track, its file, played forwards at 1x.
   */
  private takeClips(take: TakeRef) {
    const { project } = useProjectStore.getState();
    const track = project.timeline.tracks.find((t) => t.id === take.trackId);
    return (track?.clips ?? []).filter((c) => c.mediaId === take.mediaId && !this.isRetimed(c));
  }

  dispose(): void {
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
  }
}

let bridgeInstance: SilenceCutBridge | null = null;

export function getSilenceCutBridge(): SilenceCutBridge {
  if (!bridgeInstance) {
    bridgeInstance = new SilenceCutBridge();
  }
  return bridgeInstance;
}

export function disposeSilenceCutBridge(): void {
  if (bridgeInstance) {
    bridgeInstance.dispose();
    bridgeInstance = null;
  }
}
