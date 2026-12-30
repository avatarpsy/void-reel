/**
 * The colour instruments of the Color Grading panel: wheels, curves, HSL by
 * colour, and a LUT. The plain grade (exposure, contrast, warmth) is
 * color-grading. One entry, each part set on its own.
 */
import type { ColorGradingSettings } from "../../bridges/effects-bridge";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { parseCubeLUT } from "../../components/editor/inspector/LUTLoader";

const RANGES = ["reds", "oranges", "yellows", "greens", "cyans", "blues", "purples", "magentas"] as const;
const CHANNELS = ["rgb", "red", "green", "blue"] as const;
const PARTS = ["wheels", "curves", "hsl", "lut"] as const;
type Rgb = { r: number; g: number; b: number };
type Point = { x: number; y: number };
type Hsl = { hue?: number; saturation?: number; luminance?: number };

export interface ColorAdvancedConfig {
  wheels?: { shadows?: Rgb; midtones?: Rgb; highlights?: Rgb; lift?: number; gamma?: number; gain?: number } | null;
  curves?: Partial<Record<(typeof CHANNELS)[number], Point[]>> | null;
  hsl?: Partial<Record<(typeof RANGES)[number], Hsl>> | null;
  lut?: { cube?: string; intensity?: number; size?: number } | null;
}

const num = (minimum: number, maximum: number, description?: string) => ({ type: "number", minimum, maximum, description });
const obj = (properties: Record<string, unknown>, extra: object = {}) => ({ type: "object", properties, additionalProperties: false, ...extra });
const nullable = (o: Record<string, unknown>) => ({ ...o, type: ["object", "null"] });
const rgb = { ...obj({ r: num(-1, 1), g: num(-1, 1), b: num(-1, 1) }), required: ["r", "g", "b"] };
const curve = {
  type: "array", minItems: 2,
  items: { ...obj({ x: num(0, 1), y: num(0, 1) }), required: ["x", "y"] },
};
const FLAT = { shadows: { r: 0, g: 0, b: 0 }, midtones: { r: 0, g: 0, b: 0 }, highlights: { r: 0, g: 0, b: 0 }, shadowsLift: 0, midtonesGamma: 1, highlightsGain: 1 };
const LINE: Point[] = [{ x: 0, y: 0 }, { x: 1, y: 1 }];
const eight = () => [0, 0, 0, 0, 0, 0, 0, 0];

const settingsOf = (id: string): ColorGradingSettings => useProjectStore.getState().getColorGrading(id) ?? {};

