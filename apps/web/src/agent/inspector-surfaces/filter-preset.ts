/** Filter presets: the one-click looks of the Filter Presets panel. */
import { FILTER_PRESETS, filterEffects } from "@openreel/core";
import type { InspectorSurface } from "./types";

export interface FilterPresetConfig {
  preset: string;
  strength?: number;
}

const IDS = FILTER_PRESETS.map((p) => p.id);
type Fx = { id: string; type: string; params?: Record<string, unknown> };
const chainOf = (store: any, id: string): Fx[] => store.getVideoEffects?.(id) ?? [];

/** The preset this chain is and how strong, or null once anything else was changed. */
function matching(chain: Fx[]): Required<FilterPresetConfig> | null {
  for (const preset of FILTER_PRESETS) {
    if (preset.effects.length !== chain.length || preset.effects.some((e, i) => e.type !== chain[i].type)) continue;
    const near = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) < 1e-6;
    const same = (s: number) => filterEffects(preset, s).every((e, i) => Object.entries(e.params).every(([k, v]) => near(chain[i].params?.[k], v)));
    for (let strength = 100; strength > 0; strength--) if (same(strength / 100)) return { preset: preset.id, strength };
  }
  return null;
}

export const surface: InspectorSurface<FilterPresetConfig> = {
  name: "filter-preset",
  description:
    "A ready-made look on a clip (film noir, vintage, golden hour, cyberpunk...). It REPLACES the clip's effect chain, green screen included. For your own grade use color-grading.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    required: ["preset"],
    properties: { preset: { enum: [...IDS, "none"], description: "none takes every effect off." },
      strength: { type: "integer", minimum: 1, maximum: 100, description: "Percent. 100 = the full look, and the default." },
    },
    additionalProperties: false,
    examples: [{ preset: "mood-golden-hour", strength: 70 }],
  },
  apply: (clip, { preset: id, strength = 100 }, ctx) => {
    const store = ctx.store as any;
    const chain = chainOf(store, clip.id);
    const now = matching(chain);
    if (id === "none" ? chain.length === 0 : now?.preset === id && now.strength === strength) return { ok: true, note: id };
    for (const e of chain) store.removeVideoEffect(clip.id, e.id);
    const preset = FILTER_PRESETS.find((p) => p.id === id);
    for (const e of preset ? filterEffects(preset, strength / 100) : []) {
      if (!store.addVideoEffect(clip.id, e.type, e.params)) return { ok: false, error: `${e.type} could not be added` };
    }
    return { ok: true, note: chain.length ? `${id}, in place of ${chain.map((e) => e.type).join(", ")}` : id };
  },
  read: (clip, ctx) => matching(chainOf(ctx.store, clip.id)),
};
