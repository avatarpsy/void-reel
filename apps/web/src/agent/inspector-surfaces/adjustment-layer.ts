/**
 * Adjustment layers: one look over everything below, for a stretch of the film.
 * Same calls as the Adjustment Layers panel (services/adjustment-layers).
 */
import type { BlendMode } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { addAdjustmentLayer, adjustmentLayers, removeAdjustmentLayer, setAdjustmentLayer } from "../../services/adjustment-layers";
import { useProjectStore } from "../../stores/project-store";
import { BLEND_MODES } from "./clip-properties";
import { surface as videoEffects, type VideoEffectsConfig } from "./video-effects";

export interface AdjustmentLayerConfig {
  op: "add" | "update" | "remove";
  layerId?: string;
  start?: number;
  end?: number;
  overTrackId?: string;
  effects?: Array<{ effectType: string; params?: Record<string, unknown> }>;
  opacity?: number;
  blendMode?: BlendMode;
  hidden?: boolean;
  name?: string;
}

const store = () => useProjectStore.getState();

const describe = () => adjustmentLayers().map(({ clip, trackId, name, hidden }) => ({
  layerId: clip.id, name, trackId, start: clip.startTime, end: clip.startTime + clip.duration, hidden,
  opacity: clip.transform.opacity ?? 1, blendMode: clip.blendMode ?? "normal",
  effects: store().getVideoEffects(clip.id).map((e) => ({ effectType: e.type, params: e.params, enabled: e.enabled !== false })),
}));

export const surface: InspectorSurface<AdjustmentLayerConfig> = {
  name: "adjustment-layer",
  description:
    "One look over every picture below it for a stretch of the film: effects or a colour grade on all shots at once. The layer is a clip: its layerId works as a clipId in the other tools (video-effects, color-grading, mask, keyframes, trim, split). Titles and graphics stay as they are. Works on the timeline, so no clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove"] },
      layerId: { type: "string", description: "For update and remove. From a read. Not needed when there is one layer." },
      start: { type: "number", minimum: 0, description: "For add. Seconds on the timeline. Default 0." },
      end: { type: "number", minimum: 0.04, description: "For add. Seconds on the timeline. Default the end of the film." },
      overTrackId: { type: "string", description: "For add. The layer goes directly above this track and changes it and what is below it. Default the top picture track." },
      effects: {
        type: "array", minItems: 1, description: "Types and params as in video-effects. On update they are added or changed, the others stay.",
        items: { type: "object", required: ["effectType"], properties: { effectType: { type: "string" }, params: { type: "object" } }, additionalProperties: false },
      },
      opacity: { type: "number", minimum: 0, maximum: 1, description: "Strength of the whole look, 1 = full." },
      blendMode: { enum: [...BLEND_MODES] },
      hidden: { type: "boolean", description: "true switches the layer off and keeps it." },
      name: { type: "string", minLength: 1 },
    },
    additionalProperties: false,
    examples: [{ op: "add", start: 2, end: 6, effects: [{ effectType: "saturation", params: { value: 0 } }] }],
  },

  apply: async (_target, { op, layerId, start, end, overTrackId, effects, opacity, blendMode, hidden, name }, ctx) => {
    const fail = (error: string) => ({ ok: false, error });
    const layers = adjustmentLayers();
    let id = layerId ?? "";
    if (op === "add") {
      if (id) return fail("layerId: not for op add, the new id comes back in the note");
      const { tracks } = store().project.timeline;
      const pictures = tracks.filter((t) => t.type === "video" || t.type === "image");
      const over = overTrackId ? pictures.find((t) => t.id === overTrackId) : pictures.find((t) => t.clips.length);
      if (!over) return fail(overTrackId ? `overTrackId: no picture track "${overTrackId}". There are: ${pictures.map((t) => t.id).join(", ") || "none"}` : "there is no picture on the timeline to lay it over");
      const from = start ?? 0, to = end ?? Math.max(...pictures.flatMap((t) => t.clips.map((c) => c.startTime + c.duration)), 0);
      if (to <= from) return fail(`end: ${to} is not after start ${from}`);
      const same = describe().find((l) => Math.abs(l.start - from) < 0.01 && Math.abs(l.end - to) < 0.01 && !!effects?.length
        && effects.every((e) => l.effects.some((x) => x.effectType === e.effectType && Object.entries(e.params ?? {}).every(([k, v]) => JSON.stringify((x.params as Record<string, unknown>)[k]) === JSON.stringify(v)))));
      if (same) return { ok: true, note: `there is already such a layer (${same.layerId})` };
      id = await addAdjustmentLayer(over.id, from, to - from, name);
    } else {
      const layer = id ? layers.find((l) => l.clip.id === id) : layers.length === 1 ? layers[0] : undefined;
      if (!layer) return fail(`layerId: ${id ? `no layer "${id}"` : `say which one for op ${op}`}. There are: ${layers.map((l) => `${l.clip.id} (${l.name})`).join(", ") || "none"}`);
      if (start !== undefined || end !== undefined || overTrackId) return fail("start, end, overTrackId: only for op add. Move or trim the layer like any clip, with its layerId");
      id = layer.clip.id;
      if (op === "remove") {
        await removeAdjustmentLayer(id);
        return { ok: true, note: `removed ${layer.name}` };
      }
      if (name) setAdjustmentLayer(id, { name });
    }
    for (const { effectType, params } of effects ?? []) {
      if (!((videoEffects.schema as any).properties.effectType.enum as string[]).includes(effectType)) {
        return fail(`effects: no effect "${effectType}". One of: ${(videoEffects.schema as any).properties.effectType.enum.join(", ")}`);
      }
      const r = await videoEffects.apply({ id } as never, { op: "add", effectType, params } as VideoEffectsConfig, { ...ctx, store: store() as never });
      if (!r.ok) return fail(`effects: ${r.error}`);
    }
    if (opacity !== undefined) store().updateClipTransform(id, { opacity });
    if (blendMode) store().updateClipBlendMode(id, blendMode);
    if (hidden !== undefined) setAdjustmentLayer(id, { hidden });
    return { ok: true, note: `${op === "add" ? "added" : "changed"} layer ${id}` };
  },

  read: () => (adjustmentLayers().length ? describe() : null),
};
