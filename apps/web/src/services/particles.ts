/** The particle effects of a clip, for the panel and the agent. Saved on the clip; core effects/particles.ts draws them. */
import { createEffectFromPreset, type ParticleEffect } from "@openreel/core";
import { asUndoStep, patchAnyClip } from "./clip-engine-state";
import { findClip } from "./motion-path";

export const particlesOf = (clipId: string): readonly ParticleEffect[] =>
  (findClip(clipId)?.clip as { particles?: readonly ParticleEffect[] } | undefined)?.particles ?? [];

const write = (clipId: string, label: string, particles: readonly ParticleEffect[]) =>
  asUndoStep(clipId, label, () => patchAnyClip(clipId, { particles: particles.length ? particles : undefined }));

export function addParticles(clipId: string, presetId: string, change: (made: ParticleEffect) => ParticleEffect = (made) => made): ParticleEffect | null {
  const id = `particle-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  const made = createEffectFromPreset(presetId, id);
  if (!made || !findClip(clipId)) return null;
  const effect = change(made);
  write(clipId, "Add particles", [...particlesOf(clipId), effect]);
  return effect;
}

export const changeParticles = (clipId: string, id: string, patch: Partial<ParticleEffect>): void =>
  write(clipId, "Change particles", particlesOf(clipId).map((p) => (p.id === id ? { ...p, ...patch } : p)));

export const removeParticles = (clipId: string, id: string): void =>
  write(clipId, "Remove particles", particlesOf(clipId).filter((p) => p.id !== id));
