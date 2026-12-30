/**
 * Keyframes: move, scale, turn, fade and pan a clip over time. The same store calls
 * as the Keyframes panel (`updateClipKeyframes`, `updateTextClipKeyframes`).
 *
 * The stored form splits a position into two tracks with an id on every point.
 * An agent thinks "at 0 s here, at 2 s there", so it says that and this
 * compiles it. The raw array stays for anything the four words do not cover.
 */
import { ANIMATED_PROPERTIES, pathLine, pathOf, smoothPath, straightPath, VOLUME_BEFORE_DUCK, withPath, type Keyframe } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { EASINGS } from "./easing";
import { liveClip, movingProblem, POSITION_WORDS, saidAxis, saidPath, sharesNote, storedAxis, storedPath } from "./position";

interface XY { x: number; y: number }
interface Point { time: number; x?: number; y?: number; value?: number; easing?: Keyframe["easing"]; in?: XY; out?: XY }

export interface KeyframesConfig {
  position?: Point[];
  path?: "straight" | "smooth";
  followPath?: boolean;
  scale?: Point[];
  rotation?: Point[];
  opacity?: Point[];
  pan?: Point[];
  keyframes?: Keyframe[];
}

const GROUPS = {
  position: ["position.x", "position.y"],
  scale: ["scale.x", "scale.y"],
  rotation: ["rotation"],
  opacity: ["opacity"],
  pan: ["pan"],
} as const;
type Group = keyof typeof GROUPS;
const NAMES = Object.keys(GROUPS) as Group[];

/** What a keyframe can move. Anything else is stored and never read. */
const MOVES = [...ANIMATED_PROPERTIES, "effect.brightness", "effect.contrast", "effect.saturation", "effect.blur", "volume", "pan", VOLUME_BEFORE_DUCK];

/** What one point says about one stored property, or undefined if nothing. */
const valueFor = (group: Group, property: string, p: Point): number | undefined =>
  group !== "position" && group !== "scale"
    ? p.value
    : (property.endsWith(".x") ? p.x : p.y) ?? (group === "scale" ? p.value : undefined);

