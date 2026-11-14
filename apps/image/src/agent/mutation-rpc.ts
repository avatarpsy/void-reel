/**
 * Everything the agent can CHANGE on the canvas.
 *
 * Every handler here is registered through `registerImageMutation`, which gives
 * it three guarantees it cannot opt out of by forgetting:
 *
 *   1. the stale-read guard (`expectRev`) — a hand edit made while the agent was
 *      thinking is never silently overwritten;
 *   2. `runTransaction` — the whole handler is ONE undo entry, labelled with the
 *      action the user asked for ("Place image", not "Add asset" + "Add layer"),
 *      and all-or-nothing if it throws;
 *   3. `breakCoalescing` — two agent calls never fold into one undo step.
 *
 * So a handler is written as a plain function and is correct by construction.
 *
 * REUSE, DON'T REIMPLEMENT: these call the same project-store methods the
 * Inspector's own controls call. A bug fixed in the store is fixed for both, and
 * the agent can never produce a layer shaped differently from a hand-made one.
 *
 * COORDINATES: artboard pixels, origin top-left. One convention for the whole
 * surface — see the tool schemas.
 */

import { useProjectStore } from '../stores/project-store';
import { useUIStore } from '../stores/ui-store';
import { registerImageMutation, registerImageRpc, registerImageAsyncMutation } from './rpc';
import { getPopularFonts, loadGoogleFont } from '../services/fonts-service';
import { libraryImageToAsset, getVoidspaceIdToken } from '../services/voidspace-storage';
import { createTextDocument, layoutText } from '../tools/text/text-engine';
import { loadBlock, resolveComposition } from '../services/composition/block-source';
import { bakeComposition, settleCompositions } from '../services/composition/bake';
import { saveRegionToLibrary } from '../services/library-save';
import { exportProjectToPdf, exportProjectToPptx, exportFileName } from '../services/pptx-export';
import { directUpload, uploadToLibrary } from '@openreel/asset-browser';
import { FontWeightSchema } from '@openreel/image-core';
import type { SlotSpec } from '../services/composition/document';
import type { Layer, Project, Artboard, MediaAsset, TextLayer, ShapeLayer, ImageLayer, CompositionSource, VideoSource } from '../types/project';
import { isDurableVideoUrl, layerVideo, posterAsset, probeVideo, videoBox, type VideoProbe } from '../services/video-layer';

// ── helpers ─────────────────────────────────────────────────────────────────

function activeArtboard(project: Project): Artboard | null {
  const id = useProjectStore.getState().selectedArtboardId;
  return project.artboards.find((a) => a.id === id) ?? project.artboards[0] ?? null;
}

function fontWeight(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const parsed = FontWeightSchema.safeParse(value);
  if (!parsed.success) throw new Error('fontWeight must be a number from 1 to 1000, or normal/bold.');
  return parsed.data;
}

/**
 * The page a layer is actually on, following group parents up to a page's own
 * list. Layer-level tools resolve the page from the LAYER, never from the
 * selected page: an agent works across pages without opening them.
 */
function pageOfLayerId(project: Project, layerId: string): Artboard | null {
  let id: string | null = layerId;
  for (let guard = 0; id && guard < 100; guard++) {
    const current: string = id;
    const page = project.artboards.find((a) => a.layerIds.includes(current));
    if (page) return page;
    id = project.layers[current]?.parentId ?? null;
  }
  return null;
}

function resolvePage(project: Project, pageId?: string): Artboard | null {
  if (pageId) return project.artboards.find((a) => a.id === pageId) ?? null;
  return activeArtboard(project);
}

function fail(reason: string, message: string) {
  return { ok: false as const, reason, message };
}

/**
 * Turn the agent's placement into a concrete box.
 *
 * Named anchors exist because "centre it" is what people actually ask for, and
 * making the model compute `(pageWidth - width) / 2` every time is both wasteful
 * and a reliable source of off-by-a-few placement.
 */
function resolveBox(
  page: Artboard,
  opts: {
    x?: number; y?: number; width?: number; height?: number;
    align?: string; margin?: number;
  },
  fallback: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const W = page.size.width;
  const H = page.size.height;
  const width = Math.max(1, Math.round(opts.width ?? fallback.width));
  const height = Math.max(1, Math.round(opts.height ?? fallback.height));
  const m = opts.margin ?? Math.round(Math.min(W, H) * 0.07); // ~7% safe margin

  let x = opts.x;
  let y = opts.y;

  if (opts.align) {
    const a = String(opts.align);
    if (a.includes('left')) x = m;
    else if (a.includes('right')) x = W - width - m;
    else x = Math.round((W - width) / 2);

    if (a.includes('top')) y = m;
    else if (a.includes('bottom')) y = H - height - m;
    else y = Math.round((H - height) / 2);
  }

  return {
    x: Math.round(x ?? Math.round((W - width) / 2)),
    y: Math.round(y ?? Math.round((H - height) / 2)),
    width,
    height,
  };
}

/**
 * TEXT BOXES ARE SIZED BY MEASURING, NOT BY COUNTING NEWLINES.
 *
 * Both text paths used to derive the box height from `content.split('\n').length`
 * — the number of newlines the agent TYPED. That is not the number of lines that
 * render. A 150px headline in an 86%-wide box wraps, and every wrapped line past
 * the estimate fell outside the box and was clipped away.
 *
 * The deck that prompted this shipped a slide reading "A DIGITAL YOU" whose layer
 * actually said "A DIGITAL YOU\nTHAT NEVER CLOCKS OFF", and one reading "THE
 * PRESENCE THAT NEVER". Half the sentence was simply gone. That looks like an
 * agent that cannot write a headline; it was a box that could not measure one.
 *
 * Measured with the SAME engine that draws it, so the two cannot disagree.
 */
let sharedMeasureCtx: CanvasRenderingContext2D | null | undefined;
function measuringContext(): CanvasRenderingContext2D | null {
  if (sharedMeasureCtx !== undefined) return sharedMeasureCtx;
  try {
    sharedMeasureCtx = document.createElement('canvas').getContext('2d');
  } catch {
    sharedMeasureCtx = null;
  }
  return sharedMeasureCtx;
}


/**
 * Fit text to its box: choose the WIDTH (a layout decision), then hard-wrap the
 * words to it and give the box the height those lines need.
 *
 * WHY WE WRAP THE CONTENT RATHER THAN LEAVING IT TO THE RENDERER: the canvas
 * renderer and the exporter both draw text with `content.split('\n')` — they honour
 * typed line breaks and nothing else. There is a full wrapping engine in
 * tools/text, but it is not what paints a layer. So a headline longer than its
 * box does not wrap; it runs straight past the artboard edge and is cut there,
 * which is how a slide came to read "HAT NEVER CLOCKS OF".
 *
 * Baking the breaks into the text is what makes canvas, PDF and PPTX agree,
 * because all three read the same newlines. It also means a later width change
 * keeps these breaks — the tradeoff we want, since the alternative is losing
 * words silently.
 *
 * A single word too long for the box cannot be wrapped, only shrunk, so the
 * font steps down until the longest line fits.
 */
function fitTextToBox(
  page: Artboard,
  opts: { x?: number; y?: number; width?: number; height?: number; align?: string; margin?: number },
  content: string,
  style: { fontSize: number; lineHeight: number; [k: string]: unknown },
): { x: number; y: number; width: number; height: number; text: string; fontSize: number; note: string | null } {
  const width = Math.max(1, Math.round(Number(opts.width) || Math.round(page.size.width * 0.86)));
  const ctx = measuringContext();
  let fontSize = style.fontSize;
  let text = content;
  let note: string | null = null;

  if (ctx) {
    // Up to three passes: wrap, and if a word still overhangs, shrink and re-wrap.
    for (let pass = 0; pass < 3; pass++) {
      const measured = measureWrap(ctx, content, { ...style, fontSize }, width);
      if (!measured) break;
      text = measured.lines.join('\n');
      if (measured.widest <= width || fontSize <= 8) break;
      // Overhang is a single unbreakable word. Step down to what fits, with a
      // little margin so rounding does not leave one pixel over.
      const next = Math.max(8, Math.floor(fontSize * (width / measured.widest) * 0.98));
      if (next >= fontSize) break;
      note = `a word was too wide for ${width}px, so the type stepped down from ${style.fontSize}px to ${next}px`;
      fontSize = next;
    }
  }

  const lines = text.split('\n').length;
  const needed = Math.ceil(fontSize * style.lineHeight * lines);
  const height = Math.max(Math.round(Number(opts.height) || 0), needed);
  const box = resolveBox(page, { ...opts, width, height }, { width, height });
  return { ...box, text, fontSize, note };
}

/** Wrapped lines and the widest of them, using the engine that knows fonts. */
function measureWrap(
  ctx: CanvasRenderingContext2D,
  content: string,
  style: Record<string, unknown>,
  width: number,
): { lines: string[]; widest: number } | null {
  try {
    // defined() matters: createTextDocument SPREADS this over the engine defaults,
    // so an explicit `letterSpacing: undefined` replaces the default 0 and every
    // width becomes NaN — which fails silently as "cannot measure".
    const doc = createTextDocument(content, defined(style) as any, { width, height: 0 });
    const m = layoutText(ctx, doc);
    if (!m.lines.length) return null;
    return {
      lines: m.lines.map((l) => l.text),
      widest: Math.ceil(Math.max(...m.lines.map((l) => l.width))),
    };
  } catch {
    return null;
  }
}

