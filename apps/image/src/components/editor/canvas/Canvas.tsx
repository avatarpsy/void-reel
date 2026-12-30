import { useEffect, useRef, useCallback, useState, useMemo } from 'react';
import { useCenterShift } from '@openreel/ui';
import { onPaneShift } from '@openreel/asset-browser';
import { useProjectStore } from '../../../stores/project-store';
import { fileToImageAsset } from '../../../services/image-import';
import { addVideoFile, isVideoFile } from '../../../services/video-layer';
import { useUIStore } from '../../../stores/ui-store';
import { useCanvasStore, type ResizeHandle } from '../../../stores/canvas-store';
import { useSelectionStore } from '../../../stores/selection-store';
import { selectionToPath2D, boundsFromPath, combineSelections, type Selection } from '../../../types/selection';
import { calculateSnap } from '../../../utils/snapping';
import type { Layer, ImageLayer, TextLayer, ShapeLayer, GroupLayer } from '../../../types/project';
import { Rulers } from './Rulers';
import { CompositionOverlay } from './CompositionOverlay';
import { layersAbove, liveCompositionFor } from '../../../services/composition/overlay-model';
import { ContextMenu, type ContextMenuPosition, type ContextMenuType } from './ContextMenu';
import { hasActiveAdjustments, applyAllAdjustments, type LayerAdjustments } from '../../../utils/apply-adjustments';
import { getToolCursor } from '../../../utils/cursors';
import { floodFill, type FloodFillOptions } from '../../../utils/flood-fill';
import { SmudgeTool } from '../../../tools/paint/smudge';
import { BlurSharpenTool } from '../../../tools/paint/blur-sharpen';
import { EraserTool } from '../../../tools/paint/eraser';
import { BrushTool } from '../../../tools/paint/brush';
import { DEFAULT_BRUSH_DYNAMICS } from '../../../tools/brush/brush-engine';
import { DodgeBurnTool } from '../../../tools/retouch/dodge-burn';
import { SpongeTool } from '../../../tools/retouch/sponge';
import { CloneStampTool } from '../../../tools/retouch/clone-stamp';
import { HealingBrushTool } from '../../../tools/retouch/healing-brush';
import { SpotHealingTool } from '../../../tools/retouch/spot-healing';

// Ruler thickness lives in Rulers.tsx now — the canvas no longer insets itself
// by it, so it has no reason to know the value (see the canvas style block).
const HANDLE_SIZE = 8;
const ROTATION_HANDLE_DISTANCE = 24;

const MAX_IMAGE_CACHE_SIZE = 50;
const imageCache = new Map<string, HTMLImageElement>();
const imageCacheOrder: string[] = [];
let renderCallback: (() => void) | null = null;

// Phase 2 — persistent raster buffers. A painted image layer keeps a live
// OffscreenCanvas (its editable pixels) keyed by layer id. The renderer draws
// it DIRECTLY, so strokes are instant and never spawn a new asset or flash a
// "Loading" placeholder. The layer's asset.dataUrl is updated in place (same
// id) only for save/export/reload — never creating extra Assets-panel entries.
const rasterBuffers = new Map<string, OffscreenCanvas | HTMLCanvasElement>();
/**
 * The asset dataUrl each buffer currently REPRESENTS. After we commit a stroke
 * the buffer already holds exactly the committed pixels, so it must survive the
 * commit — blindly clearing every buffer on `project.updatedAt` (the old
 * behaviour) forced the next stroke to wait on a fresh multi-MB PNG decode, and
 * the brush's `img.complete` guard silently DROPPED any stroke started inside
 * that window. That was the "most of my strokes are missed" bug.
 *
 * So: keep the buffer while its token still matches the layer's live asset, and
 * invalidate only when the pixels changed underneath us (undo / redo /
 * generative fill / relink) — which is exactly when the dataUrl differs.
 */
const rasterBufferTokens = new Map<string, string>();
/** Drop a layer's raster buffer (call when the layer is deleted). */
export function dropRasterBuffer(layerId: string) {
  rasterBuffers.delete(layerId);
  rasterBufferTokens.delete(layerId);
}
function setRasterBuffer(
  layerId: string,
  buf: OffscreenCanvas | HTMLCanvasElement,
  token: string,
) {
  rasterBuffers.set(layerId, buf);
  rasterBufferTokens.set(layerId, token);
}

// While a mask stroke is in progress, the layer's pixels are unchanged but its
// mask is being painted in this buffer — renderLayer reads it for a live preview.
let liveMaskPaint: { layerId: string; maskCanvas: OffscreenCanvas } | null = null;

/** Copy a canvas so we can keep a pre-stroke snapshot. */
function snapshotCanvas(src: OffscreenCanvas): OffscreenCanvas {
  const c = new OffscreenCanvas(src.width, src.height);
  c.getContext('2d')!.drawImage(src, 0, 0);
  return c;
}

/** Confine a paint stroke to the active selection (Photoshop clips painting to
 *  the marquee): keep `orig` everywhere, overlay `painted` only inside the
 *  selection polygon (mapped from artboard space to the buffer's pixel space). */
function gateToSelection(
  painted: OffscreenCanvas,
  orig: OffscreenCanvas,
  selectionPath: { x: number; y: number }[],
  transform: { x: number; y: number; width: number; height: number },
  inverted = false,
): OffscreenCanvas {
  const W = painted.width;
  const H = painted.height;
  const sx = W / transform.width;
  const sy = H / transform.height;

  // Selection polygon in buffer-pixel space. For an inverted selection, reveal
  // the whole buffer and cut the shape OUT (paint everywhere except the shape).
  const mask = new OffscreenCanvas(W, H);
  const mc = mask.getContext('2d')!;
  mc.fillStyle = 'white';
  if (inverted) {
    mc.fillRect(0, 0, W, H);
    mc.globalCompositeOperation = 'destination-out';
  }
  mc.beginPath();
  mc.moveTo((selectionPath[0].x - transform.x) * sx, (selectionPath[0].y - transform.y) * sy);
  for (let i = 1; i < selectionPath.length; i++) {
    mc.lineTo((selectionPath[i].x - transform.x) * sx, (selectionPath[i].y - transform.y) * sy);
  }
  mc.closePath();
  mc.fill();

  // painted ∩ selection
  const clip = new OffscreenCanvas(W, H);
  const cc = clip.getContext('2d')!;
  cc.drawImage(painted, 0, 0);
  cc.globalCompositeOperation = 'destination-in';
  cc.drawImage(mask, 0, 0);

  // orig everywhere, then the clipped paint on top
  const out = new OffscreenCanvas(W, H);
  const oc = out.getContext('2d')!;
  oc.drawImage(orig, 0, 0);
  oc.drawImage(clip, 0, 0);
  return out;
}

/** Brush color -> its grayscale equivalent (masks are grayscale: white reveals,
 *  black hides). Accepts #RGB / #RRGGBB; passes other values through. */
function colorToGrayHex(color: string): string {
  const s = color.trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(s) || /^#?([0-9a-f]{3})$/i.exec(s);
  if (!m) return s;
  const hex = m[1];
  const exp = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const r = parseInt(exp.slice(0, 2), 16);
  const g = parseInt(exp.slice(2, 4), 16);
  const b = parseInt(exp.slice(4, 6), 16);
  const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  const h = lum.toString(16).padStart(2, '0');
  return `#${h}${h}${h}`;
}

// Convert a mask image to an alpha mask from its LUMINANCE (Photoshop masks are
// grayscale: white reveals, black hides). `invert` flips it; `density` (0-100,
// Photoshop's mask Density) scales how strongly the mask hides — at 0 the mask
// has no effect. This lets the user paint black/white onto the mask AND fade it.
function maskToAlphaCanvas(maskImg: CanvasImageSource, w: number, h: number, invert: boolean, density = 100): OffscreenCanvas {
  const c = new OffscreenCanvas(w, h);
  const cx = c.getContext('2d', { willReadFrequently: true })!;
  cx.drawImage(maskImg, 0, 0, w, h);
  const d = cx.getImageData(0, 0, w, h);
  const p = d.data;
  const k = Math.max(0, Math.min(100, density)) / 100;
  for (let i = 0; i < p.length; i += 4) {
    const lum = invert ? 255 - p[i] : p[i]; // red channel — grayscale luminance
    p[i + 3] = 255 - (255 - lum) * k; // density fades the hidden areas back in
  }
  cx.putImageData(d, 0, 0);
  return c;
}

const MAX_LAYER_CACHE_SIZE = 30;
interface LayerCacheEntry {
  canvas: OffscreenCanvas;
  hash: string;
  width: number;
  height: number;
}
const layerCache = new Map<string, LayerCacheEntry>();
const layerCacheOrder: string[] = [];

function getLayerHash(
  layer: Layer,
  assets: Record<string, { dataUrl?: string; blobUrl?: string }>
): string {
  const { transform } = layer;
  const baseHash = `${layer.id}-${transform.width}-${transform.height}-${transform.opacity}-${transform.scaleX}-${transform.scaleY}-${transform.skewX ?? 0}-${transform.skewY ?? 0}-${layer.flipHorizontal ?? false}-${layer.flipVertical ?? false}-${layer.blendMode?.mode ?? 'normal'}`;

  const shadow = layer.shadow;
  const shadowHash = shadow?.enabled ? `${shadow.color}-${shadow.blur}-${shadow.offsetX}-${shadow.offsetY}` : 'no-shadow';

  const innerShadow = layer.innerShadow;
  const innerShadowHash = innerShadow?.enabled ? `${innerShadow.color}-${innerShadow.blur}-${innerShadow.offsetX}-${innerShadow.offsetY}` : 'no-inner';

  const glow = layer.glow;
  const glowHash = glow?.enabled ? `${glow.color}-${glow.blur}-${glow.intensity ?? 1}` : 'no-glow';

  let contentHash = '';
  if (layer.type === 'image') {
    const imgLayer = layer as ImageLayer;
    const { filters, cropRect } = imgLayer;
    const cropHash = cropRect ? `${cropRect.x}-${cropRect.y}-${cropRect.width}-${cropRect.height}` : 'no-crop';
    // Cheap fingerprint of the asset PIXELS so in-place edits (brush/eraser/fill
    // commits + their undo/redo, which keep the same sourceId) invalidate this
    // cache. Length + tail of the data URL changes whenever the content does.
    const a = assets[imgLayer.sourceId];
    const assetSig = a?.dataUrl ? `${a.dataUrl.length}~${a.dataUrl.slice(-24)}` : (a?.blobUrl ?? 'none');
    contentHash = `img-${imgLayer.sourceId}-${assetSig}-${cropHash}-${filters.brightness}-${filters.contrast}-${filters.saturation}-${filters.hue}-${filters.blur}-${filters.blurType}-${filters.sepia}-${filters.invert}-${filters.exposure}-${filters.highlights}-${filters.shadows}-${filters.clarity}-${filters.vibrance}`;
  } else if (layer.type === 'text') {
    const textLayer = layer as TextLayer;
    const { style, content } = textLayer;
    contentHash = `txt-${content}-${style.fontFamily}-${style.fontSize}-${style.fontWeight}-${style.fontStyle}-${style.color}-${style.textAlign}-${style.lineHeight}-${style.fillType ?? 'solid'}-${style.strokeColor ?? ''}-${style.strokeWidth ?? 0}-${JSON.stringify(style.gradient ?? {})}-${JSON.stringify(style.textShadow ?? {})}`;
  } else if (layer.type === 'shape') {
    const shapeLayer = layer as ShapeLayer;
    const { shapeType, shapeStyle } = shapeLayer;
    contentHash = `shp-${shapeType}-${shapeStyle.fill ?? ''}-${shapeStyle.stroke ?? ''}-${shapeStyle.strokeWidth}-${shapeStyle.fillOpacity}-${shapeStyle.strokeOpacity}-${shapeStyle.cornerRadius}-${shapeStyle.fillType ?? 'solid'}-${JSON.stringify(shapeStyle.gradient ?? {})}-${shapeLayer.sides ?? 0}-${shapeLayer.innerRadius ?? 0}`;
  }

  return `${baseHash}|${shadowHash}|${innerShadowHash}|${glowHash}|${contentHash}`;
}

function getCachedLayerCanvas(
  layer: Layer,
  project: { assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
): OffscreenCanvas | null {
  if (typeof OffscreenCanvas === 'undefined') return null;

  const { width, height } = layer.transform;
  if (width <= 0 || height <= 0) return null;

  const hash = getLayerHash(layer, project.assets);
  const cached = layerCache.get(layer.id);

  if (cached && cached.hash === hash && cached.width === Math.ceil(width) && cached.height === Math.ceil(height)) {
    const idx = layerCacheOrder.indexOf(layer.id);
    if (idx > -1) {
      layerCacheOrder.splice(idx, 1);
      layerCacheOrder.push(layer.id);
    }
    return cached.canvas;
  }

  return null;
}

function setCachedLayerCanvas(
  layerId: string,
  canvas: OffscreenCanvas,
  hash: string,
  width: number,
  height: number
): void {
  if (layerCache.size >= MAX_LAYER_CACHE_SIZE && !layerCache.has(layerId)) {
    const oldest = layerCacheOrder.shift();
    if (oldest) {
      layerCache.delete(oldest);
    }
  }

  const existingIdx = layerCacheOrder.indexOf(layerId);
  if (existingIdx > -1) {
    layerCacheOrder.splice(existingIdx, 1);
  }
  layerCacheOrder.push(layerId);

  layerCache.set(layerId, { canvas, hash, width, height });
}

function clearLayerCache(layerIds?: Set<string>): void {
  if (!layerIds) {
    layerCache.clear();
    layerCacheOrder.length = 0;
    return;
  }

  const toRemove: string[] = [];
  layerCache.forEach((_, id) => {
    if (!layerIds.has(id)) {
      toRemove.push(id);
    }
  });

  toRemove.forEach((id) => {
    layerCache.delete(id);
    const idx = layerCacheOrder.indexOf(id);
    if (idx > -1) {
      layerCacheOrder.splice(idx, 1);
    }
  });
}

/**
 * The ONE source of truth for "which pixels is this asset". The renderer and the
 * exporter read `dataUrl ?? blobUrl`, so every tool must too: when an asset had
 * both, the brush/crop/eyedropper silently worked on a DIFFERENT image than the
 * one on screen (wrong pixels sampled, crop scaled by the wrong dimensions, and
 * the raster-buffer token could never match, so buffers were dropped every frame).
 */
export function assetSrc(
  asset: { dataUrl?: string; blobUrl?: string } | undefined | null,
): string {
  return asset?.dataUrl ?? asset?.blobUrl ?? '';
}

const failedImages = new Set<string>();
// How many times each source has failed to decode. Self-contained sources
// (data:/blob:) can fail TRANSIENTLY under memory/decode pressure (e.g. while
// several large carousel-slide dataURLs load at once), so we retry them a few
// times before giving up — otherwise a single transient failure blacklists the
// image and the page is stuck on "Loading" forever.
const imageLoadAttempts = new Map<string, number>();

// Sources still decoding right now. The watchdog keeps nudging while this is
// non-empty, so a layer can never be left sitting on "Loading…".
const pendingImages = new Set<string>();
// An image finished decoding while NO canvas was listening (renderCallback null
// during a mount/remount). The next canvas to mount renders immediately instead
// of waiting for an unrelated state change that may never come.
let renderRequestedWhileUnmounted = false;

// Watchdog: while any layer image is still loading, ensure we re-render soon so
// the page resolves even if an image's onload fired at a moment renderCallback
// was momentarily unavailable (mount/unmount race). Self-terminating — it stops
// re-arming as soon as nothing is pending.
let loadWatchdog: ReturnType<typeof setTimeout> | null = null;
function armLoadWatchdog() {
  if (loadWatchdog) return;
  loadWatchdog = setTimeout(() => {
    loadWatchdog = null;
    renderCallback?.();
    // Keep nudging while anything is still decoding. The single-shot version
    // could fire during a moment when renderCallback was null and then NEVER
    // re-arm (nothing else re-arms it) — the image sat on "Loading…" forever.
    if (pendingImages.size > 0) armLoadWatchdog();
  }, 350);
}

function getCachedImage(src: string): HTMLImageElement | null {
  if (!src) return null;
  if (failedImages.has(src)) return null;

  const cached = imageCache.get(src);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    const idx = imageCacheOrder.indexOf(src);
    if (idx > -1) {
      imageCacheOrder.splice(idx, 1);
      imageCacheOrder.push(src);
    }
    return cached;
  }

  if (!cached) {
    if (imageCache.size >= MAX_IMAGE_CACHE_SIZE) {
      const oldest = imageCacheOrder.shift();
      if (oldest) {
        // Evict from the cache ONLY. We do not own these blob URLs — the project
        // store does, and the asset may still be on the canvas. Revoking one here
        // permanently broke that image (it could never be decoded again), which
        // showed up as a layer stuck on "Loading…" forever.
        imageCache.delete(oldest);
      }
    }

    const img = new window.Image();
    imageCache.set(src, img);
    imageCacheOrder.push(src);
    pendingImages.add(src);

    img.onload = () => {
      imageLoadAttempts.delete(src);
      pendingImages.delete(src);
      // Offscreen layers may contain the loading placeholder from the first
      // paint. Their document hash is unchanged when decoding finishes.
      clearLayerCache();
      if (renderCallback) renderCallback();
      else renderRequestedWhileUnmounted = true; // picked up when a canvas mounts
    };

    img.onerror = () => {
      imageCache.delete(src);
      pendingImages.delete(src);
      const idx = imageCacheOrder.indexOf(src);
      if (idx > -1) {
        imageCacheOrder.splice(idx, 1);
      }
      const selfContained = /^(data:|blob:)/i.test(src);
      const attempts = (imageLoadAttempts.get(src) ?? 0) + 1;
      imageLoadAttempts.set(src, attempts);
      // Retry self-contained sources a few times (removed from cache above, so
      // the next getCachedImage recreates the Image); blacklist remote URLs
      // immediately and self-contained ones only after repeated failures.
      if (!selfContained || attempts >= 4) {
        failedImages.add(src);
        console.warn(`Failed to load image: ${src.substring(0, 100)}`);
        clearLayerCache();
        if (renderCallback) renderCallback();
        else renderRequestedWhileUnmounted = true;
      } else {
        armLoadWatchdog(); // nudge a re-render so the retry actually happens
      }
    };

    img.src = src;
  }

  const img = imageCache.get(src);
  if (img && img.complete && img.naturalWidth > 0) {
    pendingImages.delete(src);
    return img;
  }

  // Still decoding — guarantee an eventual re-check.
  armLoadWatchdog();
  return null;
}

/**
 * Build the working canvas for a paint stroke on an image layer.
 *
 * PREFERS the layer's live raster buffer — it already holds the current pixels,
 * so a stroke can begin with ZERO decode latency. Only falls back to the decoded
 * asset image (first stroke on a layer, before any buffer exists).
 *
 * Every paint tool used to require `img.complete && naturalWidth > 0`, so a
 * stroke started while a freshly-committed multi-MB PNG dataUrl was still
 * decoding hit that guard and was SILENTLY DROPPED — the cause of "most of my
 * strokes are missed" when painting quickly. Preferring the buffer removes the
 * race entirely.
 */
function createPaintBuffer(
  layerId: string,
  src: string,
): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D; width: number; height: number } | null {
  const buf = rasterBuffers.get(layerId);
  const img = getCachedImage(src);
  const source: CanvasImageSource | null =
    buf ?? (img && img.complete && img.naturalWidth > 0 ? img : null);
  if (!source) return null;
  const width = buf ? buf.width : (img as HTMLImageElement).naturalWidth;
  const height = buf ? buf.height : (img as HTMLImageElement).naturalHeight;
  if (!width || !height) return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0);
  return { canvas, ctx, width, height };
}

interface ViewportBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function getViewportBounds(
  canvasWidth: number,
  canvasHeight: number,
  artboardWidth: number,
  artboardHeight: number,
  zoom: number,
  panX: number,
  panY: number
): ViewportBounds {
  const centerX = canvasWidth / 2 + panX;
  const centerY = canvasHeight / 2 + panY;
  const artboardX = centerX - (artboardWidth * zoom) / 2;
  const artboardY = centerY - (artboardHeight * zoom) / 2;

  return {
    left: -artboardX / zoom,
    top: -artboardY / zoom,
    right: (canvasWidth - artboardX) / zoom,
    bottom: (canvasHeight - artboardY) / zoom,
  };
}

