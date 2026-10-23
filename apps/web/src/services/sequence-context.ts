import { locateClip } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

/**
 * RUN AN EDIT WHERE ITS CLIP LIVES.
 *
 * While a sequence tab is open, `project.timeline` is that sequence (see
 * `sequence-view.ts`). Everything that edits by clip id from OUTSIDE the
 * timeline UI — the agent's RPCs, structured board updates — must therefore
 * first stand in the right sequence. This opens it SILENTLY (no tab, no
 * playhead move), runs the edit through the ordinary tools, and puts the
 * person's view back exactly as it was. The edit's history entry is tagged
 * with the sequence, so undo replays it in the right place.
 */

/** `null` = the master; a compound id; `undefined` = no such clip anywhere. */
export function sequenceOfClip(clipId: string): string | null | undefined {
  if (!clipId) return undefined;
  const found = locateClip(useProjectStore.getState().getCanonicalProject(), clipId);
  return found ? found.compoundId : undefined;
}

export async function inSequence<T>(compoundId: string | null, fn: () => Promise<T> | T): Promise<T> {
  const store = useProjectStore.getState();
  const was = store.sequenceFrame?.compoundId ?? null;
  if (was === compoundId) return await fn();
  const tabs = store.sequenceTabs;
  if (!store.openSequence(compoundId, { silent: true })) {
    throw new Error(`No sequence "${compoundId}" in this project.`);
  }
  try {
    return await fn();
  } finally {
    useProjectStore.getState().openSequence(was, { silent: true });
    useProjectStore.setState({ sequenceTabs: tabs });
  }
}

/** Run `fn` in the sequence holding `clipId` (or where we are, if not found). */
export async function inSequenceOfClip<T>(clipId: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const where = clipId ? sequenceOfClip(clipId) : undefined;
  if (where === undefined) return await fn();
  return inSequence(where, fn);
}
