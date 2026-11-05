import { getAudioEngine } from "@openreel/core";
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

export interface SilenceAnalysisResult {
  /** Every silence found, on every piece of the take, in timeline seconds. */
  silentRegions: SilentRegion[];
  totalSilenceDuration: number;
  /** Timeline length of all the pieces analysed together. */
  clipDuration: number;
  /** How many clips of the take were analysed (1 for an uncut clip). */
  pieceCount: number;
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
 * different layer than the one the person is looking at. Reversed pieces are
 * left out: their source time runs backwards, and a silence in them cannot be
 * placed by the forward mapping below.
 */
export function takePieces(
  tracks: readonly TrackLike[],
  clipId: string,
): { trackId: string; pieces: TakePiece[] } | null {
  const track = tracks.find((t) => t.clips.some((c) => c.id === clipId));
  const clip = track?.clips.find((c) => c.id === clipId);
  if (!track || !clip) return null;
  const pieces = track.clips
    .filter((c) => c.mediaId === clip.mediaId && (c.id === clip.id || !c.reversed))
    .slice()
    .sort((a, b) => a.startTime - b.startTime);
  return { trackId: track.id, pieces };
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

export class SilenceCutBridge {
  private audioContext: AudioContext | null = null;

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

    const take = takePieces(store.project.timeline.tracks, clipId);
    if (!take) {
      throw new Error("Clip is not on any track");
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
    const rawSilentRanges = audioEngine.detectSilence(
      audioBuffer,
      settings.threshold,
    );

    onProgress?.(60, "Processing results...");

    const silentRegions = silenceOnPieces(rawSilentRanges, take.pieces, settings);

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
    };
  }

  /**
   * Cut `silentRegions` (TIMELINE seconds, from `analyzeClip`) out of the
   * track `clipId` is on and ripple the rest left, as one undo group.
   *
   * Back to front, so each ripple moves only what comes AFTER it and every
   * earlier region keeps its time. Split times are timeline seconds, because
   * `clip/split` takes the moment on the timeline, not an offset into the clip.
   * The old code passed the offset, which only matched for a clip that starts
   * at 0: on every later piece the split was refused and the cut skipped, and
   * the toast still said the silence was removed.
   */
  async cutSilence(
    clipId: string,
    silentRegions: SilentRegion[],
    onProgress?: SilenceProgressCallback,
  ): Promise<{ success: boolean; error?: string; cut: number; removed: number }> {
    if (silentRegions.length === 0) {
      return { success: true, cut: 0, removed: 0 };
    }

    const store = useProjectStore.getState();
    if (!store.getClip(clipId)) {
      return { success: false, error: "Clip not found", cut: 0, removed: 0 };
    }

    // Every lookup below is scoped to THIS clip's track. Without it the cuts
    // land on whatever clip shares the timecode on another track (normally the
    // picture), destructively, while the result still says `ok`.
    const trackId = store.project.timeline.tracks
      .find((t) => t.clips.some((c) => c.id === clipId))?.id;
    if (!trackId) {
      return { success: false, error: "Clip is not on any track", cut: 0, removed: 0 };
    }

    const sortedRegions = [...silentRegions].sort((a, b) => b.start - a.start);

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

        const atEnd = this.trackClips(trackId).find(inside(end));
        if (atEnd) {
          const r = await useProjectStore.getState().splitClip(atEnd.id, end);
          if (!r.success) continue;
        }
        const atStart = this.trackClips(trackId).find(inside(start));
        if (atStart) {
          const r = await useProjectStore.getState().splitClip(atStart.id, start);
          if (!r.success) continue;
        }
        const silent = this.trackClips(trackId).find(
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
      return { success: true, cut, removed };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown error occurred";
      return { success: false, error: message, cut, removed };
    } finally {
      actionHistory.endGroup();
    }
  }

  /** The clips on ONE track, read live: every split and ripple changes them. */
  private trackClips(trackId: string) {
    const { project } = useProjectStore.getState();
    return project.timeline.tracks.find((t) => t.id === trackId)?.clips ?? [];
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
