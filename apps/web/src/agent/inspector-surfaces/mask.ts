/**
 * Masks: show or hide part of a clip, still or moving with something in it.
 * Same calls as the Masking panel (services/picture-tools).
 */
import { MASK_DEFAULTS, clipSourceTime, type Clip, type MaskParams, type MaskPlace } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { addMask, clipTimeOf, masksOf, polygonMask, removeMask, updateMask, type ClipMask } from "../../services/picture-tools";

type Point = { x: number; y: number };

export interface MaskConfig extends Partial<Omit<MaskParams, "motion" | "points" | "drawn">> {
  op?: "add" | "update" | "remove";
  maskId?: string;
  points?: Point[];
  path?: Array<Partial<MaskPlace> & { time: number }>;
}

const n = (minimum: number, maximum: number, description: string) => ({ type: "number", minimum, maximum, description });
const PLACE = {
  x: n(-1, 2, "Centre, 0 = left edge of the clip's picture, 1 = right."),
  y: n(-1, 2, "Centre, 0 = top, 1 = bottom."),
  width: n(0.001, 4, "1 = the whole width."),
  height: n(0.001, 4, "1 = the whole height."),
  rotation: n(-3600, 3600, "Degrees, clockwise."),
};
const PLACES = Object.keys(PLACE) as Array<keyof MaskPlace>;

const say = (clip: Clip, { id, motion, points, drawn: _, ...m }: ClipMask) => ({
  maskId: id,
  ...m,
  ...(points ? { points: points.map((p) => ({ x: m.x + (p.x - 0.5) * m.width, y: m.y + (p.y - 0.5) * m.height })) } : {}),
  ...(motion?.length ? { path: motion.map(({ t, ...place }) => ({ time: clipTimeOf(clip, t), ...place })) } : {}),
});

export const surface: InspectorSurface<MaskConfig> = {
  name: "mask",
  description:
    "Show only part of a clip, or hide part of it: rectangle, ellipse or polygon with a soft edge, still or moving along a path. Several masks on a clip add up; inverted ones cut away; one with keep true brings its area back when `background-removal` or an inverted mask took it, such as a dark screen. What is hidden shows the track below.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    properties: {
      op: { enum: ["add", "update", "remove"], description: "Default add. Adding the same mask twice changes nothing. Updating x, y, size or rotation of a moving mask shifts its whole path; the value is where the path starts." },
      maskId: { type: "string", description: "For update and remove. From a read. Not needed when the clip has one mask." },
      shape: { enum: ["rectangle", "ellipse", "polygon"], description: "Default rectangle." },
      ...PLACE,
      points: {
        type: "array", minItems: 3, description: "A polygon's corners in order, 0-1 of the clip's picture. Takes the place of x, y, width and height.",
        items: { type: "object", required: ["x", "y"], properties: { x: PLACE.x, y: PLACE.y }, additionalProperties: false },
      },
      feather: n(0, 1, "Width of the soft edge, 1 = the picture's shorter side. 0.05 is soft."),
      expansion: n(-1, 1, "Grows (+) or shrinks (-) the shape, same measure as feather."),
      inverted: { type: "boolean", description: "true hides the shape and keeps the rest." },
      keep: { type: "boolean", description: "true: this area comes back where background removal or an earlier inverted mask took it; an inverted mask added later cuts it again. Not together with inverted. With no background removal or other mask on the clip it changes nothing." },
      opacity: n(0, 1, "1 = full effect."),
      path: {
        type: "array", description: "Moves the mask: where it is at each moment. What a point leaves out stays as it was. [] stops it. It stays on the same picture when the clip is trimmed, split or sped up.",
        items: { type: "object", required: ["time"], properties: { time: { type: "number", minimum: 0, description: "Seconds from the start of the CLIP." }, ...PLACE }, additionalProperties: false },
      },
    },
    additionalProperties: false,
    examples: [{ shape: "ellipse", x: 0.5, y: 0.4, width: 0.4, height: 0.6, feather: 0.05 }],
  },

  apply: (target, config, ctx) => {
    const clip = (ctx.store as { getClip: (id: string) => Clip }).getClip(target.id);
    const masks = masksOf(clip.id);
    const { op = "add", maskId, path, points, ...given } = config;
    const fail = (error: string) => ({ ok: false, error });

    const mask = op === "add" ? undefined : maskId ? masks.find((m) => m.id === maskId) : masks.length === 1 ? masks[0] : undefined;
    if (op !== "add" && !mask) {
      return fail(`maskId: ${maskId ? `no mask "${maskId}"` : `say which one for op ${op}`}. There are: ${masks.map((m) => `${m.id} (${m.shape})`).join(", ") || "none"}`);
    }
    if (op === "remove") return removeMask(clip.id, mask!.id) ? { ok: true, note: `removed ${mask!.shape} mask` } : fail("remove failed");

    const late = path?.find((p) => p.time > clip.duration + 0.05);
    if (late) return fail(`path: time ${late.time} is past the end of the clip (${clip.duration.toFixed(2)}s long). Times count from the start of the clip.`);
    if (given.shape === "polygon" && !points && !mask?.points) return fail("points: required for shape polygon, at least 3 corners like {x:0.2,y:0.3}");

    if (given.keep && given.inverted) return fail("keep: not together with inverted true. keep brings the area back, inverted takes it away");
    // Each of the two switches the other one off.
    if (op === "add" && !given.keep) delete given.keep;
    if (given.keep) given.inverted = false;
    else if (given.inverted && mask?.keep) given.keep = false;

    const next: Partial<MaskParams> = { ...given, ...(points ? polygonMask(points) : {}) };
    if (path) {
      let place = { ...MASK_DEFAULTS, ...mask, ...next } as MaskPlace;
      next.motion = [...path].sort((a, b) => a.time - b.time).map(({ time, ...at }) => {
        place = Object.fromEntries(PLACES.map((k) => [k, at[k] ?? place[k]])) as unknown as MaskPlace;
        return { t: clipSourceTime(clip, time), ...place };
      }).sort((a, b) => a.t - b.t);
      if (!next.motion.length) next.motion = undefined;
    }
    if (op === "update") return updateMask(clip.id, mask!.id, next) ? { ok: true, note: `changed ${mask!.shape} mask` } : fail("update failed");

    const wanted = JSON.stringify(say(clip, { ...MASK_DEFAULTS, ...next, id: "" }));
    // Keep and inverted go by order, so one that a later mask may cover is added again.
    const same = masks.find((m, i) => JSON.stringify(say(clip, { ...m, id: "" })) === wanted && (i === masks.length - 1 || !(m.keep || m.inverted)));
    if (same) return { ok: true, note: `the clip already has this mask (${same.id})` };
    const id = addMask(clip.id, next);
    return id ? { ok: true, note: `added ${next.shape ?? "rectangle"} mask ${id}` } : fail("the mask could not be added");
  },

  read: (target, ctx) => {
    const clip = (ctx.store as { getClip: (id: string) => Clip }).getClip(target.id);
    const masks = masksOf(target.id);
    return masks.length ? masks.map((m) => say(clip, m)) : null;
  },
};