export const surface: InspectorSurface<ColorAdvancedConfig> = {
  name: "color-advanced",
  description:
    "Colour instruments: wheels for shadows, midtones and highlights, curves, hue/saturation/lightness of one colour range, and a .cube LUT. For exposure, contrast, warmth or saturation use color-grading.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    anyOf: PARTS.map((p) => ({ required: [p] })),
    properties: {
      wheels: nullable(obj({
        shadows: rgb, midtones: rgb, highlights: rgb,
        lift: num(-1, 1, "Shadows up or down. 0 = untouched."),
        gamma: num(0.1, 4, "Midtones. 1 = untouched."),
        gain: num(0, 4, "Highlights. 1 = untouched."),
      }, { description: "Colour pushed into each range, r g b -1..1, 0 = untouched. null takes the wheels off." })),
      curves: nullable(obj(Object.fromEntries(CHANNELS.map((c) => [c, curve])), {
        description: "Points {x in, y out}, 0..1, from x 0 to x 1. A channel you leave out keeps its curve. null takes all off.",
      })),
      hsl: nullable(obj(Object.fromEntries(RANGES.map((c) => [c, obj({
        hue: num(-180, 180, "degrees"), saturation: num(-1, 1), luminance: num(-1, 1),
      })])), { description: "One colour range at a time, 0 = untouched. null takes all off." })),
      lut: nullable(obj({
        cube: { type: "string", minLength: 1, description: "The text of a 3D .cube file." },
        intensity: num(0, 1, "1 = full"),
        size: { type: "number", description: "Read only." },
      }, { description: "null takes it off. intensity alone changes the LUT already there." })),
    },
    additionalProperties: false,
    examples: [{ hsl: { blues: { saturation: -0.6 } } }],
  },
  apply: (clip, config) => {
    const store = useProjectStore.getState();
    const now = settingsOf(clip.id);
    const next: ColorGradingSettings = structuredClone(now);
    if (config.wheels !== undefined) {
      const { lift, gamma, gain, ...tints } = config.wheels ?? {};
      next.colorWheels = config.wheels === null ? undefined : {
        ...FLAT, ...next.colorWheels, ...tints,
        ...(lift === undefined ? {} : { shadowsLift: lift }),
        ...(gamma === undefined ? {} : { midtonesGamma: gamma }),
        ...(gain === undefined ? {} : { highlightsGain: gain }),
      };
    }
    if (config.curves !== undefined) {
      next.curves = config.curves === null ? undefined
        : { rgb: LINE, red: LINE, green: LINE, blue: LINE, ...next.curves, ...config.curves };
      for (const [channel, points] of Object.entries(config.curves ?? {})) {
        if (points.some((p, i) => i > 0 && p.x <= points[i - 1].x)) return { ok: false, error: `curves.${channel}: points must go up in x` };
      }
    }
    if (config.hsl !== undefined) {
      const was = next.hsl ?? { hue: eight(), saturation: eight(), luminance: eight() };
      const set = (key: keyof Hsl) => was[key].map((v, i) => config.hsl?.[RANGES[i]]?.[key] ?? v);
      next.hsl = config.hsl === null ? undefined : { hue: set("hue"), saturation: set("saturation"), luminance: set("luminance") };
    }
    if (config.lut !== undefined) {
      if (config.lut === null) next.lut = undefined;
      else {
        let lut = next.lut;
        if (config.lut.cube) {
          try { lut = parseCubeLUT(config.lut.cube); } catch (e) { return { ok: false, error: `lut.cube: ${(e as Error).message}` }; }
        }
        if (!lut) return { ok: false, error: "lut.cube: required, this clip has no LUT yet" };
        next.lut = { ...lut, intensity: config.lut.intensity ?? lut.intensity };
      }
    }
    // The store merges, so a part comes off only through its reset.
    if (PARTS.some((p) => config[p] === null) && !store.resetColorGrading(clip.id)) return { ok: false, error: "could not reset the colour" };
    const keep = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
    if (!store.updateColorGrading(clip.id, keep)) return { ok: false, error: "the colour could not be set" };
    return { ok: true, note: Object.entries(config).map(([k, v]) => `${k} ${v === null ? "off" : "set"}`).join(", ") };
  },
  read: (clip) => {
    const { colorWheels: w, curves, hsl, lut } = settingsOf(clip.id);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const out: ColorAdvancedConfig = {};
    if (w && !same({ ...FLAT, ...w }, FLAT)) {
      out.wheels = { shadows: w.shadows, midtones: w.midtones, highlights: w.highlights, lift: w.shadowsLift, gamma: w.midtonesGamma, gain: w.highlightsGain };
    }
    const bent = CHANNELS.filter((c) => curves?.[c] && !same(curves[c], LINE));
    if (bent.length) out.curves = Object.fromEntries(bent.map((c) => [c, curves![c]]));
    const moved = RANGES.map((c, i) => [c, { hue: hsl?.hue[i] ?? 0, saturation: hsl?.saturation[i] ?? 0, luminance: hsl?.luminance[i] ?? 0 }] as const)
      .filter(([, v]) => v.hue || v.saturation || v.luminance);
    if (moved.length) out.hsl = Object.fromEntries(moved);
    if (lut) out.lut = { size: lut.size, intensity: lut.intensity };
    return Object.keys(out).length ? out : null;
  },
};