/** Text layers whose boxes intersect, described so the caller can move one. */
function overlappingText(layerIds: string[]): string[] {
  const project = useProjectStore.getState().project;
  if (!project) return [];
  const boxes = layerIds
    .map((id) => project.layers[id])
    .filter((l): l is TextLayer => !!l && l.type === 'text')
    .map((l) => ({ id: l.id, t: l.transform, label: String(l.content ?? '').split('\n')[0].slice(0, 24) }));

  const out: string[] = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i].t;
      const b = boxes[j].t;
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (overlapX <= 0 || overlapY <= 0) continue;
      out.push(
        `"${boxes[i].label}" and "${boxes[j].label}" overlap by ${Math.round(overlapY)}px vertically. `
        + 'Text wraps to fit its box, so a headline can be taller than you assumed — '
        + 'move the lower one down or give it a y below the other box.',
      );
    }
  }
  return out.slice(0, 3);
}
/** Fonts must be LOADED before measuring: metrics taken against a fallback face
 *  size the box for the wrong typeface. Bounded, because a slow font CDN must
 *  not hold up a slide — a slightly stale metric beats a hung tool call. */
async function fontsReady(families: Array<unknown>, budgetMs = 4000): Promise<void> {
  const names = [...new Set(families.map((f) => (typeof f === 'string' ? f.trim() : '')).filter(Boolean))];
  if (!names.length) return;
  const loads = names.map((n) => loadGoogleFont(n).catch(() => {}));
  const ready = (globalThis as any).document?.fonts?.ready;
  await Promise.race([
    Promise.all([...loads, ready].filter(Boolean)),
    new Promise((r) => setTimeout(r, budgetMs)),
  ]);
}

/** Drop undefined keys so a patch never clobbers a field the caller omitted. */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

/** Families this editor can actually fetch. Anything else falls back silently,
 *  which is why the tools warn rather than pretend. */
function knownFontFamilies(): Set<string> {
  return new Set(getPopularFonts().map((f) => f.family));
}

/** Kick off the webfont fetch and report whether the family is even loadable.
 *  The canvas repaints itself when the font lands (Canvas listens for
 *  `document.fonts` loadingdone), so this never has to block the mutation. */
function requestFont(family: unknown): string | null {
  const name = typeof family === 'string' ? family.trim() : '';
  if (!name) return null;
  void loadGoogleFont(name).catch(() => {});
  if (!knownFontFamilies().has(name)) {
    return `"${name}" is not in this editor's font list, so it will fall back to a default typeface. Call img_list_fonts and pick from there.`;
  }
  return null;
}

// ── Fonts (read) ────────────────────────────────────────────────────────────

registerImageRpc('voidspace:img-list-fonts', () => {
  // The SAME list the font picker shows, grouped by the category each font
  // declares — so what the agent can offer and what the user sees never differ.
  const byCategory: Record<string, string[]> = {};
  for (const f of getPopularFonts()) {
    (byCategory[f.category] ??= []).push(f.family);
  }
  return {
    ok: true,
    categories: Object.entries(byCategory).map(([category, fonts]) => ({ category, fonts })),
    note: 'Pass any of these as fontFamily. They are Google Fonts, fetched on demand; a family outside this list may not render.',
  };
});

// ── Text ────────────────────────────────────────────────────────────────────

registerImageMutation('voidspace:img-add-text', 'Add text', (msg: any) => {
  const store = useProjectStore.getState();
  const project = store.project!;
  const page = resolvePage(project, msg?.pageId);
  if (!page) throw new Error(`No page with id ${msg?.pageId}`);
  if (page.id !== store.selectedArtboardId) store.selectArtboard(page.id);

  const content = String(msg?.text ?? '').trim();
  if (!content) throw new Error('text is required');

  const fontSize = Number(msg?.fontSize) || Math.round(page.size.width * 0.08);
  const lineHeight = Number(msg?.lineHeight) || 1.2;
  // Wrapped to the box, not just split on typed newlines — see fitTextToBox.
  const box = fitTextToBox(page, msg ?? {}, content, {
    fontSize,
    lineHeight,
    fontFamily: msg?.fontFamily,
    fontWeight: fontWeight(msg?.fontWeight),
    fontStyle: msg?.fontStyle,
    letterSpacing: msg?.letterSpacing,
    textAlign: msg?.textAlign,
  });

  const id = useProjectStore.getState().addTextLayer(box.text, {
    x: box.x, y: box.y, width: box.width, height: box.height,
    ...(msg?.rotation !== undefined ? { rotation: Number(msg.rotation) } : {}),
    ...(msg?.opacity !== undefined ? { opacity: Number(msg.opacity) } : {}),
  });

  // Style in the SAME transaction, so "add a headline" is one undo step rather
  // than an unstyled layer followed by a separate restyle.
  const layer = useProjectStore.getState().project!.layers[id] as TextLayer;
  const style = defined({
    fontFamily: msg?.fontFamily,
    fontSize: box.fontSize,
    fontWeight: fontWeight(msg?.fontWeight),
    fontStyle: msg?.fontStyle,
    textAlign: msg?.textAlign,
    verticalAlign: msg?.verticalAlign,
    lineHeight,
    letterSpacing: msg?.letterSpacing,
    color: msg?.color,
    strokeColor: msg?.strokeColor,
    strokeWidth: msg?.strokeWidth,
    backgroundColor: msg?.backgroundColor,
    backgroundPadding: msg?.backgroundPadding,
    backgroundRadius: msg?.backgroundRadius,
    textDecoration: msg?.textDecoration,
  });
  if (Object.keys(style).length) {
    useProjectStore.getState().updateLayer<TextLayer>(id, {
      style: { ...layer.style, ...style } as TextLayer['style'],
    });
  }

  const fontWarning = requestFont(msg?.fontFamily);

  return {
    layerId: id,
    pageId: page.id,
    bounds: box,
    ...(fontWarning ? { warning: fontWarning } : {}),
  };
});

// ── Shapes ──────────────────────────────────────────────────────────────────

registerImageMutation('voidspace:img-add-shape', 'Add shape', (msg: any) => {
  const store = useProjectStore.getState();
  const project = store.project!;
  const page = resolvePage(project, msg?.pageId);
  if (!page) throw new Error(`No page with id ${msg?.pageId}`);
  if (page.id !== store.selectedArtboardId) store.selectArtboard(page.id);

  const shapeType = String(msg?.shapeType ?? 'rectangle') as ShapeLayer['shapeType'];
  const box = resolveBox(page, msg ?? {}, {
    width: Math.round(page.size.width * 0.4),
    height: Math.round(page.size.width * 0.4),
  });

  const id = useProjectStore.getState().addShapeLayer(shapeType, {
    x: box.x, y: box.y, width: box.width, height: box.height,
    ...(msg?.rotation !== undefined ? { rotation: Number(msg.rotation) } : {}),
    ...(msg?.opacity !== undefined ? { opacity: Number(msg.opacity) } : {}),
  });

  const layer = useProjectStore.getState().project!.layers[id] as ShapeLayer;
  const shapeStyle = defined({
    fill: msg?.fill,
    fillOpacity: msg?.fillOpacity,
    stroke: msg?.stroke,
    strokeWidth: msg?.strokeWidth,
    cornerRadius: msg?.cornerRadius,
  });
  if (Object.keys(shapeStyle).length) {
    useProjectStore.getState().updateLayer<ShapeLayer>(id, {
      shapeStyle: { ...layer.shapeStyle, ...shapeStyle } as ShapeLayer['shapeStyle'],
    });
  }

  return { layerId: id, pageId: page.id, bounds: box };
});

// ── Images ──────────────────────────────────────────────────────────────────

/**
 * Fit a source into a box, preserving aspect.
 *  cover   — fill the box, cropping overflow (default for backgrounds)
 *  contain — fit entirely inside, letterboxed
 */
function fitBox(
  src: { width: number; height: number },
  box: { x: number; y: number; width: number; height: number },
  mode: 'cover' | 'contain' | 'stretch',
) {
  if (mode === 'stretch' || !src.width || !src.height) return box;
  const scale = mode === 'cover'
    ? Math.max(box.width / src.width, box.height / src.height)
    : Math.min(box.width / src.width, box.height / src.height);
  const width = Math.round(src.width * scale);
  const height = Math.round(src.height * scale);
  return {
    x: Math.round(box.x + (box.width - width) / 2),
    y: Math.round(box.y + (box.height - height) / 2),
    width,
    height,
  };
}

/**
 * Resolve one image source to an asset, fetching it if it is a url.
 *
 * Shared by `img-place-image` and `img-compose-slide` — the second was written
 * afterwards, and a slide that acquires its picture differently from a single
 * placement is a slide whose picture can be subtly different. Returns a refusal
 * rather than throwing, so a caller composing several images can report exactly
 * which one failed.
 */
async function resolveImageAsset(
  project: Project,
  spec: { assetId?: unknown; url?: unknown; name?: unknown },
): Promise<MediaAsset | ReturnType<typeof fail>> {
  const assetId = typeof spec?.assetId === 'string' ? spec.assetId : '';
  if (assetId) {
    const found = project.assets[assetId] ?? null;
    return found ?? fail('asset_not_found', `No asset with id ${assetId}`);
  }
  if (typeof spec?.url === 'string' && spec.url) {
    let asset: MediaAsset | null = null;
    try {
      const token = await getVoidspaceIdToken();
      asset = await libraryImageToAsset({ url: spec.url, name: spec?.name } as any, token);
    } catch (e: any) {
      return fail('fetch_failed', `Could not load that image: ${e?.message ?? e}`);
    }
    return asset ?? fail('fetch_failed', 'Could not load that image.');
  }
  return fail('bad_request', 'Pass assetId (already in the project) or url.');
}

