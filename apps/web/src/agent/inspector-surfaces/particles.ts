/** Particles on a clip: confetti, snow, sparkles, dust, fire. Same calls as the Particle Effects panel (services/particles). */
import { PARTICLE_PRESETS, type ParticleConfig, type ParticleEffect } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { addParticles, changeParticles, particlesOf, removeParticles } from "../../services/particles";

export interface ParticlesConfig {
  op?: "on" | "off" | "remove";
  preset?: string;
  id?: string;
  start?: number;
  duration?: number;
  count?: number;
  perSecond?: number;
  speed?: number;
  gravity?: number;
  sway?: number;
  minSize?: number;
  maxSize?: number;
  colors?: string[];
  blend?: ParticleConfig["blendMode"];
}

const round = (n: number) => Math.round(n * 100) / 100;
const say = (p: ParticleEffect) => ({
  id: p.id, preset: p.presetId, on: p.enabled, start: round(p.startTime), ...(p.duration ? { duration: round(p.duration) } : {}),
  count: p.config.particleCount, perSecond: p.config.emissionRate, speed: p.config.speed, gravity: p.config.gravity, sway: p.config.turbulence,
  minSize: p.config.size.min, maxSize: p.config.size.max, colors: p.config.colors, blend: p.config.blendMode,
});

export const surface: InspectorSurface<ParticlesConfig> = {
  name: "particles",
  description:
    "Particles over the picture, tied to a clip: confetti-celebration (paper falling from the top), snow-fall, dust-ambient (floating motes), sparkle-magic (twinkling stars), explode-burst (one burst of fire), fire-trail (flames going up). Snow, dust and confetti fill the frame; the others come from where the clip stands and go with it, so put them on the title or graphic they belong to. They are drawn over everything. They run to the end of the clip unless duration says for how long new ones come. One effect per preset on a clip: the same preset again changes it. The other presets are loose dots and do not break the picture itself apart.",
  appliesTo: ["video", "image", "text", "graphics", "shape", "sticker", "svg"],
  schema: {
    type: "object",
    properties: {
      op: { enum: ["on", "off", "remove"], description: "Default on. off keeps the settings." },
      preset: { enum: PARTICLE_PRESETS.map((p) => p.id) },
      id: { type: "string", description: "Instead of preset, to change one that is there. From the read." },
      start: { type: "number", minimum: 0, description: "Seconds after the start of the clip. Default 0." },
      duration: { type: "number", minimum: 0.1, description: "Seconds during which new ones come. Those in the air then still fall. Default: to the end of the clip." },
      count: { type: "integer", minimum: 10, maximum: 500, description: "The most at one moment." },
      perSecond: { type: "number", minimum: 1, maximum: 4000, description: "How many come each second." },
      speed: { type: "number", minimum: 0, maximum: 2000, description: "Pixels a second at 1080p. Other frame sizes scale it." },
      gravity: { type: "number", minimum: -2000, maximum: 2000, description: "Below 0 they rise." },
      sway: { type: "number", minimum: 0, maximum: 100 },
      minSize: { type: "number", minimum: 1, maximum: 100, description: "Pixels at 1080p." },
      maxSize: { type: "number", minimum: 1, maximum: 100 },
      colors: { type: "array", minItems: 1, items: { type: "string" }, description: "Like #FFD93D. Each particle takes one." },
      blend: { enum: ["normal", "add", "multiply", "screen"] },
    },
    anyOf: [{ required: ["preset"] }, { required: ["id"] }],
    additionalProperties: false,
    examples: [{ preset: "confetti-celebration", start: 0.5, duration: 2 }],
  },
  apply: (target, { op = "on", preset, id, start, duration, count, perSecond, speed, gravity, sway, minSize, maxSize, colors, blend }) => {
    const fail = (error: string) => ({ ok: false, error });
    const all = particlesOf(target.id), found = all.find((p) => (id ? p.id === id : p.presetId === preset));
    if (id && !found) return fail(`id: no particles "${id}" on this clip. There are: ${all.map((p) => `${p.id} (${p.presetId})`).join(", ") || "none"}`);
    if (op !== "on") {
      if (!found) return { ok: true, note: `no ${preset} on this clip` };
      if (op === "remove") removeParticles(target.id, found.id);
      else changeParticles(target.id, found.id, { enabled: false });
      return { ok: true, note: op === "remove" ? `removed ${found.presetId}` : `${found.presetId} is off` };
    }
    const lasts = Number(target.raw.duration);
    if (start !== undefined && start >= lasts) return fail(`start is ${start}. This clip lasts ${round(lasts)} s: give less than that.`);
    const wrong = colors?.find((c) => !/^#[0-9a-f]{6}$/i.test(c));
    if (wrong !== undefined) return fail(`colors has "${wrong}". Give each as #RRGGBB, like #FFD93D.`);
    const change = (p: ParticleEffect): ParticleEffect => {
      const given = Object.entries({ particleCount: count, emissionRate: perSecond, speed, gravity, turbulence: sway, colors, blendMode: blend }).filter(([, v]) => v !== undefined);
      // One size given alone takes the other along where they would cross.
      const min = minSize ?? Math.min(p.config.size.min, maxSize ?? Infinity), max = maxSize ?? Math.max(p.config.size.max, minSize ?? 0);
      return {
        ...p, enabled: true, startTime: start ?? p.startTime, ...(duration ? { duration } : {}),
        config: { ...p.config, ...Object.fromEntries(given), size: { min: Math.min(min, max), max: Math.max(min, max) } },
      };
    };
    if (found) changeParticles(target.id, found.id, change(found));
    else addParticles(target.id, preset!, change);
    return { ok: true, note: `${found ? "changed" : "added"} ${found?.presetId ?? preset}` };
  },
  read: (target) => {
    const all = particlesOf(target.id);
    return all.length ? all.map(say) : null;
  },
};
