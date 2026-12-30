/** How loud the finished film is, and setting it with the master volume. */
import { finishMix, gainToReach, masterVolumeOf, measureLoudnessOf, type Project } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface LoudnessConfig {
  targetLufs?: number;
  volume?: number;
}

const MAX_VOLUME = 8;
const r1 = (n: number) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

/** `mix` as the export writes it at this master volume. */
const measure = (mix: Float32Array[], sampleRate: number, volume: number) => {
  const { integrated, truePeak } = measureLoudnessOf(finishMix(mix, sampleRate, volume), sampleRate);
  return { lufs: integrated, peakDb: truePeak };
};

const canonical = (): Project => useProjectStore.getState().getExportProject();
const listen = async () => (await import("../../services/timeline-sound")).hearMix(canonical());

export const surface: InspectorSurface<LoudnessConfig> = {
  name: "loudness",
  description:
    "How loud the finished film is, everything mixed. targetLufs measures the mix and sets the master volume so the export lands there, with peaks kept below -1 dB. Do it last, after volumes, ducking and effects, and again when they change. A read measures and changes nothing. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    properties: {
      targetLufs: { type: "number", minimum: -36, maximum: -8, description: "-14 for social media and ads, -16 for podcasts, -23 for broadcast." },
      volume: { type: "number", minimum: 0, maximum: MAX_VOLUME, description: "Set the master volume itself instead, 1 = unchanged." },
    },
    additionalProperties: false,
    examples: [{ targetLufs: -14 }],
    anyOf: [{ required: ["targetLufs"] }, { required: ["volume"] }],
  },
  apply: async (_target, { targetLufs, volume }) => {
    if (targetLufs !== undefined && volume !== undefined) return { ok: false, error: "volume: give targetLufs or volume, not both" };
    const before = masterVolumeOf(canonical());
    let note = "";
    if (targetLufs !== undefined) {
      const { channels, sampleRate } = await listen();
      const plain = measureLoudnessOf(channels, sampleRate);
      if (!Number.isFinite(plain.integrated)) return { ok: false, error: "nothing to measure: the film has no sound" };
      const was = measure(channels, sampleRate, before);
      // The limiter takes a little back from a loud mix, so aim again.
      volume = gainToReach(plain.integrated, targetLufs);
      let now = measure(channels, sampleRate, Math.min(MAX_VOLUME, volume));
      for (let i = 0; i < 3 && volume < MAX_VOLUME && Math.abs(now.lufs - targetLufs) > 0.1; i++) {
        volume *= gainToReach(now.lufs, targetLufs);
        now = measure(channels, sampleRate, Math.min(MAX_VOLUME, volume));
      }
      volume = Math.min(MAX_VOLUME, volume);
      const held = plain.truePeak + 20 * Math.log10(volume) + 1.5;
      note = `${r1(now.lufs)} LUFS, peak ${r1(now.peakDb)} dB (was ${r1(was.lufs)} LUFS)`;
      if (targetLufs - now.lufs > 0.5) note += `. ${targetLufs} was not reached: raise the quiet clips themselves with audio-mix`;
      if (held > 6) note += `. The loudest peaks are held down by ${r1(held)} dB, which can be heard: lower the loudest clip or put a compressor on the voice`;
    }
    volume = Math.round(volume! * 1000) / 1000;
    if (Math.abs(volume - before) < 0.005) return { ok: true, note: `nothing changed${note && `: ${note}`}` };
    const result = await useProjectStore.getState().updateSettings({ masterVolume: volume });
    if (!result.success) return { ok: false, error: result.error?.message ?? "the master volume could not be set" };
    return { ok: true, note: `master volume ${volume}${note && `, ${note}`}` };
  },
  read: async () => {
    const volume = masterVolumeOf(canonical());
    const { channels, sampleRate } = await listen();
    const now = measure(channels, sampleRate, volume);
    return { lufs: r1(now.lufs), peakDb: r1(now.peakDb), volume };
  },
};