registerImageAsyncMutation(
  'voidspace:img-place-image',
  'Place image',
  async (msg: any) => {
    const project = useProjectStore.getState().project!;
    const page = resolvePage(project, msg?.pageId);
    if (!page) return fail('page_not_found', `No page with id ${msg?.pageId}`);

    // The FETCH happens outside the transaction — a transaction must stay
    // synchronous so its commands commit as one atomic step, and network time
    // has no business inside an undo entry.
    const asset = await resolveImageAsset(project, msg ?? {});
    if ((asset as any).ok === false) return asset as ReturnType<typeof fail>;

    return { page, asset: asset as MediaAsset };
  },
  (msg: any, { page, asset }) => {
    const box = resolveBox(page, msg ?? {}, { width: page.size.width, height: page.size.height });
    const fit = (msg?.fit === 'contain' || msg?.fit === 'stretch') ? msg.fit : 'cover';
    const placed = fitBox({ width: asset.width, height: asset.height }, box, fit);

    const store = useProjectStore.getState();
    if (page.id !== store.selectedArtboardId) store.selectArtboard(page.id);
    // Registering the asset is itself undoable, so undo removes BOTH and leaves
    // no orphan in the Assets panel.
    if (!store.project!.assets[asset.id]) useProjectStore.getState().addAsset(asset);
    const layerId = useProjectStore.getState().addImageLayer(asset.id, placed);

    return { layerId, assetId: asset.id, pageId: page.id, bounds: placed };
  },
);

// ── Videos ──────────────────────────────────────────────────────────────────

/**
 * PUT A VIDEO ON A SLIDE, OR MAKE A PICTURE PLAY ONE.
 *
 * Three shapes, one call:
 *   url (+ placement)       a new layer: a frame of the video as its poster,
 *                           the video playing in its place when presenting.
 *   layerId + url           an EXISTING picture becomes that video's poster —
 *                           how a still of a film on a slide becomes the film.
 *   layerId + settings      change autoplay/loop/muted; `remove: true` turns
 *                           it back into a plain picture.
 *
 * The url must be a durable https link (search_media / upload results). The
 * poster is read from the video itself unless posterUrl/posterAssetId is given;
 * when the host refuses a frame read, a drawn placeholder is used and the video
 * still plays.
 */
type VideoPrep =
  | { mode: 'remove'; layerId: string }
  | { mode: 'attach'; layerId: string; video: VideoSource }
  | { mode: 'place'; page: Artboard; poster: MediaAsset; video: VideoSource; size: { width: number; height: number } };

function videoSettings(msg: any): Partial<VideoSource> {
  return {
    ...(typeof msg?.autoplay === 'boolean' ? { autoplay: msg.autoplay } : {}),
    ...(typeof msg?.loop === 'boolean' ? { loop: msg.loop } : {}),
    ...(typeof msg?.muted === 'boolean' ? { muted: msg.muted } : {}),
    ...(typeof msg?.name === 'string' && msg.name ? { name: msg.name } : {}),
  };
}

registerImageAsyncMutation<VideoPrep, Record<string, unknown>>(
  'voidspace:img-place-video',
  'Place video',
  async (msg: any) => {
    const project = useProjectStore.getState().project!;
    const url = typeof msg?.url === 'string' ? msg.url.trim() : '';
    if (url && !isDurableVideoUrl(url)) {
      return fail('bad_url', 'Pass a durable https video link (a search_media or upload result). blob: and data: links only play in the tab that made them.');
    }

    if (typeof msg?.layerId === 'string' && msg.layerId) {
      const layer = project.layers[msg.layerId];
      if (!layer) return fail('layer_not_found', `No layer with id ${msg.layerId}`);
      if (layer.type !== 'image') return fail('not_an_image', 'A video plays in place of a PICTURE layer; that layer is not one.');
      if (msg?.remove === true) return { mode: 'remove', layerId: layer.id };
      const existing = layerVideo(layer);
      const target = url || existing?.url || '';
      if (!target) return fail('bad_request', 'Pass url: that picture has no video yet.');
      let meta: Partial<VideoSource> = {};
      if (target !== existing?.url) {
        // Size and length for the inspector and the agent; the picture stays the poster.
        const probe = await probeVideo(target, { timeoutMs: 20_000 }).catch(() => null);
        if (probe) {
          meta = {
            width: probe.width,
            height: probe.height,
            ...(probe.durationSec ? { durationSec: Math.round(probe.durationSec * 100) / 100 } : {}),
          };
        }
      }
      const video: VideoSource = {
        autoplay: true,
        loop: false,
        muted: false,
        ...(target === existing?.url ? existing : {}),
        ...meta,
        ...videoSettings(msg),
        url: target,
      };
      return { mode: 'attach', layerId: layer.id, video };
    }

    if (!url) return fail('bad_request', 'Pass url (the video), or layerId to change a video already on the page.');
    const page = resolvePage(project, msg?.pageId);
    if (!page) return fail('page_not_found', `No page with id ${msg?.pageId}`);

    let probe: VideoProbe;
    try {
      probe = await probeVideo(url, { name: msg?.name });
    } catch (e: any) {
      return fail('fetch_failed', `Could not load that video: ${e?.message ?? e}`);
    }
    let poster: MediaAsset;
    if (msg?.posterUrl || msg?.posterAssetId) {
      const found = await resolveImageAsset(project, {
        assetId: msg?.posterAssetId, url: msg?.posterUrl, name: `${msg?.name || 'Video'} (poster)`,
      });
      if ((found as any).ok === false) return found as ReturnType<typeof fail>;
      poster = found as MediaAsset;
    } else {
      poster = posterAsset(probe, String(msg?.name || 'Video'));
    }
    const video: VideoSource = {
      url,
      autoplay: true,
      loop: false,
      muted: false,
      width: probe.width,
      height: probe.height,
      ...(probe.durationSec ? { durationSec: Math.round(probe.durationSec * 100) / 100 } : {}),
      ...videoSettings(msg),
    };
    return { mode: 'place', page, poster, video, size: { width: probe.width, height: probe.height } };
  },
  (msg: any, prep) => {
    const store = useProjectStore.getState();
    if (prep.mode === 'remove') {
      store.updateLayer<ImageLayer>(prep.layerId, { video: undefined });
      return { layerId: prep.layerId, video: null };
    }
    if (prep.mode === 'attach') {
      store.updateLayer<ImageLayer>(prep.layerId, { video: prep.video });
      return { layerId: prep.layerId, video: { ...prep.video } };
    }
    const { page, poster, video, size } = prep;
    const fallback = videoBox(page, size);
    const box = resolveBox(page, msg ?? {}, { width: fallback.width, height: fallback.height });
    const fit = (msg?.fit === 'cover' || msg?.fit === 'stretch') ? msg.fit : 'contain';
    const placed = fitBox(size, box, fit);
    if (page.id !== store.selectedArtboardId) store.selectArtboard(page.id);
    if (!useProjectStore.getState().project!.assets[poster.id]) useProjectStore.getState().addAsset(poster);
    const layerId = useProjectStore.getState().addImageLayer(poster.id, placed);
    useProjectStore.getState().updateLayer<ImageLayer>(layerId, { name: video.name || 'Video', video });
    return { layerId, assetId: poster.id, pageId: page.id, bounds: placed, video: { ...video } };
  },
);

// ── Place a composition ─────────────────────────────────────────────────────

/**
 * PUT A DESIGNED BLOCK ON THE PAGE, AND KEEP IT A BLOCK.
 *
 * `img_compose_slide` builds a slide out of primitives — a rectangle, a
 * headline, a picture — which is the right tool when nothing in the library
 * fits. A composition is the opposite trade: the layout, the type scale, the
 * motion and the margins were designed once by somebody who knew what they were
 * doing, and the agent supplies only the words. That is both cheaper and better
 * looking, and it is the difference between an agent that lays out a deck and
 * one that fills one in.
 *
 * WHAT LANDS IS AN IMAGE LAYER carrying a `CompositionSource`, not a new layer
 * type — which is what makes z-order, opacity, blend modes, masks, transforms
 * and export work with no special cases anywhere downstream.
 *
 * ── SLOTS, NEVER VARIABLES ──────────────────────────────────────────────────
 * The board settled this vocabulary and this surface uses the same one. A block
 * declares SLOTS; `variables` is the older word for the same idea and still
 * appears in some block metadata, so a model that has seen both will reach for
 * it. Accepting it quietly would let the wrong word spread across two surfaces,
 * and IGNORING it would drop the agent's content on the floor with an `ok` in
 * front of it. So it is refused, by name, with the fix in the message.
 */
