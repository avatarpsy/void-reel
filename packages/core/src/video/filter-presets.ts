/** One effect of the chain, in the units the renderer reads: brightness, warmth, tint, vignette, grain and sharpen in percent. */
export interface FilterEffect {
  readonly type: string;
  readonly params: Readonly<Record<string, number>>;
}

/** What each strength-carrying number is when the effect does nothing. */
const UNTOUCHED: Record<string, Record<string, number>> = {
  brightness: { value: 0 },
  contrast: { value: 1 },
  saturation: { value: 1 },
  temperature: { value: 0, shadows: 0 },
  tint: { value: 0 },
  tonal: { shadows: 0 },
  vignette: { amount: 0 },
  grain: { amount: 0 },
  sharpen: { amount: 0 },
  blur: { radius: 0 },
  glow: { intensity: 0 },
  "chromatic-aberration": { amount: 0 },
};

/** A preset's effects at part of their strength: 0 = nothing, 1 = the preset itself. */
export function filterEffects(preset: FilterPreset, strength = 1): FilterEffect[] {
  return preset.effects.map(({ type, params }) => ({
    type,
    params: Object.fromEntries(Object.entries(params).map(([key, full]) => {
      const none = UNTOUCHED[type]?.[key];
      return [key, none === undefined ? full : none + (full - none) * strength];
    })),
  }));
}

export interface FilterPreset {
  readonly id: string;
  readonly name: string;
  readonly category: "cinematic" | "vintage" | "mood" | "color" | "stylized";
  readonly description: string;
  readonly effects: FilterEffect[];
  readonly thumbnail?: string;
}