function isLayerInViewport(layer: Layer, viewport: ViewportBounds): boolean {
  const { x, y, width, height } = layer.transform;
  return !(
    x + width < viewport.left ||
    x > viewport.right ||
    y + height < viewport.top ||
    y > viewport.bottom
  );
}

export function Canvas({ readOnly = false }: { readOnly?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const renderScheduledRef = useRef(false);
  const lastRenderHashRef = useRef<string>('');
  const forceRenderRef = useRef(false);

  const {
    project,
    selectedLayerIds,
    selectedArtboardId,
    updateLayerTransform,
    updateLayer,
    selectLayer,
    selectLayers,
    deselectAllLayers,
    deselectToDraw,
    addPathLayer,
    addTextLayer,
    addShapeLayer,
    removeLayer,
    duplicateLayer,
    copyLayers,
    cutLayers,
    pasteLayers,
    copiedLayers,
    copyLayerStyle,
    pasteLayerStyle,
    copiedStyle,
    moveLayerToTop,
    moveLayerUp,
    moveLayerDown,
    moveLayerToBottom,
    groupLayers,
    ungroupLayers,
    addAsset,
    addImageLayer,
  } = useProjectStore();
  const { zoom, panX, panY, setPan, setZoom, activeTool, showGrid, showRulers, toggleGrid, toggleRulers, gridSize, crop, snapToObjects, snapToGuides, snapToGrid, penSettings, brushSettings, eraserSettings, drawing, startDrawing, addDrawingPoint, finishDrawing, startCrop, updateCropRect, setBrushSettings, gradientSettings, paintBucketSettings, smudgeSettings, blurSharpenSettings, dodgeBurnSettings, spongeSettings, cloneStampSettings, healingBrushSettings, spotHealingSettings, maskEditLayerId, setMaskEditLayerId, setGenerativeFillOpen, requestEditFocus } = useUIStore();
  const { setCanvasRef, setContainerRef, startDrag, updateDrag, endDrag, isDragging, dragMode, dragStartX, dragStartY, dragCurrentX, dragCurrentY, guides, smartGuides, setSmartGuides, clearSmartGuides, isMarqueeSelecting, marqueeRect, startMarqueeSelect, updateMarqueeSelect, endMarqueeSelect, activeResizeHandle, setActiveResizeHandle } = useCanvasStore();
  const [cursorStyle, setCursorStyle] = useState('default');
  const initialTransformRef = useRef<{ x: number; y: number; width: number; height: number; rotation: number } | null>(null);

  const [contextMenu, setContextMenu] = useState<{
    position: ContextMenuPosition;
    type: ContextMenuType;
  } | null>(null);

  const [gradientDrag, setGradientDrag] = useState<{
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    layerId: string;
  } | null>(null);

  const smudgeToolRef = useRef<SmudgeTool | null>(null);
  const blurSharpenToolRef = useRef<BlurSharpenTool | null>(null);
  const eraserToolRef = useRef<EraserTool | null>(null);
  const brushToolRef = useRef<BrushTool | null>(null);
  const brushCursorRef = useRef<HTMLDivElement>(null); // Photoshop brush-size circle

  const dodgeBurnToolRef = useRef<DodgeBurnTool | null>(null);
  const spongeToolRef = useRef<SpongeTool | null>(null);
  const cloneStampToolRef = useRef<CloneStampTool | null>(null);
  const healingBrushToolRef = useRef<HealingBrushTool | null>(null);
  const spotHealingToolRef = useRef<SpotHealingTool | null>(null);
  // True from the instant a drag starts (set synchronously in the native
  // mousedown listener) until its mouseup — the canvas's own hover handler
  // defers to the window listeners for the whole drag.
  const dragActiveRef = useRef(false);
  const paintCanvasRef = useRef<OffscreenCanvas | null>(null);
  const paintLayerIdRef = useRef<string | null>(null);
  // True while a brush/eraser stroke is editing a layer MASK (not its pixels).
  const paintingMaskRef = useRef(false);
  // Pre-stroke snapshot of the painted buffer — used to confine brush/eraser
  // strokes to the active selection (Photoshop clips painting to the marquee) AND
  // to redraw a straight line while Shift is held (Photoshop's shift = straight).
  const origPaintRef = useRef<OffscreenCanvas | null>(null);
  // The brush stroke's anchor point in BUFFER-local coords. While Shift is held we
  // draw a straight rubber-band line from this anchor to the cursor.
  const brushAnchorRef = useRef<{ x: number; y: number } | null>(null);

  // Pixel selections (marquee / lasso / wand). `lassoDraftRef` holds the
  // in-progress freehand path (artboard coords); the committed selection lives
  // in useSelectionStore.active. `marchingOffsetRef` animates the marching ants.
  const lassoDraftRef = useRef<{ x: number; y: number }[] | null>(null);
  const marchingOffsetRef = useRef(0);
  const activeSelection = useSelectionStore((s) => s.active);

  const artboard = project?.artboards.find((a) => a.id === selectedArtboardId);

  // Viewing starts with the selected page fully visible, using the same canvas
  // and zoom state as editing. No raster export or document mutation is needed.
  useEffect(() => {
    if (!readOnly || !artboard || !containerSize.width || !containerSize.height) return;
    setZoom(Math.min(1, (containerSize.width - 64) / artboard.size.width, (containerSize.height - 64) / artboard.size.height));
    setPan(0, 0);
  }, [readOnly, artboard?.id, artboard?.size.width, artboard?.size.height, containerSize.width, containerSize.height, setZoom, setPan]);

  useEffect(() => {
    if (canvasRef.current) {
      setCanvasRef(canvasRef.current);
    }
    if (containerRef.current) {
      setContainerRef(containerRef.current);
    }
  }, [setCanvasRef, setContainerRef]);

  const render = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !artboard || !project) return;

    /**
     * Pan is read LIVE, not from this callback's closure.
     *
     * The resize anchor below corrects the pan and then draws SYNCHRONOUSLY,
     * inside the ResizeObserver, so the corrected picture is in the frame the
     * browser is about to paint. React has not re-rendered at that point, so a
     * closure read would draw with the PRE-correction pan — which is exactly
     * the two-frame flash ("it moves, then comes back") this removes.
     *
     * `panX`/`panY` stay in the dependency list: they still have to invalidate
     * this callback for every other caller, and they are what the render hash
     * below compares.
     */
    const { panX: livePanX, panY: livePanY } = useUIStore.getState();

    // Size the bitmap from the canvas's OWN CSS box, so the two can never
    // disagree and the browser never rescales what we drew. Assigning width or
    // height clears the bitmap and resets the 2D context, so only do it when the
    // size actually changed — otherwise every frame would start from scratch.
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight;
    if (cssW > 0 && cssH > 0 && (canvas.width !== cssW || canvas.height !== cssH)) {
      canvas.width = cssW;
      canvas.height = cssH;
    }

    const marqueeHash = marqueeRect ? `${marqueeRect.x}-${marqueeRect.y}-${marqueeRect.width}-${marqueeRect.height}` : 'none';
    const gradientHash = gradientDrag ? `${gradientDrag.startX}-${gradientDrag.startY}-${gradientDrag.endX}-${gradientDrag.endY}` : 'none';
    const selHash = `${activeSelection?.id ?? 'none'}-${marchingOffsetRef.current}-${lassoDraftRef.current?.length ?? 0}`;
    const renderHash = `${zoom}-${livePanX}-${livePanY}-${selectedLayerIds.join(',')}-${project.updatedAt}-${showGrid}-${drawing.isDrawing}-${drawing.currentPath?.length ?? 0}-${isMarqueeSelecting}-${marqueeHash}-${gradientHash}-${selHash}`;
    // While a paint/retouch stroke is active, the buffer changes every move but
    // none of the hash inputs do — so bypass the dedupe to draw the live stroke.
    const livePainting = !!(paintCanvasRef.current && paintLayerIdRef.current) || !!lassoDraftRef.current;
    if (renderHash === lastRenderHashRef.current && !forceRenderRef.current && !livePainting) {
      return;
    }
    lastRenderHashRef.current = renderHash;
    forceRenderRef.current = false;

    ctx.save();
    // Workspace backdrop — the area AROUND the artboard. Follows the site theme:
    // light grey in light mode, dark grey in dark. It was pinned to #18181b, so
    // on a light-themed site the canvas stayed a black slab while every panel
    // around it turned light. Read per-render (cheap) rather than cached, so a
    // theme toggle repaints without remounting the editor.
    ctx.fillStyle = document.documentElement.classList.contains('dark') ? '#18181b' : '#e8e9ed';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const centerX = canvas.width / 2 + livePanX;
    const centerY = canvas.height / 2 + livePanY;
    const artboardX = centerX - (artboard.size.width * zoom) / 2;
    const artboardY = centerY - (artboard.size.height * zoom) / 2;

    ctx.save();
    ctx.translate(artboardX, artboardY);
    ctx.scale(zoom, zoom);

    if (artboard.background.type === 'color') {
      ctx.fillStyle = artboard.background.color ?? '#ffffff';
    } else if (artboard.background.type === 'transparent') {
      const patternSize = 10;
      for (let y = 0; y < artboard.size.height; y += patternSize) {
        for (let x = 0; x < artboard.size.width; x += patternSize) {
          ctx.fillStyle = (x + y) % (patternSize * 2) === 0 ? '#ffffff' : '#e5e5e5';
          ctx.fillRect(x, y, patternSize, patternSize);
        }
      }
    } else {
      ctx.fillStyle = '#ffffff';
    }
    if (artboard.background.type !== 'transparent') {
      ctx.fillRect(0, 0, artboard.size.width, artboard.size.height);
    }

    if (showGrid) {
      ctx.strokeStyle = 'rgba(128, 128, 128, 0.3)';
      ctx.lineWidth = 1 / zoom;
      for (let x = 0; x <= artboard.size.width; x += gridSize) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, artboard.size.height);
        ctx.stroke();
      }
      for (let y = 0; y <= artboard.size.height; y += gridSize) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(artboard.size.width, y);
        ctx.stroke();
      }
    }

    const viewport = getViewportBounds(
      canvas.width,
      canvas.height,
      artboard.size.width,
      artboard.size.height,
      zoom,
      livePanX,
      livePanY
    );

    // Keep the active stroke's buffer current so renderLayer draws it live. A
    // pixel stroke updates `rasterBuffers`; a MASK stroke updates `liveMaskPaint`
    // (the layer's pixels are unchanged — only its mask is being painted).
    if (paintCanvasRef.current && paintLayerIdRef.current) {
      if (paintingMaskRef.current) {
        liveMaskPaint = { layerId: paintLayerIdRef.current, maskCanvas: paintCanvasRef.current };
      } else {
        rasterBuffers.set(paintLayerIdRef.current, paintCanvasRef.current);
        liveMaskPaint = null;
      }
    } else {
      liveMaskPaint = null;
    }

    // WYSIWYG: confine layer painting to the artboard.
    //
    // The export sizes its canvas to the artboard, so anything hanging over the
    // edge is cropped there. The editor did NOT clip, so an element pushed past
    // the frame stayed fully visible on screen and then vanished on export —
    // what you saw was not what you got. That is worst for agent-placed work,
    // where a coordinate slightly off the page looks fine in the preview and
    // disappears from the file.
    //
    // Scoped with save/restore so it covers ONLY the layers; selection handles,
    // guides and the marquee are drawn after this and must stay visible when a
    // layer is partly off-page.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, artboard.size.width, artboard.size.height);
    ctx.clip();

    // Bottom-to-top. A layer with `clippingMask` clips to the layer below it
    // (its "base"): it shows only where the base has pixels (Photoshop). We draw
    // the base normally, then draw each clipped layer through the base's shape.
    //
    // ── STOP AT THE LIVE COMPOSITION ────────────────────────────────────────
    // A running composition is an iframe laid OVER this canvas, so whatever this
    // canvas paints above it would sit under its frame — text placed on a
    // composition background vanished while the layer list said it was on top.
    // Those layers are painted over the frame by `LayersAboveComposition`
    // instead; painting them here too would double any translucency.
    const liveComposition = liveCompositionFor(project, artboard, {
      canvasWidth: canvas.width, canvasHeight: canvas.height, zoom, panX: livePanX, panY: livePanY,
    }, selectedLayerIds);
    const bottomUp = [...artboard.layerIds].reverse();
    const liveAt = liveComposition ? bottomUp.indexOf(liveComposition.layerId) : -1;
    const sortedLayers = (liveAt >= 0 ? bottomUp.slice(0, liveAt + 1) : bottomUp).map((id) => project.layers[id]);
    const AW = Math.max(1, Math.ceil(artboard.size.width));
    const AH = Math.max(1, Math.ceil(artboard.size.height));
    for (let i = 0; i < sortedLayers.length; i++) {
      const layer = sortedLayers[i];
      if (!layer || !layer.visible) continue;

      // Gather the clipped layers stacked directly above this base.
      const clipped: Layer[] = [];
      let j = i + 1;
      while (j < sortedLayers.length && sortedLayers[j]?.clippingMask) {
        if (sortedLayers[j].visible) clipped.push(sortedLayers[j]);
        j++;
      }

      if (isLayerInViewport(layer, viewport)) {
        renderLayerWithChildren(ctx, layer, project);
      }

      if (clipped.length > 0) {
        // The base's rendered shape becomes the clip region for the layers above.
        const baseShape = document.createElement('canvas');
        baseShape.width = AW;
        baseShape.height = AH;
        const bctx = baseShape.getContext('2d');
        if (bctx) {
          renderLayerWithChildren(bctx, layer, project);
          for (const clip of clipped) {
            const clipOff = document.createElement('canvas');
            clipOff.width = AW;
            clipOff.height = AH;
            const cctx = clipOff.getContext('2d');
            if (!cctx) continue;
            renderLayerWithChildren(cctx, clip, project);
            cctx.globalCompositeOperation = 'destination-in';
            cctx.drawImage(baseShape, 0, 0);
            ctx.drawImage(clipOff, 0, 0);
          }
        }
        i = j - 1; // skip the clipped layers we just drew
      }
    }

    ctx.restore(); // pop the artboard CLIP — overlays below must not be clipped
    ctx.restore(); // pop the artboard transform — overlays use absolute coords

    selectedLayerIds.forEach((layerId) => {
      const layer = project.layers[layerId];
      if (!layer) return;
      const { x, y, width, height, rotation } = layer.transform;

      ctx.save();
      ctx.translate(artboardX + (x + width / 2) * zoom, artboardY + (y + height / 2) * zoom);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.translate(-(width / 2) * zoom, -(height / 2) * zoom);

      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;
      ctx.setLineDash([]);
      ctx.strokeRect(0, 0, width * zoom, height * zoom);

      const handleSize = HANDLE_SIZE;
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;

      const handles = [
        { x: 0, y: 0 },
        { x: width * zoom / 2, y: 0 },
        { x: width * zoom, y: 0 },
        { x: width * zoom, y: height * zoom / 2 },
        { x: width * zoom, y: height * zoom },
        { x: width * zoom / 2, y: height * zoom },
        { x: 0, y: height * zoom },
        { x: 0, y: height * zoom / 2 },
      ];

      handles.forEach((h) => {
        ctx.fillRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize);
        ctx.strokeRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize);
      });

      ctx.beginPath();
      ctx.moveTo(width * zoom / 2, 0);
      ctx.lineTo(width * zoom / 2, -ROTATION_HANDLE_DISTANCE);
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(width * zoom / 2, -ROTATION_HANDLE_DISTANCE, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.restore();
    });

    if (drawing.isDrawing && drawing.currentPath.length > 1) {
      ctx.save();
      if (activeTool === 'brush') {
        ctx.strokeStyle = brushSettings.color;
        ctx.lineWidth = brushSettings.size;
        ctx.globalAlpha = brushSettings.opacity;
      } else {
        ctx.strokeStyle = penSettings.color;
        ctx.lineWidth = penSettings.width;
        ctx.globalAlpha = penSettings.opacity;
      }
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      ctx.beginPath();
      ctx.moveTo(
        artboardX + drawing.currentPath[0].x * zoom,
        artboardY + drawing.currentPath[0].y * zoom
      );

      for (let i = 1; i < drawing.currentPath.length; i++) {
        ctx.lineTo(
          artboardX + drawing.currentPath[i].x * zoom,
          artboardY + drawing.currentPath[i].y * zoom
        );
      }

      ctx.stroke();
      ctx.restore();
    }

    if (gradientDrag && activeTool === 'gradient') {
      ctx.save();

      const gStartX = artboardX + gradientDrag.startX * zoom;
      const gStartY = artboardY + gradientDrag.startY * zoom;
      const gEndX = artboardX + gradientDrag.endX * zoom;
      const gEndY = artboardY + gradientDrag.endY * zoom;

      const colors = gradientSettings.reverse
        ? [...gradientSettings.colors].reverse()
        : gradientSettings.colors;

      const minX = Math.min(gStartX, gEndX);
      const minY = Math.min(gStartY, gEndY);
      const maxX = Math.max(gStartX, gEndX);
      const maxY = Math.max(gStartY, gEndY);
      const previewWidth = Math.max(maxX - minX, 50);
      const previewHeight = Math.max(maxY - minY, 50);

      let gradient: CanvasGradient;
      if (gradientSettings.type === 'radial') {
        const centerX = (gStartX + gEndX) / 2;
        const centerY = (gStartY + gEndY) / 2;
        const radius = Math.sqrt(previewWidth ** 2 + previewHeight ** 2) / 2;
        gradient = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, radius);
      } else {
        gradient = ctx.createLinearGradient(gStartX, gStartY, gEndX, gEndY);
      }

      colors.forEach((color, i) => {
        gradient.addColorStop(i / Math.max(colors.length - 1, 1), color);
      });

      ctx.fillStyle = gradient;
      ctx.globalAlpha = gradientSettings.opacity;
      ctx.fillRect(minX, minY, previewWidth, previewHeight);

      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(gStartX, gStartY);
      ctx.lineTo(gEndX, gEndY);
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(gStartX, gStartY, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(gEndX, gEndY, 4, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    }

    if (smartGuides.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);

      smartGuides.forEach((guide) => {
        ctx.beginPath();
        if (guide.type === 'vertical') {
          ctx.moveTo(artboardX + guide.position * zoom, artboardY + guide.start * zoom);
          ctx.lineTo(artboardX + guide.position * zoom, artboardY + guide.end * zoom);
        } else {
          ctx.moveTo(artboardX + guide.start * zoom, artboardY + guide.position * zoom);
          ctx.lineTo(artboardX + guide.end * zoom, artboardY + guide.position * zoom);
        }
        ctx.stroke();
      });

      ctx.restore();
    }

    if (isMarqueeSelecting && marqueeRect) {
      ctx.save();
      ctx.fillStyle = 'rgba(34, 197, 94, 0.1)';
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);

      const mx = artboardX + marqueeRect.x * zoom;
      const my = artboardY + marqueeRect.y * zoom;
      const mw = marqueeRect.width * zoom;
      const mh = marqueeRect.height * zoom;

      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeRect(mx, my, mw, mh);
      ctx.restore();
    }

    // Active pixel selection (marching ants) + in-progress lasso path. Drawn in
    // artboard space; dashes/line-width divided by zoom to stay screen-constant.
    if (activeSelection || lassoDraftRef.current) {
      ctx.save();
      ctx.translate(artboardX, artboardY);
      ctx.scale(zoom, zoom);
      ctx.lineWidth = 1 / zoom;
      if (activeSelection) {
        const p = selectionToPath2D(activeSelection);
        const off = marchingOffsetRef.current / zoom;
        ctx.setLineDash([4 / zoom, 4 / zoom]);
        ctx.lineDashOffset = -off;
        ctx.strokeStyle = 'rgba(0,0,0,0.9)';
        ctx.stroke(p);
        ctx.lineDashOffset = -off + 4 / zoom;
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.stroke(p);
      }
      if (lassoDraftRef.current && lassoDraftRef.current.length > 1) {
        const pts = lassoDraftRef.current;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.setLineDash([4 / zoom, 4 / zoom]);
        ctx.lineDashOffset = 0;
        ctx.strokeStyle = '#22c55e';
        ctx.stroke();
      }
      ctx.restore();
    }

    if (crop.isActive && crop.layerId && crop.cropRect) {
      const cropLayer = project.layers[crop.layerId];
      if (cropLayer) {
        const { x: layerX, y: layerY, width: layerW, height: layerH } = cropLayer.transform;
        const { x: cropX, y: cropY, width: cropW, height: cropH } = crop.cropRect;

        ctx.save();

        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.fillRect(
          artboardX + layerX * zoom,
          artboardY + layerY * zoom,
          layerW * zoom,
          cropY * zoom
        );
        ctx.fillRect(
          artboardX + layerX * zoom,
          artboardY + (layerY + cropY + cropH) * zoom,
          layerW * zoom,
          (layerH - cropY - cropH) * zoom
        );
        ctx.fillRect(
          artboardX + layerX * zoom,
          artboardY + (layerY + cropY) * zoom,
          cropX * zoom,
          cropH * zoom
        );
        ctx.fillRect(
          artboardX + (layerX + cropX + cropW) * zoom,
          artboardY + (layerY + cropY) * zoom,
          (layerW - cropX - cropW) * zoom,
          cropH * zoom
        );

        const cX = artboardX + (layerX + cropX) * zoom;
        const cY = artboardY + (layerY + cropY) * zoom;
        const cW = cropW * zoom;
        const cH = cropH * zoom;

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.strokeRect(cX, cY, cW, cH);

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
        ctx.lineWidth = 1;
        for (let i = 1; i < 3; i++) {
          ctx.beginPath();
          ctx.moveTo(cX + (cW * i) / 3, cY);
          ctx.lineTo(cX + (cW * i) / 3, cY + cH);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(cX, cY + (cH * i) / 3);
          ctx.lineTo(cX + cW, cY + (cH * i) / 3);
          ctx.stroke();
        }

        const handleSize = 10;
        const handlePositions = [
          { x: cX, y: cY },
          { x: cX + cW / 2, y: cY },
          { x: cX + cW, y: cY },
          { x: cX + cW, y: cY + cH / 2 },
          { x: cX + cW, y: cY + cH },
          { x: cX + cW / 2, y: cY + cH },
          { x: cX, y: cY + cH },
          { x: cX, y: cY + cH / 2 },
        ];

        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 1;
        handlePositions.forEach((h) => {
          ctx.fillRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize);
          ctx.strokeRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize);
        });

        ctx.restore();
      }
    }

    ctx.restore();
  }, [artboard, project, zoom, panX, panY, selectedLayerIds, showGrid, gridSize, crop, smartGuides, drawing, penSettings, brushSettings, activeTool, isMarqueeSelecting, marqueeRect, activeSelection]);

  const scheduleRender = useCallback(() => {
    if (renderScheduledRef.current) return;
    renderScheduledRef.current = true;

    requestAnimationFrame(() => {
      // finally: a throw inside render() used to leave the "already scheduled"
      // flag stuck on, so every later scheduleRender() bailed out and the canvas
      // never repainted again — one bad frame froze the whole editor.
      try {
        render();
      } finally {
        renderScheduledRef.current = false;
      }
    });
  }, [render]);

  const forceRender = useCallback(() => {
    forceRenderRef.current = true;
    scheduleRender();
  }, [scheduleRender]);

  useEffect(() => {
    scheduleRender();
  }, [scheduleRender]);

  // Invalidate raster buffers whose pixels changed UNDERNEATH us (undo, redo,
  // generative fill, relink…) so a stale buffer can never linger. A buffer whose
  // token still matches its layer's live asset is kept: it already holds exactly
  // those pixels, so the next stroke can start from it INSTANTLY instead of
  // waiting on a multi-MB PNG decode (during which strokes used to be dropped).
  useEffect(() => {
    const proj = useProjectStore.getState().project;
    for (const layerId of Array.from(rasterBuffers.keys())) {
      const layer = proj?.layers[layerId];
      const asset =
        layer?.type === 'image' ? proj?.assets[(layer as ImageLayer).sourceId] : undefined;
      const live = assetSrc(asset);
      if (!live || rasterBufferTokens.get(layerId) !== live) {
        rasterBuffers.delete(layerId);
        rasterBufferTokens.delete(layerId);
      }
    }
    renderCallback?.(); // redraw from the now-current assets
  }, [project?.updatedAt]);

  useEffect(() => {
    renderCallback = forceRender;
    // An image may have finished decoding while no canvas was listening. Without
    // this, nothing would ever ask for that repaint and the layer stayed on
    // "Loading…" until an unrelated edit happened to trigger a render.
    if (renderRequestedWhileUnmounted) {
      renderRequestedWhileUnmounted = false;
      forceRender();
    }
    return () => {
      // Only clear if it's still ours — a remount installs the new callback
      // BEFORE the old one's cleanup runs, and blindly nulling would drop it.
      if (renderCallback === forceRender) renderCallback = null;
    };
  }, [forceRender]);

  useEffect(() => {
    const handleResize = () => {
      forceRender();
      if (containerRef.current) {
        setContainerSize({
          width: containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        });
      }
    };

    // Observe the CONTAINER, not just the window.
    //
    // The canvas keeps two sizes: its CSS size (100% of this container) and its
    // backing-store size (`canvas.width/height`, set during render). They must
    // agree, or the browser scales the bitmap to fit — the artwork visibly
    // stretches or shrinks while the zoom level has not changed at all.
    //
    // Dragging the left assets panel, collapsing the right column, or resizing
    // the agent chat all change this container's width WITHOUT firing a window
    // resize event. So the CSS size changed instantly, the backing store did
    // not, and the preview rescaled — which is exactly what it looked like.
    // A ResizeObserver catches every one of those, from either side.
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => handleResize())
      : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);

    // Window resize is still needed: it covers the browser window itself, and
    // it is what the theme relay dispatches to force a repaint.
    window.addEventListener('resize', handleResize);
    handleResize();

    // Repaint when a WEBFONT finishes loading.
    //
    // Google Fonts arrive asynchronously. The canvas draws text with
    // `ctx.font = "... 'Anton'"`, so a layer created before its family landed is
    // painted in the FALLBACK — and nothing ever redraws it, so the artwork
    // silently keeps the wrong typeface. Asking for Anton and getting a serif is
    // exactly the failure a design tool cannot have, and it hits the font picker
    // as much as the agent.
    const onFontsLoaded = () => forceRender();
    try { document.fonts?.addEventListener?.('loadingdone', onFontsLoaded); } catch { /* older browser */ }

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', handleResize);
      try { document.fonts?.removeEventListener?.('loadingdone', onFontsLoaded); } catch { /* noop */ }
    };
  }, [forceRender]);

  /**
   * THE ARTWORK DOES NOT MOVE WHEN THE CHROME DOES.
   *
   * The artboard is drawn at `canvas.width / 2 + panX`, i.e. anchored to the
   * CENTRE of this canvas element. Centring is right until the element changes
   * size: collapse the left column and the canvas gains ~244px on its left, so
   * its centre — and the artwork with it — slides ~122px across the screen. The
   * user put a panel away and their picture jumped. The same happened on every
   * panel drag, and again when the agent chat outside the iframe was collapsed
   * and gave this whole editor more room.
   *
   * So: cancel the centre's movement in the pan. The canvas really does get
   * bigger, the artwork stays under exactly the pixel it was under, and the
   * space that appeared shows more of the workspace — which is what the user
   * asked for by closing the panel.
   *
   * This is the rule BlockSuite already applies on the board (its viewport pins
   * the top-left model coordinate across a resize), so all three editors now
   * behave the same way.
   *
   * Read through `getState()` rather than closing over `panX`/`panY`: the
   * observer must not be re-attached on every pan, or it would re-baseline
   * mid-drag and lose the shift it exists to catch.
   *
   * AND DRAW IMMEDIATELY. Correcting the pan and leaving the redraw to the
   * usual path — React re-render, then a `requestAnimationFrame` — put the
   * corrected picture two frames late, so the artwork visibly jumped 250px and
   * came back. A ResizeObserver callback runs after layout and BEFORE the
   * frame is painted, so drawing here means the only picture ever shown is the
   * right one. `render` reads the pan live (see its head) precisely so this
   * call sees the value set on the line above.
   */
  useCenterShift(canvasRef, (dx, dy) => {
    const s = useUIStore.getState();
    s.setPan(s.panX - dx, s.panY - dy);
    render();
  });

  /**
   * THE OUTER FRAME MOVING, which useCenterShift above cannot see.
   *
   * It corrects for the canvas container moving WITHIN this document, which is
   * right when a panel inside the editor collapses. The studio shell collapsing
   * the agent chat is the other case: it moves this iframe's LEFT edge, and
   * from inside the frame the left edge is always 0 — only the width changes —
   * so the inner measurement reads the movement with the wrong sign. Only the
   * parent can see it, so the parent posts the delta and this applies it.
   */
  useEffect(() => onPaneShift((dx) => {
    const s = useUIStore.getState();
    s.setPan(s.panX - dx, s.panY);
    render();
  }), [render]);

  useEffect(() => {
    if (!project) return;
    const currentLayerIds = new Set(Object.keys(project.layers));
    clearLayerCache(currentLayerIds);
  }, [project?.layers]);

  const screenToCanvas = useCallback(
    (screenX: number, screenY: number) => {
      const canvas = canvasRef.current;
      if (!canvas || !artboard) return { x: 0, y: 0 };

      const rect = canvas.getBoundingClientRect();
      const canvasX = screenX - rect.left;
      const canvasY = screenY - rect.top;

      const centerX = canvas.width / 2 + panX;
      const centerY = canvas.height / 2 + panY;
      const artboardX = centerX - (artboard.size.width * zoom) / 2;
      const artboardY = centerY - (artboard.size.height * zoom) / 2;

      return {
        x: (canvasX - artboardX) / zoom,
        y: (canvasY - artboardY) / zoom,
      };
    },
    [artboard, zoom, panX, panY]
  );

  const findLayerAtPoint = useCallback(
    (x: number, y: number): string | null => {
      if (!artboard || !project) return null;

      // Hit-test for the topmost LEAF layer at (x,y). Groups are descended into
      // and never returned — a canvas click selects the actual layer, NOT its
      // parent group (groups are only selectable from the Layers panel). Children
      // are stored group-local, so accumulate each group's offset (ox/oy).
      const hit = (layerId: string, ox: number, oy: number): string | null => {
        const layer = project.layers[layerId];
        if (!layer || !layer.visible || layer.locked) return null;
        if (layer.type === 'group') {
          const g = layer as GroupLayer;
          const cox = ox + g.transform.x;
          const coy = oy + g.transform.y;
          // childIds are top-first → return the first (topmost) descendant hit.
          for (const childId of g.childIds) {
            const r = hit(childId, cox, coy);
            if (r) return r;
          }
          return null;
        }
        const t = layer.transform;
        const lx = ox + t.x, ly = oy + t.y;
        if (x >= lx && x <= lx + t.width && y >= ly && y <= ly + t.height) return layerId;
        return null;
      };

      for (const layerId of artboard.layerIds) {
        const r = hit(layerId, 0, 0);
        if (r) return r;
      }
      return null;
    },
    [artboard, project]
  );

  // ── Pixel-selection helpers (marquee / lasso / magic wand) ────────────────
  // All selections live in ARTBOARD coordinates so marching-ants rendering and
  // edit-gating share one space. Committed selection = useSelectionStore.active.
  const commitSelectionShape = useCallback(
    (sel: Selection) => {
      const store = useSelectionStore.getState();
      const final = store.active && store.mode !== 'new'
        ? combineSelections(store.active, sel, store.mode)
        : sel;
      store.setActiveSelection(final);
      scheduleRender();
    },
    [scheduleRender]
  );

  const commitMarqueeSelection = useCallback(
    (rect: { x: number; y: number; width: number; height: number }, ellipse: boolean) => {
      // A click with no real drag (incl. clicking empty space around the image)
      // DESELECTS, like Photoshop — clear any active selection.
      if (rect.width < 3 && rect.height < 3) {
        useSelectionStore.getState().clearSelection();
        return;
      }
      if (rect.width < 1 || rect.height < 1) return;
      commitSelectionShape({
        id: `sel-${Date.now()}`,
        type: ellipse ? 'elliptical' : 'rectangular',
        bounds: rect,
        path: [
          { x: rect.x, y: rect.y },
          { x: rect.x + rect.width, y: rect.y },
          { x: rect.x + rect.width, y: rect.y + rect.height },
          { x: rect.x, y: rect.y + rect.height },
        ],
        feather: 0,
        antiAlias: true,
        opacity: 1,
      });
    },
    [commitSelectionShape]
  );

  const commitLassoSelection = useCallback(
    (points: { x: number; y: number }[]) => {
      // A click / tiny loop deselects (Photoshop), incl. clicking empty space.
      if (points.length < 3) {
        useSelectionStore.getState().clearSelection();
        return;
      }
      const b = boundsFromPath(points);
      if (b.width < 3 && b.height < 3) {
        useSelectionStore.getState().clearSelection();
        return;
      }
      commitSelectionShape({
        id: `sel-${Date.now()}`,
        type: 'lasso',
        bounds: b,
        path: points,
        feather: 0,
        antiAlias: true,
        opacity: 1,
      });
    },
    [commitSelectionShape]
  );

  // Rasterize an image layer to ImageData (prefers its live raster buffer).
  const layerToImageData = useCallback(
    (layer: ImageLayer): { data: ImageData; w: number; h: number } | null => {
      const buf = rasterBuffers.get(layer.id);
      if (buf) {
        const c = (buf as OffscreenCanvas).getContext('2d', { willReadFrequently: true }) as
          | OffscreenCanvasRenderingContext2D | null;
        if (c) return { data: c.getImageData(0, 0, buf.width, buf.height), w: buf.width, h: buf.height };
      }
      const asset = project?.assets[layer.sourceId];
      const img = getCachedImage(assetSrc(asset));
      if (!img || !img.complete || img.naturalWidth === 0) return null;
      const oc = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const c = oc.getContext('2d', { willReadFrequently: true });
      if (!c) return null;
      c.drawImage(img, 0, 0);
      return { data: c.getImageData(0, 0, oc.width, oc.height), w: oc.width, h: oc.height };
    },
    [project]
  );

  const magicWandSelect = useCallback(
    (x: number, y: number) => {
      if (!project) return;
      const layerId = findLayerAtPoint(x, y);
      // Clicking empty space around the image deselects (Photoshop).
      if (!layerId) { useSelectionStore.getState().clearSelection(); return; }
      const layer = project.layers[layerId];
      if (layer?.type !== 'image') return;
      const il = layer as ImageLayer;
      const t = il.transform;
      const res = layerToImageData(il);
      if (!res) return;
      const px = Math.floor(((x - t.x) / t.width) * res.w);
      const py = Math.floor(((y - t.y) / t.height) * res.h);
      if (px < 0 || py < 0 || px >= res.w || py >= res.h) return;
      const store = useSelectionStore.getState();
      const prevActive = store.active;
      const prevMode = store.mode;
      // selectByColor works in image-pixel coords; run it un-combined, then map
      // the result to artboard coords and combine with the existing selection.
      store.setSelectionMode('new');
      store.selectByColor(res.data, px, py, store.magicWandOptions);
      const wand = useSelectionStore.getState().active;
      store.setSelectionMode(prevMode);
      if (!wand || wand.path.length < 3) { store.setActiveSelection(prevActive); return; }
      const toArt = (p: { x: number; y: number }) => ({
        x: t.x + (p.x / res.w) * t.width,
        y: t.y + (p.y / res.h) * t.height,
      });
      const artPath = wand.path.map(toArt);
      const artSel: Selection = { ...wand, path: artPath, bounds: boundsFromPath(artPath) };
      const final = prevActive && prevMode !== 'new'
        ? combineSelections(prevActive, artSel, prevMode)
        : artSel;
      store.setActiveSelection(final);
      scheduleRender();
    },
    [project, findLayerAtPoint, layerToImageData, scheduleRender]
  );

  const getHandleAtPoint = useCallback(
    (canvasX: number, canvasY: number): { handle: ResizeHandle | 'rotate'; layerId: string } | null => {
      if (!artboard || !project || selectedLayerIds.length !== 1) return null;

      const canvas = canvasRef.current;
      if (!canvas) return null;

      const layerId = selectedLayerIds[0];
      const layer = project.layers[layerId];
      if (!layer) return null;

      const { x, y, width, height, rotation } = layer.transform;

      const centerX = canvas.width / 2 + panX;
      const centerY = canvas.height / 2 + panY;
      const artboardX = centerX - (artboard.size.width * zoom) / 2;
      const artboardY = centerY - (artboard.size.height * zoom) / 2;

      const layerCenterX = artboardX + (x + width / 2) * zoom;
      const layerCenterY = artboardY + (y + height / 2) * zoom;

      const rad = -(rotation * Math.PI) / 180;
      const dx = canvasX - layerCenterX;
      const dy = canvasY - layerCenterY;
      const localX = dx * Math.cos(rad) - dy * Math.sin(rad);
      const localY = dx * Math.sin(rad) + dy * Math.cos(rad);

      const halfW = (width * zoom) / 2;
      const halfH = (height * zoom) / 2;
      const threshold = HANDLE_SIZE + 4;

      const rotHandleY = -halfH - ROTATION_HANDLE_DISTANCE;
      if (Math.abs(localX) < threshold && Math.abs(localY - rotHandleY) < threshold) {
        return { handle: 'rotate', layerId };
      }

      const handlePositions: { handle: ResizeHandle; x: number; y: number }[] = [
        { handle: 'nw', x: -halfW, y: -halfH },
        { handle: 'n', x: 0, y: -halfH },
        { handle: 'ne', x: halfW, y: -halfH },
        { handle: 'e', x: halfW, y: 0 },
        { handle: 'se', x: halfW, y: halfH },
        { handle: 's', x: 0, y: halfH },
        { handle: 'sw', x: -halfW, y: halfH },
        { handle: 'w', x: -halfW, y: 0 },
      ];

      for (const pos of handlePositions) {
        if (Math.abs(localX - pos.x) < threshold && Math.abs(localY - pos.y) < threshold) {
          return { handle: pos.handle, layerId };
        }
      }

      return null;
    },
    [artboard, project, selectedLayerIds, zoom, panX, panY]
  );

  const getCursorForHandle = (handle: ResizeHandle | 'rotate' | null): string => {
    if (!handle) return 'default';
    if (handle === 'rotate') return 'crosshair';

    const cursors: Record<ResizeHandle, string> = {
      'nw': 'nwse-resize',
      'n': 'ns-resize',
      'ne': 'nesw-resize',
      'e': 'ew-resize',
      'se': 'nwse-resize',
      's': 'ns-resize',
      'sw': 'nesw-resize',
      'w': 'ew-resize',
    };

    return cursors[handle] || 'default';
  };

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      // Right-click is handled entirely by onContextMenu. Running the tool logic
      // here would start a 0-size marquee whose mouse-up DESELECTS — wiping the
      // pixel selection the user is about to right-click → Generative Fill on.
      if (e.button === 2) return;

      const rect = canvas.getBoundingClientRect();
      const canvasX = e.clientX - rect.left;
      const canvasY = e.clientY - rect.top;
      const { x, y } = screenToCanvas(e.clientX, e.clientY);

      if (activeTool === 'hand' || e.button === 1) {
        startDrag('pan', e.clientX, e.clientY);
        return;
      }

      // Painting/drawing only happens ON the artboard — clicking in the gray
      // pasteboard around it does nothing (Photoshop). Pan/zoom/select still work
      // everywhere; this only blocks STARTING a paint/draw stroke off-canvas.
      const onCanvas = !!artboard && x >= 0 && y >= 0 && x <= artboard.size.width && y <= artboard.size.height;
      const CANVAS_BOUND_TOOLS = [
        'brush', 'eraser', 'clone-stamp', 'healing-brush', 'spot-healing',
        'dodge', 'burn', 'sponge', 'smudge', 'blur', 'sharpen', 'paint-bucket', 'gradient', 'pen',
      ];
      if (!onCanvas && CANVAS_BOUND_TOOLS.includes(activeTool as string)) return;

      if (activeTool === 'pen') {
        startDrawing({ x, y });
        return;
      }

      if (activeTool === 'marquee-rect' || activeTool === 'marquee-ellipse') {
        deselectToDraw();
        startMarqueeSelect(x, y);
        startDrag('marquee', e.clientX, e.clientY);
        return;
      }

      if (activeTool === 'lasso' || activeTool === 'lasso-polygon') {
        // Freehand lasso: collect the path while the button is held; commit on
        // mouse-up. (Polygon falls back to freehand for now.)
        deselectToDraw();
        lassoDraftRef.current = [{ x, y }];
        return;
      }

      if (activeTool === 'magic-wand') {
        deselectToDraw();
        magicWandSelect(x, y);
        return;
      }

      if (activeTool === 'free-transform' || activeTool === 'warp' || activeTool === 'perspective' || activeTool === 'liquify') {
        const handleHit = getHandleAtPoint(canvasX, canvasY);
        if (handleHit) {
          const layer = project?.layers[handleHit.layerId];
          if (layer) {
            initialTransformRef.current = {
              x: layer.transform.x,
              y: layer.transform.y,
              width: layer.transform.width,
              height: layer.transform.height,
              rotation: layer.transform.rotation,
            };
            if (handleHit.handle === 'rotate') {
              startDrag('rotate', e.clientX, e.clientY);
            } else {
              setActiveResizeHandle(handleHit.handle);
              startDrag('resize', e.clientX, e.clientY);
            }
            return;
          }
        }

        const layerId = findLayerAtPoint(x, y);
        if (layerId) {
          if (!selectedLayerIds.includes(layerId)) {
            selectLayer(layerId);
          }
          startDrag('move', e.clientX, e.clientY);
        }
        return;
      }

      // ERASER only: clicking a DIFFERENT layer leaves mask mode so you can erase
      // that layer's pixels. The BRUSH always paints the active mask (below), so a
      // canvas click must NOT drop mask mode — that was the bug where painting near
      // the layer's edge selected the background artwork and made a new layer.
      if (activeTool === 'eraser' && maskEditLayerId) {
        const hit = findLayerAtPoint(x, y);
        if (hit && hit !== maskEditLayerId) setMaskEditLayerId(null);
      }

      // Paint-on-mask: when a layer's MASK is the active edit target (its mask
      // thumbnail was clicked), the brush ALWAYS paints onto that mask — anywhere
      // on the canvas, even outside the layer's box or over other layers, exactly
      // like Photoshop. It is grayscale (black hides, white reveals). We return
      // unconditionally so a mask-mode click can never fall through to selecting
      // another layer or starting a brand-new drawing layer.
      if (activeTool === 'brush' && maskEditLayerId && project) {
        const layer = project.layers[maskEditLayerId];
        if (layer?.type === 'image' && layer.mask?.data) {
          const W = Math.max(1, Math.round(layer.transform.width));
          const H = Math.max(1, Math.round(layer.transform.height));
          const maskImg = getCachedImage(layer.mask.data);
          if (maskImg && maskImg.complete) {
            const buf = new OffscreenCanvas(W, H);
            const bctx = buf.getContext('2d', { willReadFrequently: true });
            if (bctx) {
              bctx.drawImage(maskImg, 0, 0, W, H);
              paintCanvasRef.current = buf;
              paintLayerIdRef.current = layer.id;
              paintingMaskRef.current = true;
              origPaintRef.current = snapshotCanvas(buf);
              const localX = x - layer.transform.x;
              const localY = y - layer.transform.y;
              brushAnchorRef.current = { x: localX, y: localY };
              const tool = new BrushTool({
                size: brushSettings.size,
                hardness: brushSettings.hardness,
                opacity: brushSettings.opacity,
                flow: brushSettings.flow,
                color: colorToGrayHex(brushSettings.color),
                blendMode: 'normal',
              });
              tool.setCanvas(buf);
              tool.startStroke(localX, localY, 1);
              brushToolRef.current = tool;
              if (!selectedLayerIds.includes(layer.id)) selectLayer(layer.id);
              startDrag('paint', e.clientX, e.clientY);
            }
          }
        }
        // Mask is the active target: never create a new layer / select another.
        return;
      }

      if (activeTool === 'brush') {
        const layerId = findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first: never blocks on a decode, so a stroke started right
              // after the previous one commits is no longer dropped.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, width: bw, height: bh } = painted;
                {
                  paintCanvasRef.current = tempCanvas;
                  paintLayerIdRef.current = layerId;
                  origPaintRef.current = snapshotCanvas(tempCanvas);

                  const localX = (x - layer.transform.x) * (bw / layer.transform.width);
                  const localY = (y - layer.transform.y) * (bh / layer.transform.height);
                  brushAnchorRef.current = { x: localX, y: localY };

                  const tool = new BrushTool({
                    size: brushSettings.size * (bw / layer.transform.width),
                    hardness: brushSettings.hardness,
                    opacity: brushSettings.opacity,
                    flow: brushSettings.flow,
                    color: brushSettings.color,
                    blendMode: brushSettings.blendMode,
                  });
                  tool.setCanvas(tempCanvas);
                  tool.startStroke(localX, localY, 1);
                  brushToolRef.current = tool;

                  if (!selectedLayerIds.includes(layerId)) {
                    selectLayer(layerId);
                  }
                  startDrag('paint', e.clientX, e.clientY);
                }
              }
            }
          }
        } else {
          startDrawing({ x, y });
        }
        return;
      }

      if (activeTool === 'eraser') {
        const layerId = findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first: never blocks on a decode, so a stroke started right
              // after the previous one commits is no longer dropped.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, width: bw, height: bh } = painted;
                {
                  paintCanvasRef.current = tempCanvas;
                  paintLayerIdRef.current = layerId;
                  origPaintRef.current = snapshotCanvas(tempCanvas);

                  const localX = (x - layer.transform.x) * (bw / layer.transform.width);
                  const localY = (y - layer.transform.y) * (bh / layer.transform.height);

                  const tool = new EraserTool({
                    size: eraserSettings.size * (bw / layer.transform.width),
                    hardness: eraserSettings.hardness,
                    opacity: eraserSettings.opacity,
                    flow: eraserSettings.flow,
                    mode: eraserSettings.mode,
                    spacing: 25,
                    sizeDynamics: { ...DEFAULT_BRUSH_DYNAMICS },
                    opacityDynamics: { ...DEFAULT_BRUSH_DYNAMICS },
                    flowDynamics: { ...DEFAULT_BRUSH_DYNAMICS },
                  });
                  tool.startErase(localX, localY, 1);
                  eraserToolRef.current = tool;

                  if (!selectedLayerIds.includes(layerId)) {
                    selectLayer(layerId);
                  }
                  startDrag('paint', e.clientX, e.clientY);
                }
              }
            }
          }
        }
        return;
      }

      if (activeTool === 'gradient') {
        setGradientDrag({
          startX: x,
          startY: y,
          endX: x,
          endY: y,
          layerId: selectedLayerIds[0] ?? '',
        });
        startDrag('paint', e.clientX, e.clientY);
        return;
      }

      if (activeTool === 'paint-bucket') {
        const layerId = findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first (see createPaintBuffer) — a fill right after a stroke
              // must not wait on the committed dataUrl to finish decoding.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, ctx: tempCtx, width: bw, height: bh } = painted;
                const localX = x - layer.transform.x;
                const localY = y - layer.transform.y;
                const scaleX = bw / layer.transform.width;
                const scaleY = bh / layer.transform.height;
                const imgX = Math.floor(localX * scaleX);
                const imgY = Math.floor(localY * scaleY);
                {
                  const imageData = tempCtx.getImageData(0, 0, tempCanvas.width, tempCanvas.height);

                  const fillOptions: FloodFillOptions = {
                    tolerance: paintBucketSettings.tolerance,
                    contiguous: paintBucketSettings.contiguous,
                    antiAlias: paintBucketSettings.antiAlias,
                    opacity: paintBucketSettings.opacity,
                  };

                  const filledData = floodFill(imageData, imgX, imgY, paintBucketSettings.color, fillOptions);
                  tempCtx.putImageData(filledData, 0, 0);

                  // Phase 2: persist the fill into the layer's raster buffer and
                  // update its existing asset in place (no new "filled-*" asset).
                  const sourceId = imageLayer.sourceId;
                  // OffscreenCanvas has no toDataURL — blit to a real canvas.
                  const outCanvas = document.createElement('canvas');
                  outCanvas.width = tempCanvas.width;
                  outCanvas.height = tempCanvas.height;
                  outCanvas.getContext('2d')?.drawImage(tempCanvas, 0, 0);
                  const dataUrl = outCanvas.toDataURL('image/png');
                  // Token the buffer with the pixels it now represents so the
                  // invalidation pass keeps it (see rasterBufferTokens).
                  setRasterBuffer(layerId, tempCanvas, dataUrl);
                  if (asset?.blobUrl?.startsWith('blob:')) {
                    URL.revokeObjectURL(asset.blobUrl);
                  }
                  useProjectStore.getState().commitRasterEdit(sourceId, {
                    id: sourceId,
                    name: asset && 'name' in asset ? (asset as { name?: string }).name ?? (imageLayer.name || 'Image') : (imageLayer.name || 'Image'),
                    type: 'image',
                    mimeType: 'image/png',
                    size: dataUrl.length,
                    width: tempCanvas.width,
                    height: tempCanvas.height,
                    thumbnailUrl: dataUrl,
                    dataUrl,
                  }, 'Fill');
                  getCachedImage(dataUrl); // warm cache for the next edit's guard
                  forceRender();
                }
              }
            }
          } else if (layer?.type === 'shape') {
            updateLayer(layerId, {
              shapeStyle: {
                ...(layer as ShapeLayer).shapeStyle,
                fill: paintBucketSettings.color,
                fillOpacity: paintBucketSettings.opacity,
              },
            } as Partial<ShapeLayer>);
          }
        }
        return;
      }

      if (activeTool === 'smudge' || activeTool === 'blur' || activeTool === 'sharpen') {
        const layerId = findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first: never blocks on a decode, so a stroke started right
              // after the previous one commits is no longer dropped.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, width: bw, height: bh } = painted;
                {
                  paintCanvasRef.current = tempCanvas;
                  paintLayerIdRef.current = layerId;

                  const localX = (x - layer.transform.x) * (bw / layer.transform.width);
                  const localY = (y - layer.transform.y) * (bh / layer.transform.height);

                  if (activeTool === 'smudge') {
                    const tool = new SmudgeTool({
                      size: smudgeSettings.size * (bw / layer.transform.width),
                      hardness: 50,
                      strength: smudgeSettings.strength,
                      fingerPainting: smudgeSettings.fingerPainting,
                      sampleAllLayers: smudgeSettings.sampleAllLayers,
                      fingerColor: brushSettings.color,
                    });
                    tool.setCanvas(tempCanvas);
                    tool.startStroke(localX, localY, 1);
                    smudgeToolRef.current = tool;
                    blurSharpenToolRef.current = null;
                  } else {
                    const tool = new BlurSharpenTool({
                      size: blurSharpenSettings.size * (bw / layer.transform.width),
                      hardness: 50,
                      strength: blurSharpenSettings.strength,
                      mode: activeTool === 'blur' ? 'blur' : 'sharpen',
                      sampleAllLayers: blurSharpenSettings.sampleAllLayers,
                    });
                    tool.setCanvas(tempCanvas);
                    tool.startStroke(localX, localY, 1);
                    blurSharpenToolRef.current = tool;
                    smudgeToolRef.current = null;
                  }

                  if (!selectedLayerIds.includes(layerId)) {
                    selectLayer(layerId);
                  }
                  startDrag('paint', e.clientX, e.clientY);
                }
              }
            }
          }
        }
        return;
      }

      if (activeTool === 'dodge' || activeTool === 'burn' || activeTool === 'sponge' || activeTool === 'spot-healing') {
        const layerId = findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first: never blocks on a decode, so a stroke started right
              // after the previous one commits is no longer dropped.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, ctx: tempCtx, width: bw, height: bh } = painted;
                {
                  paintCanvasRef.current = tempCanvas;
                  paintLayerIdRef.current = layerId;

                  const localX = (x - layer.transform.x) * (bw / layer.transform.width);
                  const localY = (y - layer.transform.y) * (bh / layer.transform.height);

                  if (activeTool === 'dodge' || activeTool === 'burn') {
                    const tool = new DodgeBurnTool({
                      size: dodgeBurnSettings.size * (bw / layer.transform.width),
                      type: activeTool,
                      range: dodgeBurnSettings.range,
                      exposure: dodgeBurnSettings.exposure,
                    });
                    tool.setCanvas(tempCanvas);
                    tool.startStroke(localX, localY, 1);
                    tool.apply(tempCtx, localX, localY, 1);
                    dodgeBurnToolRef.current = tool;
                  } else if (activeTool === 'sponge') {
                    const tool = new SpongeTool({
                      size: spongeSettings.size * (bw / layer.transform.width),
                      mode: spongeSettings.mode,
                      flow: spongeSettings.flow,
                    });
                    tool.setCanvas(tempCanvas);
                    tool.startStroke(localX, localY, 1);
                    tool.apply(tempCtx, localX, localY, 1);
                    spongeToolRef.current = tool;
                  } else if (activeTool === 'spot-healing') {
                    const tool = new SpotHealingTool({
                      size: spotHealingSettings.size * (bw / layer.transform.width),
                      type: spotHealingSettings.type,
                      sampleAllLayers: spotHealingSettings.sampleAllLayers,
                    });
                    tool.setCanvas(tempCanvas);
                    tool.heal(tempCtx, localX, localY);
                    spotHealingToolRef.current = tool;
                  }

                  if (!selectedLayerIds.includes(layerId)) {
                    selectLayer(layerId);
                  }
                  startDrag('paint', e.clientX, e.clientY);
                }
              }
            }
          }
        }
        return;
      }

      if (activeTool === 'clone-stamp' || activeTool === 'healing-brush') {
        // Photoshop clones on the ACTIVE layer — use the selected image layer if
        // there is one, so a transparent layer on top doesn't swallow the stroke.
        const selId = selectedLayerIds[0];
        const layerId = (selId && project?.layers[selId]?.type === 'image') ? selId : findLayerAtPoint(x, y);
        if (layerId && project) {
          const layer = project.layers[layerId];
          if (layer?.type === 'image') {
            const imageLayer = layer as ImageLayer;
            const asset = project.assets[imageLayer.sourceId];
            const src = assetSrc(asset);
            if (src) {
              // Buffer-first: never blocks on a decode, so a stroke started right
              // after the previous one commits is no longer dropped.
              const painted = createPaintBuffer(layerId, src);
              if (painted) {
                const { canvas: tempCanvas, ctx: tempCtx, width: bw, height: bh } = painted;
                {
                  paintCanvasRef.current = tempCanvas;
                  paintLayerIdRef.current = layerId;

                  const localX = (x - layer.transform.x) * (bw / layer.transform.width);
                  const localY = (y - layer.transform.y) * (bh / layer.transform.height);

                  if (e.altKey) {
                    if (activeTool === 'clone-stamp') {
                      if (!cloneStampToolRef.current) {
                        cloneStampToolRef.current = new CloneStampTool({
                          size: cloneStampSettings.size * (bw / layer.transform.width),
                          hardness: cloneStampSettings.hardness,
                          opacity: cloneStampSettings.opacity,
                          flow: cloneStampSettings.flow,
                          aligned: cloneStampSettings.aligned,
                        });
                      }
                      cloneStampToolRef.current.setSourceCanvas(tempCanvas);
                      cloneStampToolRef.current.setSource(localX, localY, layerId);
                    } else {
                      if (!healingBrushToolRef.current) {
                        healingBrushToolRef.current = new HealingBrushTool({
                          size: healingBrushSettings.size * (bw / layer.transform.width),
                          hardness: healingBrushSettings.hardness,
                          aligned: healingBrushSettings.aligned,
                        });
                      }
                      healingBrushToolRef.current.setCanvases(tempCanvas, tempCanvas);
                      healingBrushToolRef.current.setSource(localX, localY, layerId);
                    }
                    return;
                  }

                  if (activeTool === 'clone-stamp' && cloneStampToolRef.current?.hasSource()) {
                    cloneStampToolRef.current.updateSettings({
                      size: cloneStampSettings.size * (bw / layer.transform.width),
                      hardness: cloneStampSettings.hardness,
                      opacity: cloneStampSettings.opacity,
                      flow: cloneStampSettings.flow,
                      aligned: cloneStampSettings.aligned,
                    });
                    cloneStampToolRef.current.setSourceCanvas(tempCanvas);
                    cloneStampToolRef.current.startClone(localX, localY);
                    cloneStampToolRef.current.clone(tempCtx, localX, localY);
                  } else if (activeTool === 'healing-brush' && healingBrushToolRef.current?.hasSource()) {
                    healingBrushToolRef.current.updateSettings({
                      size: healingBrushSettings.size * (bw / layer.transform.width),
                      hardness: healingBrushSettings.hardness,
                      aligned: healingBrushSettings.aligned,
                    });
                    healingBrushToolRef.current.setCanvases(tempCanvas, tempCanvas);
                    healingBrushToolRef.current.startHeal(localX, localY);
                    healingBrushToolRef.current.heal(tempCtx, localX, localY);
                  } else {
                    // No source set yet — guide the user (Photoshop: Alt-click first).
                    useUIStore.getState().showNotification('info', activeTool === 'clone-stamp'
                      ? 'Alt-click to set the clone source, then paint.'
                      : 'Alt-click to set the heal source, then paint.');
                    return;
                  }

                  if (!selectedLayerIds.includes(layerId)) {
                    selectLayer(layerId);
                  }
                  startDrag('paint', e.clientX, e.clientY);
                }
              }
            }
          }
        }
        return;
      }

      if (activeTool === 'zoom') {
        if (e.shiftKey || e.altKey) {
          setZoom(Math.max(0.1, zoom / 1.5));
        } else {
          setZoom(Math.min(32, zoom * 1.5));
        }
        return;
      }

      if (activeTool === 'eyedropper') {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (ctx && canvas) {
          const rect = canvas.getBoundingClientRect();
          const pixelX = Math.floor((e.clientX - rect.left) * (canvas.width / rect.width));
          const pixelY = Math.floor((e.clientY - rect.top) * (canvas.height / rect.height));
          const pixel = ctx.getImageData(pixelX, pixelY, 1, 1).data;
          const hex = `#${pixel[0].toString(16).padStart(2, '0')}${pixel[1].toString(16).padStart(2, '0')}${pixel[2].toString(16).padStart(2, '0')}`;
          setBrushSettings({ color: hex });
        }
        return;
      }

      if (activeTool === 'crop') {
        // Prefer the layer under the cursor; otherwise crop the SELECTED image
        // layer. Without this fallback a drag that begins just outside the image
        // (grabbing from the corner — the natural way to crop) did nothing at
        // all. The rect is clamped to the layer in the drag handler, so starting
        // outside simply pins that edge to the layer bound.
        const layerId =
          findLayerAtPoint(x, y) ??
          selectedLayerIds.find((id) => project?.layers[id]?.type === 'image');
        if (layerId) {
          const layer = project?.layers[layerId];
          if (layer) {
            selectLayer(layerId);
            // Only (re)initialise when this layer isn't already being cropped.
            // Calling startCrop on EVERY mousedown reset the box to the whole
            // layer, so any stray click destroyed the crop you'd just dragged
            // (and re-seeded the aspect lock from the full layer) — the crop
            // "jumping back" glitch. A fresh drag still redefines the box via
            // updateCropRect below; a click alone now leaves it untouched.
            // Read LIVE (not the render-time closure — `crop` isn't in this
            // callback's deps, so a captured copy would be stale mid-session).
            const liveCrop = useUIStore.getState().crop;
            if (!liveCrop.isActive || liveCrop.layerId !== layerId) {
              startCrop(layerId, {
                x: 0,
                y: 0,
                width: layer.transform.width,
                height: layer.transform.height,
              });
            }
            startMarqueeSelect(x, y);
            startDrag('crop', e.clientX, e.clientY);
          }
        }
        return;
      }

      if (activeTool === 'select') {
        const handleHit = getHandleAtPoint(canvasX, canvasY);
        if (handleHit) {
          const layer = project?.layers[handleHit.layerId];
          if (layer) {
            initialTransformRef.current = {
              x: layer.transform.x,
              y: layer.transform.y,
              width: layer.transform.width,
              height: layer.transform.height,
              rotation: layer.transform.rotation,
            };
            if (handleHit.handle === 'rotate') {
              startDrag('rotate', e.clientX, e.clientY);
            } else {
              setActiveResizeHandle(handleHit.handle);
              startDrag('resize', e.clientX, e.clientY);
            }
            return;
          }
        }

        /**
         * ── CLICKING A THING SELECTS THAT THING ─────────────────────────────
         *
         * This was Photoshop's "Auto-Select: OFF": a plain click never changed
         * the selection, and you were expected to pick layers from the Layers
         * panel or hold Ctrl/Cmd. That is the right default for compositing a
         * photograph out of forty layers, where an accidental swap costs real
         * work — and it is the wrong one for the thing most people open this
         * editor to do, which is fix a line on a slide or nudge a headline.
         *
         * Watched from a standing start, the failure is immediate and total: you
         * click the headline, nothing happens, and there is no feedback saying
         * why. Nothing on screen mentions the Layers panel or a modifier key.
         *
         * The original reason is kept rather than thrown away — a near-miss
         * click must not swap the selection out from under a drag. So the rule
         * is now: click an UNSELECTED layer to select it, but a click that lands
         * while something is already selected still goes to the move handler
         * below, which is what stops the edge-of-layer swap.
         */
        const hit = findLayerAtPoint(x, y);

        if (e.metaKey || e.ctrlKey) {
          if (hit) {
            selectLayer(hit, e.shiftKey); // shift → add to the selection
            startDrag('move', e.clientX, e.clientY);
          } else if (!e.shiftKey) {
            deselectAllLayers();
          }
          return;
        }

        // Nothing selected yet, and there is something under the cursor: select
        // it and let the same gesture move it, exactly as a person expects.
        if (hit && selectedLayerIds.length === 0) {
          selectLayer(hit);
          startDrag('move', e.clientX, e.clientY);
          return;
        }

        // Clicking a DIFFERENT layer than the selected one, on empty space of
        // the current selection's box, still switches — but only when the click
        // is not on the selection itself, so dragging what you already picked is
        // never interrupted.
        if (hit && !selectedLayerIds.includes(hit)) {
          selectLayer(hit);
          startDrag('move', e.clientX, e.clientY);
          return;
        }

        // Something selected → a plain click+drag MOVES it (the layer under the
        // cursor stays put), so a near-miss click never re-selects.
        if (selectedLayerIds.length > 0) {
          startDrag('move', e.clientX, e.clientY);
          return;
        }

        // Nothing selected → rubber-band; on release it selects the layer(s) the
        // box covers (a real drag only — a tiny click selects nothing).
        startMarqueeSelect(x, y);
        startDrag('marquee', e.clientX, e.clientY);
      }
    },
    [activeTool, screenToCanvas, findLayerAtPoint, selectLayer, deselectAllLayers, deselectToDraw, startDrag, selectedLayerIds, startDrawing, startMarqueeSelect, getHandleAtPoint, project, setActiveResizeHandle, zoom, setZoom, startCrop, setBrushSettings, brushSettings, eraserSettings, magicWandSelect, maskEditLayerId, setMaskEditLayerId]
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const canvas = canvasRef.current;

      // Freehand lasso in progress — accumulate the path.
      if (lassoDraftRef.current) {
        const { x, y } = screenToCanvas(e.clientX, e.clientY);
        lassoDraftRef.current.push({ x, y });
        scheduleRender();
        return;
      }

      if (drawing.isDrawing) {
        const { x, y } = screenToCanvas(e.clientX, e.clientY);
        addDrawingPoint({ x, y });
        scheduleRender();
        return;
      }

      if (gradientDrag && activeTool === 'gradient') {
        const { x, y } = screenToCanvas(e.clientX, e.clientY);
        setGradientDrag({ ...gradientDrag, endX: x, endY: y });
        scheduleRender();
        return;
      }

      if (isDragging && dragMode === 'paint' && paintLayerIdRef.current && paintCanvasRef.current) {
        if (activeTool === 'smudge' && smudgeToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;
            smudgeToolRef.current.continueStroke(localX, localY, 1);
          }
          return;
        }

        if (activeTool === 'eraser' && eraserToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;
            eraserToolRef.current.continueErase(localX, localY, 1);

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              const stroke = eraserToolRef.current.endErase();
              if (stroke) {
                eraserToolRef.current.applyErase(ctx, stroke);
                eraserToolRef.current.startErase(localX, localY, 1);
              }
            }
          }
          scheduleRender();
          return;
        }

        if (activeTool === 'brush' && brushToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              if (e.shiftKey && brushAnchorRef.current && origPaintRef.current) {
                // Shift = straight line (Photoshop). Restore the pre-stroke pixels
                // and redraw a single line from the anchor to the cursor, so the
                // result is one clean straight stroke rather than the freehand path.
                ctx.save();
                ctx.globalCompositeOperation = 'source-over';
                ctx.clearRect(0, 0, paintCanvasRef.current.width, paintCanvasRef.current.height);
                ctx.drawImage(origPaintRef.current, 0, 0);
                ctx.restore();
                brushToolRef.current.startStroke(brushAnchorRef.current.x, brushAnchorRef.current.y, 1);
                brushToolRef.current.apply(ctx, localX, localY, 1);
              } else {
                brushToolRef.current.apply(ctx, localX, localY, 1);
              }
            }
          }
          scheduleRender();
          return;
        }

        if ((activeTool === 'blur' || activeTool === 'sharpen') && blurSharpenToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;
            blurSharpenToolRef.current.continueStroke(localX, localY, 1);

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              blurSharpenToolRef.current.apply(ctx, localX, localY, 1);
            }
          }
          return;
        }

        if ((activeTool === 'dodge' || activeTool === 'burn') && dodgeBurnToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;
            dodgeBurnToolRef.current.continueStroke(localX, localY, 1);

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              dodgeBurnToolRef.current.apply(ctx, localX, localY, 1);
            }
          }
          return;
        }

        if (activeTool === 'sponge' && spongeToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;
            spongeToolRef.current.continueStroke(localX, localY, 1);

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              spongeToolRef.current.apply(ctx, localX, localY, 1);
            }
          }
          return;
        }

        if (activeTool === 'spot-healing' && spotHealingToolRef.current) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              spotHealingToolRef.current.heal(ctx, localX, localY);
            }
          }
          return;
        }

        if (activeTool === 'clone-stamp' && cloneStampToolRef.current?.hasSource()) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              cloneStampToolRef.current.clone(ctx, localX, localY);
            }
          }
          return;
        }

        if (activeTool === 'healing-brush' && healingBrushToolRef.current?.hasSource()) {
          const { x, y } = screenToCanvas(e.clientX, e.clientY);
          const layer = project?.layers[paintLayerIdRef.current];
          if (layer && paintCanvasRef.current) {
            const scale = paintCanvasRef.current.width / layer.transform.width;
            const localX = (x - layer.transform.x) * scale;
            const localY = (y - layer.transform.y) * scale;

            const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              healingBrushToolRef.current.heal(ctx, localX, localY);
            }
          }
          return;
        }
      }

      if (!isDragging && canvas && (activeTool === 'select' || activeTool === 'free-transform') && selectedLayerIds.length === 1) {
        const rect = canvas.getBoundingClientRect();
        const canvasX = e.clientX - rect.left;
        const canvasY = e.clientY - rect.top;
        const handleHit = getHandleAtPoint(canvasX, canvasY);
        const newCursor = getCursorForHandle(handleHit?.handle ?? null);
        setCursorStyle(newCursor);
      }

      if (!isDragging) return;

      updateDrag(e.clientX, e.clientY);

      if (dragMode === 'marquee' || dragMode === 'crop') {
        const { x, y } = screenToCanvas(e.clientX, e.clientY);
        updateMarqueeSelect(x, y);
        if (dragMode === 'crop' && crop.layerId && marqueeRect) {
          const layer = project?.layers[crop.layerId];
          if (layer) {
            const { width: layerW, height: layerH } = layer.transform;
            // CLIP the dragged box to the layer. Dragging from outside the layer
            // produced a NEGATIVE origin (only the x/y were clamped later, never
            // the width/height), so the box overhung the layer and the applied
            // crop read from outside the source image — the garbage/blank crop.
            // Clamp the origin AND shrink the size by whatever got clipped off.
            const rawX = marqueeRect.x - layer.transform.x;
            const rawY = marqueeRect.y - layer.transform.y;
            const relX = Math.min(Math.max(0, rawX), Math.max(0, layerW - 1));
            const relY = Math.min(Math.max(0, rawY), Math.max(0, layerH - 1));
            let width = marqueeRect.width - (relX - rawX);
            let height = marqueeRect.height - (relY - rawY);
            width = Math.max(1, Math.min(width, layerW - relX));
            height = Math.max(1, Math.min(height, layerH - relY));

            if (crop.lockAspect && crop.initialAspectRatio) {
              const currentAspect = width / height;
              if (currentAspect > crop.initialAspectRatio) {
                width = height * crop.initialAspectRatio;
              } else {
                height = width / crop.initialAspectRatio;
              }
              // Re-clip after the aspect adjustment so it can't overhang either.
              width = Math.max(1, Math.min(width, layerW - relX));
              height = Math.max(1, Math.min(height, layerH - relY));
            }

            updateCropRect({ x: relX, y: relY, width, height });
          }
        }
        scheduleRender();
        return;
      }

      if (dragMode === 'pan') {
        const dx = e.clientX - dragCurrentX;
        const dy = e.clientY - dragCurrentY;
        setPan(panX + dx, panY + dy);
      } else if (dragMode === 'rotate' && selectedLayerIds.length === 1 && artboard && canvas && initialTransformRef.current) {
        const layerId = selectedLayerIds[0];
        const layer = project?.layers[layerId];
        if (layer) {
          const centerX = canvas.width / 2 + panX;
          const centerY = canvas.height / 2 + panY;
          const artboardX = centerX - (artboard.size.width * zoom) / 2;
          const artboardY = centerY - (artboard.size.height * zoom) / 2;

          const layerCenterX = artboardX + (initialTransformRef.current.x + initialTransformRef.current.width / 2) * zoom;
          const layerCenterY = artboardY + (initialTransformRef.current.y + initialTransformRef.current.height / 2) * zoom;

          const rect = canvas.getBoundingClientRect();
          const startDx = dragStartX - rect.left - layerCenterX;
          const startDy = dragStartY - rect.top - layerCenterY;
          const currentDx = e.clientX - rect.left - layerCenterX;
          const currentDy = e.clientY - rect.top - layerCenterY;

          const startAngle = Math.atan2(startDy, startDx);
          const currentAngle = Math.atan2(currentDy, currentDx);
          const deltaAngle = (currentAngle - startAngle) * (180 / Math.PI);

          let newRotation = initialTransformRef.current.rotation + deltaAngle;

          if (e.shiftKey) {
            newRotation = Math.round(newRotation / 15) * 15;
          }

          while (newRotation > 360) newRotation -= 360;
          while (newRotation < 0) newRotation += 360;

          updateLayerTransform(layerId, { rotation: newRotation });
        }
      } else if (dragMode === 'resize' && selectedLayerIds.length === 1 && activeResizeHandle && initialTransformRef.current) {
        const layerId = selectedLayerIds[0];
        const layer = project?.layers[layerId];
        if (layer) {
          const dx = (e.clientX - dragStartX) / zoom;
          const dy = (e.clientY - dragStartY) / zoom;

          const init = initialTransformRef.current;
          let newX = init.x;
          let newY = init.y;
          let newWidth = init.width;
          let newHeight = init.height;

          const maintainAspect = e.shiftKey;
          const aspectRatio = init.width / init.height;

          switch (activeResizeHandle) {
            case 'nw':
              newX = init.x + dx;
              newY = init.y + dy;
              newWidth = init.width - dx;
              newHeight = init.height - dy;
              if (maintainAspect) {
                const delta = Math.max(-dx, -dy);
                newWidth = init.width + delta;
                newHeight = newWidth / aspectRatio;
                newX = init.x + init.width - newWidth;
                newY = init.y + init.height - newHeight;
              }
              break;
            case 'n':
              newY = init.y + dy;
              newHeight = init.height - dy;
              if (maintainAspect) {
                newWidth = newHeight * aspectRatio;
                newX = init.x + (init.width - newWidth) / 2;
              }
              break;
            case 'ne':
              newY = init.y + dy;
              newWidth = init.width + dx;
              newHeight = init.height - dy;
              if (maintainAspect) {
                const delta = Math.max(dx, -dy);
                newWidth = init.width + delta;
                newHeight = newWidth / aspectRatio;
                newY = init.y + init.height - newHeight;
              }
              break;
            case 'e':
              newWidth = init.width + dx;
              if (maintainAspect) {
                newHeight = newWidth / aspectRatio;
                newY = init.y + (init.height - newHeight) / 2;
              }
              break;
            case 'se':
              newWidth = init.width + dx;
              newHeight = init.height + dy;
              if (maintainAspect) {
                const delta = Math.max(dx, dy);
                newWidth = init.width + delta;
                newHeight = newWidth / aspectRatio;
              }
              break;
            case 's':
              newHeight = init.height + dy;
              if (maintainAspect) {
                newWidth = newHeight * aspectRatio;
                newX = init.x + (init.width - newWidth) / 2;
              }
              break;
            case 'sw':
              newX = init.x + dx;
              newWidth = init.width - dx;
              newHeight = init.height + dy;
              if (maintainAspect) {
                const delta = Math.max(-dx, dy);
                newWidth = init.width + delta;
                newHeight = newWidth / aspectRatio;
                newX = init.x + init.width - newWidth;
              }
              break;
            case 'w':
              newX = init.x + dx;
              newWidth = init.width - dx;
              if (maintainAspect) {
                newHeight = newWidth / aspectRatio;
                newY = init.y + (init.height - newHeight) / 2;
              }
              break;
          }

          const minSize = 10;
          if (newWidth < minSize) {
            if (activeResizeHandle.includes('w')) {
              newX = init.x + init.width - minSize;
            }
            newWidth = minSize;
          }
          if (newHeight < minSize) {
            if (activeResizeHandle.includes('n')) {
              newY = init.y + init.height - minSize;
            }
            newHeight = minSize;
          }

          updateLayerTransform(layerId, {
            x: newX,
            y: newY,
            width: newWidth,
            height: newHeight,
          });
        }
      } else if (dragMode === 'move' && selectedLayerIds.length > 0 && artboard) {
        const dx = (e.clientX - dragCurrentX) / zoom;
        const dy = (e.clientY - dragCurrentY) / zoom;

        const firstLayerId = selectedLayerIds[0];
        const firstLayer = project?.layers[firstLayerId];

        if (firstLayer) {
          const newX = firstLayer.transform.x + dx;
          const newY = firstLayer.transform.y + dy;

          const otherLayers = Object.values(project?.layers ?? {}).filter(
            (l) => l && !selectedLayerIds.includes(l.id)
          );

          const snapResult = calculateSnap(
            { x: newX, y: newY, width: firstLayer.transform.width, height: firstLayer.transform.height },
            otherLayers as Layer[],
            { x: 0, y: 0, width: artboard.size.width, height: artboard.size.height },
            guides,
            { snapToObjects, snapToGuides, snapToGrid, gridSize, threshold: 8 }
          );

          const adjustedDx = snapResult.x - firstLayer.transform.x;
          const adjustedDy = snapResult.y - firstLayer.transform.y;

          selectedLayerIds.forEach((layerId) => {
            const layer = project?.layers[layerId];
            if (layer) {
              updateLayerTransform(layerId, {
                x: layer.transform.x + adjustedDx,
                y: layer.transform.y + adjustedDy,
              });
            }
          });

          setSmartGuides(snapResult.guides);
        }
      }
    },
    [isDragging, dragMode, dragCurrentX, dragCurrentY, dragStartX, dragStartY, panX, panY, setPan, zoom, selectedLayerIds, project, updateLayerTransform, updateDrag, artboard, guides, snapToObjects, snapToGuides, snapToGrid, gridSize, setSmartGuides, drawing.isDrawing, screenToCanvas, addDrawingPoint, scheduleRender, updateMarqueeSelect, activeResizeHandle, activeTool, getHandleAtPoint, updateCropRect, crop, marqueeRect, gradientDrag]
  );

  const findLayersInRect = useCallback(
    (rect: { x: number; y: number; width: number; height: number }): string[] => {
      if (!artboard || !project) return [];

      const found: string[] = [];
      for (const layerId of artboard.layerIds) {
        const layer = project.layers[layerId];
        if (!layer || !layer.visible || layer.locked) continue;

        const { transform } = layer;
        const layerLeft = transform.x;
        const layerRight = transform.x + transform.width;
        const layerTop = transform.y;
        const layerBottom = transform.y + transform.height;

        const rectLeft = rect.x;
        const rectRight = rect.x + rect.width;
        const rectTop = rect.y;
        const rectBottom = rect.y + rect.height;

        const intersects = !(layerRight < rectLeft || layerLeft > rectRight || layerBottom < rectTop || layerTop > rectBottom);

        if (intersects) {
          found.push(layerId);
        }
      }
      return found;
    },
    [artboard, project]
  );

  const handleMouseUp = useCallback(() => {
    // Commit a freehand lasso selection.
    if (lassoDraftRef.current) {
      const pts = lassoDraftRef.current;
      lassoDraftRef.current = null;
      commitLassoSelection(pts);
      scheduleRender();
      return;
    }

    if (drawing.isDrawing) {
      const path = finishDrawing();
      if (path && path.length > 1) {
        if (activeTool === 'brush') {
          addPathLayer(path, brushSettings.color, brushSettings.size);
        } else {
          addPathLayer(path, penSettings.color, penSettings.width);
        }
      }
      scheduleRender();
      return;
    }

    if (gradientDrag && activeTool === 'gradient') {
      const dx = gradientDrag.endX - gradientDrag.startX;
      const dy = gradientDrag.endY - gradientDrag.startY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance > 5 && artboard) {
        const minX = Math.min(gradientDrag.startX, gradientDrag.endX);
        const minY = Math.min(gradientDrag.startY, gradientDrag.endY);
        const maxX = Math.max(gradientDrag.startX, gradientDrag.endX);
        const maxY = Math.max(gradientDrag.startY, gradientDrag.endY);

        const width = Math.max(maxX - minX, 50);
        const height = Math.max(maxY - minY, 50);

        const angle = Math.atan2(dy, dx) * (180 / Math.PI);

        const colors = gradientSettings.reverse
          ? [...gradientSettings.colors].reverse()
          : gradientSettings.colors;

        const stops = colors.map((color, i) => ({
          offset: i / Math.max(colors.length - 1, 1),
          color,
        }));

        addShapeLayer('rectangle', {
          x: minX,
          y: minY,
          width,
          height,
        });

        const newLayerId = Object.keys(project?.layers ?? {}).find(
          (id) => !selectedLayerIds.includes(id) && project?.layers[id]?.name === 'Rectangle'
        );

        if (newLayerId) {
          updateLayer(newLayerId, {
            name: 'Gradient Fill',
            shapeStyle: {
              fill: null,
              stroke: null,
              strokeWidth: 0,
              fillOpacity: gradientSettings.opacity,
              strokeOpacity: 1,
              cornerRadius: 0,
              fillType: 'gradient',
              gradient: {
                type: gradientSettings.type,
                angle: gradientSettings.type === 'linear' ? angle : 0,
                stops,
              },
            },
          } as Partial<ShapeLayer>);
        }
      }

      setGradientDrag(null);
      endDrag();
      scheduleRender();
      return;
    }

    // Paint-on-mask: save the painted mask buffer back to the layer's mask.
    if (dragMode === 'paint' && paintingMaskRef.current && paintLayerIdRef.current && paintCanvasRef.current) {
      brushToolRef.current?.endStroke();
      const buf = paintCanvasRef.current;
      const out = document.createElement('canvas');
      out.width = buf.width;
      out.height = buf.height;
      out.getContext('2d')!.drawImage(buf, 0, 0);
      const dataUrl = out.toDataURL('image/png');
      const layerId = paintLayerIdRef.current;
      const layer = useProjectStore.getState().project?.layers[layerId];
      if (layer?.mask) {
        useProjectStore.getState().updateLayer(layerId, { mask: { ...layer.mask, data: dataUrl } });
        getCachedImage(dataUrl); // warm the cache so the saved mask renders next frame
      }
      brushToolRef.current = null;
      paintCanvasRef.current = null;
      paintLayerIdRef.current = null;
      paintingMaskRef.current = false;
      origPaintRef.current = null;
      brushAnchorRef.current = null;
      liveMaskPaint = null;
      forceRender();
      endDrag();
      return;
    }

    if (dragMode === 'paint' && paintLayerIdRef.current && paintCanvasRef.current) {
      const hasActiveTool =
        (activeTool === 'smudge' && smudgeToolRef.current) ||
        ((activeTool === 'blur' || activeTool === 'sharpen') && blurSharpenToolRef.current) ||
        ((activeTool === 'dodge' || activeTool === 'burn') && dodgeBurnToolRef.current) ||
        (activeTool === 'sponge' && spongeToolRef.current) ||
        (activeTool === 'spot-healing' && spotHealingToolRef.current) ||
        (activeTool === 'clone-stamp' && cloneStampToolRef.current) ||
        (activeTool === 'healing-brush' && healingBrushToolRef.current) ||
        (activeTool === 'eraser' && eraserToolRef.current) ||
        (activeTool === 'brush' && brushToolRef.current);

      if (hasActiveTool) {
        if (smudgeToolRef.current) {
          smudgeToolRef.current.endStroke();
        }
        if (blurSharpenToolRef.current) {
          blurSharpenToolRef.current.endStroke();
        }
        if (dodgeBurnToolRef.current) {
          dodgeBurnToolRef.current.endStroke();
        }
        if (spongeToolRef.current) {
          spongeToolRef.current.endStroke();
        }
        if (cloneStampToolRef.current) {
          cloneStampToolRef.current.endClone();
        }
        if (healingBrushToolRef.current) {
          healingBrushToolRef.current.endHeal();
        }
        if (eraserToolRef.current && paintCanvasRef.current) {
          const ctx = paintCanvasRef.current.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            const stroke = eraserToolRef.current.endErase();
            if (stroke) {
              eraserToolRef.current.applyErase(ctx, stroke);
            }
          }
        }
        if (brushToolRef.current) {
          brushToolRef.current.endStroke();
        }

        const tempCanvas = paintCanvasRef.current;
        const layerId = paintLayerIdRef.current;

        const currentLayer = project?.layers[layerId] as ImageLayer | undefined;
        const oldSourceId = currentLayer?.sourceId;

        // Confine brush/eraser strokes to the active selection (Photoshop clips
        // painting to the marquee). No selection => the whole stroke commits.
        let finalCanvas: OffscreenCanvas | HTMLCanvasElement = tempCanvas;
        const sel = useSelectionStore.getState().active;
        if (sel && sel.path.length > 2 && origPaintRef.current && currentLayer &&
            (activeTool === 'brush' || activeTool === 'eraser')) {
          finalCanvas = gateToSelection(tempCanvas as OffscreenCanvas, origPaintRef.current, sel.path, currentLayer.transform, sel.inverted ?? false);
        }
        origPaintRef.current = null;
        brushAnchorRef.current = null;

        const canvas = document.createElement('canvas');
        canvas.width = finalCanvas.width;
        canvas.height = finalCanvas.height;
        const ctx = canvas.getContext('2d');
        if (ctx && layerId) {
          ctx.drawImage(finalCanvas, 0, 0);
          // Phase 2: keep the painted pixels in the layer's PERSISTENT raster
          // buffer (the renderer draws it directly — instant, no reload). We do
          // NOT create a new asset; instead update the EXISTING asset in place
          // (same id, original name) so save/export/reload still work and the
          // Assets panel never fills up with "*-edited" copies.
          const existing = oldSourceId ? useProjectStore.getState().project?.assets[oldSourceId] : undefined;
          const dataUrl = canvas.toDataURL('image/png');
          // Stamp the buffer with the dataUrl it now represents, so the
          // invalidation pass below KEEPS it (the pixels are already correct) —
          // the next stroke starts from it instantly instead of racing a decode.
          setRasterBuffer(layerId, finalCanvas, dataUrl);
          if (oldSourceId) {
            // Commit the stroke as an UNDOABLE asset edit (in place — same id, so
            // no per-stroke Assets-panel copies). Ctrl+Z restores the prior pixels.
            useProjectStore.getState().commitRasterEdit(oldSourceId, {
              id: oldSourceId,
              name: existing?.name ?? 'Image',
              type: 'image',
              mimeType: 'image/png',
              size: dataUrl.length,
              width: canvas.width,
              height: canvas.height,
              thumbnailUrl: dataUrl,
              dataUrl,
            }, 'Brush stroke');
            // Warm the image cache for the updated asset so the NEXT stroke's
            // "is the source image loaded?" guard passes (the renderer itself
            // draws the raster buffer, so it never loads this dataURL).
            getCachedImage(dataUrl);
          }
          paintCanvasRef.current = null;
          paintLayerIdRef.current = null;
          forceRender();
        } else {
          paintCanvasRef.current = null;
          paintLayerIdRef.current = null;
        }

        smudgeToolRef.current = null;
        blurSharpenToolRef.current = null;
        dodgeBurnToolRef.current = null;
        spongeToolRef.current = null;
        spotHealingToolRef.current = null;
        eraserToolRef.current = null;
        brushToolRef.current = null;
      }

      endDrag();
      return;
    }

    // Read dragMode LIVE from the store: a click (mousedown+mouseup with no
    // re-render in between) leaves the closure's `dragMode` stale at its old
    // value, which would skip this branch and break click-to-deselect.
    if (useCanvasStore.getState().dragMode === 'marquee') {
      const rect = endMarqueeSelect();
      const isSelectionTool = activeTool === 'marquee-rect' || activeTool === 'marquee-ellipse';
      if (rect && rect.width > 2 && rect.height > 2) {
        if (isSelectionTool) {
          // Turn the dragged rect into a real pixel selection (marching ants).
          commitMarqueeSelection(rect, activeTool === 'marquee-ellipse');
        } else {
          const layerIds = findLayersInRect(rect);
          if (layerIds.length > 0) {
            selectLayers(layerIds);
          }
        }
      } else if (isSelectionTool) {
        // A click with no real drag (incl. clicking empty space around the image)
        // DESELECTS, like Photoshop.
        useSelectionStore.getState().clearSelection();
      }
      endDrag();
      scheduleRender();
      return;
    }

    if (dragMode === 'crop') {
      endMarqueeSelect();
      endDrag();
      scheduleRender();
      return;
    }

    initialTransformRef.current = null;
    setActiveResizeHandle(null);
    endDrag();
    clearSmartGuides();
  }, [endDrag, clearSmartGuides, drawing.isDrawing, finishDrawing, addPathLayer, penSettings, brushSettings, scheduleRender, dragMode, endMarqueeSelect, findLayersInRect, selectLayers, setActiveResizeHandle, activeTool, gradientDrag, gradientSettings, artboard, addShapeLayer, updateLayer, project, selectedLayerIds, commitLassoSelection, commitMarqueeSelection]);

  // ── Drags are owned by the WINDOW, not the canvas element ────────────────
  // A brush stroke that wanders past the canvas edge (or a marquee/crop drag
  // released outside it) must keep tracking and end on the REAL mouse-up.
  // Element-level move/up + `onMouseLeave={handleMouseUp}` used to truncate the
  // stroke the moment the cursor left the canvas. Refs keep these listeners
  // pointing at the latest handler without re-binding on every render.
  const moveHandlerRef = useRef(handleMouseMove);
  moveHandlerRef.current = handleMouseMove;
  const upHandlerRef = useRef(handleMouseUp);
  upHandlerRef.current = handleMouseUp;
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || readOnly) return;
    // Bind the window listeners SYNCHRONOUSLY on mousedown — NOT from an effect
    // keyed on `isDragging`, which only runs after React re-renders. A fast drag
    // fires its first moves (and can even finish) inside that gap, so those
    // events would hit no listener at all and the stroke would be lost.
    const onDown = () => {
      if (dragActiveRef.current) return;
      dragActiveRef.current = true;
      const onMove = (e: MouseEvent) => moveHandlerRef.current(e as unknown as React.MouseEvent);
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        dragActiveRef.current = false;
        upHandlerRef.current();
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };
    canvas.addEventListener('mousedown', onDown);
    return () => {
      canvas.removeEventListener('mousedown', onDown);
    };
  }, [readOnly]);

  // Double-click the canvas to select the layer under the cursor (Photoshop's
  // way to reach a layer when Auto-Select is off). Single clicks never switch.
  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      if (activeTool !== 'select' && activeTool !== 'free-transform') return;
      const { x, y } = screenToCanvas(e.clientX, e.clientY);
      const layerId = findLayerAtPoint(x, y);
      if (!layerId) { deselectAllLayers(); return; }
      selectLayer(layerId);
      /**
       * DOUBLE-CLICK MEANS "LET ME CHANGE THE WORDS".
       *
       * It used to mean "select", which a single click now does — leaving
       * double-click as a gesture that did nothing new. Everywhere else in
       * software double-clicking a piece of text is how you get to edit it, so
       * a person who wants to fix a typo double-clicks the headline and then
       * has to go looking for the panel that holds it.
       *
       * The text does not live on the canvas — a slide is one designed document
       * and its words are slots — so this cannot open an inline caret without
       * inventing a second editing model. What it does instead is take them
       * straight to the field: the right column opens on Design and the layer's
       * primary field takes focus, ready to type into.
       */
      requestEditFocus();
    },
    [activeTool, screenToCanvas, findLayerAtPoint, selectLayer, deselectAllLayers, requestEditFocus]
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const { x, y } = screenToCanvas(e.clientX, e.clientY);
      const layerId = findLayerAtPoint(x, y);

      let menuType: ContextMenuType = 'canvas';

      if (layerId) {
        if (!selectedLayerIds.includes(layerId)) {
          selectLayer(layerId);
        }

        if (selectedLayerIds.length > 1 || (selectedLayerIds.length === 1 && selectedLayerIds[0] !== layerId)) {
          const count = selectedLayerIds.includes(layerId) ? selectedLayerIds.length : 1;
          if (count > 1) {
            menuType = 'multi-layer';
          } else {
            const layer = project?.layers[layerId];
            menuType = layer?.type === 'group' ? 'group' : 'layer';
          }
        } else {
          const layer = project?.layers[layerId];
          menuType = layer?.type === 'group' ? 'group' : 'layer';
        }
      } else if (selectedLayerIds.length > 1) {
        menuType = 'multi-layer';
      } else if (selectedLayerIds.length === 1) {
        const layer = project?.layers[selectedLayerIds[0]];
        menuType = layer?.type === 'group' ? 'group' : 'layer';
      }

      setContextMenu({
        position: { x: e.clientX, y: e.clientY },
        type: menuType,
      });
    },
    [screenToCanvas, findLayerAtPoint, selectedLayerIds, selectLayer, project]
  );

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleFlipHorizontal = useCallback(() => {
    selectedLayerIds.forEach((id) => {
      const layer = project?.layers[id];
      if (layer) {
        updateLayer(id, { flipHorizontal: !layer.flipHorizontal });
      }
    });
  }, [selectedLayerIds, project, updateLayer]);

  const handleFlipVertical = useCallback(() => {
    selectedLayerIds.forEach((id) => {
      const layer = project?.layers[id];
      if (layer) {
        updateLayer(id, { flipVertical: !layer.flipVertical });
      }
    });
  }, [selectedLayerIds, project, updateLayer]);

  const handleResetTransform = useCallback(() => {
    selectedLayerIds.forEach((id) => {
      updateLayerTransform(id, {
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      });
      updateLayer(id, { flipHorizontal: false, flipVertical: false });
    });
  }, [selectedLayerIds, updateLayerTransform, updateLayer]);

  const handleToggleVisibility = useCallback(() => {
    selectedLayerIds.forEach((id) => {
      const layer = project?.layers[id];
      if (layer) {
        updateLayer(id, { visible: !layer.visible });
      }
    });
  }, [selectedLayerIds, project, updateLayer]);

  const handleToggleLock = useCallback(() => {
    selectedLayerIds.forEach((id) => {
      const layer = project?.layers[id];
      if (layer) {
        updateLayer(id, { locked: !layer.locked });
      }
    });
  }, [selectedLayerIds, project, updateLayer]);

  const handleSelectAll = useCallback(() => {
    if (artboard) {
      selectLayers(artboard.layerIds);
    }
  }, [artboard, selectLayers]);

  const handleZoomFit = useCallback(() => {
    if (artboard && containerRef.current) {
      const containerWidth = containerRef.current.clientWidth;
      const containerHeight = containerRef.current.clientHeight;
      const scaleX = (containerWidth - 100) / artboard.size.width;
      const scaleY = (containerHeight - 100) / artboard.size.height;
      const newZoom = Math.min(scaleX, scaleY, 1);
      setZoom(newZoom);
      setPan(0, 0);
    }
  }, [artboard, setZoom, setPan]);

  const handleAlignLeft = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const minX = Math.min(...layers.map((l) => l.transform.x));
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { x: minX });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const handleAlignCenter = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const centers = layers.map((l) => l.transform.x + l.transform.width / 2);
    const avgCenter = centers.reduce((a, b) => a + b, 0) / centers.length;
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { x: avgCenter - layer.transform.width / 2 });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const handleAlignRight = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const maxRight = Math.max(...layers.map((l) => l.transform.x + l.transform.width));
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { x: maxRight - layer.transform.width });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const handleAlignTop = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const minY = Math.min(...layers.map((l) => l.transform.y));
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { y: minY });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const handleAlignMiddle = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const middles = layers.map((l) => l.transform.y + l.transform.height / 2);
    const avgMiddle = middles.reduce((a, b) => a + b, 0) / middles.length;
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { y: avgMiddle - layer.transform.height / 2 });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const handleAlignBottom = useCallback(() => {
    if (selectedLayerIds.length < 2 || !project) return;
    const layers = selectedLayerIds.map((id) => project.layers[id]).filter(Boolean);
    const maxBottom = Math.max(...layers.map((l) => l.transform.y + l.transform.height));
    layers.forEach((layer) => {
      updateLayerTransform(layer.id, { y: maxBottom - layer.transform.height });
    });
  }, [selectedLayerIds, project, updateLayerTransform]);

  const selectedLayer = selectedLayerIds.length === 1 ? project?.layers[selectedLayerIds[0]] : null;

  const handleWheel = useCallback(
    (e: WheelEvent) => {
      const canvas = canvasRef.current;
      // Ctrl/Cmd OR Alt + wheel = zoom anchored to the cursor (Photoshop). The
      // point of the artboard under the pointer stays put while zooming.
      if ((e.ctrlKey || e.metaKey || e.altKey) && canvas && artboard) {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const before = screenToCanvas(e.clientX, e.clientY); // artboard pt pre-zoom
        const delta = e.deltaY > 0 ? 0.9 : 1.1;
        useUIStore.getState().setZoom(zoom * delta);
        const z1 = useUIStore.getState().zoom; // read back the clamped value
        // Solve pan so `before` maps back under the cursor at the new zoom.
        const panX1 = cx - canvas.width / 2 + (artboard.size.width * z1) / 2 - before.x * z1;
        const panY1 = cy - canvas.height / 2 + (artboard.size.height * z1) / 2 - before.y * z1;
        setPan(panX1, panY1);
      } else {
        // Plain wheel = pan; Shift makes a vertical wheel scroll horizontally.
        const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
        setPan(panX - dx, panY - dy);
      }
    },
    [zoom, panX, panY, setPan, screenToCanvas, artboard]
  );

  // Attach wheel as a NON-passive native listener so preventDefault() works
  // (React's onWheel is passive, which throws when we preventDefault to stop the
  // browser's own Ctrl+wheel page zoom).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [handleWheel]);

  // Animate the marching-ants while a selection exists.
  useEffect(() => {
    if (!activeSelection) return;
    let raf = 0;
    const tick = () => {
      marchingOffsetRef.current = (marchingOffsetRef.current + 0.4) % 8;
      scheduleRender();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [activeSelection, scheduleRender]);

  // Photoshop-style brush-size cursor: a circle outline the diameter of the
  // brush, following the pointer (updated imperatively so it never re-renders the
  // whole canvas). Shown for the round brush-like tools; the OS cursor is hidden
  // for them so only the circle + a centre dot show.
  const BRUSH_CIRCLE_TOOLS = useMemo(
    () => ['brush', 'eraser', 'clone-stamp', 'healing-brush', 'spot-healing', 'dodge', 'burn', 'sponge', 'smudge', 'blur', 'sharpen'],
    [],
  );
  const showsBrushCircle = BRUSH_CIRCLE_TOOLS.includes(activeTool as string);
  useEffect(() => {
    const container = containerRef.current;
    const el = brushCursorRef.current;
    if (!container || !el) return;
    if (!showsBrushCircle) { el.style.display = 'none'; return; }
    const diameter = () => Math.max(2, (activeTool === 'eraser' ? eraserSettings.size : brushSettings.size) * zoom);
    const onMove = (e: MouseEvent) => {
      const r = container.getBoundingClientRect();
      const d = diameter();
      el.style.display = 'block';
      el.style.width = `${d}px`;
      el.style.height = `${d}px`;
      el.style.transform = `translate(${e.clientX - r.left - d / 2}px, ${e.clientY - r.top - d / 2}px)`;
    };
    const onLeave = () => { el.style.display = 'none'; };
    container.addEventListener('mousemove', onMove);
    container.addEventListener('mouseleave', onLeave);
    return () => {
      container.removeEventListener('mousemove', onMove);
      container.removeEventListener('mouseleave', onLeave);
    };
  }, [showsBrushCircle, activeTool, brushSettings.size, eraserSettings.size, zoom]);

  // ---- Drag & drop image files straight onto the canvas ------------------
  // Dropped images become new layers on TOP of the stack (addImageLayer inserts
  // at index 0), positioned where they were dropped. `dropDepth` tracks nested
  // dragenter/leave so the highlight doesn't flicker as the pointer crosses the
  // canvas / overlay children.
  const [isFileDropTarget, setIsFileDropTarget] = useState(false);
  const dropDepthRef = useRef(0);

  const dragHasFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes('Files');

  const handleFileDragEnter = useCallback((e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dropDepthRef.current += 1;
    setIsFileDropTarget(true);
  }, []);

  const handleFileDragOver = useCallback((e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault(); // required for the drop to fire
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleFileDragLeave = useCallback((e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    dropDepthRef.current = Math.max(0, dropDepthRef.current - 1);
    if (dropDepthRef.current === 0) setIsFileDropTarget(false);
  }, []);

  const handleFileDrop = useCallback(
    async (e: React.DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      dropDepthRef.current = 0;
      setIsFileDropTarget(false);

      const dropped = Array.from(e.dataTransfer.files);
      const files = dropped.filter((f) => f.type.startsWith('image/'));
      const videos = dropped.filter(isVideoFile);
      if (files.length === 0 && videos.length === 0) return;

      const P = useProjectStore.getState();
      const ab = P.project?.artboards.find((a) => a.id === P.selectedArtboardId);
      if (!ab) return;

      // Drop point in artboard-local pixels. If dropped in the gray area outside
      // the artboard, anchor at its center instead.
      const drop = screenToCanvas(e.clientX, e.clientY);
      const inside =
        drop.x >= 0 && drop.y >= 0 && drop.x <= ab.size.width && drop.y <= ab.size.height;
      const anchor = inside
        ? drop
        : { x: ab.size.width / 2, y: ab.size.height / 2 };

      // A video uploads in the background (the pill shows progress) and lands
      // where it was dropped, with its own frame as the poster.
      videos.forEach((file, i) => { void addVideoFile(file, { x: anchor.x + i * 16, y: anchor.y + i * 16 }); });

      const newIds: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const asset = await fileToImageAsset(files[i]);
        if (!asset || !asset.width || !asset.height) continue;

        // Scale down to fit within the artboard (keep aspect); never scale up.
        const fit = Math.min(1, ab.size.width / asset.width, ab.size.height / asset.height);
        const w = Math.max(1, Math.round(asset.width * fit));
        const h = Math.max(1, Math.round(asset.height * fit));

        addAsset(asset);
        // Cascade multiple files so they don't land exactly on top of each other.
        const cx = anchor.x + i * 16;
        const cy = anchor.y + i * 16;
        const id = addImageLayer(asset.id, {
          x: Math.round(cx - w / 2),
          y: Math.round(cy - h / 2),
          width: w,
          height: h,
        });
        newIds.push(id);
      }
      if (newIds.length > 0) selectLayers(newIds);
    },
    [screenToCanvas, addAsset, addImageLayer, selectLayers],
  );

  const effectiveCursor = (() => {
    if (showsBrushCircle) return 'none'; // the circle overlay IS the cursor
    if ((activeTool === 'select' || activeTool === 'free-transform') && cursorStyle !== 'default') {
      return cursorStyle;
    }
    return getToolCursor(activeTool, isDragging, dragMode);
  })();

  return (
    <div
      ref={containerRef}
      data-image-viewport
      className="flex-1 overflow-hidden relative"
      style={{ cursor: readOnly ? 'default' : effectiveCursor }}
      onDragEnter={readOnly ? undefined : handleFileDragEnter}
      onDragOver={readOnly ? (e) => e.preventDefault() : handleFileDragOver}
      onDragLeave={readOnly ? undefined : handleFileDragLeave}
      onDrop={readOnly ? (e) => e.preventDefault() : handleFileDrop}
    >
      {showRulers && (
        <div {...(readOnly ? { inert: '' } : {})}><Rulers
          containerWidth={containerSize.width}
          containerHeight={containerSize.height}
        /></div>
      )}
      <canvas
        ref={canvasRef}
        onMouseDown={readOnly ? undefined : handleMouseDown}
        // While a drag (stroke, marquee, crop…) is in flight, the WINDOW
        // listeners below own move/up so it survives the cursor leaving the
        // canvas. This element handler only serves the idle/hover case —
        // previously `onMouseLeave={handleMouseUp}` chopped any stroke that
        // crossed the canvas edge, and a fast drag outside it stopped updating.
        // Gate on the synchronous ref (not `isDragging` state) so a move can
        // never be processed twice in the tick before React re-renders.
        onMouseMove={(e) => { if (!readOnly && !dragActiveRef.current) handleMouseMove(e); }}
        onDoubleClick={readOnly ? undefined : handleDoubleClick}
        onContextMenu={readOnly ? (e) => e.preventDefault() : handleContextMenu}
        className="absolute"
        /* The canvas ALWAYS fills its container, rulers or not.
         *
         * It used to be inset by the ruler size, which left three different
         * ideas of "how wide is the canvas" in play: the CSS box
         * (container − 20), the bitmap (sized from the container), and the
         * rulers (which compute the artboard centre as containerWidth / 2).
         * The bitmap/CSS mismatch made the browser SCALE the artwork — so the
         * preview appeared to resize whenever a side panel changed width — and
         * `screenToCanvas`, which reads the CSS box for the offset but the
         * bitmap for the centre, was off by half the ruler size on top.
         *
         * One size for all three removes the whole class of bug. The rulers are
         * absolutely-positioned overlays (z-10/z-20) and simply sit on top of
         * the canvas edges, which is where they already appeared to be. */
        style={{
          top: 0,
          left: 0,
          width: '100%',
          height: '100%',
          cursor: readOnly ? 'default' : effectiveCursor,
        }}
      />
      {/* A composition layer's pixels are a live HTML document, which no canvas
          can draw — so it rides above this one, landed on the layer's box. Sits
          here deliberately: after <canvas> it stacks above the artwork by
          document order, and below the rulers (z-10/z-20) and the drop
          affordance (z-30), which are chrome and belong on top. */}
      <CompositionOverlay
        containerWidth={containerSize.width}
        containerHeight={containerSize.height}
      />
      <LayersAboveComposition
        containerWidth={containerSize.width}
        containerHeight={containerSize.height}
      />

      {/* Drop-an-image affordance. pointer-events-none so the drop event still
          reaches the container underneath. */}
      {isFileDropTarget && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-primary/10 border-2 border-dashed border-primary">
          <div className="rounded-lg bg-background/90 px-4 py-2 text-sm font-medium text-foreground shadow-lg">
            Drop image to add as a new layer
          </div>
        </div>
      )}

      {/* Brush-size circle cursor (positioned imperatively in the effect above). */}
      <div
        ref={brushCursorRef}
        className="pointer-events-none absolute top-0 left-0 rounded-full border border-white"
        style={{
          display: 'none',
          boxShadow: '0 0 0 1px rgba(0,0,0,0.55)',
          mixBlendMode: 'difference',
        }}
      />

      {contextMenu && (
        <ContextMenu
          position={contextMenu.position}
          type={contextMenu.type}
          onClose={closeContextMenu}
          onCut={cutLayers}
          onCopy={copyLayers}
          onPaste={pasteLayers}
          onDuplicate={() => selectedLayerIds.forEach((id) => duplicateLayer(id))}
          onDelete={() => selectedLayerIds.forEach((id) => removeLayer(id))}
          onSelectAll={handleSelectAll}
          onToggleVisibility={handleToggleVisibility}
          onToggleLock={handleToggleLock}
          onBringToFront={() => selectedLayerIds.forEach((id) => moveLayerToTop(id))}
          onBringForward={() => selectedLayerIds.forEach((id) => moveLayerUp(id))}
          onSendBackward={() => selectedLayerIds.forEach((id) => moveLayerDown(id))}
          onSendToBack={() => selectedLayerIds.forEach((id) => moveLayerToBottom(id))}
          onGroup={() => groupLayers(selectedLayerIds)}
          onUngroup={() => selectedLayerIds.length === 1 && ungroupLayers(selectedLayerIds[0])}
          onFlipHorizontal={handleFlipHorizontal}
          onFlipVertical={handleFlipVertical}
          onResetTransform={handleResetTransform}
          onCopyStyle={copyLayerStyle}
          onPasteStyle={pasteLayerStyle}
          onAddText={() => addTextLayer('New Text')}
          onAddShape={addShapeLayer}
          onToggleGrid={toggleGrid}
          onToggleRulers={toggleRulers}
          onZoomIn={() => setZoom(zoom * 1.2)}
          onZoomOut={() => setZoom(zoom / 1.2)}
          onZoomFit={handleZoomFit}
          onAlignLeft={handleAlignLeft}
          onAlignCenter={handleAlignCenter}
          onAlignRight={handleAlignRight}
          onAlignTop={handleAlignTop}
          onAlignMiddle={handleAlignMiddle}
          onAlignBottom={handleAlignBottom}
          isVisible={selectedLayer?.visible ?? true}
          isLocked={selectedLayer?.locked ?? false}
          showGrid={showGrid}
          showRulers={showRulers}
          hasClipboard={copiedLayers.length > 0}
          hasStyleClipboard={copiedStyle !== null}
          selectedCount={selectedLayerIds.length}
          hasSelection={!!activeSelection}
          onGenerativeFill={() => setGenerativeFillOpen(true)}
        />
      )}
    </div>
  );
}

const BLEND_MODE_MAP: Record<string, GlobalCompositeOperation> = {
  'normal': 'source-over',
  'multiply': 'multiply',
  'screen': 'screen',
  'overlay': 'overlay',
  'darken': 'darken',
  'lighten': 'lighten',
  'color-dodge': 'color-dodge',
  'color-burn': 'color-burn',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  'difference': 'difference',
  'exclusion': 'exclusion',
  'hue': 'hue',
  'saturation': 'saturation',
  'color': 'color',
  'luminosity': 'luminosity',
};

/**
 * The layers stacked above a running composition, painted OVER its live frame.
 *
 * The frame is an iframe laid over the canvas (see CompositionOverlay), and a
 * canvas cannot paint above an iframe — so without this every layer the user
 * put on top of a composition (a headline on a background) was hidden while
 * the layer list said it was in front. The main canvas stops painting at the
 * composition; this paints the rest, with the same painters, transform and
 * artboard clip, plus selection outlines so a selected layer stays visible.
 *
 * Draws nothing and mounts nothing when no composition is running live.
 */
function LayersAboveComposition({ containerWidth, containerHeight }: { containerWidth: number; containerHeight: number }) {
  const { project, selectedArtboardId, selectedLayerIds } = useProjectStore();
  const { zoom, panX, panY } = useUIStore();
  const ref = useRef<HTMLCanvasElement>(null);
  // Text measured before its font arrived paints in the fallback face; repaint
  // when fonts land, as the main canvas does.
  const [fontsLoaded, setFontsLoaded] = useState(0);
  useEffect(() => {
    const fonts = (document as any).fonts;
    const onLoad = () => setFontsLoaded((n) => n + 1);
    fonts?.addEventListener?.('loadingdone', onLoad);
    return () => fonts?.removeEventListener?.('loadingdone', onLoad);
  }, []);

  const artboard = project?.artboards.find((a) => a.id === selectedArtboardId);
  const live = liveCompositionFor(project, artboard, {
    canvasWidth: containerWidth, canvasHeight: containerHeight, zoom, panX, panY,
  }, selectedLayerIds);
  const above = live && artboard ? layersAbove(artboard.layerIds, live.layerId) : [];

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !project || !artboard) return;
    if (canvas.width !== containerWidth || canvas.height !== containerHeight) {
      canvas.width = Math.max(1, containerWidth);
      canvas.height = Math.max(1, containerHeight);
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const artboardX = canvas.width / 2 + panX - (artboard.size.width * zoom) / 2;
    const artboardY = canvas.height / 2 + panY - (artboard.size.height * zoom) / 2;

    ctx.save();
    ctx.translate(artboardX, artboardY);
    ctx.scale(zoom, zoom);
    ctx.beginPath();
    ctx.rect(0, 0, artboard.size.width, artboard.size.height);
    ctx.clip();
    for (const id of above) {
      const layer = project.layers[id];
      if (layer?.visible) renderLayerWithChildren(ctx, layer, project);
    }
    ctx.restore();

    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2;
    for (const id of selectedLayerIds) {
      const layer = project.layers[id];
      if (!layer) continue;
      const { x, y, width, height, rotation } = layer.transform;
      ctx.save();
      ctx.translate(artboardX + (x + width / 2) * zoom, artboardY + (y + height / 2) * zoom);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.strokeRect(-(width / 2) * zoom, -(height / 2) * zoom, width * zoom, height * zoom);
      ctx.restore();
    }
  }, [project, artboard, above.join(','), zoom, panX, panY, containerWidth, containerHeight, selectedLayerIds, fontsLoaded]);

  if (!live) return null;
  return (
    <canvas
      ref={ref}
      className="pointer-events-none absolute"
      style={{ top: 0, left: 0, width: '100%', height: '100%' }}
    />
  );
}

