/**
 * Audio effects on one clip. Wraps the store's audio-effect methods, one
 * operation per call.
 *
 * `noiseReduction` is left out: measured on 30 Dec 2026 it makes the noise and
 * the voice about eight times louder alike and cleans nothing.
 */

import type { InspectorSurface } from "./types";
import { checkValue } from "./validate-config";

export interface AudioEffectsConfig {
  op: "add" | "update" | "remove" | "toggle";
  effect?: { type: string; params?: Record<string, unknown> };
  effectId?: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
}

const n = (minimum: number, maximum: number, description: string) => ({ type: "number", minimum, maximum, description });
const of = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });
const BANDS = ["lowshelf", "highshelf", "peaking", "lowpass", "highpass", "notch"];

/** What each type takes, and what it gets where the caller says nothing. */
export const AUDIO_EFFECTS: Record<string, { schema: { properties: Record<string, unknown>; required?: string[] }; defaults: Record<string, unknown> }> = {
  eq: {
    schema: {
      ...of({
        bands: {
          type: "array", minItems: 1,
          items: {
            ...of({ type: { enum: BANDS }, frequency: n(20, 20000, "Hz"), gain: n(-24, 24, "dB"), q: n(0.1, 18, "width") }),
            required: ["type", "frequency"],
          },
        },
      }),
    },
    defaults: {},
  },
  compressor: {
    schema: of({ threshold: n(-60, 0, "dB"), ratio: n(1, 20, "x to 1"), attack: n(0, 1, "seconds"), release: n(0.01, 3, "seconds"), knee: n(0, 40, "dB") }),
    defaults: { threshold: -24, ratio: 4, attack: 0.003, release: 0.25, knee: 30 },
  },
  reverb: {
    schema: of({ roomSize: n(0, 1, ""), damping: n(0, 1, ""), wetLevel: n(0, 1, ""), dryLevel: n(0, 1, ""), preDelay: n(0, 100, "ms") }),
    defaults: { roomSize: 0.5, damping: 0.5, wetLevel: 0.5, dryLevel: 0.7, preDelay: 0 },
  },
  delay: {
    schema: of({ time: n(0, 2, "seconds"), feedback: n(0, 0.95, ""), wetLevel: n(0, 1, "") }),
    defaults: { time: 0.5, feedback: 0.3, wetLevel: 0.5 },
  },
  gain: { schema: of({ value: n(0, 4, "1 = unchanged") }), defaults: { value: 1 } },
};
const TYPES = Object.keys(AUDIO_EFFECTS);

const filled = (params: Record<string, unknown>) =>
  Array.isArray(params.bands)
    ? { ...params, bands: params.bands.map((b) => ({ gain: 0, q: 1, ...b })) }
    : params;

export const surface: InspectorSurface<AudioEffectsConfig> = {
  name: "audio-effects",
  description:
    "Sound effects on a clip: eq, compressor, reverb, delay, gain. One operation per call; adding a type the clip already has changes that one. No noise removal.",
  appliesTo: ["audio", "video"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove", "toggle"] },
      effect: {
        type: "object",
        required: ["type"],
        properties: {
          type: { enum: TYPES },
          params: {
            type: "object",
            description:
              "eq {bands:[{type: " + BANDS.join("|") + ", frequency Hz, gain -24..24 dB, q}]}; compressor {threshold dB, ratio, attack s, release s, knee dB}; reverb {roomSize, damping, wetLevel, dryLevel 0..1, preDelay ms}; delay {time s, feedback 0..0.95, wetLevel 0..1}; gain {value 0..4, 1 = unchanged}.",
          },
        },
        description: "For op=add.",
      },
      effectId: { type: "string", description: "For update, remove and toggle. From a read." },
      params: { type: "object", description: "For op=update: the ones to change." },
      enabled: { type: "boolean", description: "For op=toggle." },
    },
    additionalProperties: false,
    examples: [{ op: "add", effect: { type: "eq", params: { bands: [{ type: "highpass", frequency: 100 }] } } }],
  },
  apply: (clip, config, ctx) => {
    const store = ctx.store as any;
    const fail = (error: string) => ({ ok: false, error });
    const chain: Array<{ id: string; type: string }> = store.getAudioEffects?.(clip.id) ?? [];
    const bad = (type: string, params: unknown, path: string) =>
      AUDIO_EFFECTS[type] ? checkValue(AUDIO_EFFECTS[type].schema, params, path) : null;

    if (config.op === "add") {
      if (!config.effect) return fail(`effect: required for op add, {type, params}. Types: ${TYPES.join(", ")}`);
      const { type } = config.effect;
      const params = config.effect.params ?? {};
      if (type === "eq" && !params.bands) return fail("effect.params.bands: required for eq");
      const wrong = bad(type, params, "effect.params");
      if (wrong) return fail(`${type}: ${wrong}`);
      const there = chain.find((e) => e.type === type);
      if (there) {
        return store.updateAudioEffect(clip.id, there.id, filled(params)) ? { ok: true, note: `changed ${type} ${there.id}` } : fail(`${type} failed`);
      }
      const id = `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const effect = { id, type, enabled: true, params: filled({ ...AUDIO_EFFECTS[type].defaults, ...params }) };
      return store.addAudioEffect(clip.id, effect) ? { ok: true, note: `added ${type} ${id}` } : fail(`${type} failed`);
    }
    const effect = chain.find((e) => e.id === config.effectId);
    if (!effect) {
      return fail(`effectId: ${config.effectId ? `no effect "${config.effectId}"` : `required for op ${config.op}`}. There are: ${chain.map((e) => `${e.id} (${e.type})`).join(", ") || "none"}`);
    }
    if (config.op === "update") {
      const wrong = bad(effect.type, config.params ?? {}, "params");
      if (wrong) return fail(`${effect.type}: ${wrong}`);
      return store.updateAudioEffect(clip.id, effect.id, filled(config.params ?? {})) ? { ok: true, note: `changed ${effect.type}` } : fail("update failed");
    }
    if (config.op === "remove") {
      return store.removeAudioEffect(clip.id, effect.id) ? { ok: true, note: `removed ${effect.type}` } : fail("remove failed");
    }
    if (typeof config.enabled !== "boolean") return fail("enabled: required for op toggle, true or false");
    return store.toggleAudioEffect(clip.id, effect.id, config.enabled) ? { ok: true, note: `${effect.type} ${config.enabled ? "on" : "off"}` } : fail("toggle failed");
  },
  read: (clip, ctx) => {
    const fx = (ctx.store as any).getAudioEffects?.(clip.id) ?? [];
    if (fx.length === 0) return null;
    return fx.map((e: any) => ({
      id: e.id, type: e.type, enabled: e.enabled !== false, params: e.params ?? {},
    }));
  },
};
