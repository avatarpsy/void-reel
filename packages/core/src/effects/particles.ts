/**
 * Particles on a clip, drawn for the preview and the export alike, in project pixels. Where each one is follows from
 * the effect and the moment alone, so a jump, another frame rate and the next export all show the same picture.
 */
import type { Clip, Keyframe, Transform } from "../types/timeline";
import { animateTransform } from "../video/picture-draw";
import type { ParticleConfig, ParticleEffect } from "./particle-types";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Point = { x: number; y: number };

export interface Particle extends Point {
  size: number;
  rotation: number;
  /** Paper turning over: 1 is flat to the eye, 0 on edge, -1 its back. */
  turn: number;
  opacity: number;
  color: string;
}

/** The same numbers for the same seed, 0..1. */
function dice(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedOf = (id: string) => [...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261);

const TAU = Math.PI * 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Where one starts, from the clip's place, and how fast, in pixels a second. */
function start(effect: ParticleEffect, frame: { width: number; height: number }, unit: number, middle: Point, roll: () => number): Point & { vx: number; vy: number } {
  const { config, type } = effect, radius = config.emissionRadius * unit;
  const speed = Math.max(0, config.speed + mix(-1, 1, roll()) * config.speedVariance) * unit;
  const angle = roll() * TAU, out = Math.sqrt(roll()), a = mix(-1, 1, roll()), b = mix(-1, 1, roll());
  const side = { x: Math.cos(angle), y: Math.sin(angle) };
  switch (config.emissionShape) {
    case "frame": return { x: (a + 1) / 2 * frame.width, y: (b + 1) / 2 * frame.height, vx: side.x * speed, vy: side.y * speed };
    case "top": return { x: (a + 1) / 2 * frame.width, y: -40 * unit, vx: b * speed, vy: speed * (1 + 3 * out) };
  }
  const off = config.emissionShape === "circle" ? { x: side.x * out * radius, y: side.y * out * radius }
    : config.emissionShape === "rectangle" ? { x: a * radius, y: b * radius }
      : config.emissionShape === "line" ? { x: a * radius, y: 0 } : { x: 0, y: 0 };
  const way = type === "explode" ? { x: side.x, y: side.y }
    : type === "implode" ? { x: -off.x / (Math.hypot(off.x, off.y) || 1), y: -off.y / (Math.hypot(off.x, off.y) || 1) }
      : type === "confetti" ? { x: a, y: -mix(0.5, 1.5, out) }
        : type === "disintegrate" ? { x: a * 0.5, y: -mix(0.3, 0.8, out) }
          : type === "shatter" ? { x: side.x, y: side.y - 0.5 }
            : type === "dust" || type === "sparkle" ? { x: side.x * 0.3, y: side.y * 0.3 - 0.2 } : { x: side.x * 0.5, y: side.y * 0.5 };
  return { x: middle.x + off.x, y: middle.y + off.y, vx: way.x * speed, vy: way.y * speed };
}

const around = (at: number, length: number, size: number) => ((((at + size) % (length + 2 * size)) + length + 2 * size) % (length + 2 * size)) - size;

/** Way made after `t` seconds from speed `v` under a steady push, with air that slows it down. */
const travelled = (v: number, push: number, drag: number, t: number) =>
  drag > 0 ? (push / drag) * t + ((v - push / drag) * (1 - Math.exp(-drag * t))) / drag : v * t + (push * t * t) / 2;

/** Every particle of an effect at a moment of its clip. `place` is where the clip stands at a moment: each starts from there. */
export function particlesAt(effect: ParticleEffect, localTime: number, frame: { width: number; height: number }, place: (localTime: number) => Point): Particle[] {
  const t = localTime - effect.startTime, c: ParticleConfig = effect.config;
  const longest = Math.max(c.lifetime.max, 0.05), usual = Math.max((c.lifetime.min + c.lifetime.max) / 2, 0.05), most = Math.max(1, c.particleCount);
  const gap = Math.max(1 / Math.max(c.emissionRate, 0.01), c.once ? 0 : usual / most);
  if (!effect.enabled || t < 0 || !c.colors.length) return [];
  const unit = Math.min(frame.width, frame.height) / 1080, seed = seedOf(effect.id), out: Particle[] = [];
  // Snow and dust are in the air when the clip opens.
  const first = c.emissionShape === "frame" && effect.startTime <= 0 ? -Math.ceil(longest / gap) : 0;
  const last = Math.min(Math.floor(t / gap), c.once ? most - 1 : Infinity);
  for (let i = Math.max(first, Math.ceil((t - longest) / gap)); i <= last; i++) {
    if (i * gap >= (effect.duration ?? Infinity)) break;
    const roll = dice(seed + Math.imul(i, 2654435761)), age = t - i * gap, life = mix(c.lifetime.min, c.lifetime.max, roll());
    if (age >= life) continue;
    const from = start(effect, frame, unit, place(effect.startTime + i * gap), roll), part = age / life;
    const color = c.colors[Math.floor(roll() * c.colors.length)], size = mix(c.size.min, c.size.max, roll()) * unit;
    const pace = mix(1.5, 4, roll()), phase = roll() * TAU, sway = c.turbulence * unit * Math.min(1, age);
    const spin = mix(-1, 1, roll()) * c.rotationSpeed, turned = roll() * TAU;
    const fade = Math.min(1, c.fadeIn > 0 ? part / c.fadeIn : 1, c.fadeOut > 0 ? (1 - part) / c.fadeOut : 1);
    const x = from.x + travelled(from.vx, c.wind.x * unit, c.drag, age) + sway * Math.sin(pace * age + phase);
    const y = from.y + travelled(from.vy, (c.gravity + c.wind.y) * unit, c.drag, age) + 0.4 * sway * Math.sin(pace * 1.3 * age + turned);
    // What fills the frame comes back in on the other side.
    const fills = c.emissionShape === "frame";
    out.push({
      x: fills ? around(x, frame.width, size) : x, y: fills ? around(y, frame.height, size) : y,
      size, color, rotation: turned + spin * age, turn: Math.cos(turned + spin * 1.7 * age),
      opacity: Math.max(0, Math.min(1, mix(c.opacity.start, c.opacity.end, part) * fade)),
    });
  }
  return out;
}

const BLEND: Record<ParticleConfig["blendMode"], GlobalCompositeOperation> = { normal: "source-over", add: "lighter", multiply: "multiply", screen: "screen" };

/** A soft or glowing spot of a colour, made once. */
const spots = new Map<string, OffscreenCanvas>();
function spot(color: string, glow: boolean): OffscreenCanvas {
  const key = `${color}${glow}`;
  let made = spots.get(key);
  if (!made) {
    made = new OffscreenCanvas(64, 64);
    const ctx = made.getContext("2d")!, shade = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    shade.addColorStop(0, glow ? "#ffffff" : color);
    shade.addColorStop(glow ? 0.18 : 0.35, color);
    if (glow) shade.addColorStop(0.45, `${color}55`);
    shade.addColorStop(1, `${color}00`);
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, 64, 64);
    if (spots.size > 200) spots.clear();
    spots.set(key, made);
  }
  return made;
}