export const FILTER_PRESETS: FilterPreset[] = [
  {
    id: "cinematic-teal-orange",
    name: "Teal & Orange",
    category: "cinematic",
    description: "Classic Hollywood color grade",
    effects: [
      { type: "contrast", params: { value: 1.08 } },
      { type: "saturation", params: { value: 1.1 } },
      { type: "temperature", params: { value: 24, shadows: -40 } },
      { type: "vignette", params: { amount: 22, midpoint: 0.5, feather: 0.35 } },
    ],
  },
  {
    id: "cinematic-noir",
    name: "Film Noir",
    category: "cinematic",
    description: "High contrast black & white",
    effects: [
      { type: "saturation", params: { value: 0 } },
      { type: "contrast", params: { value: 1.3 } },
      { type: "brightness", params: { value: -4 } },
      { type: "vignette", params: { amount: 50, midpoint: 0.55, feather: 0.35 } },
      { type: "grain", params: { amount: 18, size: 1 } },
    ],
  },
  {
    id: "cinematic-blockbuster",
    name: "Blockbuster",
    category: "cinematic",
    description: "Bold, punchy Hollywood look",
    effects: [
      { type: "contrast", params: { value: 1.15 } },
      { type: "saturation", params: { value: 1.12 } },
      { type: "temperature", params: { value: 10, shadows: -14 } },
      { type: "sharpen", params: { amount: 25 } },
    ],
  },
  {
    id: "vintage-70s",
    name: "70s Retro",
    category: "vintage",
    description: "Warm, faded 1970s aesthetic",
    effects: [
      { type: "saturation", params: { value: 0.85 } },
      { type: "contrast", params: { value: 0.9 } },
      { type: "brightness", params: { value: 4 } },
      { type: "temperature", params: { value: 24 } },
      { type: "tint", params: { value: 10 } },
      { type: "grain", params: { amount: 24, size: 2 } },
    ],
  },
  {
    id: "vintage-polaroid",
    name: "Polaroid",
    category: "vintage",
    description: "Classic instant photo look",
    effects: [
      { type: "saturation", params: { value: 0.88 } },
      { type: "contrast", params: { value: 0.95 } },
      { type: "temperature", params: { value: 12 } },
      { type: "tonal", params: { shadows: 0.3 } },
      { type: "vignette", params: { amount: 25, midpoint: 0.5, feather: 0.35 } },
    ],
  },
  {
    id: "vintage-vhs",
    name: "VHS",
    category: "vintage",
    description: "Nostalgic VHS tape effect",
    effects: [
      { type: "saturation", params: { value: 0.8 } },
      { type: "contrast", params: { value: 1.08 } },
      { type: "blur", params: { radius: 1 } },
      { type: "chromatic-aberration", params: { amount: 3 } },
      { type: "grain", params: { amount: 28, size: 2.5 } },
    ],
  },
  {
    id: "vintage-sepia",
    name: "Sepia",
    category: "vintage",
    description: "Classic sepia tone",
    effects: [
      { type: "saturation", params: { value: 0 } },
      { type: "contrast", params: { value: 1.04 } },
      { type: "brightness", params: { value: 3 } },
      { type: "temperature", params: { value: 36 } },
      { type: "tint", params: { value: 12 } },
    ],
  },
  {
    id: "mood-dreamy",
    name: "Dreamy",
    category: "mood",
    description: "Soft, ethereal atmosphere",
    effects: [
      { type: "brightness", params: { value: 4 } },
      { type: "saturation", params: { value: 0.9 } },
      { type: "contrast", params: { value: 0.94 } },
      { type: "glow", params: { radius: 24, intensity: 0.6 } },
    ],
  },
  {
    id: "mood-moody",
    name: "Moody",
    category: "mood",
    description: "Dark, atmospheric feel",
    effects: [
      { type: "brightness", params: { value: -6 } },
      { type: "contrast", params: { value: 1.12 } },
      { type: "saturation", params: { value: 0.72 } },
      { type: "temperature", params: { value: -6, shadows: -24 } },
      { type: "vignette", params: { amount: 40, midpoint: 0.5, feather: 0.35 } },
    ],
  },
  {
    id: "mood-golden-hour",
    name: "Golden Hour",
    category: "mood",
    description: "Warm sunset lighting",
    effects: [
      { type: "brightness", params: { value: 3 } },
      { type: "saturation", params: { value: 1.12 } },
      { type: "temperature", params: { value: 34 } },
    ],
  },
  {
    id: "mood-cold",
    name: "Cold Blue",
    category: "mood",
    description: "Cool, icy atmosphere",
    effects: [
      { type: "saturation", params: { value: 0.85 } },
      { type: "contrast", params: { value: 1.05 } },
      { type: "temperature", params: { value: -34 } },
    ],
  },
  {
    id: "color-vibrant",
    name: "Vibrant",
    category: "color",
    description: "Punchy, saturated colors",
    effects: [
      { type: "saturation", params: { value: 1.4 } },
      { type: "contrast", params: { value: 1.08 } },
      { type: "brightness", params: { value: 2 } },
    ],
  },
  {
    id: "color-muted",
    name: "Muted",
    category: "color",
    description: "Soft, desaturated palette",
    effects: [
      { type: "saturation", params: { value: 0.6 } },
      { type: "contrast", params: { value: 0.95 } },
      { type: "brightness", params: { value: 3 } },
    ],
  },
  {
    id: "color-bw-classic",
    name: "B&W Classic",
    category: "color",
    description: "Timeless black & white",
    effects: [
      { type: "saturation", params: { value: 0 } },
      { type: "contrast", params: { value: 1.1 } },
    ],
  },
  {
    id: "color-bw-high-contrast",
    name: "B&W High Contrast",
    category: "color",
    description: "Dramatic black & white",
    effects: [
      { type: "saturation", params: { value: 0 } },
      { type: "contrast", params: { value: 1.45 } },
      { type: "brightness", params: { value: -4 } },
    ],
  },
  {
    id: "stylized-cyberpunk",
    name: "Cyberpunk",
    category: "stylized",
    description: "Neon-lit futuristic look",
    effects: [
      { type: "contrast", params: { value: 1.15 } },
      { type: "saturation", params: { value: 1.3 } },
      { type: "temperature", params: { value: -10, shadows: -55 } },
      { type: "tint", params: { value: 28 } },
      { type: "glow", params: { radius: 16, intensity: 0.4 } },
      { type: "vignette", params: { amount: 30, midpoint: 0.5, feather: 0.35 } },
    ],
  },
  {
    id: "stylized-comic",
    name: "Comic Book",
    category: "stylized",
    description: "Bold, graphic novel style",
    effects: [
      { type: "contrast", params: { value: 1.35 } },
      { type: "saturation", params: { value: 1.45 } },
      { type: "sharpen", params: { amount: 80 } },
    ],
  },
  {
    id: "stylized-soft-glow",
    name: "Soft Glow",
    category: "stylized",
    description: "Romantic soft focus effect",
    effects: [
      { type: "brightness", params: { value: -3 } },
      { type: "saturation", params: { value: 0.95 } },
      { type: "glow", params: { radius: 40, intensity: 1 } },
    ],
  },
];

export const FILTER_CATEGORIES = [
  { id: "cinematic", name: "Cinematic", icon: "film" },
  { id: "vintage", name: "Vintage", icon: "camera" },
  { id: "mood", name: "Mood", icon: "moon" },
  { id: "color", name: "Color", icon: "palette" },
  { id: "stylized", name: "Stylized", icon: "sparkles" },
] as const;

export type FilterCategory = (typeof FILTER_CATEGORIES)[number]["id"];

export function getPresetsByCategory(category: FilterCategory): FilterPreset[] {
  return FILTER_PRESETS.filter((preset) => preset.category === category);
}

export function getPresetById(id: string): FilterPreset | undefined {
  return FILTER_PRESETS.find((preset) => preset.id === id);
}

export function getAllCategories(): typeof FILTER_CATEGORIES {
  return FILTER_CATEGORIES;
}

export function getAllPresets(): FilterPreset[] {
  return FILTER_PRESETS;
}
