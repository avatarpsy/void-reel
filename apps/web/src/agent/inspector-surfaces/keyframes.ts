/**
 * Keyframes: move, scale, turn and fade a clip over time. The same store calls
 * as the Keyframes panel (`updateClipKeyframes`, `updateTextClipKeyframes`).
 *
 * The stored form splits a position into two tracks with an id on every point.
 * An agent thinks "at 0 s here, at 2 s there", so it says that and this
 * compiles it. The raw array stays for anything the four words do not cover.
 */
import type { Keyframe } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { EASINGS } from "./easing";
import { liveClip, movingProblem, POSITION_WORDS, saidAxis, sharesNote, storedAxis } from "./position";

interface Point { time: number; x?: number; y?: number; value?: number; easing?: Keyframe["easing"] }

export interface KeyframesConfig {
  position?: Point[];
  scale?: Point[];
  rotation?: Point[];
  opacity?: Point[];
  keyframes?: Keyframe[];
}

const GROUPS = {
  position: ["position.x", "position.y"],
  scale: ["scale.x", "scale.y"],
  rotation: ["rotation"],
  opacity: ["opacity"],
} as const;
type Group = keyof typeof GROUPS;
const NAMES = Object.keys(GROUPS) as Group[];

/** What one point says about one stored property, or undefined if nothing. */
const valueFor = (group: Group, property: string, p: Point): number | undefined =>
  group === "rotation" || group === "opacity"
    ? p.value
    : (property.endsWith(".x") ? p.x : p.y) ?? (group === "scale" ? p.value : undefined);

const time = { type: "number", minimum: 0, description: "Seconds from the start of the CLIP, not the timeline." };
const easing = { enum: EASINGS, description: "How the value travels from this point to the next. Default linear." };
const list = (value: Record<string, unknown>, required: string[], anyOf?: unknown[]) => ({
  type: "array",
  items: {
    type: "object",
    required: ["time", ...required],
    properties: { time, ...value, easing },
    ...(anyOf ? { anyOf } : {}),
    additionalProperties: false,
  },
});

export const surface: InspectorSurface<KeyframesConfig> = {
  name: "keyframes",
  description:
    "Animate a clip over time: position, scale, rotation and opacity at chosen moments, with easing (slow push-in, slide, drift, fade). Give only what should move; each one given replaces its own earlier points, [] stops it, the rest stay.",
  appliesTo: ["video", "image", "text"],
  schema: {
    type: "object",
    properties: {
      position: {
        ...list({ x: { type: "number" }, y: { type: "number" } }, [], [{ required: ["x"] }, { required: ["y"] }]),
        description: POSITION_WORDS,
      },
      scale: {
        ...list({ value: { type: "number", minimum: 0 }, x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 } },
          [], [{ required: ["value"] }, { required: ["x"] }, { required: ["y"] }]),
        description: "1 = normal size. `value` for both sides, or x and y apart.",
      },
      rotation: { ...list({ value: { type: "number" } }, ["value"]), description: "Degrees, clockwise." },
      opacity: { ...list({ value: { type: "number", minimum: 0, maximum: 1 } }, ["value"]), description: "0 invisible, 1 solid." },
      keyframes: {
        type: "array",
        description: "Advanced: the raw stored list. Replaces EVERY keyframe on the clip, before the fields above are applied. position.x and position.y in the same pixels.",
        items: {
          type: "object",
          required: ["id", "time", "property", "value"],
          properties: { id: { type: "string" }, time, property: { type: "string" }, value: {}, easing: { enum: [...EASINGS, "bezier"] } },
        },
      },
    },
    anyOf: [...NAMES, "keyframes"].map((k) => ({ required: [k] })),
    additionalProperties: false,
    examples: [{ scale: [{ time: 0, value: 1, easing: "ease-in-out" }, { time: 3, value: 1.2 }] }],
  },

  apply: (clip, config, ctx) => {
    const frame = ctx.project.settings;
    const stored = (property: string, value: number) =>
      property.startsWith("position.") ? storedAxis(clip.kind, property.endsWith(".x") ? "x" : "y", value, frame) : value;
    const live = liveClip(clip, ctx);
    const duration = Number(live.duration) || 0;
    const before: Keyframe[] = live.keyframes ?? [];
    let next: Keyframe[] = config.keyframes
      ? config.keyframes.map((k) => ({ ...k, value: typeof k.value === "number" ? stored(k.property, k.value) : k.value, easing: k.easing ?? "linear" }))
      : [...before];
    const notes: string[] = [];

    for (const group of NAMES) {
      const points = config[group];
      if (!points) continue;
      const late = points.find((p) => p.time > duration + 0.05);
      if (late) {
        return { ok: false, error: `${group}: time ${late.time} is past the end of the clip (${duration.toFixed(2)}s long). Times count from the start of the clip, not the timeline.` };
      }
      const owned: readonly string[] = GROUPS[group];
      if (!config.keyframes && before.some((k) => owned.includes(k.property) && /^kf-(entry|exit)-/.test(k.id))) {
        notes.push(`took the place of the entry/exit animation on ${group}`);
      }
      next = next.filter((k) => !owned.includes(k.property));
      for (const property of owned) for (const p of points) {
        const value = valueFor(group, property, p);
        if (value === undefined) continue;
        const same = before.find((k) => k.property === property && Math.abs(k.time - p.time) < 1e-4);
        next.push({ id: same?.id ?? `kf-agent-${property}-${p.time}`, time: p.time, property, value: stored(property, value), easing: p.easing ?? "linear" });
      }
    }

    if (config.position?.length || config.keyframes?.some((k) => k.property.startsWith("position."))) {
      const off = movingProblem(clip.kind, live, next, ctx);
      if (off) return { ok: false, error: off };
      const shares = config.position && sharesNote(clip.kind, { x: config.position[0].x, y: config.position[0].y });
      if (shares) notes.push(shares);
    }

    const store = ctx.store as any;
    const ok = clip.kind === "text"
      ? !!store.updateTextClipKeyframes(clip.id, next)
      : store.updateClipKeyframes(clip.id, next) !== false;
    if (!ok) return { ok: false, error: `clip ${clip.id} not found` };
    return { ok: true, note: [`${next.length} keyframe(s)`, ...notes].join("; ") };
  },

  /** The four in the words `apply` takes, everything else under `keyframes`. */
  read: (clip, ctx) => {
    const all: Keyframe[] = liveClip(clip, ctx).keyframes ?? [];
    const out: Record<string, unknown> = {};
    const covered = new Set<string>(NAMES.flatMap((g) => GROUPS[g]));
    for (const group of NAMES) {
      const points = new Map<number, Point>();
      for (const property of GROUPS[group]) for (const k of all) {
        if (k.property !== property) continue;
        const p = points.get(k.time) ?? { time: k.time };
        if (group === "rotation" || group === "opacity") p.value = Number(k.value);
        else {
          const axis = property.endsWith(".x") ? "x" : "y";
          p[axis] = group === "position" ? saidAxis(clip.kind, axis, Number(k.value), ctx.project.settings) : Number(k.value);
        }
        p.easing = k.easing;
        points.set(k.time, p);
      }
      if (!points.size) continue;
      out[group] = [...points.values()].sort((a, b) => a.time - b.time).map((p) =>
        group === "scale" && p.x !== undefined && p.x === p.y ? { time: p.time, value: p.x, easing: p.easing } : p);
    }
    return { ...out, keyframes: all.filter((k) => !covered.has(k.property)) };
  },
};