function renderLayerWithChildren(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  project: { layers: Record<string, Layer>; assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
) {
  if (layer.type === 'group') {
    const group = layer as GroupLayer;
    if (!group.visible) return;

    const { transform } = group;
    const w = Math.max(1, Math.ceil(transform.width));
    const h = Math.max(1, Math.ceil(transform.height));

    // Render the group's children into its OWN local space on an offscreen so we
    // can treat the group as a unit — apply its mask, blend mode and opacity to
    // the MERGED result (Photoshop group semantics). Children recurse through
    // renderLayerWithChildren so nested groups render too.
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const octx = off.getContext('2d');
    if (octx) {
      const sortedChildIds = [...group.childIds].reverse();
      sortedChildIds.forEach((childId) => {
        const child = project.layers[childId];
        if (child && child.visible) renderLayerWithChildren(octx, child, project);
      });

      // Group mask — luminance reveals/hides, density fades (same as image masks).
      if (group.mask?.enabled && group.mask.data) {
        const maskImg = getCachedImage(group.mask.data);
        if (maskImg && maskImg.complete && maskImg.naturalWidth > 0) {
          octx.globalCompositeOperation = 'destination-in';
          octx.drawImage(maskToAlphaCanvas(maskImg, w, h, !!group.mask.invert, group.mask.density ?? 100), 0, 0);
          octx.globalCompositeOperation = 'source-over';
        }
      }

      ctx.save();
      ctx.translate(transform.x, transform.y);
      ctx.rotate((transform.rotation * Math.PI) / 180);
      ctx.scale(transform.scaleX, transform.scaleY);
      ctx.globalAlpha *= transform.opacity;
      ctx.globalCompositeOperation = BLEND_MODE_MAP[group.blendMode?.mode] ?? 'source-over';
      ctx.drawImage(off, 0, 0);
      ctx.restore();
    }
  } else {
    renderLayer(ctx, layer, project);
  }
}

type RenderContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function renderLayerToOffscreen(
  layer: Layer,
  project: { assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
): OffscreenCanvas | null {
  if (typeof OffscreenCanvas === 'undefined') return null;

  const { width, height } = layer.transform;
  const ceilWidth = Math.ceil(width);
  const ceilHeight = Math.ceil(height);

  if (ceilWidth <= 0 || ceilHeight <= 0) return null;

  const shadow = layer.shadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 0, offsetY: 4 };
  const innerShadow = layer.innerShadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 2, offsetY: 2 };
  const glow = layer.glow ?? { enabled: false, color: '#ffffff', blur: 20, intensity: 1 };

  const padding = Math.max(
    shadow.enabled ? shadow.blur + Math.abs(shadow.offsetX) + Math.abs(shadow.offsetY) : 0,
    glow.enabled ? glow.blur * (glow.intensity ?? 1) * 2 : 0
  );

  const offscreen = new OffscreenCanvas(ceilWidth + padding * 2, ceilHeight + padding * 2);
  const offCtx = offscreen.getContext('2d') as RenderContext | null;
  if (!offCtx) return null;

  offCtx.translate(padding, padding);

  if (glow.enabled && glow.blur > 0) {
    offCtx.save();
    offCtx.shadowColor = glow.color;
    offCtx.shadowBlur = glow.blur * (glow.intensity ?? 1);
    offCtx.shadowOffsetX = 0;
    offCtx.shadowOffsetY = 0;

    for (let i = 0; i < 3; i++) {
      renderLayerContentInternal(offCtx, layer, project);
    }
    offCtx.restore();
  }

  if (shadow.enabled) {
    offCtx.shadowColor = shadow.color;
    offCtx.shadowBlur = shadow.blur;
    offCtx.shadowOffsetX = shadow.offsetX;
    offCtx.shadowOffsetY = shadow.offsetY;
  }

  renderLayerContentInternal(offCtx, layer, project);

  offCtx.shadowColor = 'transparent';
  offCtx.shadowBlur = 0;
  offCtx.shadowOffsetX = 0;
  offCtx.shadowOffsetY = 0;

  if (innerShadow.enabled && innerShadow.blur > 0) {
    renderInnerShadowInternal(offCtx, layer, innerShadow);
  }

  return offscreen;
}

