import { expect, it, vi } from "vitest";
import { createEffectFromPreset, PARTICLE_PRESETS } from "./particle-presets";
import { drawParticles, particlesAfter, particlesAt } from "./particles";

const HD = { width: 1920, height: 1080 }, middle = () => ({ x: 960, y: 540 });
const effect = (preset: string, start = 0, duration?: number) => createEffectFromPreset(preset, "p", start, duration)!;

it.each(PARTICLE_PRESETS.map((p) => p.id))("%s shows something, the same at every asking", (id) => {
  const at = [0.2, 0.5, 1].map((t) => particlesAt(effect(id), t, HD, middle));
  expect(at.some((all) => all.some((p) => p.opacity > 0.2))).toBe(true);
  expect(particlesAt(effect(id), 1, HD, middle)).toEqual(at[2]);
});

it("falls down, and grows with the frame", () => {
  const ys = (t: number, frame = HD) => particlesAt(effect("confetti-celebration", 0, 0.02), t, frame, middle)[0];
  expect(ys(2).y).toBeGreaterThan(ys(1).y);
  const large = ys(2, { width: 3840, height: 2160 });
  expect(large.y).toBeCloseTo(ys(2).y * 2);
  expect(large.size).toBeCloseTo(ys(2).size * 2);
});

it("has snow all over the picture from the first frame", () => {
  const all = particlesAt(effect("snow-fall"), 0, HD, middle);
  for (const third of [0, 1, 2]) expect(all.filter((p) => Math.floor(p.y / 360) === third).length).toBeGreaterThan(20);
});

it("goes on over a cut instead of starting again", () => {
  const whole = effect("explode-burst", 0.5);
  const [second] = particlesAfter({ particles: [whole] }, 0.9).particles!;
  const before = particlesAt(whole, 1.2, HD, middle), after = particlesAt(second, 0.3, HD, middle);
  expect(after.length).toBeGreaterThan(50);
  expect(after.length).toBe(before.length);
  after.forEach((p, i) => expect(p.x).toBeCloseTo(before[i].x));
});

it("comes from where the clip stands, and paints nothing for a clip without any", () => {
  const drawn: number[] = [];
  vi.stubGlobal("OffscreenCanvas", class { getContext = () => ({ createRadialGradient: () => ({ addColorStop: () => undefined }), fillRect: () => undefined }); });
  const ctx = new Proxy({ moveTo: (x: number) => drawn.push(x) }, { get: (o, k) => (o as never)[k] ?? (() => undefined), set: () => true }) as never;
  const clip = (x: number, particles?: unknown) => ({ id: "c", startTime: 0, duration: 3, transform: { position: { x, y: 0 }, opacity: 1 }, particles });
  const draw = (c: object) => drawParticles(ctx, [{ id: "t", clips: [c] }], [], 1, 1920, 1080);
  draw(clip(0));
  expect(drawn).toEqual([]);
  draw(clip(0, [effect("sparkle-magic")]));
  const still = drawn.splice(0);
  draw(clip(300, [effect("sparkle-magic")]));
  expect(still.length).toBeGreaterThan(5);
  drawn.forEach((x, i) => expect(x).toBeCloseTo(still[i] + 300));
});
