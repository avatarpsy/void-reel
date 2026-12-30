import {
  type ParticleConfig,
  type ParticleEffect,
  type ParticleEffectType,
  DEFAULT_PARTICLE_CONFIG,
} from "./particle-types";

export interface ParticlePreset {
  id: string;
  name: string;
  type: ParticleEffectType;
  description: string;
  config: ParticleConfig;
}

const CONFETTI_COLORS = ["#ff6b6b", "#ffd93d", "#6bcb77", "#4d96ff", "#ff6b9d", "#845ef7"];
const FIRE_COLORS = ["#ff4500", "#ff6b00", "#ffb700", "#ffd700"];
const SPARKLE_COLORS = ["#ffffff", "#fffacd", "#fff8dc", "#ffffe0"];

export const PARTICLE_PRESETS: ParticlePreset[] = [
  {
    id: "explode-burst",
    name: "Explosion Burst",
    type: "explode",
    description: "Dramatic explosion with fast-moving particles",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 300,
      once: true,
      speed: 1500,
      speedVariance: 1200,
      gravity: 400,
      drag: 2.6,
      colors: FIRE_COLORS,
      size: { min: 5, max: 20 },
      opacity: { start: 0.9, end: 0.2 },
      lifetime: { min: 0.6, max: 1.6 },
      emissionRate: 3000,
      emissionShape: "circle",
      emissionRadius: 20,
      fadeIn: 0,
      fadeOut: 0.5,
      look: "glow",
    },
  },
  {
    id: "confetti-celebration",
    name: "Celebration Confetti",
    type: "confetti",
    description: "Colorful falling confetti for celebrations",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 500,
      speed: 280,
      speedVariance: 120,
      gravity: 500,
      wind: { x: 15, y: 0 },
      drag: 1.3,
      turbulence: 30,
      colors: CONFETTI_COLORS,
      size: { min: 16, max: 30 },
      opacity: { start: 1, end: 1 },
      lifetime: { min: 5, max: 7 },
      emissionRate: 90,
      emissionShape: "top",
      rotationSpeed: 5,
      fadeIn: 0,
      fadeOut: 0.1,
      blendMode: "normal",
      look: "paper",
    },
  },
  {
    id: "dust-ambient",
    name: "Ambient Dust",
    type: "dust",
    description: "Subtle floating dust particles",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 120,
      speed: 15,
      speedVariance: 10,
      gravity: -4,
      turbulence: 25,
      colors: ["#ffffff", "#fff4dc", "#ffe8c0"],
      size: { min: 6, max: 20 },
      opacity: { start: 0.85, end: 0.85 },
      lifetime: { min: 4, max: 8 },
      emissionRate: 20,
      emissionShape: "frame",
      fadeIn: 0.3,
      fadeOut: 0.4,
      blendMode: "screen",
      look: "soft",
    },
  },
  {
    id: "sparkle-magic",
    name: "Magic Sparkles",
    type: "sparkle",
    description: "Glittering sparkle effect",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 60,
      speed: 20,
      speedVariance: 15,
      gravity: 10,
      turbulence: 0,
      colors: SPARKLE_COLORS,
      size: { min: 8, max: 26 },
      opacity: { start: 1, end: 1 },
      lifetime: { min: 0.4, max: 0.9 },
      emissionRate: 40,
      emissionShape: "circle",
      emissionRadius: 320,
      fadeIn: 0.4,
      fadeOut: 0.6,
      look: "star",
    },
  },
  {
    id: "fire-trail",
    name: "Fire Trail",
    type: "dust",
    description: "Fiery trailing particles",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 200,
      speed: 260,
      speedVariance: 80,
      gravity: -600,
      drag: 1,
      turbulence: 15,
      colors: ["#ff3c00", "#ff5a00", "#ff8a00"],
      size: { min: 10, max: 28 },
      opacity: { start: 0.55, end: 0 },
      lifetime: { min: 0.5, max: 1.3 },
      emissionRate: 90,
      emissionShape: "circle",
      emissionRadius: 45,
      fadeIn: 0.05,
      fadeOut: 0.6,
      look: "glow",
    },
  },
  {
    id: "snow-fall",
    name: "Snowfall",
    type: "dust",
    description: "Gentle falling snow",
    config: {
      ...DEFAULT_PARTICLE_CONFIG,
      particleCount: 340,
      speed: 30,
      speedVariance: 20,
      gravity: 80,
      wind: { x: 15, y: 0 },
      drag: 0.5,
      turbulence: 25,
      colors: ["#ffffff", "#f4f8ff", "#e8f0ff"],
      size: { min: 6, max: 22 },
      opacity: { start: 0.95, end: 0.95 },
      lifetime: { min: 6, max: 10 },
      emissionRate: 42,
      emissionShape: "frame",
      fadeIn: 0.15,
      fadeOut: 0.15,
      blendMode: "normal",
      look: "soft",
    },
  },
];

export function getParticlePresetById(id: string): ParticlePreset | undefined {
  return PARTICLE_PRESETS.find((p) => p.id === id);
}

export function createEffectFromPreset(presetId: string, effectId: string, startTime = 0, duration?: number): ParticleEffect | null {
  const preset = getParticlePresetById(presetId);
  return preset ? { id: effectId, presetId, type: preset.type, startTime, ...(duration ? { duration } : {}), config: structuredClone(preset.config), enabled: true } : null;
}
