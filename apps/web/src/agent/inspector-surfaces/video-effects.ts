/**
 * Video effects: the raw chain on a clip, with ids. Wraps the store's
 * video-effect methods, one operation per call.
 *
 * Only the types the renderer draws are offered, with the units it reads.
 * The panel also lists shadow, glow, motion blur, radial blur and chromatic
 * aberration: run through the preview and the export on 30 Dec 2026 none of
 * them changed a pixel, so they are not here.
 */

import type { InspectorSurface } from "./types";
import { checkValue } from "./validate-config";

export interface VideoEffectsConfig {
  op: "add" | "update" | "remove" | "toggle" | "reorder";
  effectType?: string;
  params?: Record<string, unknown>;
  effectId?: string;
  enabled?: boolean;
  effectIds?: string[];
}

const n = (minimum: number, maximum: number, description: string) => ({ type: "number", minimum, maximum, description });
const of = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });
const PERCENT = "-100..100, 0 = untouched";

export const VIDEO_EFFECTS: Record<string, { properties: Record<string, unknown> }> = {
  brightness: of({ value: n(-100, 100, PERCENT) }),
  contrast: of({ value: n(0, 4, "1 = untouched") }),
  saturation: of({ value: n(0, 4, "1 = untouched, 0 = black and white") }),
  hue: of({ rotation: n(-360, 360, "degrees") }),
  temperature: of({ value: n(-100, 100, PERCENT + ", positive = warmer") }),
  tint: of({ value: n(-100, 100, PERCENT + ", positive = magenta") }),
  tonal: of({ shadows: n(-1, 1, "0 = untouched"), midtones: n(-1, 1, "0 = untouched"), highlights: n(-1, 1, "0 = untouched") }),
  blur: of({ radius: n(0, 200, "output pixels") }),
  sharpen: of({ amount: n(1, 300, "100 = strong") }),
  vignette: of({ amount: n(1, 100, "percent"), midpoint: n(0.05, 1, "0.5 = default"), feather: n(0.05, 1, "0.3 = default") }),
  grain: of({ amount: n(1, 100, "percent") }),
  chromaKey: of({
    keyColor: { ...of({ r: n(0, 1, "red"), g: n(0, 1, "green"), b: n(0, 1, "blue") }), required: ["r", "g", "b"], description: "Green screen {r:0,g:1,b:0}, blue screen {r:0,g:0,b:1}. The real shade and uneven light are measured from the picture." },
    tolerance: n(0, 1, "0.3 = default, higher takes out more"),
    edgeSoftness: n(0, 1, "0.1 = default, higher is softer"),
    spillSuppression: n(0, 1, "takes the screen's light off the subject. 0.5 = default, 0 = off"),
  }),
};
const TYPES = Object.keys(VIDEO_EFFECTS);
const words = TYPES.map((t) => `${t} {${Object.keys(VIDEO_EFFECTS[t].properties).join(", ")}}`).join("; ");

export const surface: InspectorSurface<VideoEffectsConfig> = {
  name: "video-effects",
  description:
    "The effect chain on a clip: green screen (chromaKey), blur, sharpen, vignette, grain, hue, plus the colour effects behind color-grading. One operation per call; adding a type the clip already has changes that one.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove", "toggle", "reorder"] },
      effectType: { enum: TYPES, description: "For op=add." },
      params: { type: "object", description: `For add and update. By type: ${words}. Units: blur in output pixels, contrast and saturation 1 = untouched, tolerance and colours 0..1, the rest percent.` },
      effectId: { type: "string", description: "For update, remove and toggle. From a read." },
      enabled: { type: "boolean", description: "For op=toggle." },
      effectIds: { type: "array", items: { type: "string" }, description: "For op=reorder: every id, first applied first." },
    },
    additionalProperties: false,
    examples: [{ op: "add", effectType: "chromaKey", params: { keyColor: { r: 0, g: 1, b: 0 }, tolerance: 0.3 } }],
  },
  apply: (clip, config, ctx) => {
    const store = ctx.store as any;
    const fail = (error: string) => ({ ok: false, error });
    const chain: Array<{ id: string; type: string }> = store.getVideoEffects?.(clip.id) ?? [];
    const badParams = (type: string) =>
      config.params && VIDEO_EFFECTS[type] ? checkValue(VIDEO_EFFECTS[type], config.params, "params") : null;

    if (config.op === "add") {
      const type = config.effectType;
      if (!type) return fail(`effectType: required for op add. One of: ${TYPES.join(", ")}`);
      const wrong = badParams(type);
      if (wrong) return fail(`${type}: ${wrong}`);
      const there = chain.find((e) => e.type === type);
      const r = there
        ? store.updateVideoEffect(clip.id, there.id, config.params ?? {})
        : store.addVideoEffect(clip.id, type, config.params);
      return r ? { ok: true, note: `${there ? "changed" : "added"} ${type} ${there?.id ?? r.id}` } : fail(`${type} could not be added`);
    }
    if (config.op === "reorder") {
      const ids = config.effectIds ?? [];
      if (ids.length !== chain.length || chain.some((e) => !ids.includes(e.id))) {
        return fail(`effectIds: name every effect once. There are: ${chain.map((e) => e.id).join(", ") || "none"}`);
      }
      return store.reorderVideoEffects(clip.id, ids) ? { ok: true, note: "reordered" } : fail("reorder failed");
    }
    const effect = chain.find((e) => e.id === config.effectId);
    if (!effect) {
      return fail(`effectId: ${config.effectId ? `no effect "${config.effectId}"` : `required for op ${config.op}`}. There are: ${chain.map((e) => `${e.id} (${e.type})`).join(", ") || "none"}`);
    }
    if (config.op === "update") {
      const wrong = badParams(effect.type);
      if (wrong) return fail(`${effect.type}: ${wrong}`);
      return store.updateVideoEffect(clip.id, effect.id, config.params ?? {}) ? { ok: true, note: `changed ${effect.type}` } : fail("update failed");
    }
    if (config.op === "remove") {
      return store.removeVideoEffect(clip.id, effect.id) ? { ok: true, note: `removed ${effect.type}` } : fail("remove failed");
    }
    if (typeof config.enabled !== "boolean") return fail("enabled: required for op toggle, true or false");
    return store.toggleVideoEffect(clip.id, effect.id, config.enabled) ? { ok: true, note: `${effect.type} ${config.enabled ? "on" : "off"}` } : fail("toggle failed");
  },
  /** The full chain WITH ids: update, remove and toggle need one. */
  read: (clip, ctx) => {
    const fx = (ctx.store as any).getVideoEffects?.(clip.id) ?? [];
    if (fx.length === 0) return null;
    return fx.map((e: any) => ({
      id: e.id, type: e.type, enabled: e.enabled !== false, params: e.params ?? {},
    }));
  },
};