registerImageAsyncMutation(
  'voidspace:img-place-composition',
  'Place composition',
  async (msg: any) => {
    const project = useProjectStore.getState().project!;
    const page = resolvePage(project, msg?.pageId);
    if (!page) return fail('page_not_found', `No page with id ${msg?.pageId}`);

    if (msg?.variables !== undefined && msg?.slots === undefined) {
      return fail(
        'bad_request',
        'This surface takes `slots`, not `variables`. Send the values as slots — the same '
        + 'shape the board uses and the same one the Inspector edits.',
      );
    }

    const block = typeof msg?.block === 'string' ? msg.block.trim() : '';
    const html = typeof msg?.html === 'string' ? msg.html : '';
    if (!block && !html) {
      return fail('bad_request', 'Pass block (a name from the library) or html (authored markup).');
    }

    const slots: Record<string, string> = {};
    if (msg?.slots !== undefined) {
      if (typeof msg.slots !== 'object' || Array.isArray(msg.slots) || msg.slots === null) {
        return fail('bad_request', 'slots must be an object of slot name to value.');
      }
      for (const [k, v] of Object.entries(msg.slots as Record<string, unknown>)) {
        if (v === null || v === undefined) continue;
        // Empty means unfilled, and STORING the blank is not the same as leaving
        // it out: the cache key carries every key it finds, so the blank would
        // give two identical slides two different renders.
        const s = String(v);
        if (s.trim()) slots[k] = s;
      }
    }

    /**
     * The block is fetched BEFORE the transaction opens, because a transaction
     * has to stay synchronous — its commands commit as one atomic undo entry,
     * and a network round trip has no business inside one. A failed fetch
     * therefore leaves no undo entry at all, rather than an empty one the user
     * has to step back through.
     */
    let manifest: Record<string, SlotSpec> = {};
    let tier: CompositionSource['tier'];
    if (block) {
      const doc = await loadBlock(block);
      if (!doc) {
        return fail(
          'block_not_found',
          `No block named "${block}" could be loaded. Call find_blocks to see what exists.`,
        );
      }
      manifest = doc.slots;
      tier = doc.tier;
    }

    /**
     * A SLOT THE BLOCK DOES NOT DECLARE IS REFUSED, not warned about.
     *
     * The same reasoning as a compose_slide image that fails to fetch: a slide
     * committed with the headline missing looks finished and is not, and the
     * agent — which got an `ok` back — has no reason to look. Naming the keys
     * that exist lets it fix the call in one turn.
     *
     * Only enforced when there IS a manifest. Authored html declares nothing, and
     * refusing every slot on it would make the authored path unusable.
     */
    const declared = Object.keys(manifest);
    if (declared.length) {
      const unknown = Object.keys(slots).filter((k) => !manifest[k]);
      if (unknown.length) {
        return fail(
          'unknown_slot',
          `"${block}" does not declare ${unknown.map((k) => `"${k}"`).join(', ')}. `
          + `Its slots are: ${declared.join(', ')}.`,
        );
      }
    }

    return { page, block, html, slots, manifest, tier };
  },
  (msg: any, { page, block, html, slots, manifest, tier }) => {
    const box = resolveBox(page, msg ?? {}, { width: page.size.width, height: page.size.height });

    /**
     * THE FRAME DEFAULTS TO THE PAGE, NOT TO THE LAYER'S BOX.
     *
     * The frame is what the block LAYS OUT in, and laying out is not scaling:
     * text rewraps and `clamp()` resolves against the frame's width. A block
     * given a 400px frame because it happens to sit in a 400px column is a block
     * designed at 400px — tiny type, different line breaks — and then scaled to
     * fit, which is a different design rather than a smaller one. The page's own
     * frame is the decision the deck already made, and the layer box scales it.
     */
    const frameWidth = Math.max(1, Math.round(Number(msg?.frameWidth) || page.size.width));
    const frameHeight = Math.max(1, Math.round(Number(msg?.frameHeight) || page.size.height));

    const poseTime = msg?.poseTime === undefined || msg.poseTime === 'end'
      ? 'end'
      : (Number.isFinite(Number(msg.poseTime)) ? Number(msg.poseTime) : 'end');

    const composition: CompositionSource = {
      ...(block ? { block, tier } : {}),
      ...(html ? { inlineHtml: html } : {}),
      slots,
      fillMode: msg?.fillMode === 'preview' ? 'preview' : 'render',
      poseTime,
      frameWidth,
      frameHeight,
      /**
       * NO RENDER EXISTS YET, so the hash must say so. `renderHash` records
       * which render the layer's pixels came from; stamping a current one here
       * would tell `needsRerender` that pixels nobody has made are up to date.
       */
      renderHash: '',
    };

    const store = useProjectStore.getState();
    if (page.id !== store.selectedArtboardId) store.selectArtboard(page.id);

    /**
     * The layer carries no asset. A composition's pixels come from a render that
     * happens elsewhere, and until one exists the live frame over the canvas is
     * what shows it — which is also why placing one selects it, since the live
     * frame follows the selection.
     */
    const layerId = useProjectStore.getState().addImageLayer('', box);
    useProjectStore.getState().updateLayer<ImageLayer>(layerId, {
      name: String(msg?.name || block || 'Composition'),
      composition,
    });

    // What the block declares but nobody filled. Reported rather than silently
    // dropped, so the agent can say "this block also takes a subtitle" instead
    // of shipping a slide with a hole in it.
    const unfilled = Object.keys(manifest).filter((k) => !slots[k]);

    /**
     * Start the render now, and do NOT wait for it.
     *
     * A block render is a browser starting on the user's machine — tens of
     * seconds. Holding the tool call open for it would stall the agent mid-deck,
     * and the guidance already tells it the pixels arrive a beat later. Failures
     * are swallowed here on purpose: the live frame still shows the design, and
     * the sweep on load will try again.
     */
    void bakeComposition(layerId).catch(() => {});

    return { layerId, pageId: page.id, bounds: box, frameWidth, frameHeight, block, tier, unfilled };
  },
);

// ── Generic layer edit ──────────────────────────────────────────────────────

/**
 * ── WHY EDITING A PLACED BLOCK LIVES HERE ────────────────────────────────────
 * Changing one slot on a slide used to mean calling img_place_composition
 * again, and re-placing is not editing: every OTHER slot has to be retyped from
 * memory, anything forgotten silently reverts to the block's sample or vanishes,
 * and the slide arrives as a new layer — new id, new bake, and the old one still
 * on the page. Asking for "the same deck but it fades in" therefore cost a full
 * re-type of every slide and risked losing words on each one.
 *
 * A slot patch is the honest shape of that edit: merge over what is already
 * there, leave the rest alone.
 */
