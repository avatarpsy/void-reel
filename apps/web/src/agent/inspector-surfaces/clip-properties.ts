/**
 * Declarative manifest of direct-property Inspector surfaces.
 *
 * Each entry maps one agent-callable surface to one project-store
 * `update*` method. Adding a new Inspector section that just sets one
 * or two clip fields = one entry here. No new file, no App.tsx change.
 *
 * Use the `clip-properties.ts` file ONLY for surfaces whose apply logic
 * is "call a store method." For surfaces with non-trivial logic
 * (transitions generate keyframes, motion presets generate keyframes
 * from a curve, AI captions kick off a pipeline), create a dedicated
 * file in this directory exporting `surface = ...`.
 */

import { titleEngine, type TextClip } from "@openreel/core";
import type { ClipKind, InspectorSurfaceClip } from "./types";
import { liveClip, POSITION_WORDS, restingProblem, saidPosition, sharesNote, storedPosition } from "./position";
import {
  type ClipPropertyDescriptor,
  makeClipPropertySurface,
} from "./clip-property-surface";
const VISUAL_KINDS: readonly ClipKind[] = [
  "video", "image", "text", "graphics", "shape", "sticker", "svg",
];

export const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
] as const;

const XY = () => ({
  type: "object",
  properties: { x: { type: "number" }, y: { type: "number" } },
  additionalProperties: false,
});

/**
 * A title hangs from its position by the side it is aligned to, so left aligning
 * a centred one threw it half its width to the right and off the frame. Move the
 * position to that side, so the block stays where it was.
 */
function alignInPlace(align: string | undefined, clip: InspectorSurfaceClip, store: any): void {
  const was = clip.raw as unknown as TextClip;
  if (!align || align === was.style.textAlign || was.keyframes?.some((k) => k.property.startsWith("position"))) return;
  const title = titleEngine.getTextClip(clip.id);
  if (!title) return;
  const { position, scale } = title.transform;
  const frame = store.project.settings.width;
  const wide = titleEngine.measureText(title.text, title.style, (frame * 0.9) / scale.x).width * scale.x;
  const side = (a: string) => (a === "left" ? 0 : a === "right" ? 1 : 0.5);
  store.updateClipTransform(clip.id, {
    position: { x: position.x + ((side(align) - side(was.style.textAlign)) * wide) / frame, y: position.y },
  });
}

