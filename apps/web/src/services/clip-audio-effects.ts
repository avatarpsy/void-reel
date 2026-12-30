/**
 * A clip's sound effects: which there are, what each takes, and the one way to
 * set them. The inspector panel, "Enhance Audio" and the agent's
 * `audio-effects` surface all go through here; the sound itself is made in
 * core's audio-effects-engine.
 */
import { currentSound, type Effect } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

const n = (minimum: number, maximum: number, description: string) => ({ type: "number", minimum, maximum, description });
const of = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });
export const EQ_BAND_TYPES = ["lowshelf", "highshelf", "peaking", "lowpass", "highpass", "notch"];

/** What each type takes, and what it gets where the caller says nothing. */
export const AUDIO_EFFECTS: Record<string, { schema: { properties: Record<string, unknown>; required?: string[] }; defaults: Record<string, unknown> }> = {
  noiseReduction: {
    schema: of({ reduction: n(0, 1, "0.5 = up to 12 dB less noise, 1 = up to 18 dB") }),
    defaults: { reduction: 0.5 },
  },
  eq: {
    schema: of({
      bands: {
        type: "array", minItems: 1,
        items: {
          ...of({ type: { enum: EQ_BAND_TYPES }, frequency: n(20, 20000, "Hz"), gain: n(-24, 24, "dB"), q: n(0.1, 18, "width") }),
          required: ["type", "frequency"],
        },
      },
    }),
    defaults: {},
  },
  compressor: {
    schema: of({ threshold: n(-60, 0, "dB"), ratio: n(1, 20, "x to 1"), attack: n(0, 1, "seconds"), release: n(0.01, 1, "seconds"), knee: n(0, 40, "dB") }),
    defaults: { threshold: -20, ratio: 4, attack: 0.01, release: 0.1, knee: 6 },
  },
  gate: {
    schema: of({ threshold: n(-80, 0, "dB, quieter sound is turned down"), reduction: n(0, 80, "dB, by how much"), attack: n(0.001, 0.1, "seconds"), release: n(0.01, 2, "seconds") }),
    defaults: { threshold: -45, reduction: 20, attack: 0.005, release: 0.15 },
  },
  limiter: {
    schema: of({ ceiling: n(-24, 0, "dB, no peak goes above it") }),
    defaults: { ceiling: -1 },
  },
  reverb: {
    schema: of({ roomSize: n(0, 1, ""), damping: n(0, 1, ""), wetLevel: n(0, 1, ""), dryLevel: n(0, 1, ""), preDelay: n(0, 100, "ms") }),
    defaults: { roomSize: 0.5, damping: 0.5, wetLevel: 0.3, dryLevel: 1, preDelay: 0 },
  },
  delay: {
    schema: of({ time: n(0, 2, "seconds"), feedback: n(0, 0.95, ""), wetLevel: n(0, 1, "") }),
    defaults: { time: 0.25, feedback: 0.3, wetLevel: 0.25 },
  },
  gain: { schema: of({ value: n(0, 4, "1 = unchanged") }), defaults: { value: 1 } },
};

export interface EqBand { type: string; frequency: number; gain: number; q: number }

/** The panel's five faders. */
export const EQ_BANDS: EqBand[] = [
  { type: "lowshelf", frequency: 60, gain: 0, q: 0.707 },
  { type: "peaking", frequency: 250, gain: 0, q: 1.4 },
  { type: "peaking", frequency: 1000, gain: 0, q: 1.4 },
  { type: "peaking", frequency: 4000, gain: 0, q: 1.4 },
  { type: "highshelf", frequency: 16000, gain: 0, q: 0.707 },
];

const filled = (params: Record<string, unknown>) =>
  Array.isArray(params.bands)
    ? { ...params, bands: params.bands.map((b) => ({ gain: 0, q: 1, ...b })) }
    : params;

/**
 * Give a clip this effect, or change the one of this type it already has.
 * Answers with the effect's id, null when the clip is gone.
 */
export function setClipAudioEffect(
  clipId: string,
  type: string,
  params: Record<string, unknown>,
  enabled?: boolean,
): string | null {
  const store = useProjectStore.getState();
  const there = store.getAudioEffects(clipId).find((e: Effect) => e.type === type);
  if (there) {
    const ok = store.updateAudioEffect(clipId, there.id, filled(params));
    if (enabled !== undefined && enabled !== there.enabled) store.toggleAudioEffect(clipId, there.id, enabled);
    return ok ? there.id : null;
  }
  const id = `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const effect = { id, type, enabled: enabled ?? true, params: filled({ ...AUDIO_EFFECTS[type].defaults, ...params, ...currentSound(type) }) } as Effect;
  return store.addAudioEffect(clipId, effect) ? id : null;
}

/** "Enhance Audio": less rumble, clearer words, steadier level. */
export function enhanceVoice(clipId: string): boolean {
  const gains = [-3, 2, 4, 3, -2];
  const eq = setClipAudioEffect(clipId, "eq", { bands: EQ_BANDS.map((b, i) => ({ ...b, gain: gains[i] })) }, true);
  return !!eq && !!setClipAudioEffect(clipId, "compressor", { threshold: -18, ratio: 3, attack: 0.005, release: 0.15 }, true);
}