registerImageAsyncMutation(
  'voidspace:img-edit-layer',
  'Edit layer',
  async (msg: any) => {
    /**
     * These THROW rather than returning a refusal, and deliberately: this
     * handler answered a bad argument with `voidspace:error` long before it
     * grew a prepare step, and quietly changing the shape of an error is how a
     * caller's error handling stops running. One tool, one error shape.
     */
    const project = useProjectStore.getState().project!;
    const ids: string[] = Array.isArray(msg?.layerIds)
      ? msg.layerIds
      : (msg?.layerId ? [msg.layerId] : []);
    if (!ids.length) throw new Error('layerId or layerIds is required');

    const missing = ids.filter((id) => !project.layers[id]);
    if (missing.length) throw new Error(`unknown layerIds: ${missing.join(', ')}`);

    // Nothing to look up unless slots are being patched — the common edit
    // (move, recolour, retype) must not pay for a block fetch.
    if (msg?.slots === undefined) return { manifests: {} as Record<string, Record<string, SlotSpec>> };

    if (typeof msg.slots !== 'object' || Array.isArray(msg.slots) || msg.slots === null) {
      throw new Error('slots must be an object of slot name to value.');
    }

    const notBlocks = ids.filter((id) => !(project.layers[id] as ImageLayer)?.composition);
    if (notBlocks.length) {
      throw new Error(
        `slots only apply to a placed block; ${notBlocks.join(', ')} `
        + `${notBlocks.length > 1 ? 'are not' : 'is not'} one. `
        + 'For a text layer use `text`, and for its styling the font and colour fields.',
      );
    }

    /**
     * A SLOT THE BLOCK DOES NOT DECLARE IS REFUSED, exactly as at placement.
     * An accepted-but-ignored slot is the worst outcome: the agent is told the
     * edit landed, and the slide it describes is not the slide on screen.
     */
    const manifests: Record<string, Record<string, SlotSpec>> = {};
    for (const id of ids) {
      const source = (project.layers[id] as ImageLayer).composition!;
      // Authored html declares nothing, so there is nothing to check it against.
      if (!source.block) continue;
      const doc = await loadBlock(source.block);
      if (!doc) continue;
      manifests[id] = doc.slots;
      const declared = Object.keys(doc.slots);
      if (!declared.length) continue;
      const unknown = Object.keys(msg.slots).filter((k) => !doc.slots[k]);
      if (unknown.length) {
        throw new Error(
          `"${source.block}" does not declare ${unknown.map((k) => `"${k}"`).join(', ')}. `
          + `Its slots are: ${declared.join(', ')}.`,
        );
      }
    }
    return { manifests };
  },
  (msg: any, _prepared) => {
    // Ids and existence were settled in `prepare`; re-deriving the list is
    // cheaper than threading it through, and the store is read fresh below.
    const ids: string[] = Array.isArray(msg?.layerIds)
      ? msg.layerIds
      : (msg?.layerId ? [msg.layerId] : []);

    const touched: string[] = [];
    const warnings: string[] = [];
    const recomposed: string[] = [];
    for (const id of ids) {
      // Read FRESH each iteration. `project` was captured before the loop, and a
      // previous iteration may already have changed this layer — merging a style
      // onto a stale copy would silently drop the earlier change.
      const layer = useProjectStore.getState().project!.layers[id] as Layer;

      const transform = defined({
        x: msg?.x, y: msg?.y, width: msg?.width, height: msg?.height,
        rotation: msg?.rotation, opacity: msg?.opacity,
      });
      if (Object.keys(transform).length) {
        useProjectStore.getState().updateLayerTransform(id, transform as any);
      }

      const base = defined({
        name: msg?.name,
        visible: msg?.visible,
        locked: msg?.locked,
      });
      if (msg?.blendMode !== undefined) {
        (base as any).blendMode = { ...(layer.blendMode as any), mode: msg.blendMode };
      }
      if (Object.keys(base).length) useProjectStore.getState().updateLayer(id, base as any);

      if (layer.type === 'text') {
        const tl = useProjectStore.getState().project!.layers[id] as TextLayer;
        const patch: Partial<TextLayer> = {};
        if (typeof msg?.text === 'string') (patch as any).content = msg.text;
        const style = defined({
          fontFamily: msg?.fontFamily, fontSize: msg?.fontSize, fontWeight: fontWeight(msg?.fontWeight),
          fontStyle: msg?.fontStyle, textAlign: msg?.textAlign, verticalAlign: msg?.verticalAlign,
          lineHeight: msg?.lineHeight, letterSpacing: msg?.letterSpacing, color: msg?.color,
          strokeColor: msg?.strokeColor, strokeWidth: msg?.strokeWidth,
          backgroundColor: msg?.backgroundColor, backgroundPadding: msg?.backgroundPadding,
          backgroundRadius: msg?.backgroundRadius, textDecoration: msg?.textDecoration,
        });
        if (Object.keys(style).length) patch.style = { ...tl.style, ...style } as TextLayer['style'];
        if (Object.keys(patch).length) useProjectStore.getState().updateLayer<TextLayer>(id, patch);
        const w = requestFont(msg?.fontFamily);
        if (w) warnings.push(w);
      }

      if (layer.type === 'shape') {
        const sl = useProjectStore.getState().project!.layers[id] as ShapeLayer;
        const shapeStyle = defined({
          fill: msg?.fill, fillOpacity: msg?.fillOpacity, stroke: msg?.stroke,
          strokeWidth: msg?.strokeWidth, cornerRadius: msg?.cornerRadius,
        });
        if (Object.keys(shapeStyle).length) {
          useProjectStore.getState().updateLayer<ShapeLayer>(id, {
            shapeStyle: { ...sl.shapeStyle, ...shapeStyle } as ShapeLayer['shapeStyle'],
          });
        }
      }

      const il = useProjectStore.getState().project!.layers[id] as ImageLayer;
      if (msg?.slots !== undefined && il.composition) {
        const next: Record<string, string> = { ...(il.composition.slots || {}) };
        for (const [k, v] of Object.entries(msg.slots as Record<string, unknown>)) {
          /**
           * AN EMPTY VALUE CLEARS THE SLOT. At placement a blank means "never
           * filled" and is dropped; on an edit it is the only way to say "take
           * this line off the slide". Deleting the key rather than storing "" is
           * what keeps the cache honest — the fingerprint carries every key it
           * finds, so a stored blank would give a cleared slide and a slide that
           * never had the line two different renders of the same picture.
           */
          const s = v === null || v === undefined ? '' : String(v);
          if (s.trim()) next[k] = s;
          else delete next[k];
        }
        useProjectStore.getState().updateLayer<ImageLayer>(id, {
          composition: { ...il.composition, slots: next },
        });
        recomposed.push(id);
      }

      touched.push(id);
    }

    /**
     * The pixels are now out of date — `renderHash` still names the render the
     * old words produced, which is exactly what `needsRerender` compares. Kicked
     * off and NOT awaited, like placement: a block render is tens of seconds and
     * the live frame already shows the change.
     */
    for (const id of recomposed) void bakeComposition(id).catch(() => {});

    return {
      layerIds: touched,
      ...(recomposed.length ? { recomposed } : {}),
      ...(warnings.length ? { warning: warnings[0] } : {}),
    };
  },
);

/**
 * ── THE DOCUMENT BEHIND A PLACED BLOCK ───────────────────────────────────────
 *
 * Read-only, and it exists so "save this block to my library" does not require
 * the agent to re-emit a whole HTML document it already put on the canvas.
 *
 * Returns the AUTHORED html when the layer carries its own (the agent edited a
 * block and placed the result), and otherwise resolves the named block. Either
 * way the caller gets exactly what is on screen, which is the thing the user
 * just approved.
 */
registerImageRpc('voidspace:img-composition-html', async (msg: any) => {
  const project = useProjectStore.getState().project;
  if (!project) return fail('no_project', 'No image project is open.');

  const layerId = String(msg?.layerId ?? '');
  const layer = project.layers[layerId] as ImageLayer | undefined;
  if (!layer) return fail('unknown_layer', `No layer with id ${layerId}`);

  const source = layer.composition;
  if (!source) {
    return fail(
      'not_a_block',
      `"${layer.name}" is an ordinary layer, not a placed block. Only a block has a document to save.`,
    );
  }

  const resolved = await resolveComposition(source);
  if (!resolved) {
    return fail('unresolved', 'That block could not be loaded, so there is nothing to save.');
  }

  return {
    ok: true,
    html: resolved.html,
    /** Set when the layer carries its own markup rather than pointing at a block. */
    authored: !!String(source.inlineHtml ?? '').trim(),
    block: source.block ?? '',
    slots: source.slots ?? {},
    frameWidth: source.frameWidth,
    frameHeight: source.frameHeight,
    name: layer.name,
  };
});

/**
 * ── KEEP A PIECE OF THE CANVAS ───────────────────────────────────────────────
 *
 * Registered as a plain RPC rather than a mutation: it changes nothing about
 * the document, so it must not open a transaction, must not appear in the undo
 * stack, and must not be blocked by an `expectRev` check — saving a crop while
 * the user moves something is not a conflict.
 *
 * Everything that makes it a real library asset — dedupe, ownership, the
 * catalog and per-kind index, and metering the bytes against the user's storage
 * quota — happens in `POST /api/media-library/upload`, the one endpoint every
 * other editor already uploads through. See `library-save.ts`.
 */
registerImageRpc('voidspace:img-save-asset', async (msg: any) => {
  const project = useProjectStore.getState().project;
  if (!project) return fail('no_project', 'No image project is open.');

  const page = resolvePage(project, msg?.pageId);
  if (!page) return fail('page_not_found', `No page with id ${msg?.pageId}`);

  const ids: string[] = Array.isArray(msg?.layerIds)
    ? msg.layerIds
    : (msg?.layerId ? [msg.layerId] : []);
  const missing = ids.filter((id) => !project.layers[id]);
  if (missing.length) return fail('unknown_layer', `unknown layerIds: ${missing.join(', ')}`);

  const region = msg?.region && typeof msg.region === 'object'
    ? {
        x: Number(msg.region.x) || 0,
        y: Number(msg.region.y) || 0,
        width: Number(msg.region.width) || 0,
        height: Number(msg.region.height) || 0,
      }
    : undefined;

  /**
   * A NAME, DERIVED WHEN NOT GIVEN. The file name is what the library shows in
   * search and in a pack listing, so falling through to "cutout.png" for every
   * save would make a folder nobody can read.
   */
  const named = String(msg?.name ?? '').trim()
    || (ids.length === 1 ? String(project.layers[ids[0]]?.name ?? '') : '')
    || page.name;

  const token = await getVoidspaceIdToken().catch(() => null);
  if (!token) {
    return fail('signed_out', 'Saving to the library needs the user to be signed in.');
  }

  const result = await saveRegionToLibrary(
    project,
    page,
    {
      layerIds: ids.length ? ids : undefined,
      region,
      // Default ON for a single layer: the reason to save one layer is almost
      // always that it has just been cut out of its background, and saving the
      // page-sized transparent rectangle around it keeps mostly nothing.
      trim: msg?.trim === undefined ? ids.length === 1 : msg.trim !== false,
      name: named,
      scale: Number(msg?.scale) || 1,
    },
    { getIdToken: async () => token },
    uploadToLibrary,
  );

  if (!result.ok) {
    const why: Record<string, string> = {
      empty: 'Nothing to save — every pixel in that area is transparent.',
      no_layers: 'No layers to draw. Name a layer, or leave layerIds off for the whole page.',
      render_failed: 'That area could not be rendered.',
      upload_failed: 'The library refused the upload — it may be over the storage quota.',
    };
    return fail(result.reason ?? 'save_failed', why[result.reason ?? ''] ?? 'Could not save it.');
  }

  return {
    ok: true,
    fileName: result.fileName,
    width: result.width,
    height: result.height,
    bytes: result.bytes,
    note: 'Saved to the user\'s media library, private to them. Find it later with search_media.',
  };
});

// ── Arrange ─────────────────────────────────────────────────────────────────

