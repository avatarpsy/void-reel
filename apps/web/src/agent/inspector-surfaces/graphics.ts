/**
 * Shapes, SVGs and emoji: the Graphics tab, the Shape panel and the SVG panel.
 * They live in the graphics engine, not on the clips list, so one entry makes,
 * changes, lists and removes them.
 */
import { stickerLibrary, type ShapeStyle, type SVGClip, type ShapeClip, type StickerClip, type Transform } from "@openreel/core";
import type { ApplyContext, InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import { allGraphicClips } from "../../services/clip-engine-state";
import { coverOf } from "../../services/seen-track";
import { POSITION_WORDS, boxOf, restingProblem, saidPosition, sharesNote, storedPosition } from "./position";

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
  size?: { width?: number; height?: number };
  coverFrame?: boolean;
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

const restingAt: Transform = { position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
type Size = { width?: number; height?: number };
/** The scale that makes a graphic [want] big. A drawing or an emoji [covers] without being stretched. */
const scaleFor = (want: Size | undefined, own: { width: number; height: number }, now = restingAt.scale, covers = false) => {
  if (!want) return undefined;
  let x = want.width === undefined ? undefined : want.width / own.width, y = want.height === undefined ? undefined : want.height / own.height;
  if (x === undefined && y === undefined) return undefined;
  if (covers) x = y = Math.max(x!, y!);
  return { x: x ?? (y! * now.x) / now.y, y: y ?? (x! * now.y) / now.x };
};
const grownBy = (s: { x: number; y: number }) => Math.min(Math.abs(s.x), Math.abs(s.y)) || 1;
const round = (n: number) => Math.round(n * 100) / 100;
const sizeOf = (g: Graphic, ctx: ApplyContext) => {
  const box = boxOf("graphics", g, g.transform, ctx);
  return { width: Math.round(box.width * g.transform.scale.x), height: Math.round(box.height * g.transform.scale.y) };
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
      position: obj({ x: { type: "number" }, y: { type: "number" } }, POSITION_WORDS),
      size: obj({ width: num(1, 20000), height: num(1, 20000) }, "In pixels of the project frame. One of the two alone keeps its proportions."),
      coverFrame: { type: "boolean", description: "true: fills the whole frame, over the footage and under the titles, pictures and graphics. For the plain colour behind an end card." },
      scale: obj({ x: num(0.01, 50), y: num(0.01, 50) }, "Times its own size. size is plainer."),
      rotation: num(-3600, 3600, "Degrees."),
      opacity: num(0, 1),
      fill: obj({ color, opacity: num(0, 1) }, "Shapes only. Default black with coverFrame, else blue."),
      stroke: obj({ color, width: num(0, 200, "Pixels in a 1080 frame. A new shape has none."), opacity: num(0, 1) }, "Shapes only."),
      cornerRadius: num(0, 500, "Rectangles only, pixels."),
      points: { type: "integer", minimum: 3, maximum: 50, description: "Star points or polygon sides." },
      innerRadius: num(0.05, 1, "Stars only. Inner over outer."),
      tint: { ...obj({ color, opacity: num(0, 1) }, "SVG only: one colour over the drawing. null takes it off."), type: ["object", "null"] },
      entry: move("SVG only: how it comes in."),
      exit: move("SVG only: how it leaves."),
    },
    additionalProperties: false,
    examples: [{ op: "add", shape: "circle", startTime: 1, duration: 3, position: { x: 400, y: -200 }, fill: { color: "#ff3366" } },
      { op: "add", shape: "rectangle", coverFrame: true, startTime: 42, duration: 5, fill: { color: "#FFF3E2" } }],
  },

  apply: async (_target, config, ctx) => {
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

    if (kind === "svg" && config.op === "add") {
      const doc = new DOMParser().parseFromString(config.svg!, "image/svg+xml");
      if (doc.documentElement?.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return fail("svg: not a readable SVG");
    }
    if (config.coverFrame && (config.size || config.scale || config.position || config.rotation)) return fail("coverFrame: sets the size and the place itself, leave out size, scale, position and rotation");
    if (config.size && config.scale) return fail("size and scale: give one of them");
    const { width, height } = ctx.project.settings;
    const own = g ?? (kind === "svg" ? { viewBox: engine()!.parseSVG(config.svg!).viewBox } : kind === "shape" ? { shapeType: config.shape } : {});
    const scale = scaleFor(config.coverFrame ? { width, height } : config.size, boxOf("graphics", own, restingAt, ctx), g?.transform.scale, !!config.coverFrame && kind !== "shape") ?? config.scale;
    const place = storedPosition("graphics", config.coverFrame ? { x: 0, y: 0 } : config.position ?? {}, ctx);
    if (config.position) {
      const now = g?.transform ?? restingAt;
      const off = restingProblem("graphics", own, {
        ...now, position: { ...now.position, ...place }, scale: { ...now.scale, ...scale }, rotation: config.rotation ?? now.rotation,
      }, ctx);
      if (off) return fail(off);
    }

    if (config.op === "add") {
      const from = config.startTime ?? 0, length = config.duration ?? 5;
      const taken = new Set([...allGraphicClips().map((x) => find(x.id)!), ...store.getAllTextClips()]
        .filter((x) => x.startTime < from + length && x.startTime + x.duration > from).map((x) => x.trackId));
      // Above the titles and graphics that are on then.
      const overFootage = () => useProjectStore.getState().project.timeline.tracks.map((t) => t.type).lastIndexOf("video");
      const free = () => {
        const rows = useProjectStore.getState().project.timeline.tracks;
        if (config.coverFrame) {
          const at = rows[(overFootage() < 0 ? rows.length : overFootage()) - 1];
          return at?.type === "graphics" && !at.locked && !at.hidden && !taken.has(at.id) ? at : undefined;
        }
        const top = rows.findIndex((t) => !t.hidden && taken.has(t.id));
        return rows.find((t, i) => t.type === "graphics" && !t.locked && !t.hidden && !taken.has(t.id) && (top < 0 || i < top));
      };
      let track = free();
      if (!track) {
        const under = overFootage() < 0 ? useProjectStore.getState().project.timeline.tracks.length : overFootage();
        const r = await store.addTrack("graphics", config.coverFrame ? under : 0);
        if (!r.success) return fail(`could not add a track: ${r.error?.message}`);
        track = free()!;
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
      position: (config.coverFrame || config.position) && { ...g!.transform.position, ...place },
      scale: scale && { ...g!.transform.scale, ...scale },
      rotation: config.coverFrame ? 0 : config.rotation, opacity: config.opacity,
    }));
    if (Object.keys(t).length) store.updateShapeTransform(id, t);
    if (kind === "shape") {
      const was = (g as ShapeClip).style;
      // Drawn at its own size and then scaled: what is asked in pixels is stored before that.
      const grown = grownBy({ ...g!.transform.scale, ...scale });
      const noOutline = config.op === "add" && config.shape !== "line" ? { width: 0 } : undefined;
      const fill = config.op === "add" && config.coverFrame ? { color: "#000000", ...config.fill } : config.fill;
      const style: Partial<ShapeStyle> = JSON.parse(JSON.stringify({
        fill: fill && { ...was.fill, ...(was.fill.type === "none" ? { type: "solid" } : {}), ...fill },
        stroke: (config.stroke || noOutline) && { ...was.stroke, ...noOutline, ...config.stroke, ...(config.stroke?.width === undefined ? {} : { width: config.stroke.width / grown }) },
        cornerRadius: config.cornerRadius === undefined ? undefined : config.cornerRadius / grown, points: config.points, innerRadius: config.innerRadius,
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
      useProjectStore.setState((s) => ({ project: { ...s.project, modifiedAt: Date.now() } }));
    }
    const over = coverOf(id), shares = sharesNote("graphics", config.position);
    const track = useProjectStore.getState().project.timeline.tracks.find((x) => x.id === g!.trackId);
    return { ok: true, note: `${config.op === "add" ? "added" : "changed"} ${id} on ${track?.name ?? g!.trackId}, ${over.length ? `under ${over.map((c) => c.clipId).join(", ")}` : "nothing over it"}${shares ? `; ${shares}` : ""}` };
  },

  read: (_target, ctx) => (allGraphicClips().map((x) => find(x.id)!) as Graphic[]).map((g) => {
    const { position, scale, rotation, opacity } = g.transform;
    const back = (a?: { type: string; duration: number }) => (a && a.type !== "none" ? { type: a.type, durationSec: a.duration } : undefined);
    return JSON.parse(JSON.stringify({
      clipId: g.id, kind: kindOf(g), trackId: g.trackId, startTime: g.startTime, duration: g.duration,
      position: saidPosition("graphics", position, ctx), size: sizeOf(g, ctx), scale: { x: scale.x, y: scale.y }, rotation, opacity,
      ...(g.type === "shape" ? {
        shape: g.shapeType, fill: { color: g.style.fill.color, opacity: g.style.fill.opacity },
        stroke: { color: g.style.stroke.color, width: round(g.style.stroke.width * grownBy(scale)), opacity: g.style.stroke.opacity },
        cornerRadius: g.style.cornerRadius === undefined ? undefined : round(g.style.cornerRadius * grownBy(scale)), points: g.style.points, innerRadius: g.style.innerRadius,
      } : g.type === "svg" ? {
        tint: g.colorStyle && g.colorStyle.colorMode !== "none" ? { color: g.colorStyle.tintColor, opacity: g.colorStyle.tintOpacity } : undefined,
        entry: back(g.entryAnimation), exit: back(g.exitAnimation),
      } : { emoji: (g as StickerClip).name }),
    }));
  }),
};
