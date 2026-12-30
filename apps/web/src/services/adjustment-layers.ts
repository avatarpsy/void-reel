/**
 * Adjustment layers. One is a clip on a video track whose picture is everything
 * below it, so effects, grades, masks, opacity, blend, keyframes, trim, split,
 * copy, save and undo are the ones every clip has. The panel and the agent's
 * surface both come through here.
 */
import { ADJUSTMENT_MEDIA_ID, isAdjustmentClip, type Clip } from "@openreel/core";
import { asOneStep, useProjectStore } from "../stores/project-store";
import { asUndoStep } from "./clip-engine-state";

const store = () => useProjectStore.getState();

export interface AdjustmentLayer {
  clip: Clip;
  trackId: string;
  name: string;
  hidden: boolean;
}

export function adjustmentLayers(): AdjustmentLayer[] {
  return store().project.timeline.tracks.flatMap((t) =>
    t.clips.filter(isAdjustmentClip).map((clip) => ({
      clip, trackId: t.id, name: (clip.metadata?.name as string) || "Adjustment", hidden: clip.metadata?.hidden === true,
    })));
}

/**
 * Puts a layer directly above a track, for a stretch of time: on the track
 * above when that one holds only adjustments and is free then, else on a new one.
 */
export function addAdjustmentLayer(overTrackId: string, startTime: number, duration: number, name?: string): Promise<string> {
  return asOneStep(store().actionHistory, "Add adjustment layer", async () => {
    const tracks = store().project.timeline.tracks;
    const at = tracks.findIndex((t) => t.id === overTrackId);
    if (at < 0) throw new Error(`no track "${overTrackId}"`);
    const above = tracks[at - 1];
    const free = above?.clips.length && !above.locked && !above.hidden && above.clips.every(
      (c) => isAdjustmentClip(c) && (c.startTime >= startTime + duration - 1e-6 || c.startTime + c.duration <= startTime + 1e-6));
    let trackId = above?.id;
    if (!free) {
      const had = new Set(tracks.map((t) => t.id));
      const made = await store().addTrack("video", at, "Adjustment");
      if (!made.success) throw new Error(made.error?.message ?? "the track could not be added");
      trackId = store().project.timeline.tracks.find((t) => !had.has(t.id))!.id;
    }
    const clips = () => store().project.timeline.tracks.find((t) => t.id === trackId)!.clips;
    const had = new Set(clips().map((c) => c.id));
    const metadata = { name: name?.trim() || `Adjustment ${adjustmentLayers().length + 1}` };
    const added = await store().addClip(trackId, ADJUSTMENT_MEDIA_ID, startTime, duration, { state: { metadata } });
    if (!added.success) throw new Error(added.error?.message ?? "the layer could not be added");
    return clips().find((c) => !had.has(c.id))!.id;
  });
}

/** Name it, or switch it off without losing it. */
export function setAdjustmentLayer(clipId: string, patch: { name?: string; hidden?: boolean }): void {
  asUndoStep(clipId, "Adjustment layer", () => store().updateClipMetadata(clipId, patch));
}

/** Takes the layer off, and the track made for it when that is then empty. */
export function removeAdjustmentLayer(clipId: string): Promise<void> {
  return asOneStep(store().actionHistory, "Delete adjustment layer", async () => {
    const layer = adjustmentLayers().find((l) => l.clip.id === clipId);
    if (!layer) return;
    const removed = await store().removeClip(clipId);
    if (!removed.success) throw new Error(removed.error?.message ?? "the layer could not be removed");
    const track = store().project.timeline.tracks.find((t) => t.id === layer.trackId);
    if (track?.name === "Adjustment" && !track.clips.length) await store().removeTrack(track.id);
  });
}