const time = { type: "number", minimum: 0, description: "Seconds from the start of the CLIP, not the timeline." };
const easing = { enum: EASINGS, description: "How the value travels from this point to the next. Default linear." };
const handle = {
  type: "object", required: ["x", "y"], properties: { x: { type: "number" }, y: { type: "number" } }, additionalProperties: false,
  description: "Curve handle, in pixels counted from this point: `out` pulls the way out of it, `in` the way into it.",
};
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
    "Animate a clip over time: position (straight, or along a curved path), scale, rotation, opacity and the sound's place left to right (pan) at chosen moments, with easing (slow push-in, slide, drift, fade). A sound clip takes only pan; volume over time is `volume-automation`. Give only what should move; each one given replaces its own earlier points, [] stops it, the rest stay.",
  appliesTo: ["video", "image", "text", "audio", "graphics", "shape", "svg", "sticker"],
  schema: {
    type: "object",
    properties: {
      position: {
        ...list({ x: { type: "number" }, y: { type: "number" }, in: handle, out: handle }, [], [{ required: ["x"] }, { required: ["y"] }]),
        description: POSITION_WORDS,
      },
      path: {
        enum: ["straight", "smooth"],
        description: "The line through the position points: straight from one to the next (the default), or one smooth curve through all of them. For a curve of your own give points `in` and `out` instead.",
      },
      followPath: { type: "boolean", description: "The clip turns the way it moves, as an arrow or a car would. At rotation 0 it points right." },
      scale: {
        ...list({ value: { type: "number", minimum: 0 }, x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 } },
          [], [{ required: ["value"] }, { required: ["x"] }, { required: ["y"] }]),
        description: "1 = normal size. `value` for both sides, or x and y apart.",
      },
      rotation: { ...list({ value: { type: "number" } }, ["value"]), description: "Degrees, clockwise." },
      opacity: { ...list({ value: { type: "number", minimum: 0, maximum: 1 } }, ["value"]), description: "0 invisible, 1 solid." },
      pan: {
        type: "array",
        description: "Where the sound sits: -1 left, 0 middle, 1 right. Straight from point to point. For clips with sound.",
        items: {
          type: "object",
          required: ["time", "value"],
          properties: { time, value: { type: "number", minimum: -1, maximum: 1 } },
          additionalProperties: false,
        },
      },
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
    anyOf: [...NAMES, "path", "followPath", "keyframes"].map((k) => ({ required: [k] })),
    additionalProperties: false,
    examples: [{ scale: [{ time: 0, value: 1, easing: "ease-in-out" }, { time: 3, value: 1.2 }] },
      { position: [{ time: 0, x: -400, y: 300 }, { time: 1, x: 0, y: -200 }, { time: 2, x: 400, y: 300 }], path: "smooth" }],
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
    const wrong = clip.kind === "audio" ? NAMES.find((name) => name !== "pan" && config[name]?.length)
      : clip.kind !== "video" && config.pan?.length ? "pan" : undefined;
    if (wrong) return { ok: false, error: `${wrong}: ${clip.kind === "audio" ? "a sound clip has no picture, it takes only pan" : "this clip has no sound"}` };
    const idle = config.keyframes?.find((k) => !MOVES.includes(k.property) && !before.some((b) => b.property === k.property));
    if (idle) return { ok: false, error: `keyframes: nothing moves with "${idle.property}". Allowed: ${MOVES.filter((m) => m !== VOLUME_BEFORE_DUCK).join(", ")}` };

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

    if (config.path || config.position?.some((p) => p.in || p.out)) {
      if (clip.kind === "audio") return { ok: false, error: "path: a sound clip has no picture" };
      if (config.path && config.position?.some((p) => p.in || p.out)) return { ok: false, error: `path: leave it out when points have \`in\` or \`out\`, they say the line themselves` };
      const path = saidPath(clip.kind, pathOf(next, live.transform.position), frame).map((p) => {
        const said = config.position?.find((q) => Math.abs(q.time - p.time) < 1e-4);
        return { ...p, ...(said?.in ? { in: said.in } : {}), ...(said?.out ? { out: said.out } : {}) };
      });
      if (path.length < 2) return { ok: false, error: `path: a path needs at least two position points, this clip has ${path.length}` };
      const line = config.path === "smooth" ? smoothPath(path) : config.path ? straightPath(path) : path;
      next = withPath(next, storedPath(clip.kind, line, frame));
    }
    if (config.followPath && !next.some((k) => k.property.startsWith("position."))) {
      return { ok: false, error: "followPath: the clip does not move. Give `position` points too." };
    }

    if (config.position?.length || config.path || config.followPath !== undefined || config.keyframes?.some((k) => k.property.startsWith("position."))) {
      const off = movingProblem(clip.kind, { ...live, transform: { ...live.transform, ...(config.followPath === undefined ? {} : { followPath: config.followPath }) } }, next, ctx);
      if (off) return { ok: false, error: off };
      const shares = config.position && sharesNote(clip.kind, { x: config.position[0].x, y: config.position[0].y });
      if (shares) notes.push(shares);
    }

    const store = ctx.store as any;
    const ok = clip.kind === "text"
      ? !!store.updateTextClipKeyframes(clip.id, next)
      : store.updateClipKeyframes(clip.id, next) !== false;
    if (!ok) return { ok: false, error: `clip ${clip.id} not found` };
    if (config.followPath !== undefined && config.followPath !== !!live.transform.followPath) store.updateClipTransform(clip.id, { followPath: config.followPath });
    return { ok: true, note: [`${next.length} keyframe(s)`, ...notes].join("; ") };
  },

  /** The five in the words `apply` takes, everything else under `keyframes`. */
  read: (clip, ctx) => {
    const all: Keyframe[] = liveClip(clip, ctx).keyframes ?? [];
    const out: Record<string, unknown> = {};
    const covered = new Set<string>(NAMES.flatMap((g) => GROUPS[g]));
    for (const group of NAMES) {
      const points = new Map<number, Point>();
      for (const property of GROUPS[group]) for (const k of all) {
        if (k.property !== property) continue;
        const p = points.get(k.time) ?? { time: k.time };
        if (group !== "position" && group !== "scale") p.value = Number(k.value);
        else {
          const axis = property.endsWith(".x") ? "x" : "y";
          p[axis] = group === "position" ? saidAxis(clip.kind, axis, Number(k.value), ctx.project.settings) : Number(k.value);
        }
        if (group !== "pan") p.easing = k.easing;
        points.set(k.time, p);
      }
      if (!points.size) continue;
      out[group] = [...points.values()].sort((a, b) => a.time - b.time).map((p) =>
        group === "scale" && p.x !== undefined && p.x === p.y ? { time: p.time, value: p.x, easing: p.easing } : p);
    }
    const live = liveClip(clip, ctx), path = clip.kind === "audio" ? [] : saidPath(clip.kind, pathOf(all, live.transform.position), ctx.project.settings);
    const line = pathLine(path), points = out.position as Point[] | undefined;
    if (line === "smooth") out.path = "smooth";
    else if (line === "curves") for (const p of points!) {
      const { in: before, out: after } = path.find((q) => Math.abs(q.time - p.time) < 1e-4)!;
      if (before) p.in = before;
      if (after) p.out = after;
    }
    if (points && live.transform?.followPath) out.followPath = true;
    return { ...out, keyframes: all.filter((k) => !covered.has(k.property)) };
  },
};
