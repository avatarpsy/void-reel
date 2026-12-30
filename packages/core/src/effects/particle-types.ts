export type ParticleEffectType =
  | "dissolve"
  | "explode"
  | "implode"
  | "confetti"
  | "dust"
  | "sparkle"
  | "disintegrate"
  | "pixelate"
  | "shatter"
  | "morph";

/** Lengths are pixels of a frame whose short side is 1080; they grow and shrink with the project. */
export interface ParticleConfig {
  /** The most there are at one moment; with `once`, how many there are at all. */
  particleCount: number;
  speed: number;
  speedVariance: number;
  gravity: number;
  wind: { x: number; y: number };
  /** Air: 0 is none. More makes them slow down, and fall at an even pace. */
  drag: number;
  /** How far they sway to the sides. */
  turbulence: number;
  colors: string[];
  size: { min: number; max: number };
  opacity: { start: number; end: number };
  lifetime: { min: number; max: number };
  emissionRate: number;
  /** All at the start instead of on and on. */
  once?: boolean;
  /** Around the clip's own place; "frame" fills the picture and "top" comes in over its upper edge. */
  emissionShape: "point" | "line" | "circle" | "rectangle" | "frame" | "top";
  emissionRadius: number;
  rotationSpeed: number;
  /** Parts of a life, 0..1. */
  fadeIn: number;
  fadeOut: number;
  blendMode: "normal" | "add" | "multiply" | "screen";
  look?: "dot" | "soft" | "glow" | "star" | "paper";
}

/** Saved on its clip. */
export interface ParticleEffect {
  id: string;
  presetId: string;
  type: ParticleEffectType;
  /** Seconds after the clip's start. Below 0: it began in the part before a cut. */
  startTime: number;
  /** For how long new ones come; what is in the air then still falls. Left out: to the end of the clip. */
  duration?: number;
  config: ParticleConfig;
  enabled: boolean;
}

export const DEFAULT_PARTICLE_CONFIG: ParticleConfig = {
  particleCount: 100,
  speed: 100,
  speedVariance: 50,
  gravity: 200,
  wind: { x: 0, y: 0 },
  drag: 0,
  turbulence: 10,
  colors: ["#ffffff"],
  size: { min: 2, max: 8 },
  opacity: { start: 1, end: 0 },
  lifetime: { min: 0.5, max: 2 },
  emissionRate: 50,
  emissionShape: "point",
  emissionRadius: 10,
  rotationSpeed: 0,
  fadeIn: 0.1,
  fadeOut: 0.3,
  blendMode: "add",
};