function renderLayer(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  project: { layers?: Record<string, Layer>; assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
) {
  const { transform } = layer;
  const blendMode = layer.blendMode?.mode ?? 'normal';

  ctx.save();
  ctx.translate(transform.x, transform.y);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scaleX, transform.scaleY);

  const skewX = transform.skewX ?? 0;
  const skewY = transform.skewY ?? 0;
  if (skewX !== 0 || skewY !== 0) {
    ctx.transform(1, Math.tan(skewY * Math.PI / 180), Math.tan(skewX * Math.PI / 180), 1, 0, 0);
  }

  ctx.globalAlpha = transform.opacity;
  ctx.globalCompositeOperation = BLEND_MODE_MAP[blendMode] ?? 'source-over';

  // Phase 4: layer mask — composite the image through its mask. The mask's
  // LUMINANCE controls visibility (white reveals, black hides); `invert` flips
  // it. Isolated on a temp canvas so layers below are untouched. Works for
  // painted (buffer) and plain image layers.
  if (layer.type === 'image' && layer.mask?.enabled && (layer.mask.data || liveMaskPaint?.layerId === layer.id)) {
    const asset = project.assets[(layer as ImageLayer).sourceId];
    const content = rasterBuffers.get(layer.id) ?? getCachedImage(assetSrc(asset));
    // Use the in-progress mask buffer during a mask stroke; else the saved mask.
    const liveMask = liveMaskPaint?.layerId === layer.id ? liveMaskPaint.maskCanvas : null;
    const maskSrc: CanvasImageSource | null = liveMask ?? getCachedImage(layer.mask.data ?? '');
    const maskReady = !!liveMask || (maskSrc instanceof HTMLImageElement && maskSrc.complete && maskSrc.naturalWidth > 0);
    if (maskSrc && maskReady && content) {
      const w = Math.max(1, Math.ceil(transform.width));
      const h = Math.max(1, Math.ceil(transform.height));
      const temp = new OffscreenCanvas(w, h);
      const tctx = temp.getContext('2d');
      if (tctx) {
        // Respect the layer's crop — draw only the cropped source region into the
        // (cropped-size) mask box. Drawing the FULL image here squished the whole
        // picture into the crop box, so a cropped+masked layer visibly shrank.
        drawImageWithCrop(tctx, content, w, h, (layer as ImageLayer).cropRect ?? null);
        tctx.globalCompositeOperation = 'destination-in';
        tctx.drawImage(maskToAlphaCanvas(maskSrc, w, h, !!layer.mask.invert, layer.mask.density ?? 100), 0, 0);
        tctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(temp, 0, 0, transform.width, transform.height);
        ctx.restore();
        return;
      }
    }
  }

  // Phase 2: a painted image layer is rendered straight from its persistent
  // raster buffer (instant, no asset decode/reload, no per-stroke asset). The
  // buffer is invalidated on every committed edit (incl. undo/redo) by the
  // effect watching project.updatedAt, so it can never out-live the asset.
  const raster = layer.type === 'image' ? rasterBuffers.get(layer.id) : undefined;
  if (raster) {
    // A painted layer that was later cropped must show only its cropped region,
    // not the whole buffer squished into the smaller box (same crop bug as the
    // masked path above). drawImageWithCrop is a no-op when cropRect is null.
    drawImageWithCrop(ctx, raster, transform.width, transform.height, (layer as ImageLayer).cropRect ?? null);
    ctx.restore();
    return;
  }

  const cachedCanvas = getCachedLayerCanvas(layer, project);
  if (cachedCanvas) {
    const shadow = layer.shadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 0, offsetY: 4 };
    const glow = layer.glow ?? { enabled: false, color: '#ffffff', blur: 20, intensity: 1 };
    const padding = Math.max(
      shadow.enabled ? shadow.blur + Math.abs(shadow.offsetX) + Math.abs(shadow.offsetY) : 0,
      glow.enabled ? glow.blur * (glow.intensity ?? 1) * 2 : 0
    );
    ctx.drawImage(cachedCanvas, -padding, -padding);
    ctx.restore();
    return;
  }

  const offscreen = renderLayerToOffscreen(layer, project);
  if (offscreen) {
    const hash = getLayerHash(layer, project.assets);
    setCachedLayerCanvas(layer.id, offscreen, hash, Math.ceil(transform.width), Math.ceil(transform.height));

    const shadow = layer.shadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 0, offsetY: 4 };
    const glow = layer.glow ?? { enabled: false, color: '#ffffff', blur: 20, intensity: 1 };
    const padding = Math.max(
      shadow.enabled ? shadow.blur + Math.abs(shadow.offsetX) + Math.abs(shadow.offsetY) : 0,
      glow.enabled ? glow.blur * (glow.intensity ?? 1) * 2 : 0
    );
    ctx.drawImage(offscreen, -padding, -padding);
    ctx.restore();
    return;
  }

  const shadow = layer.shadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 0, offsetY: 4 };
  const innerShadow = layer.innerShadow ?? { enabled: false, color: 'rgba(0, 0, 0, 0.5)', blur: 10, offsetX: 2, offsetY: 2 };
  const glow = layer.glow ?? { enabled: false, color: '#ffffff', blur: 20, intensity: 1 };

  if (glow.enabled && glow.blur > 0) {
    ctx.save();
    ctx.shadowColor = glow.color;
    ctx.shadowBlur = glow.blur * (glow.intensity ?? 1);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;

    for (let i = 0; i < 3; i++) {
      renderLayerContent(ctx, layer, project);
    }
    ctx.restore();
  }

  if (shadow.enabled) {
    ctx.shadowColor = shadow.color;
    ctx.shadowBlur = shadow.blur;
    ctx.shadowOffsetX = shadow.offsetX;
    ctx.shadowOffsetY = shadow.offsetY;
  }

  renderLayerContent(ctx, layer, project);

  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  if (innerShadow.enabled && innerShadow.blur > 0) {
    renderInnerShadow(ctx, layer, innerShadow);
  }

  ctx.restore();
}

