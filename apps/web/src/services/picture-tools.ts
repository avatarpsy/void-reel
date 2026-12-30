/**
 * Green screen and masks on a clip. The Inspector panels and the agent's
 * surfaces both write through here, into the clip's effect chain.
 */
import { CHROMA_KEY_DEFAULTS, MASK_DEFAULTS, clipSourceTime, fitPicture, maskAt, type ChromaKeyParams, type Clip, type MaskParams, type MaskPlace } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

const store = () => useProjectStore.getState();
const effectsOf = (clipId: string, type: string) => store().getVideoEffects(clipId).filter((e) => e.type === type);

// ── Green screen ───────────────────────────────────────────────────────────

export type GreenScreen = Required<ChromaKeyParams> & { enabled: boolean };

/** What the clip has, or null when it was never keyed. */
export function greenScreenOf(clipId: string): GreenScreen | null {
  const key = effectsOf(clipId, "chromaKey")[0];
  return key ? { ...CHROMA_KEY_DEFAULTS, ...(key.params as ChromaKeyParams), enabled: key.enabled !== false } : null;
}

/** Changes the key, adding it on first use. Turning it off keeps its settings. */
export function setGreenScreen(clipId: string, { enabled, ...params }: Partial<GreenScreen>): boolean {
  const key = effectsOf(clipId, "chromaKey")[0] ?? store().addVideoEffect(clipId, "chromaKey", { ...CHROMA_KEY_DEFAULTS });
  if (!key) return false;
  if (Object.keys(params).length) store().updateVideoEffect(clipId, key.id, params);
  if (enabled !== undefined && enabled !== (key.enabled !== false)) store().toggleVideoEffect(clipId, key.id, enabled);
  return true;
}

// ── Masks ──────────────────────────────────────────────────────────────────

export type ClipMask = MaskParams & { id: string };

export function masksOf(clipId: string): ClipMask[] {
  return effectsOf(clipId, "mask").map((e) => ({ ...MASK_DEFAULTS, ...(e.params as Partial<MaskParams>), id: e.id }));
}

export function addMask(clipId: string, params: Partial<MaskParams>): string | null {
  return store().addVideoEffect(clipId, "mask", params as Record<string, unknown>)?.id ?? null;
}

/**
 * A new place for a moving mask shifts its whole path: it stands at the new
 * place at `sourceTime` (the path's start when left out) and moves on from there.
 */
export function updateMask(clipId: string, maskId: string, params: Partial<MaskParams>, sourceTime?: number): boolean {
  const mask = masksOf(clipId).find((m) => m.id === maskId);
  if (!mask) return false;
  const { x, y, width, height, rotation, ...rest } = params;
  const place = Object.entries({ x, y, width, height, rotation }).filter(([, v]) => v !== undefined) as Array<[keyof MaskPlace, number]>;
  const moving = mask.motion?.length && !("motion" in params) && place.length ? mask.motion : null;
  if (!moving) return !!store().updateVideoEffect(clipId, maskId, params as Record<string, unknown>);
  const now = maskAt(mask, sourceTime ?? moving[0].t);
  const motion = moving.map((p) => ({
    ...p,
    ...Object.fromEntries(place.map(([k, v]) => [k, k === "width" || k === "height" ? (p[k] * v) / now[k] : p[k] + v - now[k]])),
  }));
  return !!store().updateVideoEffect(clipId, maskId, { ...rest, motion });
}

export const removeMask = (clipId: string, maskId: string): boolean => store().removeVideoEffect(clipId, maskId);

/** Corners in 0..1 of the frame, as the box and in-the-box corners a mask keeps. */
export function polygonMask(corners: Array<{ x: number; y: number }>): Partial<MaskParams> {
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const width = Math.max(1e-4, Math.max(...xs) - left), height = Math.max(1e-4, Math.max(...ys) - top);
  return {
    shape: "polygon", x: left + width / 2, y: top + height / 2, width, height, rotation: 0,
    points: corners.map((p) => ({ x: (p.x - left) / width, y: (p.y - top) / height })),
  };
}