registerImageMutation('voidspace:img-arrange', 'Arrange layers', (msg: any) => {
  const store = useProjectStore.getState();
  const project = store.project!;
  const action = String(msg?.action ?? '');
  const ids: string[] = Array.isArray(msg?.layerIds) ? msg.layerIds : (msg?.layerId ? [msg.layerId] : []);

  const requireIds = () => {
    if (!ids.length) throw new Error(`${action} needs layerId or layerIds`);
    const missing = ids.filter((id) => !project.layers[id]);
    if (missing.length) throw new Error(`unknown layerIds: ${missing.join(', ')}`);
  };

  /**
   * Stacking order is per page, and each layer is reordered on ITS OWN page.
   * This used to act on the open page whatever page the layer was on: sending
   * five pages' backgrounds to the back from page 6 listed all five on page 6
   * too, left them on top of the text on their own pages, and the document
   * then failed to reopen.
   */
  const requireTopLevel = () => {
    requireIds();
    const nested = ids.filter((id) => !project.artboards.some((a) => a.layerIds.includes(id)));
    if (nested.length) {
      throw new Error(
        `${nested.join(', ')} ${nested.length > 1 ? 'are' : 'is'} inside a group; `
        + 'arrange the group, or ungroup first.',
      );
    }
  };
  /** Which pages a reorder touched, so the caller can see it stayed on them. */
  const pagesOf = (list: string[]) =>
    [...new Set(list.map((id) => pageOfLayerId(project, id)?.id).filter((x): x is string => !!x))];

  switch (action) {
    case 'delete':
      requireIds();
      useProjectStore.getState().removeLayers(ids);
      return { removed: ids };

    case 'duplicate': {
      requireIds();
      const copies = useProjectStore.getState().duplicateLayers(ids);
      return { layerIds: copies };
    }

    case 'group': {
      requireTopLevel();
      if (ids.length < 2) throw new Error('group needs at least two layers');
      const pages = new Set(ids.map((id) => pageOfLayerId(project, id)?.id));
      if (pages.size > 1) throw new Error('group needs layers on the same page');
      const groupId = useProjectStore.getState().groupLayers(ids);
      if (!groupId || !useProjectStore.getState().project!.layers[groupId]) throw new Error('those layers could not be grouped');
      return { groupId };
    }

    case 'ungroup':
      requireTopLevel();
      for (const id of ids) useProjectStore.getState().ungroupLayers(id);
      return { ungrouped: ids };

    case 'bring_to_front':
      requireTopLevel();
      for (const id of ids) useProjectStore.getState().moveLayerToTop(id);
      return { layerIds: ids, pages: pagesOf(ids) };

    case 'send_to_back':
      requireTopLevel();
      for (const id of ids) useProjectStore.getState().moveLayerToBottom(id);
      return { layerIds: ids, pages: pagesOf(ids) };

    case 'bring_forward':
      requireTopLevel();
      for (const id of ids) useProjectStore.getState().moveLayerUp(id);
      return { layerIds: ids, pages: pagesOf(ids) };

    case 'send_backward':
      requireTopLevel();
      for (const id of ids) useProjectStore.getState().moveLayerDown(id);
      return { layerIds: ids, pages: pagesOf(ids) };

    case 'align': {
      requireIds();
      // Aligned against the layer's OWN page — the common intent ("centre the
      // headline") — whichever page happens to be open.
      const how = String(msg?.align ?? 'center');
      for (const id of ids) {
        const page = pageOfLayerId(useProjectStore.getState().project!, id) ?? activeArtboard(project);
        if (!page) throw new Error('no page for layer ' + id);
        const W = page.size.width;
        const H = page.size.height;
        const t = useProjectStore.getState().project!.layers[id].transform;
        const patch: Record<string, number> = {};
        if (how.includes('left')) patch.x = 0;
        else if (how.includes('right')) patch.x = W - t.width;
        else if (how.includes('center') || how.includes('centre')) patch.x = Math.round((W - t.width) / 2);
        if (how.includes('top')) patch.y = 0;
        else if (how.includes('bottom')) patch.y = H - t.height;
        else if (how.includes('middle')) patch.y = Math.round((H - t.height) / 2);
        if (Object.keys(patch).length) {
          useProjectStore.getState().updateLayerTransform(id, patch as any);
        }
      }
      return { layerIds: ids, align: how };
    }

    default:
      throw new Error(`unknown arrange action: ${action}`);
  }
});

// ── Pages (artboards) ───────────────────────────────────────────────────────

registerImageMutation('voidspace:img-page', 'Edit pages', (msg: any) => {
  const store = useProjectStore.getState();
  const project = store.project!;
  const action = String(msg?.action ?? '');

  switch (action) {
    case 'add': {
      const first = project.artboards[0];
      const size = {
        width: Math.max(1, Math.round(Number(msg?.width) || first?.size.width || 1080)),
        height: Math.max(1, Math.round(Number(msg?.height) || first?.size.height || 1080)),
      };
      const name = String(msg?.name || `Page ${project.artboards.length + 1}`);
      const id = useProjectStore.getState().addArtboard(name, size);
      if (msg?.select !== false) useProjectStore.getState().selectArtboard(id);
      return { pageId: id, name, size };
    }

    case 'remove': {
      const id = String(msg?.pageId ?? '');
      if (!project.artboards.some((a) => a.id === id)) throw new Error(`no page with id ${id}`);
      if (project.artboards.length <= 1) throw new Error('cannot remove the only page');
      useProjectStore.getState().removeArtboard(id);
      return { removed: id };
    }

    case 'select': {
      const id = String(msg?.pageId ?? '');
      if (!project.artboards.some((a) => a.id === id)) throw new Error(`no page with id ${id}`);
      useProjectStore.getState().selectArtboard(id);
      return { pageId: id };
    }

    case 'resize': {
      const id = String(msg?.pageId || store.selectedArtboardId || '');
      const ab = project.artboards.find((a) => a.id === id);
      if (!ab) throw new Error(`no page with id ${id}`);
      const size = {
        width: Math.max(1, Math.round(Number(msg?.width) || ab.size.width)),
        height: Math.max(1, Math.round(Number(msg?.height) || ab.size.height)),
      };
      useProjectStore.getState().updateArtboard(id, { size } as any);
      return { pageId: id, size };
    }

    case 'rename': {
      const id = String(msg?.pageId || store.selectedArtboardId || '');
      if (!project.artboards.some((a) => a.id === id)) throw new Error(`no page with id ${id}`);
      useProjectStore.getState().updateArtboard(id, { name: String(msg?.name ?? '') } as any);
      return { pageId: id, name: msg?.name };
    }

    /**
     * MOVE TAKES A HUMAN POSITION, NOT AN INDEX.
     *
     * "Put the pricing slide third" is the request; `toIndex: 2` is a
     * translation the model gets wrong often enough to matter, and getting it
     * wrong silently reorders somebody's deck. `position` is 1-based, the same
     * number printed under the thumbnail and the same one the user says out loud.
     */
    case 'move': {
      const id = String(msg?.pageId || store.selectedArtboardId || '');
      const from = project.artboards.findIndex((a) => a.id === id);
      if (from < 0) throw new Error(`no page with id ${id}`);
      const count = project.artboards.length;
      const asked = Number(msg?.position);
      if (!Number.isFinite(asked)) throw new Error('move needs `position` — a 1-based slide number');
      // Clamp rather than refuse: "move it to the end" is often sent as a
      // number past the end, and doing what was meant beats an error.
      const to = Math.min(count - 1, Math.max(0, Math.round(asked) - 1));
      useProjectStore.getState().reorderArtboards(from, to);
      return { pageId: id, from: from + 1, position: to + 1, pageCount: count };
    }

    case 'set_background': {
      const id = String(msg?.pageId || store.selectedArtboardId || '');
      if (!project.artboards.some((a) => a.id === id)) throw new Error(`no page with id ${id}`);
      useProjectStore.getState().updateArtboard(id, {
        background: { type: 'color', color: String(msg?.color ?? '#ffffff') },
      } as any);
      return { pageId: id, color: msg?.color };
    }

    /**
     * SPEAKER NOTES — what the presenter says over this page.
     *
     * Replaces the page's notes with `notes` (an empty string clears them).
     * Notes are never drawn on the page; Present mode shows them on S and the
     * PowerPoint export carries them as the slide's notes.
     */
    case 'notes': {
      const id = String(msg?.pageId || store.selectedArtboardId || '');
      if (!project.artboards.some((a) => a.id === id)) throw new Error(`no page with id ${id}`);
      if (typeof msg?.notes !== 'string') throw new Error('notes needs `notes` — the text to keep for this page');
      const text = msg.notes.replace(/\s+$/, '');
      useProjectStore.getState().updateArtboard(id, { notes: text || undefined } as any);
      return { pageId: id, notes: text, chars: text.length };
    }

    default:
      throw new Error(`unknown page action: ${action}`);
  }
});

// ── Compose a whole slide in one call ───────────────────────────────────────

/**
 * ONE SLIDE, ONE CALL, ONE UNDO STEP.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 * A slide is a page, a background, a headline, some body copy, usually a picture
 * and often a rule or a scrim. Built one tool call at a time that is six or seven
 * round trips, six or seven undo entries, and — on a ten-slide deck — the better
 * part of a hundred calls. Three separate costs, and the third is the one that
 * actually shows:
 *
 *   • MONEY. Every round trip is a full model call carrying the whole context.
 *     The slide's CONTENT is decided once; paying to re-establish it seven times
 *     is paying for nothing.
 *   • TIME, and worse, VISIBLE time — the user watches the slide assemble itself
 *     one layer at a time, which looks like the tool struggling rather than
 *     working.
 *   • UNDO. Seven entries means "undo that slide" is seven Ctrl+Zs, and the
 *     first six leave a half-built slide on screen. One entry means one press.
 *
 * `board_draw` already established the shape on the board surface for the same
 * reasons — send the whole picture, get one undoable action — and this is
 * deliberately its counterpart rather than a second idea.
 *
 * ── WHY IT DOES NOT REPLACE THE SINGLE-LAYER TOOLS ──────────────────────────
 * Composing is not editing. "Move the headline up a bit" must stay one small,
 * cheap, individually-undoable change; routing that through a whole-slide call
 * would rebuild the slide to nudge one layer. This is for BUILDING a slide;
 * `img_add_text` and `img_edit_layer` remain right for changing one.
 *
 * ── ORDER IS Z-ORDER ────────────────────────────────────────────────────────
 * Elements are added in the order given, so later ones sit on top. That makes
 * the natural way to write a slide — background first, then the scrim, then the
 * type — also the correct way, with no separate arrange step.
 */
