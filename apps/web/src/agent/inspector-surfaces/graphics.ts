/**
 * Shapes, SVGs and emoji: the Graphics tab, the Shape panel and the SVG panel.
 * They live in the graphics engine, not on the clips list, so one entry makes,
 * changes, lists and removes them.
 */
import { stickerLibrary, type ShapeStyle, type SVGClip, type ShapeClip, type StickerClip, type Transform } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import { allGraphicClips } from "../../services/clip-engine-state";

const SHAPES = ["rectangle", "circle", "ellipse", "triangle", "arrow", "line", "polygon", "star"] as const;
const MOVES = ["none", "fade", "slide-left", "slide-right", "slide-up", "slide-down", "scale", "rotate", "bounce", "pop",
  "draw", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "reveal-center", "reveal-edges", "elastic", "flip-horizontal", "flip-vertical"] as const;
type Move = { type: (typeof MOVES)[number]; durationSec?: number };

export interface GraphicsConfig {
  op: "add" | "update" | "remove";
  clipId?: string;
  shape?: (typeof SHAPES)[number];
  svg?: string;
  emoji?: string;
  startTime?: number;
  duration?: number;
  position?: { x?: number; y?: number };
  scale?: { x?: number; y?: number };
  rotation?: number;
  opacity?: number;
  fill?: { color?: string; opacity?: number };
  stroke?: { color?: string; width?: number; opacity?: number };
  cornerRadius?: number;
  points?: number;
  innerRadius?: number;
  tint?: { color?: string; opacity?: number } | null;
  entry?: Move;
  exit?: Move;
}

const num = (minimum: number, maximum: number, description?: string) => ({ type: "number", minimum, maximum, description });
const obj = (properties: Record<string, unknown>, description?: string) => ({ type: "object", properties, additionalProperties: false, description });
const color = { type: "string", minLength: 1, description: 'Like "#ff3366".' };
const move = (description: string) => ({ ...obj({ type: { enum: [...MOVES] }, durationSec: num(0.05, 10, "Default 0.5.") }, description), required: ["type"] });

type Graphic = ShapeClip | SVGClip | StickerClip;
const engine = () => useEngineStore.getState().getGraphicsEngine();
const find = (id?: string) => allGraphicClips().find((g) => g.id === id) as Graphic | undefined;
const kindOf = (g: Graphic) => (g.type === "shape" ? "shape" : g.type === "svg" ? "svg" : "emoji");
const ONLY: Record<string, Array<keyof GraphicsConfig>> = {
  shape: ["fill", "stroke", "cornerRadius", "points", "innerRadius"],
  svg: ["tint", "entry", "exit"],
  emoji: [],
};

