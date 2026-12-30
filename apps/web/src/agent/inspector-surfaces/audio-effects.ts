/**
 * Audio effects on one clip, one operation per call. The types, their ranges
 * and the way they are set are the inspector panel's own
 * (services/clip-audio-effects.ts).
 */

import { endsWithClip } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { checkValue } from "./validate-config";
import { AUDIO_EFFECTS, EQ_BAND_TYPES, setClipAudioEffect } from "../../services/clip-audio-effects";

export interface AudioEffectsConfig {
  op: "add" | "update" | "remove" | "toggle";
  effect?: { type: string; params?: Record<string, unknown> };
  effectId?: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
}

const TYPES = Object.keys(AUDIO_EFFECTS);
type Effect = { id: string; type: string; enabled?: boolean; params?: Record<string, unknown> };

export const surface: InspectorSurface<AudioEffectsConfig> = {
  name: "audio-effects",
  description:
    "Sound effects on a clip: noise reduction, eq, compressor, gate, limiter, reverb, delay, gain. One operation per call; adding a type the clip already has changes that one.",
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
              "noiseReduction {reduction 0..1: good on steady room noise, weak on traffic. In the pauses, measured on real recordings at 0.5 / 1: air conditioner 12 / 18 dB less, ceiling fan 8 / 10, busy street 5.5 / 6. 0.5 leaves the voice as it was, 1 may thin soft consonants. Do not promise a clean voice from a street recording}; eq {bands:[{type: " + EQ_BAND_TYPES.join("|") + ", frequency Hz, gain -24..24 dB, q}]}; compressor {threshold dB, ratio, attack s, release s, knee dB}; gate {threshold dB, reduction dB, attack s, release s}; limiter {ceiling dB}; reverb {roomSize, damping, wetLevel, dryLevel 0..1, preDelay ms}; delay {time s, feedback 0..0.95, wetLevel 0..1} (reverb and delay added now ring on after the clip, until the film ends; one that reads endsWithClip: true was saved before that and stops with its clip: remove it and add it again to let it ring on); gain {value 0..4, 1 = unchanged}.",
          },
        },
        description: "For op=add.",
      },
      effectId: { type: "string", description: "For update, remove and toggle. From a read." },
      params: { type: "object", description: "For op=update: the ones to change." },
      enabled: { type: "boolean", description: "For op=toggle." },
    },
    additionalProperties: false,
    examples: [
      { op: "add", effect: { type: "noiseReduction", params: { reduction: 0.5 } } },
      { op: "add", effect: { type: "eq", params: { bands: [{ type: "highpass", frequency: 100 }] } } },
    ],
  },
  apply: (clip, config, ctx) => {
    const store = ctx.store as any;
    const fail = (error: string) => ({ ok: false, error });
    const chain = (): Effect[] => store.getAudioEffects?.(clip.id) ?? [];
    const bad = (type: string, params: unknown, path: string) =>
      AUDIO_EFFECTS[type] ? checkValue(AUDIO_EFFECTS[type].schema, params, path) : null;
    const same = (type: string, params: Record<string, unknown>, id?: string) => {
      const there = chain().find((e) => (id ? e.id === id : e.type === type));
      return !!there && Object.entries(params).every(([k, v]) => JSON.stringify(there.params?.[k]) === JSON.stringify(v));
    };

    if (config.op === "add") {
      if (!config.effect) return fail(`effect: required for op add, {type, params}. Types: ${TYPES.join(", ")}`);
      const { type } = config.effect;
      const params = config.effect.params ?? {};
      if (type === "eq" && !params.bands) return fail("effect.params.bands: required for eq");
      const wrong = bad(type, params, "effect.params");
      if (wrong) return fail(`${type}: ${wrong}`);
      const there = chain().find((e) => e.type === type);
      if (there && there.enabled !== false && same(type, params)) return { ok: true, note: `nothing changed, ${type} ${there.id} is already so` };
      const id = setClipAudioEffect(clip.id, type, params, true);
      return id ? { ok: true, note: `${there ? "changed" : "added"} ${type} ${id}` } : fail(`${type} failed`);
    }
    const effect = chain().find((e) => e.id === config.effectId);
    if (!effect) {
      return fail(`effectId: ${config.effectId ? `no effect "${config.effectId}"` : `required for op ${config.op}`}. There are: ${chain().map((e) => `${e.id} (${e.type})`).join(", ") || "none"}`);
    }
    if (config.op === "update") {
      const params = config.params ?? {};
      const wrong = bad(effect.type, params, "params");
      if (wrong) return fail(`${effect.type}: ${wrong}`);
      if (same(effect.type, params, effect.id)) return { ok: true, note: "nothing changed" };
      return store.updateAudioEffect(clip.id, effect.id, params) ? { ok: true, note: `changed ${effect.type}` } : fail("update failed");
    }
    if (config.op === "remove") {
      return store.removeAudioEffect(clip.id, effect.id) ? { ok: true, note: `removed ${effect.type}` } : fail("remove failed");
    }
    if (typeof config.enabled !== "boolean") return fail("enabled: required for op toggle, true or false");
    if ((effect.enabled !== false) === config.enabled) return { ok: true, note: `nothing changed, ${effect.type} is ${config.enabled ? "on" : "off"}` };
    return store.toggleAudioEffect(clip.id, effect.id, config.enabled) ? { ok: true, note: `${effect.type} ${config.enabled ? "on" : "off"}` } : fail("toggle failed");
  },
  read: (clip, ctx) => {
    const fx: Effect[] = (ctx.store as any).getAudioEffects?.(clip.id) ?? [];
    if (fx.length === 0) return null;
    return fx.map(({ id, type, enabled, params = {} }) => {
      const { v: _v, ...settings } = params;
      return { id, type, enabled: enabled !== false, params: settings, ...(endsWithClip({ type, params }) ? { endsWithClip: true } : {}) };
    });
  },
};