/** One member PER kind, not `'text' | 'shape'` on a shared member: a union whose
 *  discriminant is itself a union does not narrow away, so the image branch would
 *  still be seen as possibly-text and `asset` unreachable. */
type PreparedElement =
  | { kind: 'text'; spec: any }
  | { kind: 'shape'; spec: any }
  | { kind: 'image'; spec: any; asset: MediaAsset };

registerImageAsyncMutation(
  'voidspace:img-compose-slide',
  'Compose slide',
  async (msg: any) => {
    const project = useProjectStore.getState().project!;

    const elements = Array.isArray(msg?.elements) ? msg.elements : [];
    if (!elements.length) {
      return fail('bad_request', 'elements is required — send the whole slide in one call.');
    }
    if (elements.length > 24) {
      return fail(
        'too_many',
        `${elements.length} elements on one slide. A slide that needs more than about a dozen `
        + 'is not a slide — split it, or you are building something the audience cannot read.',
      );
    }

    // A page that already exists must be resolvable BEFORE anything is fetched,
    // so a typo'd pageId costs nothing.
    const newPage = msg?.newPage === true;
    let page: Artboard | null = null;
    if (!newPage) {
      page = resolvePage(project, msg?.pageId);
      if (!page) return fail('page_not_found', `No page with id ${msg?.pageId}`);
    }

    /**
     * FETCH EVERY PICTURE FIRST, and refuse the whole slide if one fails.
     *
     * All-or-nothing on purpose. A slide committed with two of its three images
     * looks finished and is not, and the agent — which got an `ok` — has no
     * reason to look. Refusing names the element that failed so it can fix that
     * one and resend, which is both cheaper and more honest than a partial
     * success it has to detect.
     */
    const prepared: PreparedElement[] = [];
    for (let i = 0; i < elements.length; i++) {
      const spec = elements[i] ?? {};
      const kind = String(spec.kind ?? '');
      if (kind === 'text' || kind === 'shape') {
        prepared.push({ kind, spec });
        continue;
      }
      if (kind !== 'image') {
        return fail('bad_request', `element ${i}: unknown kind "${kind}". One of: text, shape, image.`);
      }
      const asset = await resolveImageAsset(project, spec);
      if ((asset as any).ok === false) {
        const r = asset as ReturnType<typeof fail>;
        return fail(r.reason, `element ${i} (image): ${r.message}`);
      }
      prepared.push({ kind: 'image', spec, asset: asset as MediaAsset });
    }

    // Fonts BEFORE the commit measures anything. The commit phase is synchronous,
    // so this is the only place that can await them — and a text box measured
    // against a fallback face is sized for a typeface the slide will not use.
    await fontsReady(prepared.filter((e) => e.kind === 'text').map((e) => (e as any).spec?.fontFamily));

    return { page, newPage, prepared };
  },
  (msg: any, { page, newPage, prepared }) => {
    const store = useProjectStore.getState();
    const project = store.project!;

    // A deck keeps ONE page size. Inheriting the first page's dimensions rather
    // than asking for them is what stops slide 7 being a different shape because
    // the agent forgot to repeat them.
    let target: Artboard;
    if (newPage) {
      const first = project.artboards[0];
      const size = {
        width: Math.max(1, Math.round(Number(msg?.width) || first?.size.width || 1920)),
        height: Math.max(1, Math.round(Number(msg?.height) || first?.size.height || 1080)),
      };
      const name = String(msg?.name || `Page ${project.artboards.length + 1}`);
      const id = useProjectStore.getState().addArtboard(name, size);
      useProjectStore.getState().selectArtboard(id);
      target = useProjectStore.getState().project!.artboards.find((a) => a.id === id)!;
    } else {
      target = page!;
      if (target.id !== store.selectedArtboardId) useProjectStore.getState().selectArtboard(target.id);
    }

    if (typeof msg?.background === 'string' && msg.background) {
      useProjectStore.getState().updateArtboard(target.id, {
        background: { type: 'color', color: msg.background },
      } as any);
    }

    const layerIds: string[] = [];
    const warnings: string[] = [];

    for (const el of prepared) {
      const spec = el.spec ?? {};

      if (el.kind === 'text') {
        const content = String(spec.text ?? '').trim();
        // Skipped rather than fatal: one empty string should not lose a slide's
        // worth of work that is otherwise fine. Reported so it is not silent.
        if (!content) { warnings.push('an empty text element was skipped'); continue; }

        const fontSize = Number(spec.fontSize) || Math.round(target.size.width * 0.08);
        const lineHeight = Number(spec.lineHeight) || 1.2;
        // Fonts for this slide were awaited in prepare, so this measures the
        // typeface that will actually render rather than a fallback.
        const box = fitTextToBox(target, spec, content, {
          fontSize,
          lineHeight,
          fontFamily: spec.fontFamily,
          fontWeight: fontWeight(spec.fontWeight),
          fontStyle: spec.fontStyle,
          letterSpacing: spec.letterSpacing,
          textAlign: spec.textAlign,
        });
        if (box.note) warnings.push(`"${content.slice(0, 28)}": ${box.note}.`);

        const id = useProjectStore.getState().addTextLayer(box.text, {
          x: box.x, y: box.y, width: box.width, height: box.height,
          ...(spec.rotation !== undefined ? { rotation: Number(spec.rotation) } : {}),
          ...(spec.opacity !== undefined ? { opacity: Number(spec.opacity) } : {}),
        });

        const layer = useProjectStore.getState().project!.layers[id] as TextLayer;
        const style = defined({
          fontFamily: spec.fontFamily,
          fontSize: box.fontSize,
          fontWeight: fontWeight(spec.fontWeight),
          fontStyle: spec.fontStyle,
          textAlign: spec.textAlign,
          verticalAlign: spec.verticalAlign,
          lineHeight,
          letterSpacing: spec.letterSpacing,
          color: spec.color,
          strokeColor: spec.strokeColor,
          strokeWidth: spec.strokeWidth,
          backgroundColor: spec.backgroundColor,
          backgroundPadding: spec.backgroundPadding,
          backgroundRadius: spec.backgroundRadius,
          textDecoration: spec.textDecoration,
        });
        if (Object.keys(style).length) {
          useProjectStore.getState().updateLayer<TextLayer>(id, {
            style: { ...layer.style, ...style } as TextLayer['style'],
          });
        }
        const fontWarning = requestFont(spec.fontFamily);
        if (fontWarning) warnings.push(fontWarning);
        layerIds.push(id);
        continue;
      }

      if (el.kind === 'shape') {
        const shapeType = String(spec.shapeType ?? 'rectangle') as ShapeLayer['shapeType'];
        const box = resolveBox(target, spec, {
          width: Math.round(target.size.width * 0.4),
          height: Math.round(target.size.width * 0.4),
        });
        const id = useProjectStore.getState().addShapeLayer(shapeType, {
          x: box.x, y: box.y, width: box.width, height: box.height,
          ...(spec.rotation !== undefined ? { rotation: Number(spec.rotation) } : {}),
          ...(spec.opacity !== undefined ? { opacity: Number(spec.opacity) } : {}),
        });
        const layer = useProjectStore.getState().project!.layers[id] as ShapeLayer;
        const shapeStyle = defined({
          fill: spec.fill,
          fillOpacity: spec.fillOpacity,
          stroke: spec.stroke,
          strokeWidth: spec.strokeWidth,
          cornerRadius: spec.cornerRadius,
        });
        if (Object.keys(shapeStyle).length) {
          useProjectStore.getState().updateLayer<ShapeLayer>(id, {
            shapeStyle: { ...layer.shapeStyle, ...shapeStyle } as ShapeLayer['shapeStyle'],
          });
        }
        layerIds.push(id);
        continue;
      }

      // image — the asset is already in hand (fetched in `prepare`).
      const { asset } = el;
      const box = resolveBox(target, spec, {
        width: target.size.width, height: target.size.height,
      });
      const fit = (spec.fit === 'contain' || spec.fit === 'stretch') ? spec.fit : 'cover';
      const placed = fitBox({ width: asset.width, height: asset.height }, box, fit);
      if (!useProjectStore.getState().project!.assets[asset.id]) {
        useProjectStore.getState().addAsset(asset);
      }
      layerIds.push(useProjectStore.getState().addImageLayer(asset.id, placed));
    }

    // COLLISION CHECK — the one thing the caller cannot predict.
    // Text boxes are positioned before anyone knows how tall the type will be:
    // a headline written as one line may wrap to three, and the subline placed
    // beneath "it" then lands on top of it. The caller chose those coordinates
    // in good faith and has no way to know, so tell it rather than let it ship
    // a slide with two sentences printed over each other.
    for (const warning of overlappingText(layerIds)) warnings.push(warning);

    return {
      pageId: target.id,
      pageName: target.name,
      size: target.size,
      layerIds,
      created: layerIds.length,
      ...(warnings.length ? { warnings } : {}),
    };
  },
);

// ── New project ─────────────────────────────────────────────────────────────