/** The moment inside the clip that shows `sourceTime`; nearest one if it is trimmed away. */
export function clipTimeOf(clip: Clip, sourceTime: number): number {
  const step = 1 / 60;
  let best = 0;
  let gap = Infinity;
  for (let t = 0; t <= clip.duration + 1e-6; t += step) {
    const d = Math.abs(clipSourceTime(clip, t) - sourceTime);
    if (d < gap - 1e-6) [best, gap] = [t, d];
  }
  return Math.round(best * 1000) / 1000;
}

// ── Pointing at the preview ────────────────────────────────────────────────

const previewCanvas = () => document.querySelector<HTMLCanvasElement>("canvas[data-preview]");

/** How a clip's picture lies on the frame, unturned: the part of it that shows, and its size there at scale 1. */
function layOf(clip: Clip, width: number, height: number) {
  const { crop, fitMode } = clip.transform;
  const media = store().getMediaItem(clip.mediaId)?.metadata;
  const part = crop ?? { x: 0, y: 0, width: 1, height: 1 };
  return { part, box: fitPicture((media?.width || width) * part.width, (media?.height || height) * part.height, width, height, fitMode) };
}

/** 0..1 of the clip's own picture, for a point of the preview canvas (0..1). */
export function toClipFrame(clip: Clip, at: { x: number; y: number }, width: number, height: number): { x: number; y: number } {
  const { position, scale, rotation, anchor } = clip.transform, { part, box } = layOf(clip, width, height);
  const dx = (at.x - 0.5) * width - position.x;
  const dy = (at.y - 0.5) * height - position.y;
  const a = (-rotation * Math.PI) / 180;
  return {
    x: part.x + part.width * ((dx * Math.cos(a) - dy * Math.sin(a)) / (scale.x * box.width) + anchor.x),
    y: part.y + part.height * ((dx * Math.sin(a) + dy * Math.cos(a)) / (scale.y * box.height) + anchor.y),
  };
}

/** The way back: a point of the clip's own picture, in pixels from the middle of the frame. */
export function toFramePixels(clip: Clip, at: { x: number; y: number }, width: number, height: number): { x: number; y: number } {
  const { position, scale, rotation, anchor } = clip.transform, { part, box } = layOf(clip, width, height);
  const dx = ((at.x - part.x) / part.width - anchor.x) * scale.x * box.width;
  const dy = ((at.y - part.y) / part.height - anchor.y) * scale.y * box.height;
  const a = (rotation * Math.PI) / 180;
  return { x: position.x + dx * Math.cos(a) - dy * Math.sin(a), y: position.y + dx * Math.sin(a) + dy * Math.cos(a) };
}

/**
 * The next press on the preview, and the line drawn until it is let go, 0..1 of
 * the canvas. `during` gets it at every move. Returns a cancel function.
 */
export function onNextPreviewStroke(done: (line: Array<{ x: number; y: number }>, canvas: HTMLCanvasElement) => void, during?: (line: Array<{ x: number; y: number }>) => void): () => void {
  let line: Array<{ x: number; y: number }> | null = null;
  const at = (e: PointerEvent, canvas: HTMLCanvasElement) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const handle = (e: PointerEvent) => {
    const canvas = previewCanvas();
    if (!canvas) return;
    const p = at(e, canvas);
    if (e.type === "pointerdown") {
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return;
      line = [p];
    } else if (!line) return;
    else line.push(p);
    e.preventDefault();
    e.stopPropagation();
    if (e.type !== "pointerup") return during?.(line);
    stop();
    done(line, canvas);
  };
  const kinds = ["pointerdown", "pointermove", "pointerup"] as const;
  const stop = () => kinds.forEach((k) => window.removeEventListener(k, handle, true));
  kinds.forEach((k) => window.addEventListener(k, handle, true));
  return stop;
}
