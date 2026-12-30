/** Filter presets: the one-click looks of the Filter Presets panel. */
import { FILTER_PRESETS, type FilterPreset } from "@openreel/core";
import type { InspectorSurface } from "./types";

export interface FilterPresetConfig {
  preset: string;
}

const IDS = FILTER_PRESETS.map((p) => p.id);
type Fx = { id: string; type: string; params?: Record<string, unknown> };
const chainOf = (store: any, id: string): Fx[] => store.getVideoEffects?.(id) ?? [];

/** The preset this chain is exactly, or null once anything was changed. */
const matching = (chain: Fx[]): FilterPreset | undefined =>
  FILTER_PRESETS.find((p) => p.effects.length === chain.length && p.effects.every((e, i) =>
    chain[i].type === e.type && Object.entries(e.params).every(([k, v]) => chain[i].params?.[k] === v)));

export const surface: InspectorSurface<FilterPresetConfig> = {
  name: "filter-preset",
  description:
    "A ready-made look on a clip (film noir, vintage, golden hour, cyberpunk...). It REPLACES the clip's effect chain, green screen included. For your own grade use color-grading.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    required: ["preset"],
    properties: { preset: { enum: [...IDS, "none"], description: "none takes every effect off." } },
    additionalProperties: false,
    examples: [{ preset: "mood-golden-hour" }],
  },
  apply: (clip, { preset: id }, ctx) => {
    const store = ctx.store as any;
    const chain = chainOf(store, clip.id);
    if (id === "none" ? chain.length === 0 : matching(chain)?.id === id) return { ok: true, note: id };
    for (const e of chain) store.removeVideoEffect(clip.id, e.id);
    for (const e of FILTER_PRESETS.find((p) => p.id === id)?.effects ?? []) {
      if (!store.addVideoEffect(clip.id, e.type, { ...e.params })) return { ok: false, error: `${e.type} could not be added` };
    }
    return { ok: true, note: chain.length ? `${id}, in place of ${chain.map((e) => e.type).join(", ")}` : id };
  },
  read: (clip, ctx) => {
    const preset = matching(chainOf(ctx.store, clip.id));
    return preset ? { preset: preset.id } : null;
  },
};