const ENTRIES: ClipPropertyDescriptor[] = [
  // ── Blending ──
  {
    name: "blending",
    description: "How a clip, title or graphic mixes with the picture under it (multiply, screen, overlay...).",
    appliesTo: VISUAL_KINDS,
    storeMethod: "updateClipBlendMode",
    schema: {
      type: "object",
      required: ["blendMode"],
      properties: { blendMode: { enum: [...BLEND_MODES] } },
      additionalProperties: false,
      examples: [{ blendMode: "screen" }],
    },
    toStoreArgs: (cfg) => [cfg.blendMode],
    fromClip: (clip) => ({ blendMode: (clip.raw as any).blendMode ?? "normal" }),
  },
  // ── blend-opacity: WITHDRAWN ───────────────────────────────────────────────
  // It works now, but it is a second opacity: `transform` opacity (0-1) is the
  // same result, and one way to fade a clip is enough.

  // ── Transform (position/scale/rotation/opacity) ──
  // Single surface accepting a partial Transform; the store's
  // `updateClipTransform` is itself partial-friendly.
  {
    name: "transform",
    description:
      "Position, scale, rotation (degrees, 2D), a tilt in 3D, opacity (0..1), anchor, crop and how the picture fits the frame. This is the surface the EXPORT honours, so it is the right one for reframing a shot or fading a clip. Pass only the fields to change.",
    appliesTo: VISUAL_KINDS,
    storeMethod: "updateClipTransform",
    schema: {
      type: "object",
      properties: {
        position: { ...XY(), description: POSITION_WORDS },
        scale: { ...XY(), description: "1 = normal size." },
        rotation: { type: "number", description: "Degrees, clockwise." },
        rotate3d: {
          type: "object",
          properties: { x: { type: "number", minimum: -360, maximum: 360 }, y: { type: "number", minimum: -360, maximum: 360 }, z: { type: "number", minimum: -360, maximum: 360 } },
          additionalProperties: false,
          description: "Degrees of tilt, like a card in space: x positive tips the top away, y positive turns the right side away, z spins it. All 0 = flat. To move it over time use `keyframes` with property rotate3d.x, .y or .z.",
        },
        perspective: { type: "number", minimum: 100, maximum: 5000, description: "How far away the eye is, in pixels, for rotate3d. 300 = strong, 1000 = normal (default), 2000 = slight." },
        opacity: { type: "number", minimum: 0, maximum: 1 },
        anchor: { ...XY(), description: "The point it scales and turns around, 0..1 of the clip. 0.5,0.5 = its centre." },
        crop: {
          type: ["object", "null"],
          description: "The part of the picture to keep, 0..1 of the source: {x:0.25,y:0,width:0.5,height:1} keeps the middle half. null shows all of it again.",
          required: ["x", "y", "width", "height"],
          properties: {
            x: { type: "number", minimum: 0, maximum: 1 }, y: { type: "number", minimum: 0, maximum: 1 },
            width: { type: "number", minimum: 0.01, maximum: 1 }, height: { type: "number", minimum: 0.01, maximum: 1 },
          },
          additionalProperties: false,
        },
        fitMode: {
          enum: ["contain", "cover", "stretch", "none"],
          description: "Footage and stills only. contain = the whole picture, with bars; cover = fill the frame, cut the rest; stretch; none = its own pixel size. Not set = contain, or cover when the shapes are within 3%.",
        },
      },
      additionalProperties: false,
      examples: [{ scale: { x: 1.2, y: 1.2 }, position: { x: 0, y: -40 } }],
    },
    refuse: (cfg, clip, ctx) => {
      if (cfg.fitMode && clip.kind !== "video" && clip.kind !== "image") {
        return `fitMode works on footage and stills, and this clip is ${clip.kind}. Change its scale instead.`;
      }
      const now = liveClip(clip, ctx).transform;
      if (!cfg.position || !now) return null;
      const next = {
        ...now, ...cfg, crop: cfg.crop === undefined ? now.crop : cfg.crop ?? undefined,
        position: { ...now.position, ...storedPosition(clip.kind, cfg.position, ctx) },
        scale: { ...now.scale, ...cfg.scale }, anchor: { ...now.anchor, ...cfg.anchor },
      };
      return restingProblem(clip.kind, liveClip(clip, ctx), next, ctx);
    },
    toStoreArgs: (cfg, clip, ctx) => [{
      ...cfg,
      ...(cfg.rotate3d ? { rotate3d: { x: 0, y: 0, z: 0, ...liveClip(clip, ctx).transform.rotate3d, ...cfg.rotate3d } } : {}),
      ...(cfg.crop === null ? { crop: undefined } : {}),
      ...(cfg.position ? { position: storedPosition(clip.kind, cfg.position, ctx) } : {}),
    }],
    note: (cfg, clip) => sharesNote(clip.kind, cfg.position),
    // The whole Transform in the words `apply` takes, so a read can be edited
    // and handed straight back.
    fromClip: (clip, ctx) => {
      const t = liveClip(clip, ctx).transform;
      if (!t) return null;
      const { transformStyle: _style, followPath: _follow, depth: _depth, ...said } = t;
      return { ...said, ...(t.position ? { position: saidPosition(clip.kind, t.position, ctx) } : {}) };
    },
  },

  // ── Colour grading: MOVED OUT, because this row was a total no-op ─────────
  //
  // It pointed `updateColorGrading` at a schema of ten flat fields — exposure,
  // contrast, saturation, temperature, tint, highlights, shadows, whites,
  // blacks, vibrance. That store method reads FOUR keys and none of them are in
  // that list: `colorWheels`, `curves`, `lut`, `hsl`. Every call fell through
  // every branch, bumped `modifiedAt`, returned `true` — and
  // `makeClipPropertySurface` reads anything but `false` as success, so the
  // agent was told "color-grading ✓" for an edit that did not exist. Verified
  // against a live editor: readback null, `looks` null, rendered frame
  // unchanged.
  //
  // The real surface is now `color-grading.ts`, which compiles those words into
  // the VIDEO EFFECT CHAIN — the path that renders in the preview, survives
  // into the exported file, persists through `project.effectsState`, and is
  // visible in `get-state` `looks`. Do not re-add a row here.

  // `keyframes` has its own file: keyframes.ts.

  // ── Subtitle: DELIBERATELY NOT EXPOSED ─────────────────────────────────────
  // There was a `subtitle` entry here and it could never have worked.
  // `updateSubtitle(subtitleId, …)` matches `project.timeline.subtitles` by id,
  // but `resolveTargetClips` only ever yields timeline clips, TEXT CLIPS (the
  // title engine) and graphics — never a subtitle. So with `appliesTo: ["text"]`
  // it handed a text-clip id to a subtitle lookup, matched nothing, mutated
  // nothing, and returned `undefined` — which the factory reads as success
  // because it only treats an explicit `false` as failure.
  //
  // Voidspace captions ARE text clips, and `text-content` / `text-style` edit
  // them through the title engine, which the export renders. That is the real
  // path; this was a second, broken one pointing at a preview-only array.

  // ── Text ──
  {
    name: "text-content",
    description: "Replace the displayed text of a text clip.",
    appliesTo: ["text"],
    storeMethod: "updateTextContent",
    schema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" } },
      additionalProperties: false,
      examples: [{ text: "Chapter one" }],
    },
    toStoreArgs: (cfg) => [String(cfg.text)],
    fromClip: (clip) => ({ text: (clip.raw as any).text ?? "" }),
  },
  {
    name: "text-style",
    description:
      "Text style fields (font family, size, weight, color, stroke, shadow, alignment). A new textAlign keeps the block where it is.",
    appliesTo: ["text"],
    storeMethod: "updateTextStyle",
    schema: {
      type: "object",
      properties: {
        fontFamily: { type: "string" },
        fontSize: { type: "number", minimum: 1 },
        fontWeight: {},
        fontStyle: { enum: ["normal", "italic"] },
        color: { type: "string" },
        strokeColor: { type: "string" },
        strokeWidth: { type: "number", minimum: 0 },
        shadowColor: { type: "string" },
        shadowBlur: { type: "number", minimum: 0 },
        shadowOffsetX: { type: "number" },
        shadowOffsetY: { type: "number" },
        backgroundColor: { type: "string" },
        textAlign: { enum: ["left", "center", "right"] },
        verticalAlign: { enum: ["top", "middle", "bottom"] },
        lineHeight: { type: "number", minimum: 0 },
        letterSpacing: { type: "number" },
      },
      additionalProperties: false,
      examples: [{ fontSize: 96, color: "#ffffff" }],
    },
    toStoreArgs: (cfg) => [cfg],
    then: (cfg, clip, store) => alignInPlace(cfg.textAlign, clip, store),
    fromClip: (clip) => (clip.raw as any).style ?? null,
  },
];

export const surfaces = ENTRIES.map(makeClipPropertySurface);