function drawParticle(ctx: Ctx, p: Particle, look: ParticleConfig["look"]): void {
  if (look === "soft" || look === "glow") {
    const w = p.size * (look === "glow" ? 3 : 1.4);
    ctx.drawImage(spot(p.color, look === "glow"), p.x - w / 2, p.y - w / 2, w, w);
    return;
  }
  ctx.fillStyle = p.color;
  if (look === "paper") {
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rotation);
    ctx.scale(1, Math.abs(p.turn) < 0.08 ? 0.08 : p.turn);
    ctx.fillRect(-p.size / 2, -p.size * 0.32, p.size, p.size * 0.64);
    if (p.turn < 0) {
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.fillRect(-p.size / 2, -p.size * 0.32, p.size, p.size * 0.64);
    }
    ctx.restore();
    return;
  }
  ctx.beginPath();
  if (look === "star") {
    const r = p.size, n = r * 0.12, halo = r * 1.6;
    ctx.drawImage(spot(p.color, true), p.x - halo / 2, p.y - halo / 2, halo, halo);
    ctx.moveTo(p.x, p.y - r);
    ctx.quadraticCurveTo(p.x + n, p.y - n, p.x + r, p.y);
    ctx.quadraticCurveTo(p.x + n, p.y + n, p.x, p.y + r);
    ctx.quadraticCurveTo(p.x - n, p.y + n, p.x - r, p.y);
    ctx.quadraticCurveTo(p.x - n, p.y - n, p.x, p.y - r);
  } else ctx.arc(p.x, p.y, p.size / 2, 0, TAU);
  ctx.fill();
}

type Host = { trackId?: string; startTime: number; duration: number; transform?: Partial<Transform>; keyframes?: readonly Keyframe[]; particles?: readonly ParticleEffect[] };

/** All particles at a moment, over the finished picture. `overlays` are the titles and graphics. */
export function drawParticles(
  ctx: Ctx, tracks: ReadonlyArray<{ id: string; hidden?: boolean; clips: readonly object[] }>, overlays: readonly object[],
  time: number, width: number, height: number,
): void {
  const frame = { width, height };
  const draw = (clip: Host, footage: boolean) => {
    if (!clip.particles?.length || time < clip.startTime || time >= clip.startTime + clip.duration) return;
    const local = time - clip.startTime;
    const poseAt = (at: number) => animateTransform((clip.transform ?? {}) as Transform, clip.keyframes as Keyframe[] | undefined, at, footage ? undefined : frame);
    const { opacity = 1 } = poseAt(local);
    const place = (at: number) => {
      const { position: p = footage ? { x: 0, y: 0 } : { x: 0.5, y: 0.5 } } = poseAt(at);
      return footage ? { x: width / 2 + p.x, y: height / 2 + p.y } : { x: p.x * width, y: p.y * height };
    };
    for (const effect of clip.particles) {
      ctx.save();
      ctx.globalCompositeOperation = BLEND[effect.config.blendMode] ?? "source-over";
      for (const p of particlesAt(effect, local, frame, place)) {
        ctx.globalAlpha = p.opacity * opacity;
        drawParticle(ctx, p, effect.config.look);
      }
      ctx.restore();
    }
  };
  const shown = tracks.filter((t) => !t.hidden);
  for (const track of [...shown].reverse()) for (const clip of track.clips) draw(clip as Host, true);
  for (const clip of overlays as readonly Host[]) if (shown.some((t) => t.id === clip.trackId)) draw(clip, false);
}

/** The particles of what is left of a clip when its first `head` seconds are cut off: they go on. */
export const particlesAfter = (clip: Partial<Pick<Clip, "particles">>, head: number): Partial<Pick<Clip, "particles">> =>
  clip.particles?.length ? { particles: clip.particles.map((p) => ({ ...p, startTime: p.startTime - head })) } : {};