registerImageRpc('voidspace:img-new-project', (msg: any) => {
  /**
   * REFUSE TO THROW AWAY THE OPEN DOCUMENT.
   *
   * This used to mint a fresh project unconditionally, which lost work in two
   * ways at once: the layers on the open canvas went, and the new project got a
   * NEW id while the address bar still pointed at the old one — so a reload
   * opened a project nobody had been editing.
   *
   * That is not a hypothetical. The presentation method says "img_new_project at
   * the presentation size, then add a page per slide", and the on-ramp has
   * ALREADY created a correctly-sized project by the time the agent reads it.
   * Following the method to the letter therefore discarded the first slide and
   * orphaned the URL, and the deck came back from a reload with its pages intact
   * and every layer gone.
   *
   * A refusal that says what to do instead costs one turn. Silent loss costs the
   * work. `replace: true` stays available for "start over", which is a thing a
   * user does ask for.
   */
  const open = useProjectStore.getState().project;
  const layerCount = open ? Object.keys(open.layers).length : 0;
  if (open && layerCount > 0 && msg?.replace !== true) {
    return {
      ok: false,
      reason: 'project_open',
      projectId: open.id,
      projectName: open.name,
      pageCount: open.artboards.length,
      layerCount,
      size: open.artboards[0]?.size,
      message:
        `"${open.name}" is already open with ${layerCount} layer(s) across `
        + `${open.artboards.length} page(s), and a new project would discard it. `
        + 'To keep building this one, add slides with img_page {action:"add"}. '
        + 'Pass replace:true only if the user asked to start over.',
    };
  }

  const width = Math.max(1, Math.round(Number(msg?.width) || 1080));
  const height = Math.max(1, Math.round(Number(msg?.height) || 1080));
  const name = String(msg?.name || 'Untitled');
  useProjectStore.getState().createProject(name, { width, height }, {
    type: 'color',
    color: String(msg?.background ?? '#ffffff'),
  } as any);
  useUIStore.getState().setCurrentView('editor');
  const project = useProjectStore.getState().project!;
  return {
    ok: true,
    projectId: project.id,
    projectName: project.name,
    pageId: project.artboards[0]?.id,
    size: { width, height },
  };
});


// ── Export: PowerPoint, PDF ──────────────────────────────────────────────────
/**
 * `img_export` — the deck leaves the editor as a FILE.
 *
 * ── THE CAPABILITY WAS ALREADY WRITTEN, AND NOTHING CALLED IT ────────────────
 * `exportProjectToPptx` and `exportProjectToPdf` have existed, with `pdf-lib`,
 * `pptxgenjs` and real tests, and grep found exactly one caller: their own test
 * file. No button, no tool, no handler. A finished export path that neither a
 * user nor an agent could reach. This is the handler that reaches it; it adds
 * no export logic of its own, on purpose.
 *
 * ── WHY IT UPLOADS RATHER THAN DOWNLOADS ────────────────────────────────────
 * A person pressing Export wants a file in their Downloads folder, and the
 * toolbar does exactly that with `downloadBlob`. An AGENT cannot use a download:
 * it has to hand the user back something they can open. So this posts to
 * `/api/studio/upload-attachment` — the endpoint that already decides between
 * durable storage and temp based on the user's quota, classifies a document,
 * and writes the ledger row. One upload path, already built, already billed
 * correctly.
 *
 * ── `mode` IS THE ONE DECISION WORTH EXPOSING ───────────────────────────────
 * `editable` maps layers to real PowerPoint objects, so the recipient can fix a
 * typo — and anything PowerPoint cannot express is rasterised rather than
 * approximated. `picture` makes every slide a flat image: pixel-identical
 * forever, editable never. The export service's own rule is "if it would not
 * look the same, rasterise it", so `editable` is the right default and
 * `picture` is for a deck that must not shift.
 */
registerImageRpc('voidspace:img-export', async (msg: any) => {
  const project = useProjectStore.getState().project;
  if (!project) return fail('no_project', 'No image project is open.');

  const format = String(msg?.format ?? 'pdf').toLowerCase();
  if (format !== 'pdf' && format !== 'pptx') {
    return fail('bad_format', `Unknown format "${format}". Use "pdf" or "pptx".`);
  }

  // Named pages, or all of them. An unknown id is named rather than ignored:
  // exporting three of four pages silently is worse than refusing.
  let artboardIds: string[] | undefined;
  if (Array.isArray(msg?.pageIds) && msg.pageIds.length) {
    const ids = msg.pageIds.map((x: any) => String(x));
    const missing = ids.filter((id: string) => !project.artboards.some((a) => a.id === id));
    if (missing.length) return fail('page_not_found', `unknown pageIds: ${missing.join(', ')}`);
    artboardIds = ids;
  }

  const token = await getVoidspaceIdToken().catch(() => null);
  if (!token) return fail('signed_out', 'Exporting needs the user to be signed in.');

  /**
   * SETTLE THE PICTURES BEFORE EXPORTING THEM.
   *
   * A placed composition has no pixels until it is baked on the user's machine,
   * and `bakePendingCompositions` was called only on project load — so a deck
   * that was REOPENED exported correctly and one just built did not.
   *
   * Measured through MCP: three slides placed, exported seconds later, and the
   * file came back `dropped: ["deck-close"]` — the slide made last was missing,
   * and the same export moments afterwards was complete. Place, place, place,
   * export is the sequence anybody would perform, and it produced a deck with a
   * hole in it whose only trace was a list nothing said to act on.
   *
   * Cheap when there is nothing to do: bakes are hash-keyed and de-duplicated.
   * A failure here is deliberately not fatal — the export reports what it had to
   * leave out, and one unrenderable layer must not cost the whole file.
   */
  await settleCompositions();

  /**
   * RE-READ THE PROJECT. The store is immutable, so settling produced a NEW
   * project object and the one captured at the top of this handler is now a
   * snapshot of the world BEFORE the pictures existed.
   *
   * This is the bug the first two attempts at the dropped-slide fix both had:
   * the wait was added, the bake genuinely completed, and the export still ran
   * against the stale snapshot — so the layer's sourceId was still empty and
   * the slide was still dropped. Measured twice in production, once per
   * attempt. Waiting for work and then reading the result are two steps, and
   * only doing the first looks exactly like doing neither.
   */
  const settled = useProjectStore.getState().project ?? project;

  // The SAME name the toolbar's Export produces — see exportFileName.
  const fileName = exportFileName(project.name, format);

  let blob: Blob;
  let dropped: string[] = [];
  try {
    if (format === 'pptx') {
      const r = await exportProjectToPptx(settled, {
        mode: msg?.mode === 'picture' ? 'picture' : 'editable',
        artboardIds,
        scale: Number(msg?.scale) || 2,
      });
      blob = r.blob;
      dropped = r.dropped;
    } else {
      blob = await exportProjectToPdf(settled, { artboardIds, scale: Number(msg?.scale) || 2 });
    }
  } catch (e: any) {
    return fail('export_failed', String(e?.message ?? e) || 'The export failed.');
  }

  let url = '';
  try {
    // Straight to storage: the bytes never cross our server.
    const res = await directUpload(new File([blob], fileName, { type: blob.type }), {
      purpose: 'attachment',
      name: fileName,
      surface: 'image',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    const j = await res.json();
    url = String(j?.url ?? '');
    if (!url) throw new Error('upload returned no url');
  } catch (e: any) {
    // The file EXISTS — it just has no address. Say so, because the fix is to
    // press Export in the toolbar, not to render the deck again.
    return fail('upload_failed',
      `The ${format.toUpperCase()} was made but could not be stored (${String(e?.message ?? e)}). `
      + 'The user can still export it from the editor toolbar.');
  }

  const pages = artboardIds ? artboardIds.length : project.artboards.length;
  return {
    ok: true,
    url,
    fileName,
    format,
    pages,
    bytes: blob.size,
    ...(dropped.length ? { dropped } : {}),
    note: dropped.length
      ? `${pages} page(s) exported. ${dropped.length} layer(s) could not be represented and were `
        + `left out: ${dropped.slice(0, 5).join(', ')}. Tell the user — a hole found while `
        + 'presenting is worse than one mentioned now.'
      : `${pages} page(s) exported as ${format.toUpperCase()}.`,
  };
});

// Marks this file a module; every handler above registers by side effect.
export {};

/**
 * Split a page's finished picture into layers (Seedream 5 layer decomposition),
 * the same path as the Layers panel's "Separate into layers" button. Generated
 * carousel slides become editable this way (3 Nov 2026). Paid per layer found;
 * the agent's `img_separate_layers` is a gated `spend` tool.
 */
registerImageRpc('voidspace:img-separate-layers', async (msg: any) => {
  const store = useProjectStore.getState();
  const project = store.project;
  if (!project) return { ok: false, reason: 'no_project', message: 'No image project is open.' };
  const page = msg?.pageId ? project.artboards.find((a) => a.id === msg.pageId) : null;
  if (msg?.pageId && !page) return { ok: false, reason: 'page_not_found', message: `No page with id ${msg.pageId}` };
  if (page && page.id !== store.selectedArtboardId) store.selectArtboard(page.id);
  const tier = msg?.tier === 'pro' ? 'pro' : 'flash';
  try {
    const { separateArtboardIntoLayers } = await import('../services/layer-separation');
    const layers = await separateArtboardIntoLayers({
      tier,
      resolution: tier === 'pro' ? '2K' : '1K',
      prompt: typeof msg?.prompt === 'string' && msg.prompt.trim() ? msg.prompt.trim() : undefined,
    });
    return { ok: true, layers, pageId: useProjectStore.getState().selectedArtboardId, tier,
      note: 'New layers are on top; the original picture is hidden underneath. Read the canvas before editing.' };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: /credit/i.test(message) ? 'insufficient_credits' : 'separate_failed', message };
  }
});
