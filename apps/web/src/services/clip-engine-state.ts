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
  const g = graphics();
  if (state.graphic === undefined || !g) return;
  // null: there was no such graphic, so there is none again.
  if (state.graphic === null) {
    g.deleteShapeClip(clipId);
    g.deleteSVGClip(clipId);
    g.deleteStickerClip(clipId);
    return;
  }
  const clip = structuredClone(state.graphic) as { type?: string };
  const put = <T extends { id: string }>(all: T[]) =>
    all.some((c) => c.id === clipId) ? all.map((c) => (c.id === clipId ? (clip as never) : c)) : [...all, clip as never];
  if (clip.type === "shape") g.loadShapeClips(put(g.getAllShapeClips()));
  else if (clip.type === "svg") g.loadSVGClips(put(g.getAllSVGClips()));
  else g.loadStickerClips(put(g.getAllStickerClips()));
}

/**
 * A caption, shape or SVG the store makes goes on its own undo stack, and an
 * emoji on none. An agent's edit is ONE step, so what a project-wide tool made
 * or removed there joins the edit's group on the main history instead. Call
 * the returned function while that group is still open.
 */
export function watchCreations(label: string): { join: () => void; discard: () => void } {
  const stackDepth = useProjectStore.getState().clipUndoStack.length;
  const before = new Map(allGraphicClips().map((g) => [g.id, captureClipEngineState(g.id)]));
  const none: ClipEngineState = { effects: null, speed: null, graphic: null };
  const made = () => {
    const { clipUndoStack } = useProjectStore.getState();
    const entries = clipUndoStack.slice(stackDepth);
    if (entries.length) useProjectStore.setState({ clipUndoStack: clipUndoStack.slice(0, stackDepth) });
    return entries;
  };
  return {
    join: () => {
      const { actionHistory } = useProjectStore.getState();
      let n = 0;
      const push = (type: string, params: object, backType: string, back: object) => {
        const base = { id: `agent-made-${Date.now().toString(36)}-${n++}`, timestamp: Date.now() };
        actionHistory.push({ ...base, type, params } as never, { ...base, id: `${base.id}-inv`, type: backType, params: back } as never);
      };
      for (const entry of made()) {
        if (entry.type !== "text") continue;
        if (entry.createdTrack) {
          const { id, type, name } = entry.createdTrack;
          push("track/add", { trackType: type, trackId: id, name, position: 0 }, "track/remove", { trackId: id });
        }
        const textClip = useEngineStore.getState().getTitleEngine()?.getTextClip(entry.clipId) ?? entry.clipData;
        push("text/add", { textClip: structuredClone(textClip) }, "text/remove", { clipId: entry.clipId });
      }
      const ids = new Set([...before.keys(), ...allGraphicClips().map((g) => g.id)]);
      const engines: Array<{ clipId: string; state: ClipEngineState }> = [];
      const back: typeof engines = [];
      for (const id of ids) {
        const now = graphicClip(id) ? captureClipEngineState(id) : none;
        const was = before.get(id) ?? none;
        if (JSON.stringify(now) === JSON.stringify(was)) continue;
        engines.push({ clipId: id, state: now });
        back.push({ clipId: id, state: was });
      }
      if (engines.length) push("clip/applyState", { label, engines }, "clip/applyState", { label, engines: back });
    },
    /** The edit failed: take back what it made. */
    discard: () => {
      for (const entry of made()) {
        if (entry.type === "text") useEngineStore.getState().getTitleEngine()?.deleteTextClip(entry.clipId);
      }
      const titles = useEngineStore.getState().getTitleEngine();
      if (titles) useProjectStore.setState((s) => ({ project: { ...s.project, textClips: titles.getAllTextClips() } }));
      for (const { id } of allGraphicClips()) if (!before.has(id)) applyClipEngineState(id, none);
      for (const [id, state] of before) applyClipEngineState(id, state);
    },
  };
}

/** A panel's edit of one clip as an undo step, like an agent's edit. */
export function asUndoStep<T>(clipId: string, label: string, edit: () => T): T {
  const done = startUndoStep(clipId, label);
  const result = edit();
  done();
  return result;
}

/** For a drag: everything until the returned function is called is one undo step. */
export function startUndoStep(clipId: string, label: string): () => void {
  const snap = () => ({ clip: structuredClone(useProjectStore.getState().getClip(clipId)), engine: captureClipEngineState(clipId) });
  const before = snap();
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    const after = snap();
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const entry = (id: string, { clip, engine }: typeof before) => ({
      id: `${id}-${Date.now().toString(36)}`, type: "clip/applyState", timestamp: Date.now(),
      params: { label, clips: clip ? [{ clipId, state: clip }] : [], engines: [{ clipId, state: engine }] },
    });
    useProjectStore.getState().actionHistory.push(entry("panel", after) as never, entry("panel-inv", before) as never);
  };
}