function renderLayerContent(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  project: { assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
) {
  renderLayerContentInternal(ctx, layer, project);
}

function renderLayerContentInternal(
  ctx: RenderContext,
  layer: Layer,
  project: { assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
) {
  switch (layer.type) {
    case 'image':
      renderImageLayerInternal(ctx, layer as ImageLayer, project);
      break;
    case 'text':
      renderTextLayerInternal(ctx, layer as TextLayer);
      break;
    case 'shape':
      renderShapeLayerInternal(ctx, layer as ShapeLayer);
      break;
  }
}

function renderInnerShadow(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  innerShadow: { color: string; blur: number; offsetX: number; offsetY: number }
) {
  renderInnerShadowInternal(ctx, layer, innerShadow);
}

function renderInnerShadowInternal(
  ctx: RenderContext,
  layer: Layer,
  innerShadow: { color: string; blur: number; offsetX: number; offsetY: number }
) {
  const { width, height } = layer.transform;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();

  ctx.shadowColor = innerShadow.color;
  ctx.shadowBlur = innerShadow.blur;
  ctx.shadowOffsetX = innerShadow.offsetX;
  ctx.shadowOffsetY = innerShadow.offsetY;

  ctx.fillStyle = 'rgba(0, 0, 0, 1)';
  ctx.globalCompositeOperation = 'source-atop';

  const spread = innerShadow.blur + Math.max(Math.abs(innerShadow.offsetX), Math.abs(innerShadow.offsetY)) + 50;

  ctx.beginPath();
  ctx.moveTo(-spread, -spread);
  ctx.lineTo(width + spread, -spread);
  ctx.lineTo(width + spread, height + spread);
  ctx.lineTo(-spread, height + spread);
  ctx.closePath();

  ctx.moveTo(0, 0);
  ctx.lineTo(0, height);
  ctx.lineTo(width, height);
  ctx.lineTo(width, 0);
  ctx.closePath();

  ctx.fill('evenodd');

  ctx.restore();
}

function applyMotionBlur(
  ctx: RenderContext,
  img: HTMLImageElement,
  width: number,
  height: number,
  amount: number,
  angle: number
) {
  const steps = Math.min(Math.ceil(amount / 2), 20);
  const radians = (angle * Math.PI) / 180;
  const dx = Math.cos(radians) * (amount / steps);
  const dy = Math.sin(radians) * (amount / steps);

  for (let i = -steps; i <= steps; i++) {
    const alpha = 1 / (Math.abs(i) + 1);
    ctx.globalAlpha = alpha / (steps * 2);
    ctx.drawImage(img, i * dx, i * dy, width, height);
  }
  ctx.globalAlpha = 1;
}

function applyRadialBlur(
  ctx: RenderContext,
  img: HTMLImageElement,
  width: number,
  height: number,
  amount: number
) {
  const steps = Math.min(Math.ceil(amount / 2), 15);
  const centerX = width / 2;
  const centerY = height / 2;

  for (let i = 0; i < steps; i++) {
    const scale = 1 + (i * amount) / (steps * 100);
    const alpha = 1 / (i + 1);
    ctx.globalAlpha = alpha / steps;

    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.scale(scale, scale);
    ctx.translate(-centerX, -centerY);
    ctx.drawImage(img, 0, 0, width, height);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

function drawImageWithCrop(
  ctx: RenderContext,
  img: CanvasImageSource,
  layerWidth: number,
  layerHeight: number,
  cropRect: { x: number; y: number; width: number; height: number } | null
) {
  if (!cropRect) {
    ctx.drawImage(img, 0, 0, layerWidth, layerHeight);
    return;
  }

  ctx.drawImage(img, cropRect.x, cropRect.y, cropRect.width, cropRect.height, 0, 0, layerWidth, layerHeight);
}

function renderImageLayerInternal(
  ctx: RenderContext,
  layer: ImageLayer,
  project: { assets: Record<string, { dataUrl?: string; blobUrl?: string }> }
) {
  const asset = project.assets[layer.sourceId];
  if (!asset) {
    /**
     * A COMPOSITION WITH NO RENDER IS NOT A BROKEN IMAGE.
     *
     * The blue "Image" placeholder below is for a layer whose picture went
     * missing, which is a fault worth showing. A composition has no bitmap
     * because nothing has rendered it yet — that is its normal state, and the
     * live frame over the canvas is what shows it. Drawing the placeholder here
     * would put a blue slab behind every composition, visible wherever the
     * overlay is not: the second composition on a page, or one panned half off.
     */
    if (layer.composition) return;
    ctx.fillStyle = '#3b82f6';
    ctx.fillRect(0, 0, layer.transform.width, layer.transform.height);
    ctx.fillStyle = '#ffffff';
    ctx.font = '14px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Image', layer.transform.width / 2, layer.transform.height / 2);
    return;
  }

  const src = assetSrc(asset);
  const img = getCachedImage(src);

  if (!img) {
    ctx.fillStyle = '#27272a';
    ctx.fillRect(0, 0, layer.transform.width, layer.transform.height);
    ctx.fillStyle = '#71717a';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(!src || failedImages.has(src) ? 'Image unavailable — reload to retry' : 'Loading…', layer.transform.width / 2, layer.transform.height / 2);
    return;
  }

  const flipH = layer.flipHorizontal ?? false;
  const flipV = layer.flipVertical ?? false;
  const { cropRect } = layer;

  const adjustments: LayerAdjustments = {
    levels: layer.levels,
    curves: layer.curves,
    colorBalance: layer.colorBalance,
    selectiveColor: layer.selectiveColor,
    blackWhite: layer.blackWhite,
    photoFilter: layer.photoFilter,
    channelMixer: layer.channelMixer,
    gradientMap: layer.gradientMap,
    posterize: layer.posterize,
    threshold: layer.threshold,
  };

  const needsAdjustments = hasActiveAdjustments(adjustments);

  if (flipH || flipV) {
    ctx.save();
    ctx.translate(
      flipH ? layer.transform.width : 0,
      flipV ? layer.transform.height : 0
    );
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  }

  const { filters } = layer;
  const filterParts: string[] = [];

  let effectiveBrightness = filters.brightness;
  if (filters.exposure !== 0) {
    effectiveBrightness = effectiveBrightness * (1 + filters.exposure / 100);
  }
  if (filters.highlights > 0) {
    effectiveBrightness = effectiveBrightness * (1 + filters.highlights / 200);
  }
  if (filters.shadows > 0) {
    effectiveBrightness = effectiveBrightness * (1 + filters.shadows / 300);
  }
  if (effectiveBrightness !== 100) {
    filterParts.push(`brightness(${Math.round(effectiveBrightness)}%)`);
  }

  let effectiveContrast = filters.contrast;
  if (filters.clarity !== 0) {
    effectiveContrast = effectiveContrast * (1 + filters.clarity / 150);
  }
  if (filters.highlights < 0) {
    effectiveContrast = effectiveContrast * (1 + filters.highlights / 400);
  }
  if (filters.shadows < 0) {
    effectiveContrast = effectiveContrast * (1 + filters.shadows / 400);
  }
  if (effectiveContrast !== 100) {
    filterParts.push(`contrast(${Math.round(effectiveContrast)}%)`);
  }

  let effectiveSaturation = filters.saturation;
  if (filters.vibrance !== 0) {
    effectiveSaturation = effectiveSaturation * (1 + filters.vibrance / 150);
  }
  if (effectiveSaturation !== 100) {
    filterParts.push(`saturate(${Math.round(effectiveSaturation)}%)`);
  }

  if (filters.hue !== 0) {
    filterParts.push(`hue-rotate(${filters.hue}deg)`);
  }
  if (filters.sepia > 0) {
    filterParts.push(`sepia(${filters.sepia}%)`);
  }
  if (filters.invert > 0) {
    filterParts.push(`invert(${filters.invert}%)`);
  }

  if (filters.blur > 0 && filters.blurType === 'gaussian') {
    filterParts.push(`blur(${filters.blur}px)`);
  }

  const width = Math.ceil(layer.transform.width);
  const height = Math.ceil(layer.transform.height);

  if (needsAdjustments && typeof OffscreenCanvas !== 'undefined' && width > 0 && height > 0) {
    const tempCanvas = new OffscreenCanvas(width, height);
    const tempCtx = tempCanvas.getContext('2d');
    if (tempCtx) {
      if (filterParts.length > 0) {
        tempCtx.filter = filterParts.join(' ');
      }

      if (filters.blur > 0 && filters.blurType === 'motion') {
        applyMotionBlur(tempCtx, img, width, height, filters.blur, filters.blurAngle);
      } else if (filters.blur > 0 && filters.blurType === 'radial') {
        applyRadialBlur(tempCtx, img, width, height, filters.blur);
      } else {
        drawImageWithCrop(tempCtx, img, width, height, cropRect);
      }

      tempCtx.filter = 'none';

      let imageData = tempCtx.getImageData(0, 0, width, height);
      imageData = applyAllAdjustments(imageData, adjustments);
      tempCtx.putImageData(imageData, 0, 0);

      ctx.drawImage(tempCanvas, 0, 0, layer.transform.width, layer.transform.height);
    }
  } else {
    if (filterParts.length > 0) {
      ctx.filter = filterParts.join(' ');
    }

    if (filters.blur > 0 && filters.blurType === 'motion') {
      applyMotionBlur(ctx, img, layer.transform.width, layer.transform.height, filters.blur, filters.blurAngle);
    } else if (filters.blur > 0 && filters.blurType === 'radial') {
      applyRadialBlur(ctx, img, layer.transform.width, layer.transform.height, filters.blur);
    } else {
      drawImageWithCrop(ctx, img, layer.transform.width, layer.transform.height, cropRect);
    }

    ctx.filter = 'none';
  }

  if (flipH || flipV) {
    ctx.restore();
  }
}

function renderTextLayerInternal(ctx: RenderContext, layer: TextLayer) {
  const { style, content, transform } = layer;
  const flipH = layer.flipHorizontal ?? false;
  const flipV = layer.flipVertical ?? false;

  if (flipH || flipV) {
    ctx.save();
    ctx.translate(
      flipH ? transform.width : 0,
      flipV ? transform.height : 0
    );
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  }

  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize}px ${style.fontFamily}`;
  ctx.textAlign = style.textAlign as CanvasTextAlign;
  ctx.textBaseline = 'top';

  const lines = content.split('\n');
  const lineHeight = style.fontSize * style.lineHeight;

  let textX = 0;
  if (style.textAlign === 'center') textX = transform.width / 2;
  else if (style.textAlign === 'right') textX = transform.width;

  if (style.backgroundColor) {
    const padding = style.backgroundPadding ?? 8;
    const radius = style.backgroundRadius ?? 4;
    const textWidth = Math.max(...lines.map((line) => ctx.measureText(line).width));
    const textHeight = lines.length * lineHeight;

    let bgX = -padding;
    if (style.textAlign === 'center') bgX = (transform.width - textWidth) / 2 - padding;
    else if (style.textAlign === 'right') bgX = transform.width - textWidth - padding;

    ctx.fillStyle = style.backgroundColor;
    ctx.beginPath();
    const bgW = textWidth + padding * 2;
    const bgH = textHeight + padding * 2;
    const bgY = -padding;
    const r = Math.min(radius, bgW / 2, bgH / 2);
    ctx.moveTo(bgX + r, bgY);
    ctx.lineTo(bgX + bgW - r, bgY);
    ctx.quadraticCurveTo(bgX + bgW, bgY, bgX + bgW, bgY + r);
    ctx.lineTo(bgX + bgW, bgY + bgH - r);
    ctx.quadraticCurveTo(bgX + bgW, bgY + bgH, bgX + bgW - r, bgY + bgH);
    ctx.lineTo(bgX + r, bgY + bgH);
    ctx.quadraticCurveTo(bgX, bgY + bgH, bgX, bgY + bgH - r);
    ctx.lineTo(bgX, bgY + r);
    ctx.quadraticCurveTo(bgX, bgY, bgX + r, bgY);
    ctx.closePath();
    ctx.fill();
  }

  let fillStyle: string | CanvasGradient = style.color;
  if (style.fillType === 'gradient' && style.gradient && lines.length > 0) {
    const lineWidths = lines.map((line) => ctx.measureText(line).width);
    const textWidth = lineWidths.length > 0 ? Math.max(...lineWidths) : 0;
    const textHeight = lines.length * lineHeight;

    if (textWidth > 0 && textHeight > 0) {
      let gradientStartX = 0;
      if (style.textAlign === 'center') gradientStartX = (transform.width - textWidth) / 2;
      else if (style.textAlign === 'right') gradientStartX = transform.width - textWidth;

      if (style.gradient.type === 'linear') {
        const angleRad = (style.gradient.angle * Math.PI) / 180;
        const cos = Math.cos(angleRad);
        const sin = Math.sin(angleRad);
        const halfWidth = textWidth / 2;
        const halfHeight = textHeight / 2;
        const len = Math.abs(halfWidth * cos) + Math.abs(halfHeight * sin);

        const centerX = gradientStartX + halfWidth;
        const centerY = halfHeight;
        const gradient = ctx.createLinearGradient(
          centerX - len * cos,
          centerY - len * sin,
          centerX + len * cos,
          centerY + len * sin
        );
        style.gradient.stops.forEach((stop) => {
          gradient.addColorStop(stop.offset, stop.color);
        });
        fillStyle = gradient;
      } else {
        const centerX = gradientStartX + textWidth / 2;
        const centerY = textHeight / 2;
        const radius = Math.max(textWidth, textHeight) / 2;
        const gradient = ctx.createRadialGradient(centerX, centerY, 0, centerX, centerY, radius);
        style.gradient.stops.forEach((stop) => {
          gradient.addColorStop(stop.offset, stop.color);
        });
        fillStyle = gradient;
      }
    }
  }

  const textShadow = style.textShadow;
  if (textShadow?.enabled) {
    ctx.shadowColor = textShadow.color ?? 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = textShadow.blur ?? 4;
    ctx.shadowOffsetX = textShadow.offsetX ?? 0;
    ctx.shadowOffsetY = textShadow.offsetY ?? 2;
  }

  lines.forEach((line, i) => {
    const y = i * lineHeight;

    if (style.strokeColor && (style.strokeWidth ?? 0) > 0) {
      ctx.strokeStyle = style.strokeColor;
      ctx.lineWidth = style.strokeWidth ?? 1;
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.strokeText(line, textX, y);
    }

    ctx.fillStyle = fillStyle;
    ctx.fillText(line, textX, y);
  });

  if (textShadow?.enabled) {
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }

  if (flipH || flipV) {
    ctx.restore();
  }
}

function renderShapeLayerInternal(ctx: RenderContext, layer: ShapeLayer) {
  const { shapeType, shapeStyle, transform } = layer;
  const { width, height } = transform;
  const flipH = layer.flipHorizontal ?? false;
  const flipV = layer.flipVertical ?? false;

  if (flipH || flipV) {
    ctx.save();
    ctx.translate(
      flipH ? width : 0,
      flipV ? height : 0
    );
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  }

  ctx.beginPath();

  switch (shapeType) {
    case 'rectangle': {
      let tl = 0, tr = 0, br = 0, bl = 0;

      if (shapeStyle.individualCorners && shapeStyle.corners) {
        tl = Math.min(shapeStyle.corners.topLeft, width / 2, height / 2);
        tr = Math.min(shapeStyle.corners.topRight, width / 2, height / 2);
        br = Math.min(shapeStyle.corners.bottomRight, width / 2, height / 2);
        bl = Math.min(shapeStyle.corners.bottomLeft, width / 2, height / 2);
      } else if (shapeStyle.cornerRadius > 0) {
        const r = Math.min(shapeStyle.cornerRadius, width / 2, height / 2);
        tl = tr = br = bl = r;
      }

      if (tl > 0 || tr > 0 || br > 0 || bl > 0) {
        ctx.moveTo(tl, 0);
        ctx.lineTo(width - tr, 0);
        if (tr > 0) ctx.quadraticCurveTo(width, 0, width, tr);
        else ctx.lineTo(width, 0);
        ctx.lineTo(width, height - br);
        if (br > 0) ctx.quadraticCurveTo(width, height, width - br, height);
        else ctx.lineTo(width, height);
        ctx.lineTo(bl, height);
        if (bl > 0) ctx.quadraticCurveTo(0, height, 0, height - bl);
        else ctx.lineTo(0, height);
        ctx.lineTo(0, tl);
        if (tl > 0) ctx.quadraticCurveTo(0, 0, tl, 0);
        else ctx.lineTo(0, 0);
        ctx.closePath();
      } else {
        ctx.rect(0, 0, width, height);
      }
      break;
    }

    case 'ellipse':
      ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
      break;

    case 'triangle':
      ctx.moveTo(width / 2, 0);
      ctx.lineTo(width, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      break;

    case 'polygon': {
      const cx = width / 2;
      const cy = height / 2;
      const radius = Math.min(width, height) / 2;
      const sides = layer.sides ?? 6;
      for (let i = 0; i < sides; i++) {
        const angle = (i * 2 * Math.PI) / sides - Math.PI / 2;
        const px = cx + radius * Math.cos(angle);
        const py = cy + radius * Math.sin(angle);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      break;
    }

    case 'star': {
      const cx = width / 2;
      const cy = height / 2;
      const outerRadius = Math.min(width, height) / 2;
      const innerRatio = layer.innerRadius ?? 0.4;
      const innerRadius = outerRadius * innerRatio;
      const points = layer.sides ?? 5;
      for (let i = 0; i < points * 2; i++) {
        const radius = i % 2 === 0 ? outerRadius : innerRadius;
        const angle = (i * Math.PI) / points - Math.PI / 2;
        const px = cx + radius * Math.cos(angle);
        const py = cy + radius * Math.sin(angle);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      break;
    }

    case 'line':
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      break;

    case 'arrow': {
      const arrowHeadSize = Math.min(width, height) * 0.3;
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width - arrowHeadSize, height / 2);
      ctx.moveTo(width, height / 2);
      ctx.lineTo(width - arrowHeadSize, height / 2 - arrowHeadSize / 2);
      ctx.moveTo(width, height / 2);
      ctx.lineTo(width - arrowHeadSize, height / 2 + arrowHeadSize / 2);
      break;
    }

    case 'path':
      if (layer.points && layer.points.length > 1) {
        ctx.moveTo(layer.points[0].x, layer.points[0].y);
        for (let i = 1; i < layer.points.length; i++) {
          ctx.lineTo(layer.points[i].x, layer.points[i].y);
        }
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
      }
      break;

    default:
      ctx.rect(0, 0, width, height);
  }

  const fillType = shapeStyle.fillType ?? 'solid';
  const hasFill = fillType === 'solid' ? !!shapeStyle.fill : fillType === 'gradient' ? !!shapeStyle.gradient : fillType === 'noise' ? !!shapeStyle.noise : false;

  if (hasFill) {
    ctx.globalAlpha *= shapeStyle.fillOpacity;

    if (fillType === 'noise' && shapeStyle.noise) {
      ctx.fillStyle = shapeStyle.noise.baseColor;
      ctx.fill();

      ctx.save();
      ctx.clip();

      const { noise } = shapeStyle;
      const noiseSize = noise.size;
      const density = noise.density;

      ctx.fillStyle = noise.noiseColor;
      for (let y = 0; y < height; y += noiseSize) {
        for (let x = 0; x < width; x += noiseSize) {
          if (Math.random() < density) {
            ctx.fillRect(x, y, noiseSize, noiseSize);
          }
        }
      }

      ctx.restore();
    } else if (fillType === 'gradient' && shapeStyle.gradient) {
      let gradient: CanvasGradient;
      if (shapeStyle.gradient.type === 'linear') {
        const angleRad = (shapeStyle.gradient.angle * Math.PI) / 180;
        const cos = Math.cos(angleRad);
        const sin = Math.sin(angleRad);
        const halfW = width / 2;
        const halfH = height / 2;
        const len = Math.abs(halfW * cos) + Math.abs(halfH * sin);
        gradient = ctx.createLinearGradient(
          halfW - len * cos,
          halfH - len * sin,
          halfW + len * cos,
          halfH + len * sin
        );
      } else {
        const radius = Math.max(width, height) / 2;
        gradient = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, radius);
      }
      shapeStyle.gradient.stops.forEach((stop) => {
        gradient.addColorStop(stop.offset, stop.color);
      });
      ctx.fillStyle = gradient;
      ctx.fill();
    } else if (shapeStyle.fill) {
      ctx.fillStyle = shapeStyle.fill;
      ctx.fill();
    }

    ctx.globalAlpha /= shapeStyle.fillOpacity;
  }

  if (shapeStyle.stroke) {
    ctx.strokeStyle = shapeStyle.stroke;
    ctx.lineWidth = shapeStyle.strokeWidth;
    ctx.globalAlpha *= shapeStyle.strokeOpacity;

    const sw = shapeStyle.strokeWidth;
    switch (shapeStyle.strokeDash ?? 'solid') {
      case 'dashed':
        ctx.setLineDash([sw * 3, sw * 2]);
        break;
      case 'dotted':
        ctx.setLineDash([sw, sw * 2]);
        ctx.lineCap = 'round';
        break;
      case 'dash-dot':
        ctx.setLineDash([sw * 4, sw * 2, sw, sw * 2]);
        break;
      case 'long-dash':
        ctx.setLineDash([sw * 6, sw * 3]);
        break;
      default:
        ctx.setLineDash([]);
    }

    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (flipH || flipV) {
    ctx.restore();
  }
}
