/**
 * The part of a clip's look that lives OUTSIDE the clip: its effect chain and
 * colour grade (EffectsBridge) and its retiming (SpeedEngine). Undo restored
 * only the clip, so after Ctrl+Z on an agent edit the preview still showed the
 * effect or still played 2x. An inspector-tool history entry carries both
 * halves, and the executor hands this half back here.
 *
 * A shape, SVG or sticker is kept whole: it exists in the graphics engine only.
 */
import { getSpeedEngine, type ClipEngineState } from "@openreel/core";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";

const graphics = () => useEngineStore.getState().getGraphicsEngine();

/** Every shape, SVG and sticker on the timeline. */
export function allGraphicClips(): Array<{ id: string; trackId: string }> {
  const g = graphics();
  return g ? [...g.getAllShapeClips(), ...g.getAllSVGClips(), ...g.getAllStickerClips()] : [];
}

const graphicClip = (id: string) => {
  const g = graphics();
  return g?.getShapeClip(id) ?? g?.getSVGClip(id) ?? g?.getStickerClip(id) ?? null;
};

/**
 * Everything an inspector tool can change, as one string: compare before and
 * after to know whether an apply did anything. Ids are left out, because
 * rebuilding the same points under new ids is not a change.
 */
export function editFingerprint(): string {
  const { project } = useProjectStore.getState();
  const ids = project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id));
  return JSON.stringify(
    [project.timeline, project.settings, project.compoundClips, useEngineStore.getState().getTitleEngine()?.getAllTextClips(), allGraphicClips(), ids.map(captureClipEngineState)],
    (key, value) => (key === "id" || key === "modifiedAt" ? undefined : value),
  );
}

export function captureClipEngineState(clipId: string): ClipEngineState {
  const bridge = getEffectsBridge();
  const speed = getSpeedEngine().getClipSpeedData(clipId);
  return JSON.parse(JSON.stringify({
    effects: bridge.isInitialized() && bridge.hasStoredState(clipId) ? bridge.serializeEffects(clipId) : null,
    speed: speed ?? null,
    ...(graphicClip(clipId) ? { graphic: graphicClip(clipId) } : {}),
  })) as ClipEngineState;
}

export function applyClipEngineState(clipId: string, state: ClipEngineState): void {
  const bridge = getEffectsBridge();
  if (state.effects) bridge.restoreAllEffects({ [clipId]: structuredClone(state.effects) as never });
  else bridge.clearEffects(clipId);
  const speed = getSpeedEngine();
  if (state.speed) speed.restoreAll({ [clipId]: structuredClone(state.speed) as never });
  else speed.removeClip(clipId);
  if (state.graphic) {
    const g = graphics();
    const clip = structuredClone(state.graphic) as never;
    const put = <T extends { id: string }>(all: T[]) => all.map((c) => (c.id === clipId ? clip : c));
    if (g?.getShapeClip(clipId)) g.loadShapeClips(put(g.getAllShapeClips()));
    else if (g?.getSVGClip(clipId)) g.loadSVGClips(put(g.getAllSVGClips()));
    else g?.loadStickerClips(put(g.getAllStickerClips()));
  }
}