export const surface: InspectorSurface<GraphicsConfig> = {
  name: "graphics",
  description:
    "Shapes, SVG drawings and emoji over the picture: add one, change its place, size, colour or timing, or remove it. Read it for the ids. For words use a title. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove"] },
      clipId: { type: "string", description: "For update and remove. From a read." },
      shape: { enum: [...SHAPES], description: "For add: exactly one of shape, svg or emoji." },
      svg: { type: "string", minLength: 1, description: "For add: the SVG's own text, starting <svg." },
      emoji: { type: "string", minLength: 1, description: "For add: one emoji." },
      startTime: { type: "number", minimum: 0, description: "Timeline seconds. Default 0." },
      duration: { type: "number", minimum: 0.05, description: "Seconds. Default 5." },
      position: obj({ x: num(-1, 2), y: num(-1, 2) }, "The centre, as a fraction of the frame: 0,0 top left, 0.5,0.5 the middle, 1,1 bottom right."),
      scale: obj({ x: num(0.01, 50), y: num(0.01, 50) }, "1 = its own size."),
      rotation: num(-3600, 3600, "Degrees."),
      opacity: num(0, 1),
      fill: obj({ color, opacity: num(0, 1) }, "Shapes only."),
      stroke: obj({ color, width: num(0, 200, "Pixels in a 1080 frame. 0 = no outline."), opacity: num(0, 1) }, "Shapes only."),
      cornerRadius: num(0, 500, "Rectangles only, pixels."),
      points: { type: "integer", minimum: 3, maximum: 50, description: "Star points or polygon sides." },
      innerRadius: num(0.05, 1, "Stars only. Inner over outer."),
      tint: { ...obj({ color, opacity: num(0, 1) }, "SVG only: one colour over the drawing. null takes it off."), type: ["object", "null"] },
      entry: move("SVG only: how it comes in."),
      exit: move("SVG only: how it leaves."),
    },
    additionalProperties: false,
    examples: [{ op: "add", shape: "circle", startTime: 1, duration: 3, position: { x: 0.8, y: 0.2 }, fill: { color: "#ff3366" } }],
  },

  apply: async (_target, config) => {
    const store = useProjectStore.getState();
    const fail = (error: string) => ({ ok: false, error });
    let g: Graphic | undefined;
    const given = (["shape", "svg", "emoji"] as const).filter((k) => config[k] !== undefined);

    if (config.op !== "add") {
      if (given.length) return fail(`${given[0]}: only for op add`);
      g = find(config.clipId);
      if (!g) return fail(`clipId: ${config.clipId ? `no graphic "${config.clipId}"` : `required for op ${config.op}`}. There are: ${allGraphicClips().map((x) => x.id).join(", ") || "none"}`);
    } else {
      if (config.clipId) return fail("clipId: not for op add, the new id comes back in the note");
      if (given.length !== 1) return fail("op add takes exactly one of: shape, svg, emoji");
    }
    const kind = g ? kindOf(g) : given[0];
    for (const [owner, fields] of Object.entries(ONLY)) {
      const wrong = owner === kind ? undefined : fields.find((f) => config[f] !== undefined);
      if (wrong) return fail(`${wrong}: only for ${owner === "svg" ? "an svg" : "a shape"}, this is ${kind === "shape" ? "a shape" : `an ${kind}`}`);
    }

    if (config.op === "remove") {
      if (kind === "shape") store.deleteShapeClip(g!.id);
      else if (kind === "svg") store.deleteSVGClip(g!.id);
      else store.deleteStickerClip(g!.id);
      return { ok: true, note: `removed ${g!.id}` };
    }

    if (config.op === "add") {
      if (kind === "svg") {
        const doc = new DOMParser().parseFromString(config.svg!, "image/svg+xml");
        if (doc.documentElement?.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return fail("svg: not a readable SVG");
      }
      const from = config.startTime ?? 0, length = config.duration ?? 5;
      const taken = new Set(allGraphicClips().map((x) => find(x.id)!)
        .filter((x) => x.startTime < from + length && x.startTime + x.duration > from).map((x) => x.trackId));
      const isFree = (t: { id: string; type: string; locked: boolean; hidden: boolean }) => t.type === "graphics" && !t.locked && !t.hidden && !taken.has(t.id);
      let track = store.project.timeline.tracks.find(isFree);
      if (!track) {
        const r = await store.addTrack("graphics", 0);
        if (!r.success) return fail(`could not add a track: ${r.error?.message}`);
        track = useProjectStore.getState().project.timeline.tracks.find(isFree)!;
      }
      const s = useProjectStore.getState();
      const made = kind === "shape" ? s.createShapeClip(track.id, from, config.shape!, length)
        : kind === "svg" ? s.importSVG(config.svg!, track.id, from, length)
          : s.createStickerClip(stickerLibrary.createEmojiClip({ id: "emoji", emoji: config.emoji!, name: config.emoji!, category: "emojis" }, track.id, from, length));
      if (!made) return fail(`the ${kind} could not be made`);
      g = made;
    }

    const id = g!.id;
    const t: Partial<Transform> = JSON.parse(JSON.stringify({
      position: config.position && { ...g!.transform.position, ...config.position },
      scale: config.scale && { ...g!.transform.scale, ...config.scale },
      rotation: config.rotation, opacity: config.opacity,
    }));
    if (Object.keys(t).length) store.updateShapeTransform(id, t);
    if (kind === "shape") {
      const was = (g as ShapeClip).style;
      const style: Partial<ShapeStyle> = JSON.parse(JSON.stringify({
        fill: config.fill && { ...was.fill, ...(was.fill.type === "none" ? { type: "solid" } : {}), ...config.fill },
        stroke: config.stroke && { ...was.stroke, ...config.stroke },
        cornerRadius: config.cornerRadius, points: config.points, innerRadius: config.innerRadius,
      }));
      if (Object.keys(style).length) store.updateShapeStyle(id, style);
    }
    if (kind === "svg") {
      const anim = (m?: Move) => m && { type: m.type, duration: m.durationSec ?? 0.5, easing: "ease-out" };
      const updates = JSON.parse(JSON.stringify({
        entryAnimation: anim(config.entry), exitAnimation: anim(config.exit),
        colorStyle: config.tint === null ? { colorMode: "none" }
          : config.tint && { colorMode: "tint", tintColor: config.tint.color ?? "#ffffff", tintOpacity: config.tint.opacity ?? 1 },
      }));
      if (Object.keys(updates).length) store.updateSVGClip(id, updates);
    }
    if (config.op === "update" && (config.startTime !== undefined || config.duration !== undefined)) {
      const when = JSON.parse(JSON.stringify({ startTime: config.startTime, duration: config.duration }));
      if (kind === "shape") engine()!.updateShapeClip(id, when);
      else if (kind === "svg") engine()!.updateSVGClip(id, when);
      else engine()!.updateStickerClip(id, when);
    }
    return { ok: true, note: `${config.op === "add" ? "added" : "changed"} ${id}` };
  },

  read: () => (allGraphicClips().map((x) => find(x.id)!) as Graphic[]).map((g) => {
    const { position, scale, rotation, opacity } = g.transform;
    const back = (a?: { type: string; duration: number }) => (a && a.type !== "none" ? { type: a.type, durationSec: a.duration } : undefined);
    return JSON.parse(JSON.stringify({
      clipId: g.id, kind: kindOf(g), trackId: g.trackId, startTime: g.startTime, duration: g.duration,
      position, scale: { x: scale.x, y: scale.y }, rotation, opacity,
      ...(g.type === "shape" ? {
        shape: g.shapeType, fill: { color: g.style.fill.color, opacity: g.style.fill.opacity },
        stroke: { color: g.style.stroke.color, width: g.style.stroke.width, opacity: g.style.stroke.opacity },
        cornerRadius: g.style.cornerRadius, points: g.style.points, innerRadius: g.style.innerRadius,
      } : g.type === "svg" ? {
        tint: g.colorStyle && g.colorStyle.colorMode !== "none" ? { color: g.colorStyle.tintColor, opacity: g.colorStyle.tintOpacity } : undefined,
        entry: back(g.entryAnimation), exit: back(g.exitAnimation),
      } : { emoji: (g as StickerClip).name }),
    }));
  }),
};
