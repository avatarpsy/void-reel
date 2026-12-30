import type {
  Timeline,
  Track,
  Clip,
  Effect,
  Transform,
  Transition,
} from "../types/timeline";
import { compoundIdOfClip } from "../types/timeline";
import type { MediaItem, Project } from "../types/project";
import type { TextClip } from "../text/types";
import type { ShapeClip, EmphasisAnimation } from "../graphics/types";
import { titleEngine } from "../text/title-engine";
import { graphicsEngine } from "../graphics/graphics-engine";
import { VideoEffectsEngine } from "./video-effects-engine";
import { getMediaEngine } from "../media/mediabunny-engine";
import { getHostMediaFetcher, getHostMediaSource, rewriteToProxy } from "../utils/cors-proxy";
import type {
  RenderedFrame,
  CompositeLayer,
  BlendMode,
  FrameCacheConfig,
  FrameCacheStats,
  CachedFrame,
  VideoClipRenderInfo,
  VideoCodecSupport,
  FilterDefinition,
  PreloadRequest,
} from "./types";
import { getSpeedEngine } from "./speed-engine";
import { TransitionEngine } from "./transition-engine";
import { blendOpacityOf, drawBlended } from "./layer-blend";
import {
  ParallelFrameDecoder,
  getParallelFrameDecoder,
} from "./parallel-frame-decoder";
import {
  CompositeFrameBuffer,
  getCompositeFrameBuffer,
} from "./frame-ring-buffer";
import { GPUCompositor, initializeGPUCompositor } from "./gpu-compositor";
import { getRendererFactory, type Renderer } from "./renderer-factory";
import { keyframeEngine } from "./keyframe-engine";
import { animateEffects } from "./animated-effects";
import {
  type GifFrameCache,
  createGifFrameCache,
  getGifFrameAtTime,
  isAnimatedGif,
} from "../media/gif-decoder";
import { getParticleEngine } from "../effects/particle-engine";

const DEFAULT_CACHE_CONFIG: FrameCacheConfig = {
  maxFrames: 100,
  maxSizeBytes: 500 * 1024 * 1024, // 500MB
  preloadAhead: 30, // ~1 second at 30fps
  preloadBehind: 10,
};

export interface FrameRenderOptions {
  textClips?: TextClip[];
  shapeClips?: ShapeClip[];
}

/**
 * VideoEngine handles video frame rendering and composition.
 * Supports GPU acceleration, parallel decoding, frame caching, and effects.
 *
 * Usage:
 * ```ts
 * const engine = new VideoEngine({ maxFrames: 200 });
 * await engine.initialize();
 * const frame = await engine.renderFrame(project, 1.5);
 * ```
 */
/**
 * A project marked with this carries its OWN overlays (textClips, shapeClips,
 * svgClips, stickerClips) and the renderer must use them instead of the live
 * title/graphics engines. Set on a nested sequence's inner project and on the
 * master folded back while a sequence tab is open (getCanonicalProject).
 */
/**
 * Colour wheels, curves, HSL and LUTs are kept by the app, not on the clip, so
 * the preview showed them and the file did not. The app hands its own grading
 * pass over here and the export runs the same one.
 */
export type ClipColorGrader = (clipId: string, image: ImageBitmap) => Promise<ImageBitmap>;
let clipColorGrader: ClipColorGrader | null = null;
export function setClipColorGrader(grader: ClipColorGrader | null): void {
  clipColorGrader = grader;
}

export const OWNS_OVERLAYS = "__ownsOverlays" as const;

function ownOverlays(project: Project): {
  textClips?: TextClip[]; shapeClips?: ShapeClip[]; svgClips?: import("../graphics/types").SVGClip[]; stickerClips?: import("../graphics/types").StickerClip[];
} | null {
  const p = project as unknown as Record<string, unknown>;
  if (!p[OWNS_OVERLAYS]) return null;
  return {
    textClips: (p.textClips as TextClip[]) ?? [],
    shapeClips: (p.shapeClips as ShapeClip[]) ?? [],
    svgClips: (p.svgClips as any[]) ?? [],
    stickerClips: (p.stickerClips as any[]) ?? [],
  };
}

export class VideoEngine {
  private mediabunny: typeof import("mediabunny") | null = null;
  private initialized = false;
  private frameCache: Map<string, CachedFrame> = new Map();
  private gifFrameCache: Map<string, GifFrameCache> = new Map();
  private staticImageCache: Map<string, ImageBitmap> = new Map();
  private cacheConfig: FrameCacheConfig;
  private cacheStats = { hits: 0, misses: 0 };
  private preloadQueue: PreloadRequest[] = [];
  private isPreloading = false;
  private compositeCanvas: OffscreenCanvas | null = null;
  private compositeCtx: OffscreenCanvasRenderingContext2D | null = null;
  private decodeCanvas: OffscreenCanvas | null = null;
  private decodeCtx: OffscreenCanvasRenderingContext2D | null = null;

  private parallelDecoder: ParallelFrameDecoder | null = null;
  private compositeBuffer: CompositeFrameBuffer | null = null;
  private useParallelDecoding = true;
  private videoElementCache: Map<
    string,
    { video: HTMLVideoElement; url: string }
  > = new Map();
  private originalBlobFetchCache: Map<string, Promise<Blob | null>> = new Map();

  private gpuCompositor: GPUCompositor | null = null;
  private gpuRenderer: Renderer | null = null;
  private effectsEngine: VideoEffectsEngine | null = null;
  private lastExportTime: number = -1;
  private exportFrameRate: number = 30;

  /**
   * Creates a new VideoEngine instance.
   *
   * @param config - Optional frame cache configuration
   */
  /**
   * ── NESTED SEQUENCES ──────────────────────────────────────────────────────
   *
   * One engine per compound, kept alive between frames because building one
   * costs a decode pipeline and a compound is drawn on every frame it covers.
   *
   * `renderingCompounds` is the cycle guard. A compound whose content contains
   * an instance of ITSELF — reachable by dragging a sequence into itself, or by
   * two sequences referencing each other — would otherwise recurse until the
   * stack gives out. Nesting is legal and unbounded in depth; a CYCLE is not,
   * and the difference is whether the same id is already on the stack.
   */
  private compoundEngines = new Map<string, VideoEngine>();
  private renderingCompounds = new Set<string>();

  /**
   * LONG FILMS: a nested engine holds a decode pipeline, video elements and a
   * frame cache. One per compound for the life of the editor meant a 10-scene
   * film held 10 of each after one play-through. Only the sequences around the
   * playhead are needed — the current one, the next, and one to scrub back to —
   * so the least recently used engines beyond that are disposed. Re-entering a
   * disposed sequence rebuilds its engine on demand.
   */
  static readonly MAX_NESTED_ENGINES = 3;

  private evictCompoundEngines(): void {
    for (const [id, engine] of this.compoundEngines) {
      if (this.compoundEngines.size <= VideoEngine.MAX_NESTED_ENGINES) break;
      if (this.renderingCompounds.has(id)) continue;
      this.compoundEngines.delete(id);
      try { engine.dispose(); } catch { /* one bad engine never strands the rest */ }
    }
  }

  /** How many nested-sequence engines are alive (for tests and diagnostics). */
  getNestedEngineCount(): number {
    return this.compoundEngines.size;
  }

  constructor(config: Partial<FrameCacheConfig> = {}) {
    this.cacheConfig = { ...DEFAULT_CACHE_CONFIG, ...config };
  }

  /**
   * Draw a nested sequence as if it were a piece of footage.
   *
   * The compound's own tracks become a project in their own right and go
   * through a full `renderFrame` — which is what makes a nested sequence
   * behave like one: everything the timeline can do (layers, transforms,
   * transitions, further nesting) works inside it, because it is the same
   * renderer, not a reduced copy of it.
   *
   * `localTime` is time WITHIN the sequence, clamped to its duration. The
   * caller converts from timeline time, so trimming an instance shows a
   * different part of the sequence exactly as trimming a clip shows a
   * different part of a file.
   *
   * Ported from upstream, including the two guards that matter: the id is
   * marked in-flight for the duration of the call, and the compound is
   * stripped from its own nested project so it cannot re-enter itself.
   */
  /**
   * The same thing, for a caller that owns its own compositor.
   *
   * The editor's PREVIEW paints through `compositeTracksToCtx`, which is pure
   * — it is handed already-resolved frames rather than resolving them. So the
   * preview needs to ask for a compound's picture the way it asks for a decoded
   * video frame, and this is that door.
   *
   * Public wrapper rather than making the method itself public: the recursion
   * guard and the nested-project construction stay private, so there is exactly
   * one implementation of "how a compound is rendered" and no way to call half
   * of it.
   */
  async renderCompoundPreviewFrame(
    project: Project,
    compoundId: string,
    localTime: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    return this.renderCompoundFrame(project, compoundId, localTime, width, height);
  }

  private async renderCompoundFrame(
    project: Project,
    compoundId: string,
    localTime: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    const compound = project.compoundClips?.find((item) => item.id === compoundId);
    if (!compound || this.renderingCompounds.has(compoundId)) return null;

    let engine = this.compoundEngines.get(compoundId);
    if (engine) {
      // Most recently used goes last (Map keeps insertion order).
      this.compoundEngines.delete(compoundId);
      this.compoundEngines.set(compoundId, engine);
    } else {
      // Upstream also copies an `exportMode` flag here; this fork has no such
      // field (it uses `resetExportState()` instead), so there is nothing to
      // carry. Left as a note so the eventual merge does not silently drop it.
      engine = new VideoEngine(this.cacheConfig);
      await engine.initialize();
      this.compoundEngines.set(compoundId, engine);
      this.evictCompoundEngines();
    }

    const nestedProject = {
      ...project,
      timeline: {
        ...project.timeline,
        tracks: compound.content.tracks,
        duration: compound.content.duration,
      },
      /**
       * THE SEQUENCE'S OWN OVERLAYS, AND ONLY THOSE.
       *
       * Upstream blanks all four, which is right for the OUTER film's overlays
       * — a caption sitting over the whole film must not be redrawn inside
       * every nested sequence underneath it, once per sequence, stacking up.
       *
       * But it also meant a sequence could not CONTAIN a title: a compound is a
       * timeline in a box and has to hold what a timeline holds. Now the
       * compound's own overlays are passed in and the outer ones are still
       * dropped, so both hold — a title inside the sequence renders inside it,
       * and the film's captions stay outside it.
       *
       * Empty arrays when the compound carries none, which is upstream's exact
       * behaviour and therefore the behaviour of every compound built before
       * this field existed.
       */
      [OWNS_OVERLAYS]: true,
      textClips: compound.content.textClips ?? [],
      shapeClips: compound.content.shapeClips ?? [],
      svgClips: compound.content.svgClips ?? [],
      stickerClips: compound.content.stickerClips ?? [],
      compoundClips: project.compoundClips?.filter(
        (item) => item.id !== compoundId,
      ),
    } as Project;

    this.renderingCompounds.add(compoundId);
    try {
      const frame = await engine.renderFrame(
        nestedProject,
        Math.max(0, Math.min(localTime, compound.content.duration)),
        width,
        height,
      );
      return frame.image;
    } finally {
      this.renderingCompounds.delete(compoundId);
    }
  }

  /** See `compoundIdOfClip` — shared with the preview so the two cannot
   *  disagree about what is a nested sequence. */
  /**
   * Lazily built, and rebuilt whenever the output size changes — the geometry
   * of a wipe or a slide is computed in engine pixels, so an engine sized for
   * the preview would draw the wrong sweep into a 4K export.
   */
  private transitionEngine: TransitionEngine | null = null;

  private compoundIdOf(clip: Clip): string | null {
    return compoundIdOfClip(clip);
  }

  /**
   * Initializes the VideoEngine, setting up decoders and GPU compositor.
   * Must be called before rendering frames.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    if (!this.isWebCodecsSupported()) {
      console.warn("[VideoEngine] WebCodecs not supported in this browser");
    }

    try {
      this.mediabunny = await import("mediabunny");
    } catch (error) {
      console.warn(
        "[VideoEngine] MediaBunny not available, some features will be limited:",
        error,
      );
      this.mediabunny = null;
    }

    try {
      if (this.useParallelDecoding) {
        this.parallelDecoder = getParallelFrameDecoder();
        await this.parallelDecoder.initialize();
      }
    } catch (error) {
      console.warn(
        "[VideoEngine] Parallel decoder initialization failed:",
        error,
      );
      this.parallelDecoder = null;
    }

    this.compositeBuffer = getCompositeFrameBuffer();
    this.initialized = true;
  }

  private isWebCodecsSupported(): boolean {
    return (
      typeof VideoDecoder !== "undefined" && typeof VideoEncoder !== "undefined"
    );
  }

  /**
   * Checks if MediaBunny (media utility library) is available.
   *
   * @returns true if MediaBunny is loaded, false otherwise
   */
  isMediaBunnyAvailable(): boolean {
    return this.mediabunny !== null;
  }

  /**
   * Gets the parallel frame decoder instance.
   *
   * @returns ParallelFrameDecoder or null if not initialized
   */
  getParallelDecoder(): ParallelFrameDecoder | null {
    return this.parallelDecoder;
  }

  /**
   * Gets the composite frame buffer for frame management.
   *
   * @returns CompositeFrameBuffer or null if not initialized
   */
  getCompositeBuffer(): CompositeFrameBuffer | null {
    return this.compositeBuffer;
  }

  /**
   * Gets the GPU compositor instance.
   *
   * @returns GPUCompositor or null if not initialized
   */
  getGPUCompositor(): GPUCompositor | null {
    return this.gpuCompositor;
  }

  /**
   * Initializes GPU acceleration for frame compositing.
   *
   * @param width - Canvas width in pixels
   * @param height - Canvas height in pixels
   */
  async initializeGPUCompositor(width: number, height: number): Promise<void> {
    if (this.gpuCompositor) return;

    try {
      const canvas = new OffscreenCanvas(width, height);
      const factory = getRendererFactory();
      this.gpuRenderer = await factory.createRenderer({
        canvas,
        width,
        height,
      });

      this.gpuCompositor = initializeGPUCompositor({
        width,
        height,
        backgroundColor: [0, 0, 0, 1],
        antialias: true,
      });

      this.gpuCompositor.setRenderer(this.gpuRenderer);
    } catch (error) {
      console.warn(
        "[VideoEngine] GPU compositor initialization failed, using CPU fallback:",
        error,
      );
    }
  }

  /**
   * Checks if the VideoEngine is initialized.
   *
   * @returns true if engine is ready for rendering, false otherwise
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Enable or disable parallel decoding. Disable for export to ensure reliable sequential decoding.
   */
  setParallelDecoding(enabled: boolean): void {
    this.useParallelDecoding = enabled;
  }

  /**
   * Decode a frame using MediaBunny's WebCodecs-based decoder.
   * Much faster than video element seeking for export.
   */
  async decodeFrameWithMediaBunny(
    blob: Blob,
    time: number,
    width: number,
    _height: number,
    mediaId?: string,
  ): Promise<ImageBitmap | null> {
    try {
      const mediaEngine = getMediaEngine();
      if (!mediaEngine.isAvailable()) {
        await mediaEngine.initialize();
      }

      if (mediaId) {
        const exportDecoder = mediaEngine.getExportDecoder(mediaId);
        if (exportDecoder) {
          const canvas = await exportDecoder.getFrame(time);
          if (canvas) {
            return createImageBitmap(canvas);
          }
        }
      }

      const result = await mediaEngine.getFrameAtTime(blob, time, width);
      if (result?.canvas) {
        return createImageBitmap(result.canvas);
      }
      return null;
    } catch (error) {
      console.warn("[VideoEngine] MediaBunny frame decode failed:", error);
      return null;
    }
  }

  /**
   * Decode a frame using native video element (fallback method).
   */
  async decodeFrameWithVideoElement(
    mediaId: string,
    blob: Blob,
    time: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    let cached = this.videoElementCache.get(mediaId);

    if (!cached) {
      const url = URL.createObjectURL(blob);
      const video = document.createElement("video");
      video.src = url;
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error("Video load failed"));
        setTimeout(() => reject(new Error("Video load timeout")), 10000);
      });

      cached = { video, url };
      this.videoElementCache.set(mediaId, cached);
    }

    const { video } = cached;

    video.currentTime = time;

    await new Promise<void>((resolve) => {
      let resolved = false;
      const onSeeked = () => {
        if (resolved) return;
        resolved = true;
        video.removeEventListener("seeked", onSeeked);
        resolve();
      };
      video.addEventListener("seeked", onSeeked);
      if (video.readyState >= 2) {
        onSeeked();
      }
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          video.removeEventListener("seeked", onSeeked);
          resolve();
        }
      }, 3000);
    });

    if (
      !this.decodeCanvas ||
      this.decodeCanvas.width !== width ||
      this.decodeCanvas.height !== height
    ) {
      this.decodeCanvas = new OffscreenCanvas(width, height);
      this.decodeCtx = this.decodeCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    }
    const ctx = this.decodeCtx!;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    const videoAspect = video.videoWidth / video.videoHeight;
    const canvasAspect = width / height;
    let drawWidth: number, drawHeight: number, drawX: number, drawY: number;

    if (videoAspect > canvasAspect) {
      drawWidth = width;
      drawHeight = width / videoAspect;
      drawX = 0;
      drawY = (height - drawHeight) / 2;
    } else {
      drawHeight = height;
      drawWidth = height * videoAspect;
      drawX = (width - drawWidth) / 2;
      drawY = 0;
    }

    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(video, drawX, drawY, drawWidth, drawHeight);

    return createImageBitmap(this.decodeCanvas);
  }

  /**
   * Clear the video element cache, releasing resources.
   */
  clearVideoElementCache(): void {
    for (const [, cached] of this.videoElementCache) {
      cached.video.pause();
      cached.video.removeAttribute("src");
      cached.video.load();
      URL.revokeObjectURL(cached.url);
    }
    this.videoElementCache.clear();
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.mediabunny) {
      throw new Error("VideoEngine not initialized. Call initialize() first.");
    }
  }

  /**
   * Renders a single video frame at a specific time with all overlays.
   * Combines video tracks, text clips (incl. captions), and shape graphics.
   * Uses GPU acceleration if available, otherwise falls back to CPU rendering.
   * Renders tracks using painter's algorithm: higher index tracks render first (appear behind),
   * lower index tracks render last (appear on top).
   *
   * @param project - The project containing timeline and media
   * @param time - Time in seconds to render at
   * @param targetWidth - Optional canvas width (defaults to project settings)
   * @param targetHeight - Optional canvas height (defaults to project settings)
   * @returns Rendered frame with ImageBitmap and metadata
   */
  async renderFrame(
    project: Project,
    time: number,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RenderedFrame> {
    this.ensureInitialized();

    const { timeline, settings } = project;
    const width = targetWidth ?? settings.width;
    const height = targetHeight ?? settings.height;

    const scaleX = width / settings.width;
    const scaleY = height / settings.height;

    // Overlays come from the live engines — EXCEPT for a project that carries
    // its own (a nested sequence's inside, or the master folded back while a
    // sequence tab is open). Reading the engines there drew the wrong film's
    // captions: the master's inside a nest, or the nest's on the master.
    const own = ownOverlays(project);
    const activeTextClips = this.getActiveTextClips(timeline, time, own?.textClips);
    const activeShapeClips = this.getActiveShapeClips(timeline, time, own?.shapeClips);
    const activeSVGClips = this.getActiveSVGClips(timeline, time, own?.svgClips);
    const activeStickerClips = this.getActiveStickerClips(timeline, time, own?.stickerClips);

    // Render order is determined by descending originalIndex (so a
    // track at array position 0 paints LAST = on top). On top of that
    // we ALWAYS render `text` and `graphics` tracks AFTER `video` /
    // `image` tracks regardless of their array position — text
    // overlays (captions, titles, lower-thirds) and shape overlays
    // belong above the video by definition. Without this rule, a
    // captions track that landed at the tail of the array (e.g.
    // because the chat's additive Firestore merge appended it after
    // the existing video/audio tracks) would be drawn FIRST, putting
    // captions BENEATH the video frame — which is exactly the
    // "captions visible in preview but not in export" symptom we hit.
    const trackTypeRank = (t: string) =>
      t === "text" || t === "graphics" ? 1 : 0; // overlay layers sort AFTER pixel layers
    const allRenderableTracks = timeline.tracks
      .map((track, idx) => ({ track, originalIndex: idx }))
      .filter(
        ({ track }) =>
          (track.type === "video" ||
            track.type === "image" ||
            track.type === "text" ||
            track.type === "graphics") &&
          !track.hidden,
      )
      .sort((a, b) => {
        // Primary key: pixel tracks before overlay tracks.
        const layerDelta = trackTypeRank(a.track.type) - trackTypeRank(b.track.type);
        if (layerDelta !== 0) return layerDelta;
        // Secondary key: descending originalIndex within the same
        // layer so the existing in-layer z-order semantics are
        // preserved (track at array position 0 still paints LAST
        // within its layer).
        return b.originalIndex - a.originalIndex;
      });

    if (
      !this.compositeCanvas ||
      this.compositeCanvas.width !== width ||
      this.compositeCanvas.height !== height
    ) {
      this.compositeCanvas = new OffscreenCanvas(width, height);
      this.compositeCtx = this.compositeCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    }
    const canvas = this.compositeCanvas;
    const ctx = this.compositeCtx!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);

    for (const { track } of allRenderableTracks) {
      if (track.type === "video" || track.type === "image") {
        /**
         * CLIP-TO-CLIP TRANSITIONS, BEFORE THE CLIPS THEMSELVES.
         *
         * A transition blends two shots into ONE frame, so it has to be drawn
         * as one frame — and the clips it consumed must then be skipped, or the
         * ordinary draw below would paint the outgoing shot straight back over
         * the blend. `renderActiveTransition` returns exactly the ids it drew;
         * on failure it returns an empty set, so the two clips fall through and
         * play as a hard cut rather than leaving a hole.
         */
        const transitioned = await this.renderActiveTransition(
          track, time, project, width, height, ctx,
        );
        const clips = this.getClipsAtTime(track, time);
        for (const clip of clips) {
          if (transitioned.has(clip.id)) continue;
          const clipInfo = this.createClipRenderInfo(clip, time);

          /**
           * ── WHERE THE PICTURE COMES FROM: A FILE, OR A SEQUENCE ───────────
           *
           * A compound instance has no media file — its `mediaId` names a
           * sequence — so the lookup below finds nothing and the `continue`
           * silently drops it. That is what a nested sequence looked like
           * before this: a clip on the timeline that renders as a hole.
           *
           * ── AND IT RESOLVES TO A BITMAP LIKE ANY OTHER CLIP ───────────────
           * An earlier version drew the compound here and skipped the rest of
           * the loop, which meant an instance rendered with only its base
           * transform: no keyframes, no emphasis animation, no clip effects,
           * no transitions. A sequence you had animated sat perfectly still.
           *
           * Resolving it INTO `bitmap` instead means everything below runs
           * unchanged — because it is the same code that handles footage. A
           * sequence can be keyframed, scaled, faded, colour-graded and
           * transitioned exactly like a clip, and nothing here has to know
           * that it is a whole timeline underneath.
           */
          const resolved = await this.resolveClipBitmap(
            clip, clipInfo, project, time, width, height,
          );
          if (!resolved) continue;
          const bitmap: ImageBitmap | null = resolved.bitmap;
          const bitmapFromCache = resolved.fromCache;

          if (bitmap) {
            const pose = this.poseAt(clip, clipInfo, time, settings, scaleX, scaleY);

            let processedBitmap = bitmap;
            // The effects at THIS moment: `effect.*` keyframes were worked out
            // for every frame and then left out of the file.
            if (clipInfo.effects.length > 0) {
              try {
                if (!this.effectsEngine) {
                  this.effectsEngine = new VideoEffectsEngine({
                    width,
                    height,
                    useGPU: true,
                    preferWebGPU: false,
                  });
                  const initPromise = this.effectsEngine.initialize();
                  const timeoutPromise = new Promise<boolean>((_, reject) =>
                    setTimeout(() => reject(new Error("Effects init timeout")), 5000)
                  );
                  await Promise.race([initPromise, timeoutPromise]);
                }
                const effectsResult = await this.effectsEngine.applyEffects(
                  bitmap,
                  clipInfo.effects,
                );
                processedBitmap = effectsResult.image;
              } catch (error) {
                console.warn(
                  `Failed to apply effects to clip ${clip.id}:`,
                  error,
                );
                this.effectsEngine = null;
              }
            }
            processedBitmap = await this.applyColorGrade(clip.id, processedBitmap, bitmap);

            this.drawFrameToContext(
              ctx,
              processedBitmap,
              pose,
              pose.opacity,
              width,
              height,
              clip.blendMode,
            );

            if (processedBitmap !== bitmap) {
              processedBitmap.close();
            }
            if (!bitmapFromCache) {
              bitmap.close();
            }
          }
        }
      } else if (track.type === "graphics") {
        const trackShapeClips = activeShapeClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const shapeClip of trackShapeClips) {
          await this.renderShapeClipToCanvasCtx(
            ctx,
            shapeClip,
            time,
            width,
            height,
          );
        }

        const trackSVGClips = activeSVGClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const svgClip of trackSVGClips) {
          await this.renderSVGClipToCanvasCtx(
            ctx,
            svgClip,
            time,
            width,
            height,
          );
        }

        const trackStickerClips = activeStickerClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const stickerClip of trackStickerClips) {
          await this.renderStickerClipToCanvasCtx(
            ctx,
            stickerClip,
            time,
            width,
            height,
          );
        }
      } else if (track.type === "text") {
        const trackTextClips = activeTextClips.filter(
          (tc) => tc.trackId === track.id,
        );
        for (const textClip of trackTextClips) {
          this.renderTextClipToCanvasCtx(ctx, textClip, time, width, height, settings.width, settings.height);
        }
      }
    }

    this.renderParticlesToContext(ctx, time, width, height);

    const imageBitmap = await createImageBitmap(canvas);

    return {
      image: imageBitmap,
      timestamp: time,
      width,
      height,
    };
  }

  /**
   * Where a clip sits at `time`, in output pixels: its keyframed transform with
   * its emphasis move and its blend opacity on top. The one answer for a clip
   * on its own and for a clip inside a transition.
   */
  private poseAt(
    clip: Clip,
    clipInfo: VideoClipRenderInfo,
    time: number,
    settings: Project["settings"],
    scaleX: number,
    scaleY: number,
  ): Transform {
    let t = clipInfo.transform;
    const emphasis = clip.emphasisAnimation as EmphasisAnimation | undefined;
    if (emphasis && emphasis.type !== "none") {
      const e = this.applyEmphasisAnimation(emphasis, time - clip.startTime);
      t = {
        ...t,
        opacity: t.opacity * e.opacity,
        scale: { x: t.scale.x * e.scale * e.scaleX, y: t.scale.y * e.scale * e.scaleY },
        position: {
          x: t.position.x + e.offsetX * settings.width,
          y: t.position.y + e.offsetY * settings.height,
        },
        rotation: t.rotation + e.rotation,
      };
    }
    return {
      ...t,
      opacity: t.opacity * blendOpacityOf(clip),
      position: { x: t.position.x * scaleX, y: t.position.y * scaleY },
      scale: { x: t.scale.x * scaleX, y: t.scale.y * scaleY },
    };
  }

  /** The clip's picture as it stands on the frame, for a transition to blend.
   *  Blending the bare picture made a scaled, cropped or moved shot jump to
   *  full frame for the length of the transition. */
  private poseFrame(bitmap: ImageBitmap, pose: Transform, width: number, height: number): ImageBitmap {
    const plain =
      bitmap.width === width && bitmap.height === height && pose.opacity === 1 && pose.rotation === 0 &&
      pose.scale.x === 1 && pose.scale.y === 1 && pose.position.x === 0 && pose.position.y === 0 &&
      pose.anchor.x === 0.5 && pose.anchor.y === 0.5 && !pose.crop && !pose.borderRadius;
    if (plain) return bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    this.drawFrameToContext(ctx, bitmap, pose, pose.opacity, width, height);
    return canvas.transferToImageBitmap();
  }

  private drawFrameToContext(
    ctx: OffscreenCanvasRenderingContext2D,
    frame: ImageBitmap,
    transform: Transform,
    opacity: number,
    canvasWidth: number,
    canvasHeight: number,
    /**
     * HOW THIS CLIP MEETS WHAT IS ALREADY ON THE CANVAS.
     *
     * ── WHY EXPORT HAD TO LEARN THIS ─────────────────────────────────────────
     * `Clip.blendMode` has existed on the type for a long time and the PREVIEW
     * has always honoured it (`drawFrameWithTransform` in canvas-renderers).
     * This path — the one that writes the actual MP4 — did not read it at all,
     * so a clip set to `screen` composited correctly on screen and painted
     * NORMAL in the render. That is the "captions show in preview but not in
     * export" class of bug that `compositeTracksToCtx` was written to end, and
     * a blend mode is the one place it bites hardest: an overlay whose
     * transparent areas arrive as black looks right while you edit and covers
     * the picture in the file you ship.
     *
     * Reuses `getCanvasBlendMode`, which already maps the whole `BlendMode`
     * vocabulary and already falls back to `source-over`. Undefined stays
     * `normal`, so every existing clip draws exactly as it did.
     */
    blendMode?: BlendMode,
  ): void {
    ctx.save();
    ctx.globalCompositeOperation = this.getCanvasBlendMode(blendMode ?? "normal");
    ctx.globalAlpha = opacity;
    const centerX = canvasWidth / 2;
    const centerY = canvasHeight / 2;

    ctx.translate(
      centerX + transform.position.x,
      centerY + transform.position.y,
    );

    ctx.rotate((transform.rotation * Math.PI) / 180);
    ctx.scale(transform.scale.x, transform.scale.y);

    if (transform.crop) {
      const sx = transform.crop.x * frame.width;
      const sy = transform.crop.y * frame.height;
      const sWidth = transform.crop.width * frame.width;
      const sHeight = transform.crop.height * frame.height;

      const croppedAspect = sWidth / sHeight;
      const canvasAspect = canvasWidth / canvasHeight;

      let cropDrawWidth: number;
      let cropDrawHeight: number;

      if (croppedAspect > canvasAspect) {
        cropDrawWidth = canvasWidth;
        cropDrawHeight = canvasWidth / croppedAspect;
      } else {
        cropDrawHeight = canvasHeight;
        cropDrawWidth = canvasHeight * croppedAspect;
      }

      const cropDrawX = -cropDrawWidth * transform.anchor.x;
      const cropDrawY = -cropDrawHeight * transform.anchor.y;

      this.roundCorners(ctx, transform.borderRadius, cropDrawX, cropDrawY, cropDrawWidth, cropDrawHeight);
      ctx.drawImage(
        frame,
        sx,
        sy,
        sWidth,
        sHeight,
        cropDrawX,
        cropDrawY,
        cropDrawWidth,
        cropDrawHeight,
      );
    } else {
      const drawX = -frame.width * transform.anchor.x;
      const drawY = -frame.height * transform.anchor.y;
      this.roundCorners(ctx, transform.borderRadius, drawX, drawY, frame.width, frame.height);
      ctx.drawImage(frame, drawX, drawY);
    }

    ctx.restore();
  }

  private roundCorners(
    ctx: OffscreenCanvasRenderingContext2D, radius: number | undefined, x: number, y: number, w: number, h: number,
  ): void {
    if (!radius) return;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.min(radius, w / 2, h / 2));
    ctx.clip();
  }

  private getActiveTextClips(timeline: Timeline, time: number, own?: TextClip[]): TextClip[] {
    const allTextClips = own ?? titleEngine.getAllTextClips();
    const textTracks = timeline.tracks.filter(
      (t) => t.type === "text" && !t.hidden,
    );
    const textTrackIds = new Set(textTracks.map((t) => t.id));

    return allTextClips.filter((clip) => {
      if (!textTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveShapeClips(timeline: Timeline, time: number, own?: ShapeClip[]): ShapeClip[] {
    const allShapeClips = own ?? graphicsEngine.getAllShapeClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allShapeClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveSVGClips(
    timeline: Timeline,
    time: number,
    own?: import("../graphics/types").SVGClip[],
  ): import("../graphics/types").SVGClip[] {
    const allSVGClips = own ?? graphicsEngine.getAllSVGClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allSVGClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveStickerClips(
    timeline: Timeline,
    time: number,
    own?: import("../graphics/types").StickerClip[],
  ): import("../graphics/types").StickerClip[] {
    const allStickerClips = own ?? graphicsEngine.getAllStickerClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allStickerClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private renderTextClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    textClip: TextClip,
    time: number,
    width: number,
    height: number,
    projectWidth: number = width,
    projectHeight: number = height,
  ): void {
    const clipLocalTime = time - textClip.startTime;
    /**
     * Font sizes are in PROJECT pixels. Laid out at the output size, a caption
     * in a 320px-wide export came out six times too large relative to the
     * picture, while the same caption inside a nested sequence (rendered at
     * project size, then scaled) was right. Lay out at project size, then
     * scale — exactly as the picture is.
     */
    if (projectWidth === width && projectHeight === height) {
      // At the project's own size, draw straight onto the frame — no
      // full-frame scratch canvas per caption per frame. Pixel-identical to
      // the copy (max channel delta 5 over 24 measured caption frames).
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.filter = "none";
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      drawBlended(ctx, textClip, width, height, (c) =>
        titleEngine.drawText(c, textClip, projectWidth, projectHeight, clipLocalTime));
      ctx.restore();
      return;
    }
    // At another size, lay out at project size and scale the result. Drawing
    // through a scaled context instead would not scale the text SHADOW (canvas
    // shadows ignore the transform), so a smaller export would get a
    // relatively heavier shadow than the preview.
    const result = titleEngine.renderText(
      textClip,
      projectWidth,
      projectHeight,
      clipLocalTime,
    );
    drawBlended(ctx, textClip, width, height, (c) => c.drawImage(result.canvas, 0, 0, width, height));
  }

  private async renderShapeClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    shapeClip: ShapeClip,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    const clipLocalTime = time - shapeClip.startTime;
    const result = await graphicsEngine.renderGraphic(
      shapeClip,
      clipLocalTime,
      width,
      height,
    );

    drawBlended(ctx, shapeClip, width, height, (c) => c.drawImage(result.canvas, 0, 0));
  }

  private async renderSVGClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    svgClip: import("../graphics/types").SVGClip,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    const clipLocalTime = time - svgClip.startTime;
    const result = await graphicsEngine.renderGraphic(
      svgClip,
      clipLocalTime,
      width,
      height,
    );

    drawBlended(ctx, svgClip, width, height, (c) => c.drawImage(result.canvas, 0, 0));
  }

  private async renderStickerClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    stickerClip: import("../graphics/types").StickerClip,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    const clipLocalTime = time - stickerClip.startTime;
    const result = await graphicsEngine.renderGraphic(
      stickerClip,
      clipLocalTime,
      width,
      height,
    );

    drawBlended(ctx, stickerClip, width, height, (c) => c.drawImage(result.canvas, 0, 0));
  }

  private renderParticlesToContext(
    ctx: OffscreenCanvasRenderingContext2D,
    time: number,
    width: number,
    height: number,
  ): void {
    const particleEngine = getParticleEngine();
    particleEngine.setCanvasSize(width, height);

    const deltaTime = this.lastExportTime >= 0
      ? Math.max(0, time - this.lastExportTime)
      : 1 / this.exportFrameRate;
    this.lastExportTime = time;

    particleEngine.update(time, deltaTime);
    const particles = particleEngine.getParticles();

    if (particles.length === 0) return;

    ctx.save();

    for (const particle of particles) {
      if (!particle.active || particle.opacity <= 0) continue;

      ctx.globalAlpha = particle.opacity;
      ctx.fillStyle = particle.color;

      const screenY = height - particle.position.y;

      ctx.beginPath();
      ctx.arc(
        particle.position.x,
        screenY,
        particle.size / 2,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }

    ctx.restore();
  }

  resetExportState(): void {
    this.lastExportTime = -1;
    const particleEngine = getParticleEngine();
    particleEngine.reset();
  }

  private getClipsAtTime(track: Track, time: number): Clip[] {
    return track.clips.filter((clip) => {
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }


  /**
   * Resolve one clip to the bitmap that represents it at `time`.
   *
   * ── WHY THIS IS A METHOD NOW ────────────────────────────────────────────────
   * It was inline in `renderFrame`'s clip loop, which was fine while the loop
   * was the only thing that needed a picture. Clip-to-clip transitions need
   * TWO pictures at once — the outgoing clip and the incoming one, decoded at
   * the same instant and blended — and the one thing a transition must not do
   * is decode differently from the normal path. A crossfade whose first half
   * came from a second, simpler decoder would cross-fade between two slightly
   * different-looking versions of the same footage.
   *
   * So: one resolver, three sources, in the order that matters.
   *  • a NESTED SEQUENCE resolves by recursion into an ordinary bitmap, which
   *    is what lets a sequence be transitioned exactly like footage;
   *  • an IMAGE (including an animated GIF, frame-picked by clip-local time)
   *    comes from a cache;
   *  • VIDEO decodes through MediaBunny, falling back to a `<video>` element.
   *
   * `fromCache` is the ownership flag and it is load-bearing: a cached bitmap
   * belongs to the cache and closing it would blank every later frame that
   * reuses it, while a freshly decoded one leaks if it is NOT closed.
   *
   * Returns null when the clip draws nothing — a deleted sequence, a cycle,
   * missing media, a blob that would not hydrate.
   */
  private async resolveClipBitmap(
    clip: Clip,
    clipInfo: VideoClipRenderInfo,
    project: Project,
    time: number,
    width: number,
    height: number,
  ): Promise<{ bitmap: ImageBitmap; fromCache: boolean } | null> {
    const mediaLibrary = project.mediaLibrary;
    const settings = project.settings;
    void width; void height;
      let bitmap: ImageBitmap | null = null;
      // A compound frame is OURS and must be closed after drawing; a cached
      // media bitmap belongs to the cache and must not be.
      let bitmapFromCache = false;

      const compoundId = this.compoundIdOf(clip);
      if (compoundId) {
        // At PROJECT size, like every other clip's frame: the caller scales
        // by output/project when drawing (see the export decoder note).
        bitmap = await this.renderCompoundFrame(
          project,
          compoundId,
          clipInfo.sourceTime,
          settings.width,
          settings.height,
        );
        // A sequence that cannot be resolved (deleted, or a cycle) draws
        // nothing, exactly as its audio contributes nothing.
        if (!bitmap) return null;
      } else {
        const mediaItem = mediaLibrary.items.find(
          (m) => m.id === clipInfo.mediaId,
        );
        if (!mediaItem) return null;
        // A remote video with no local copy is STREAMED by range (host
        // reader) — a paused frame or the first frame after a seek needs only
        // the bytes of that frame, not the whole file.
        if (!mediaItem.blob && mediaItem.type === "video" && getHostMediaSource()) {
          const streamed = await this.decodeStreamedFrame(
            mediaItem,
            clipInfo.sourceTime,
            settings.width,
            settings.height,
            clip.startTime,
          );
          if (streamed) return { bitmap: streamed, fromCache: false };
        }
        if (!mediaItem.blob) {
          const hydrated = await this.hydrateMediaBlob(mediaItem);
          if (!hydrated) return null;
        }
        const mediaBlob = mediaItem.blob;
        if (!mediaBlob) return null;

        // `bitmap` and `bitmapFromCache` are declared above, outside this
        // branch, because a compound resolves into the same pair.

        if (mediaItem.type === "image") {
          try {
            if (isAnimatedGif(mediaBlob)) {
              let gifCache = this.gifFrameCache.get(mediaItem.id);
              if (!gifCache) {
                const newCache = await createGifFrameCache(mediaBlob);
                if (newCache) {
                  this.gifFrameCache.set(mediaItem.id, newCache);
                  gifCache = newCache;
                }
              }
              if (gifCache && gifCache.frames.length > 0) {
                const clipLocalTime = time - clip.startTime;
                const frameIndex = getGifFrameAtTime(
                  gifCache,
                  clipLocalTime * 1000,
                );
                bitmap = gifCache.frames[frameIndex];
                bitmapFromCache = true;
              } else {
                bitmap = await createImageBitmap(mediaBlob);
              }
            } else {
              const cached = this.staticImageCache.get(mediaItem.id);
              if (cached) {
                bitmap = cached;
                bitmapFromCache = true;
              } else {
                bitmap = await createImageBitmap(mediaBlob);
                this.staticImageCache.set(mediaItem.id, bitmap);
                bitmapFromCache = true;
              }
            }
          } catch (error) {
            console.warn(
              `Failed to create ImageBitmap for image ${mediaItem.id}:`,
              error,
            );
          }
        } else {
          bitmap = await this.decodeFrameWithMediaBunny(
            mediaBlob,
            clipInfo.sourceTime,
            settings.width,
            settings.height,
            clipInfo.mediaId,
          );
          if (!bitmap) {
            bitmap = await this.decodeFrameWithVideoElement(
              mediaItem.id,
              mediaBlob,
              clipInfo.sourceTime,
              settings.width,
              settings.height,
            );
          }
        }

      }

    return bitmap ? { bitmap, fromCache: bitmapFromCache } : null;
  }

  /**
   * The transition whose window contains `time` on this track, if any.
   *
   * Only ONE can be active at a moment: they are anchored to clip boundaries
   * and a clip has one of each edge, so an overlap would mean two transitions
   * competing for the same frame. The first match wins rather than blending
   * blends.
   */
  private findActiveTransition(
    track: Track,
    time: number,
  ): { transition: Transition; clipA: Clip; clipB?: Clip; progress: number } | null {
    const transitions = track.transitions ?? [];
    if (transitions.length === 0) return null;

    // A 1x1 engine is enough to answer the timing questions below; the real
    // one is sized when there is actually a frame to draw.
    if (!this.transitionEngine) {
      this.transitionEngine = new TransitionEngine({ width: 1, height: 1 });
    }

    for (const transition of transitions) {
      const clipA = track.clips.find((c) => c.id === transition.clipAId);
      const clipB = transition.clipBId
        ? track.clips.find((c) => c.id === transition.clipBId)
        : undefined;
      // A transition whose clips have been deleted is stale, not fatal.
      if (!clipA || (transition.clipBId && !clipB)) continue;
      // So is one whose clips are no longer next to each other — a clip was put
      // between them, or one of them moved. Blending across the gap drew the
      // FOLLOWING shot's first frame under the end of A, then snapped back to
      // whatever really sits between them: a ghost flash before every inserted
      // hold (Workshop master, 25 Oct). A cut is only a cut between neighbours.
      if (clipB && Math.abs(clipA.startTime + clipA.duration - clipB.startTime) > 0.05) continue;
      if (!this.transitionEngine.isTimeInTransition(transition, clipA, time)) continue;

      const progress = this.transitionEngine.calculateTransitionProgress(
        transition,
        clipA,
        time,
      );
      return { transition, clipA, clipB, progress };
    }
    return null;
  }

  /** Is a clip-to-clip transition on screen at `time`? */
  hasActiveTransition(tracks: readonly Track[], time: number): boolean {
    return tracks.some((t) => !t.hidden && this.findActiveTransition(t, time) !== null);
  }

  /** A fully transparent frame, so an edge transition has something to blend
   *  against without inventing a black clip that would dip the picture. */
  private async transparentFrame(width: number, height: number): Promise<ImageBitmap | null> {
    if (typeof OffscreenCanvas === "undefined") return null;
    const c = new OffscreenCanvas(width, height);
    const cx = c.getContext("2d");
    if (!cx) return null;
    cx.clearRect(0, 0, width, height);
    return await createImageBitmap(c);
  }

  /**
   * Draw the active clip-to-clip transition on this track, if there is one.
   *
   * ── WHY THIS IS NOT "TWO CLIPS WITH OPACITY" ────────────────────────────────
   * A cross-dissolve needs BOTH shots on screen at the same instant, blended by
   * a single function of progress. Fading one out and the next in as separate
   * draws gives a dip through the background in the middle, which is the
   * artefact people recognise instantly as "not a real dissolve". So both
   * frames are decoded, each gets its own clip's effects applied, and the
   * transition engine produces one composited frame.
   *
   * Returns the ids it drew so the ordinary per-clip loop can skip them —
   * drawing them again on top would erase the blend it just made.
   */
  private async renderActiveTransition(
    track: Track,
    time: number,
    project: Project,
    width: number,
    height: number,
    ctx: OffscreenCanvasRenderingContext2D,
  ): Promise<Set<string>> {
    const drawn = new Set<string>();
    const active = this.findActiveTransition(track, time);
    if (!active) return drawn;

    const { transition, clipA, clipB, progress } = active;

    let resolvedA: { bitmap: ImageBitmap; fromCache: boolean } | null = null;
    let resolvedB: { bitmap: ImageBitmap; fromCache: boolean } | null = null;
    let edgeFrame: ImageBitmap | null = null;
    let processedA: ImageBitmap | null = null;
    let processedB: ImageBitmap | null = null;

    try {
      // The SAME resolver the normal loop uses — including nested sequences,
      // so a sequence can be dissolved like any other shot.
      const infoA = this.createClipRenderInfo(clipA, time);
      let infoB: VideoClipRenderInfo | null = null;
      let tB = time;
      resolvedA = await this.resolveClipBitmap(clipA, infoA, project, time, width, height);
      if (!resolvedA) return drawn;

      if (clipB) {
        /**
         * THE INCOMING SHOT BEFORE IT HAS STARTED.
         *
         * The window is centred on the cut, so for its first half `time` is
         * BEFORE clip B's start. With an untrimmed head (inPoint 0 — every
         * generated scene) that asks for a NEGATIVE source time. MediaBunny has
         * no frame before the first one and returns null, which left the blend
         * to the slow `<video>` fallback at best and, when that failed too,
         * abandoned it: shot A played on untouched, then at the cut the picture
         * jumped straight to a 50% mix. Scene-boundary blends are now the
         * default on automated productions (founder, 28 Sep: "clip transitions
         * are abrupt"), so every cut depends on this.
         *
         * Hold B's first frame instead — or use the real head handle when the
         * clip was trimmed and has one. The outgoing side needs no guard: past
         * the end of its source MediaBunny returns the last frame.
         */
        tB = Math.max(time, clipB.startTime - Math.max(0, clipB.inPoint ?? 0));
        infoB = this.createClipRenderInfo(clipB, tB);
        resolvedB = await this.resolveClipBitmap(clipB, infoB, project, tB, width, height);
        if (!resolvedB) return drawn;
      } else {
        edgeFrame = await this.transparentFrame(width, height);
        if (!edgeFrame) return drawn;
      }

      const { settings } = project;
      const pose = (clip: Clip, info: VideoClipRenderInfo, at: number, own: ImageBitmap, image: ImageBitmap) => {
        const posed = this.poseFrame(
          image, this.poseAt(clip, info, at, settings, width / settings.width, height / settings.height), width, height,
        );
        if (posed !== image && image !== own) image.close();
        return posed;
      };
      processedA = pose(clipA, infoA, time, resolvedA.bitmap,
        await this.applyClipEffectsForTransition(clipA, resolvedA.bitmap, width, height, time));
      processedB = resolvedB
        ? pose(clipB!, infoB!, tB, resolvedB.bitmap,
            await this.applyClipEffectsForTransition(clipB!, resolvedB.bitmap, width, height, time))
        : edgeFrame!;

      if (
        !this.transitionEngine ||
        this.transitionEngine.getEngineDimensions().width !== width ||
        this.transitionEngine.getEngineDimensions().height !== height
      ) {
        this.transitionEngine = new TransitionEngine({ width, height });
      }

      // On an EDGE transition the single clip is the one ARRIVING for "in" and
      // the one LEAVING for "out"; the transparent frame plays the other part.
      const outgoing = !clipB && transition.edge === "in" ? processedB : processedA;
      const incoming = !clipB && transition.edge === "in" ? processedA : processedB;

      const result = await this.transitionEngine.renderTransition(
        outgoing, incoming, transition, progress,
      );
      if (result.frame) {
        ctx.save();
        // Two shots that meet the layers below the same way keep doing so.
        if (!clipB || clipB.blendMode === clipA.blendMode) {
          ctx.globalCompositeOperation = this.getCanvasBlendMode(clipA.blendMode ?? "normal");
        }
        ctx.drawImage(result.frame, 0, 0, width, height);
        ctx.restore();
        result.frame.close();
      }

      drawn.add(clipA.id);
      if (clipB) drawn.add(clipB.id);
    } catch (error) {
      // A failed transition must not take the whole frame down — returning an
      // empty set lets the normal loop draw both clips un-blended, which looks
      // like a hard cut rather than a black hole.
      console.warn(
        `[VideoEngine] transition render failed (${transition.type}, clipA=${clipA.id}):`,
        error,
      );
      return new Set<string>();
    } finally {
      if (processedA && processedA !== resolvedA?.bitmap) processedA.close();
      if (processedB && processedB !== resolvedB?.bitmap && processedB !== edgeFrame) processedB.close();
      if (edgeFrame) edgeFrame.close();
      // Only close what we own: a cached bitmap belongs to the cache, and
      // closing it would blank every later frame that reuses it.
      if (resolvedA && !resolvedA.fromCache) resolvedA.bitmap.close();
      if (resolvedB && !resolvedB.fromCache) resolvedB.bitmap.close();
    }

    return drawn;
  }

  /** Run a clip's own effect chain over its frame before it enters a blend, so
   *  a graded shot dissolves as the graded shot the viewer is watching. */
  private async applyClipEffectsForTransition(
    clip: Clip,
    bitmap: ImageBitmap,
    width: number,
    height: number,
    time: number,
  ): Promise<ImageBitmap> {
    const effects = this.getAnimatedEffects(clip, time - clip.startTime);
    if (effects.length === 0) return this.applyColorGrade(clip.id, bitmap, bitmap);
    try {
      if (!this.effectsEngine) {
        this.effectsEngine = new VideoEffectsEngine({
          width, height, useGPU: true, preferWebGPU: false,
        });
        await this.effectsEngine.initialize();
      }
      const r = await this.effectsEngine.applyEffects(bitmap, effects);
      return this.applyColorGrade(clip.id, r.image, bitmap);
    } catch {
      return bitmap;
    }
  }

  /** `source` is never closed here: the caller (or the cache) owns it. */
  private async applyColorGrade(clipId: string, bitmap: ImageBitmap, source: ImageBitmap): Promise<ImageBitmap> {
    if (!clipColorGrader) return bitmap;
    try {
      const graded = await clipColorGrader(clipId, bitmap);
      if (graded !== bitmap && bitmap !== source) bitmap.close();
      return graded;
    } catch (error) {
      console.warn(`Failed to grade clip ${clipId}:`, error);
      return bitmap;
    }
  }

  private createClipRenderInfo(clip: Clip, time: number): VideoClipRenderInfo {
    const clipLocalTime = time - clip.startTime;

    const speedEngine = getSpeedEngine();
    const sourceTime =
      clip.inPoint +
      speedEngine.getSourceTimeAtPlaybackTime(clip.id, clipLocalTime);

    const animatedTransform = this.getAnimatedTransform(clip, clipLocalTime);
    const animatedEffects = this.getAnimatedEffects(clip, clipLocalTime);

    return {
      clipId: clip.id,
      mediaId: clip.mediaId,
      media: null as unknown as Blob,
      sourceTime,
      transform: animatedTransform,
      effects: animatedEffects,
      opacity: animatedTransform.opacity,
    };
  }

  private getAnimatedEffects(clip: Clip, localTime: number): Effect[] {
    return animateEffects(clip.id, clip.effects || [], clip.keyframes || [], localTime);
  }

  private getAnimatedTransform(clip: Clip, localTime: number): Transform {
    const keyframes = clip.keyframes || [];

    if (keyframes.length === 0) {
      return clip.transform;
    }

    const base = clip.transform;
    let opacity = base.opacity;
    let positionX = base.position.x;
    let positionY = base.position.y;
    let scaleX = base.scale.x;
    let scaleY = base.scale.y;
    let rotation = base.rotation;

    const opacityKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "opacity",
    );
    if (opacityKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(opacityKfs, localTime);
      if (typeof result.value === "number") {
        opacity = result.value;
      }
    }

    const posXKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "position.x",
    );
    if (posXKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(posXKfs, localTime);
      if (typeof result.value === "number") {
        positionX = result.value;
      }
    }

    const posYKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "position.y",
    );
    if (posYKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(posYKfs, localTime);
      if (typeof result.value === "number") {
        positionY = result.value;
      }
    }

    const scaleXKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "scale.x",
    );
    if (scaleXKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(scaleXKfs, localTime);
      if (typeof result.value === "number") {
        scaleX = result.value;
      }
    }

    const scaleYKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "scale.y",
    );
    if (scaleYKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(scaleYKfs, localTime);
      if (typeof result.value === "number") {
        scaleY = result.value;
      }
    }

    const rotationKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "rotation",
    );
    if (rotationKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(rotationKfs, localTime);
      if (typeof result.value === "number") {
        rotation = result.value;
      }
    }

    return {
      position: { x: positionX, y: positionY },
      scale: { x: scaleX, y: scaleY },
      rotation,
      opacity,
      anchor: base.anchor,
      borderRadius: base.borderRadius,
      fitMode: base.fitMode,
      crop: base.crop,
    };
  }

  private applyEmphasisAnimation(
    animation: EmphasisAnimation,
    time: number,
  ): {
    opacity: number;
    scale: number;
    scaleX: number;
    scaleY: number;
    offsetX: number;
    offsetY: number;
    rotation: number;
  } {
    const { type, speed, intensity, loop, startTime, animationDuration } =
      animation;

    const animStart = startTime ?? 0;
    if (time < animStart) {
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    if (animationDuration !== undefined && animationDuration > 0) {
      const animEnd = animStart + animationDuration;
      if (time > animEnd) {
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
    }

    const adjustedTime = time - animStart;
    const cycleTime = loop
      ? (adjustedTime * speed) % 1
      : Math.min(adjustedTime * speed, 1);
    const t = cycleTime * Math.PI * 2;

    switch (type) {
      case "pulse": {
        const pulseScale = 1 + Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: pulseScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "shake": {
        const shakeX = Math.sin(t * 5) * 0.02 * intensity;
        const shakeY = Math.cos(t * 5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: shakeX,
          offsetY: shakeY,
          rotation: 0,
        };
      }
      case "bounce": {
        const bounceY = Math.abs(Math.sin(t)) * -0.05 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: bounceY,
          rotation: 0,
        };
      }
      case "float": {
        const floatY = Math.sin(t) * 0.03 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: floatY,
          rotation: 0,
        };
      }
      case "spin": {
        const spinRotation = cycleTime * 360 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: spinRotation,
        };
      }
      case "flash": {
        const flashOpacity = 0.5 + Math.abs(Math.sin(t)) * 0.5;
        return {
          opacity: flashOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "heartbeat": {
        const phase = cycleTime * 4;
        let heartScale = 1;
        if (phase < 1)
          heartScale = 1 + 0.15 * intensity * Math.sin(phase * Math.PI);
        else if (phase < 2)
          heartScale = 1 + 0.1 * intensity * Math.sin((phase - 1) * Math.PI);
        return {
          opacity: 1,
          scale: heartScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "swing": {
        const swingRotation = Math.sin(t) * 15 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: swingRotation,
        };
      }
      case "wobble": {
        const wobbleRotation = Math.sin(t * 3) * 5 * intensity;
        const wobbleX = Math.sin(t) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: wobbleX,
          offsetY: 0,
          rotation: wobbleRotation,
        };
      }
      case "jello": {
        const jelloScaleX = 1 + Math.sin(t * 2) * 0.1 * intensity;
        const jelloScaleY = 1 - Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: jelloScaleX,
          scaleY: jelloScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "rubber-band": {
        const rubberScaleX = 1 + Math.sin(t) * 0.2 * intensity;
        const rubberScaleY = 1 - Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: rubberScaleX,
          scaleY: rubberScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "tada": {
        const tadaRotation = Math.sin(t * 4) * 10 * intensity;
        const tadaScale = 1 + Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: tadaScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tadaRotation,
        };
      }
      case "vibrate": {
        const vibrateX = (Math.random() - 0.5) * 0.02 * intensity;
        const vibrateY = (Math.random() - 0.5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: vibrateX,
          offsetY: vibrateY,
          rotation: 0,
        };
      }
      case "flicker": {
        const flickerOpacity = Math.random() > 0.1 ? 1 : 0.3;
        return {
          opacity: flickerOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "glow": {
        const glowScale = 1 + Math.sin(t) * 0.05 * intensity;
        const glowOpacity = 0.8 + Math.sin(t) * 0.2;
        return {
          opacity: glowOpacity,
          scale: glowScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "breathe": {
        const breatheScale = 1 + Math.sin(t * 0.5) * 0.08 * intensity;
        return {
          opacity: 1,
          scale: breatheScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "wave": {
        const waveY = Math.sin(t + adjustedTime * 2) * 0.03 * intensity;
        const waveRotation = Math.sin(t) * 5 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: waveY,
          rotation: waveRotation,
        };
      }
      case "tilt": {
        const tiltRotation = Math.sin(t * 0.5) * 10 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tiltRotation,
        };
      }
      case "zoom-pulse": {
        const zoomScale = 1 + Math.sin(t) * 0.15 * intensity;
        return {
          opacity: 1,
          scale: zoomScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "focus-zoom": {
        const focusPoint = animation.focusPoint || { x: 0.5, y: 0.5 };
        const zoomAmount = animation.zoomScale || 1.5;
        const holdDuration = animation.holdDuration || 0.3;
        const zoomInPhase = 0.3;
        const zoomOutPhase = 1 - holdDuration - zoomInPhase;

        let focusScale = 1;
        let focusOffsetX = 0;
        let focusOffsetY = 0;

        if (cycleTime < zoomInPhase) {
          const zoomProgress = cycleTime / zoomInPhase;
          const eased = 1 - Math.pow(1 - zoomProgress, 3);
          focusScale = 1 + (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else if (cycleTime < zoomInPhase + holdDuration) {
          focusScale = zoomAmount * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else {
          const zoomOutProgress =
            (cycleTime - zoomInPhase - holdDuration) / zoomOutPhase;
          const eased = Math.pow(zoomOutProgress, 3);
          focusScale = zoomAmount - (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        }

        return {
          opacity: 1,
          scale: focusScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: focusOffsetX,
          offsetY: focusOffsetY,
          rotation: 0,
        };
      }
      case "pan-left": {
        const panLeftX = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panLeftX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-right": {
        const panRightX = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panRightX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-up": {
        const panUpY = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panUpY,
          rotation: 0,
        };
      }
      case "pan-down": {
        const panDownY = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panDownY,
          rotation: 0,
        };
      }
      case "ken-burns": {
        const kbZoom = 1 + cycleTime * 0.3 * intensity;
        const kbX = cycleTime * 0.1 * intensity;
        const kbY = cycleTime * 0.05 * intensity;
        return {
          opacity: 1,
          scale: kbZoom,
          scaleX: 1,
          scaleY: 1,
          offsetX: kbX,
          offsetY: kbY,
          rotation: 0,
        };
      }
      case "none":
      default:
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
    }
  }

  async decodeFrame(
    mediaItem: MediaItem,
    time: number,
  ): Promise<ImageBitmap | null> {
    if (!mediaItem.blob) {
      const hydrated = await this.hydrateMediaBlob(mediaItem);
      if (!hydrated) {
        console.warn(`No blob available for media item ${mediaItem.id}`);
        return null;
      }
    }
    const mediaBlob = mediaItem.blob;
    if (!mediaBlob) {
      return null;
    }

    // Special handling for static images - they don't need mediabunny
    if (mediaItem.type === "image") {
      try {
        return await createImageBitmap(mediaBlob);
      } catch (error) {
        console.warn(`Failed to create ImageBitmap from image: ${error}`);
        return null;
      }
    }

    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(mediaBlob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return null;
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        console.warn(`Cannot decode video track for media ${mediaItem.id}`);
        return null;
      }

      const sink = new VideoSampleSink(videoTrack);
      const sample = await sink.getSample(time);

      if (!sample) {
        return null;
      }

      // VideoSample wraps a VideoFrame - convert to ImageBitmap for rendering
      let imageBitmap: ImageBitmap;
      try {
        const hasToVideoFrame =
          typeof (sample as { toVideoFrame?: () => VideoFrame })
            .toVideoFrame === "function";
        const videoFrame = hasToVideoFrame
          ? (sample as { toVideoFrame: () => VideoFrame }).toVideoFrame()
          : sample;
        imageBitmap = await createImageBitmap(videoFrame as VideoFrame);
        if (hasToVideoFrame && videoFrame !== sample) {
          (videoFrame as VideoFrame).close();
        }
      } catch {
        const canvas = new OffscreenCanvas(
          sample.displayWidth,
          sample.displayHeight,
        );
        const ctx = canvas.getContext("2d");
        const hasDraw =
          typeof (
            sample as {
              draw?: (
                ctx: OffscreenCanvasRenderingContext2D,
                x: number,
                y: number,
              ) => void;
            }
          ).draw === "function";
        if (ctx && hasDraw) {
          (
            sample as {
              draw: (
                ctx: OffscreenCanvasRenderingContext2D,
                x: number,
                y: number,
              ) => void;
            }
          ).draw(ctx, 0, 0);
          imageBitmap = await createImageBitmap(canvas);
        } else {
          sample.close();
          return null;
        }
      }

      sample.close();
      return imageBitmap;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  private streamedSinks = new Map<string, Promise<{ sink: { getCanvas(t: number): Promise<{ canvas: OffscreenCanvas | HTMLCanvasElement } | null> }; width: number; height: number } | null>>();

  /** One frame of a remote video, decoded from the byte ranges that hold it. */
  private async decodeStreamedFrame(
    mediaItem: MediaItem,
    time: number,
    width: number,
    height: number,
    at: number,
  ): Promise<ImageBitmap | null> {
    const key = `${mediaItem.id}@${width}x${height}`;
    let p = this.streamedSinks.get(key);
    if (!p) {
      p = (async () => {
        const host = getHostMediaSource();
        const source = host ? await host(mediaItem, { at }) : null;
        if (!source) return null;
        this.ensureInitialized();
        const { Input, ALL_FORMATS, CanvasSink } = this.mediabunny!;
        const input = new Input({ source: source as never, formats: ALL_FORMATS });
        const track = await input.getPrimaryVideoTrack();
        if (!track || !(await track.canDecode())) return null;
        const sink = new CanvasSink(track, { width, height, fit: "contain", poolSize: 1 });
        return { sink: sink as never, width, height };
      })().catch(() => null);
      this.streamedSinks.set(key, p);
      // Keep a handful of open streamed files, oldest dropped first.
      if (this.streamedSinks.size > 12) this.streamedSinks.delete(this.streamedSinks.keys().next().value as string);
    }
    const s = await p;
    if (!s) { this.streamedSinks.delete(key); return null; }
    try {
      const wrapped = await s.sink.getCanvas(Math.max(0, time));
      return wrapped ? await createImageBitmap(wrapped.canvas) : null;
    } catch {
      return null;
    }
  }

  private async hydrateMediaBlob(mediaItem: MediaItem): Promise<Blob | null> {
    if (mediaItem.blob) {
      return mediaItem.blob;
    }

    const sourceUrl = mediaItem.originalUrl;
    if (!sourceUrl) {
      return null;
    }

    const cachedPromise = this.originalBlobFetchCache.get(sourceUrl);
    if (cachedPromise) {
      const cachedBlob = await cachedPromise;
      if (cachedBlob) {
        (mediaItem as { blob: Blob | null }).blob = cachedBlob;
      }
      return cachedBlob;
    }

    const fetchPromise = (async (): Promise<Blob | null> => {
      const host = getHostMediaFetcher();
      if (host) {
        const got = await host(mediaItem, {}).catch(() => null);
        if (got && got.size > 0) return got;
      }
      try {
        // Cross-origin assets without CORS headers (Kie tempfile, R2)
        // need to go through the same-origin /api/studio/media-proxy
        // — direct fetch trips the browser's CORS wall and returns
        // null, leaving the renderer with no decoded frame.
        const response = await fetch(rewriteToProxy(sourceUrl), { mode: "cors" });
        if (!response.ok) {
          return null;
        }
        const blob = await response.blob();
        if (!blob || blob.size === 0) {
          return null;
        }
        return blob;
      } catch {
        return null;
      }
    })();

    this.originalBlobFetchCache.set(sourceUrl, fetchPromise);
    const blob = await fetchPromise;
    if (blob) {
      (mediaItem as { blob: Blob | null }).blob = blob;
      return blob;
    }

    this.originalBlobFetchCache.delete(sourceUrl);
    return null;
  }

  async decodeFrameToCanvas(
    mediaItem: MediaItem,
    time: number,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<OffscreenCanvas | null> {
    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, CanvasSink } = this.mediabunny!;

    if (!mediaItem.blob) {
      const hydrated = await this.hydrateMediaBlob(mediaItem);
      if (!hydrated) {
        return null;
      }
    }
    const mediaBlob = mediaItem.blob;
    if (!mediaBlob) {
      return null;
    }

    const input = new Input({
      source: new BlobSource(mediaBlob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return null;
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        return null;
      }

      // Configure sink with optional resize
      const sinkOptions: Record<string, unknown> = {
        poolSize: 1,
        fit: "contain" as const,
      };

      if (targetWidth) {
        sinkOptions.width = targetWidth;
      }
      if (targetHeight) {
        sinkOptions.height = targetHeight;
      }

      sinkOptions.alpha = await Promise.resolve((videoTrack as any).canBeTransparent?.()).then((v) => v === true, () => false);
      const sink = new CanvasSink(videoTrack, sinkOptions);
      const result = await sink.getCanvas(time);

      if (!result) {
        return null;
      }

      // Clone the canvas since CanvasSink may reuse it
      const clone = new OffscreenCanvas(
        result.canvas.width,
        result.canvas.height,
      );
      const ctx = clone.getContext("2d");
      if (ctx) {
        ctx.drawImage(result.canvas, 0, 0);
      }

      return clone;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  private async compositeFrame(
    frame: ImageBitmap,
    transform: Transform,
    opacity: number,
  ): Promise<void> {
    if (!this.compositeCtx) return;

    const ctx = this.compositeCtx;
    const canvasWidth = this.compositeCanvas!.width;
    const canvasHeight = this.compositeCanvas!.height;

    ctx.save();
    ctx.globalAlpha = opacity;
    const centerX = canvasWidth / 2;
    const centerY = canvasHeight / 2;

    ctx.translate(
      centerX + transform.position.x,
      centerY + transform.position.y,
    );

    ctx.rotate((transform.rotation * Math.PI) / 180);

    ctx.scale(transform.scale.x, transform.scale.y);

    if (transform.crop) {
      const sx = transform.crop.x * frame.width;
      const sy = transform.crop.y * frame.height;
      const sWidth = transform.crop.width * frame.width;
      const sHeight = transform.crop.height * frame.height;

      const croppedAspect = sWidth / sHeight;
      const canvasAspect = canvasWidth / canvasHeight;

      let cropDrawWidth: number;
      let cropDrawHeight: number;

      if (croppedAspect > canvasAspect) {
        cropDrawWidth = canvasWidth;
        cropDrawHeight = canvasWidth / croppedAspect;
      } else {
        cropDrawHeight = canvasHeight;
        cropDrawWidth = canvasHeight * croppedAspect;
      }

      const cropDrawX = -cropDrawWidth * transform.anchor.x;
      const cropDrawY = -cropDrawHeight * transform.anchor.y;

      ctx.drawImage(
        frame,
        sx,
        sy,
        sWidth,
        sHeight,
        cropDrawX,
        cropDrawY,
        cropDrawWidth,
        cropDrawHeight,
      );
    } else {
      const drawX = -frame.width * transform.anchor.x;
      const drawY = -frame.height * transform.anchor.y;
      ctx.drawImage(frame, drawX, drawY);
    }

    ctx.restore();
  }

  async composite(
    layers: CompositeLayer[],
    width: number,
    height: number,
  ): Promise<ImageBitmap> {
    this.ensureCompositeCanvas(width, height);

    const ctx = this.compositeCtx!;
    ctx.clearRect(0, 0, width, height);

    for (const layer of layers) {
      if (!layer.visible) continue;

      ctx.save();
      ctx.globalCompositeOperation = this.getCanvasBlendMode(layer.blendMode);
      await this.compositeFrame(
        layer.image instanceof ImageBitmap
          ? layer.image
          : await createImageBitmap(layer.image),
        layer.transform,
        layer.transform.opacity,
      );

      ctx.restore();
    }

    return createImageBitmap(this.compositeCanvas!);
  }

  private getCanvasBlendMode(blendMode: BlendMode): GlobalCompositeOperation {
    const modeMap: Record<BlendMode, GlobalCompositeOperation> = {
      normal: "source-over",
      multiply: "multiply",
      screen: "screen",
      overlay: "overlay",
      darken: "darken",
      lighten: "lighten",
      "color-dodge": "color-dodge",
      "color-burn": "color-burn",
      "hard-light": "hard-light",
      "soft-light": "soft-light",
      difference: "difference",
      exclusion: "exclusion",
      hue: "hue",
      saturation: "saturation",
      color: "color",
      luminosity: "luminosity",
    };
    return modeMap[blendMode] || "source-over";
  }

  private ensureCompositeCanvas(width: number, height: number): void {
    if (
      !this.compositeCanvas ||
      this.compositeCanvas.width !== width ||
      this.compositeCanvas.height !== height
    ) {
      this.compositeCanvas = new OffscreenCanvas(width, height);
      this.compositeCtx = this.compositeCanvas.getContext("2d");
    }
  }

  private getCacheKey(mediaId: string, time: number): string {
    // Round time to nearest frame (assuming 30fps for cache key)
    const frameTime = Math.round(time * 30) / 30;
    return `${mediaId}:${frameTime.toFixed(4)}`;
  }

  private cacheFrame(key: string, image: ImageBitmap, mediaId: string): void {
    // Estimate frame size (4 bytes per pixel for RGBA)
    const sizeBytes = image.width * image.height * 4;
    this.evictIfNeeded(sizeBytes);

    this.frameCache.set(key, {
      image,
      timestamp: parseFloat(key.split(":")[1]),
      mediaId,
      width: image.width,
      height: image.height,
      sizeBytes,
      lastAccessed: Date.now(),
    });
  }

  private evictIfNeeded(newFrameSize: number): void {
    while (this.frameCache.size >= this.cacheConfig.maxFrames) {
      this.evictOldestFrame();
    }
    let totalSize = this.getTotalCacheSize();
    while (
      totalSize + newFrameSize > this.cacheConfig.maxSizeBytes &&
      this.frameCache.size > 0
    ) {
      this.evictOldestFrame();
      totalSize = this.getTotalCacheSize();
    }
  }

  private evictOldestFrame(): void {
    let oldestKey = "";
    let oldestTime = Infinity;

    for (const [key, entry] of this.frameCache.entries()) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      const entry = this.frameCache.get(oldestKey);
      if (entry) {
        entry.image.close();
      }
      this.frameCache.delete(oldestKey);
    }
  }

  private getTotalCacheSize(): number {
    let total = 0;
    for (const entry of this.frameCache.values()) {
      total += entry.sizeBytes;
    }
    return total;
  }

  /**
   * Gets frame cache statistics and performance metrics.
   *
   * @returns Cache stats including hit rate, memory usage, and entry count
   */
  getCacheStats(): FrameCacheStats {
    const totalRequests = this.cacheStats.hits + this.cacheStats.misses;
    return {
      entries: this.frameCache.size,
      sizeBytes: this.getTotalCacheSize(),
      hitRate: totalRequests > 0 ? this.cacheStats.hits / totalRequests : 0,
      maxSizeBytes: this.cacheConfig.maxSizeBytes,
      hits: this.cacheStats.hits,
      misses: this.cacheStats.misses,
    };
  }

  /**
   * Clears the frame cache, freeing memory.
   * Resets cache statistics.
   */
  clearCache(): void {
    for (const entry of this.frameCache.values()) {
      entry.image.close();
    }
    this.frameCache.clear();
    this.cacheStats = { hits: 0, misses: 0 };

    for (const gifCache of this.gifFrameCache.values()) {
      for (const frame of gifCache.frames) {
        try { frame.close(); } catch {}
      }
    }
    this.gifFrameCache.clear();
  }

  /**
   * Preloads frames around a specific time for efficient playback.
   * Frames are cached based on preloadAhead and preloadBehind settings.
   *
   * @param mediaItem - Media to preload frames from
   * @param centerTime - Time around which to preload (in seconds)
   * @param frameRate - Frame rate for preloading (default: 30 fps)
   */
  async preloadFrames(
    mediaItem: MediaItem,
    centerTime: number,
    frameRate: number = 30,
  ): Promise<void> {
    this.ensureInitialized();

    if (!mediaItem.blob) return;

    const frameDuration = 1 / frameRate;
    const startTime = Math.max(
      0,
      centerTime - this.cacheConfig.preloadBehind * frameDuration,
    );
    const endTime = Math.min(
      mediaItem.metadata.duration,
      centerTime + this.cacheConfig.preloadAhead * frameDuration,
    );

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(mediaItem.blob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) return;

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) return;

      const sink = new VideoSampleSink(videoTrack);
      const timestamps: number[] = [];
      for (let t = startTime; t <= endTime; t += frameDuration) {
        const cacheKey = this.getCacheKey(mediaItem.id, t);
        if (!this.frameCache.has(cacheKey)) {
          timestamps.push(t);
        }
      }

      // Preload frames
      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) continue;

        // VideoSample is a VideoFrame which can be used with createImageBitmap
        const imageBitmap = await createImageBitmap(
          sample as unknown as VideoFrame,
        );
        const cacheKey = this.getCacheKey(
          mediaItem.id,
          sample.timestamp / 1_000_000,
        );
        this.cacheFrame(cacheKey, imageBitmap, mediaItem.id);

        sample.close();
      }
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  queuePreload(request: PreloadRequest): void {
    this.preloadQueue = this.preloadQueue.filter(
      (r) => r.mediaId !== request.mediaId,
    );
    this.preloadQueue.push(request);
    this.preloadQueue.sort((a, b) => b.priority - a.priority);
    this.processPreloadQueue();
  }

  private async processPreloadQueue(): Promise<void> {
    if (this.isPreloading || this.preloadQueue.length === 0) return;

    this.isPreloading = true;

    while (this.preloadQueue.length > 0) {
      const request = this.preloadQueue.shift()!;

      try {
        await this.preloadFramesRange(
          request.media,
          request.mediaId,
          request.startTime,
          request.endTime,
          request.frameRate,
        );
      } catch (error) {
        console.warn(`Preload failed for media ${request.mediaId}:`, error);
      }
    }

    this.isPreloading = false;
  }

  private async preloadFramesRange(
    media: Blob | File,
    mediaId: string,
    startTime: number,
    endTime: number,
    frameRate: number,
  ): Promise<void> {
    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(media),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) return;

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) return;

      const sink = new VideoSampleSink(videoTrack);
      const frameDuration = 1 / frameRate;
      const timestamps: number[] = [];
      for (let t = startTime; t <= endTime; t += frameDuration) {
        const cacheKey = this.getCacheKey(mediaId, t);
        if (!this.frameCache.has(cacheKey)) {
          timestamps.push(t);
        }
      }

      // Preload frames
      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) continue;

        // VideoSample is a VideoFrame which can be used with createImageBitmap
        const imageBitmap = await createImageBitmap(
          sample as unknown as VideoFrame,
        );
        const cacheKey = this.getCacheKey(
          mediaId,
          sample.timestamp / 1_000_000,
        );
        this.cacheFrame(cacheKey, imageBitmap, mediaId);

        sample.close();
      }
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  /**
   * Gets supported video and audio codecs for encoding and decoding.
   *
   * @returns CodecSupport with lists of decodable and encodable codecs
   */
  async getSupportedCodecs(): Promise<VideoCodecSupport> {
    this.ensureInitialized();

    const { getEncodableVideoCodecs, getEncodableAudioCodecs } =
      this.mediabunny!;

    try {
      const [videoEncode, audioEncode] = await Promise.all([
        getEncodableVideoCodecs(),
        getEncodableAudioCodecs(),
      ]);

      return {
        decode: ["avc", "hevc", "vp8", "vp9", "av1"], // Common decodable codecs
        encode: [...videoEncode, ...audioEncode],
        hardware: true, // WebCodecs typically uses hardware acceleration
      };
    } catch {
      return {
        decode: [],
        encode: [],
        hardware: false,
      };
    }
  }

  /**
   * Checks if a video format MIME type is supported for playback.
   *
   * @param mimeType - MIME type to check (e.g., "video/mp4")
   * @returns true if the format is supported, false otherwise
   */
  isFormatSupported(mimeType: string): boolean {
    const supportedFormats = [
      "video/mp4",
      "video/webm",
      "video/quicktime",
      "video/x-matroska",
    ];
    return supportedFormats.includes(mimeType);
  }

  /**
   * Returns all available video filters for effects.
   *
   * @returns Array of filter definitions
   */
  getAvailableFilters(): FilterDefinition[] {
    return [
      {
        type: "brightness",
        name: "Brightness",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "contrast",
        name: "Contrast",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "saturation",
        name: "Saturation",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "hue",
        name: "Hue Rotation",
        category: "color",
        gpuAccelerated: true,
      },
      { type: "blur", name: "Blur", category: "blur", gpuAccelerated: true },
      {
        type: "sharpen",
        name: "Sharpen",
        category: "blur",
        gpuAccelerated: true,
      },
      {
        type: "vignette",
        name: "Vignette",
        category: "stylize",
        gpuAccelerated: true,
      },
      {
        type: "grain",
        name: "Film Grain",
        category: "stylize",
        gpuAccelerated: true,
      },
      {
        type: "chromaKey",
        name: "Chroma Key",
        category: "keying",
        gpuAccelerated: true,
      },
    ];
  }

  /**
   * Applies a filter effect to a rendered frame.
   *
   * @param frame - ImageBitmap to filter
   * @param filter - Effect configuration to apply
   * @returns Filtered ImageBitmap
   */
  async applyFilter(frame: ImageBitmap, filter: Effect): Promise<ImageBitmap> {
    const canvas = new OffscreenCanvas(frame.width, frame.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return frame;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    ctx.drawImage(frame, 0, 0);
    const filterString = this.buildFilterString(filter);
    if (filterString) {
      ctx.filter = filterString;
      ctx.drawImage(canvas, 0, 0);
    }

    return createImageBitmap(canvas);
  }

  private buildFilterString(filter: Effect): string {
    if (!filter.enabled) return "";

    const params = filter.params as Record<string, number>;

    switch (filter.type) {
      case "brightness":
        return `brightness(${1 + (params.value || 0)})`;
      case "contrast":
        return `contrast(${params.value || 1})`;
      case "saturation":
        return `saturate(${params.value || 1})`;
      case "hue":
        return `hue-rotate(${params.rotation || 0}deg)`;
      case "blur":
        return `blur(${params.radius || 0}px)`;
      default:
        return "";
    }
  }

  /**
   * Disposes of resources and cleans up the engine.
   * Call when the engine is no longer needed to free memory.
   */
  dispose(): void {
    /**
     * THE NESTED ENGINES GO TOO.
     *
     * `renderCompoundFrame` builds a whole VideoEngine per compound and keeps
     * it — each one holding its own frame cache, video elements, decode canvas
     * and mediabunny instance. Disposing only the outer engine left every one
     * of those alive with its ImageBitmaps never closed, which is native memory
     * a heap profile does not show you.
     *
     * They are disposed before the outer caches so a nested engine cannot be
     * handed more work while this is running.
     */
    for (const engine of this.compoundEngines.values()) {
      try { engine.dispose(); } catch { /* one bad engine must not strand the rest */ }
    }
    this.compoundEngines.clear();
    this.renderingCompounds.clear();

    this.clearCache();
    this.clearVideoElementCache();
    for (const bitmap of this.staticImageCache.values()) {
      try { bitmap.close(); } catch {}
    }
    this.staticImageCache.clear();
    this.compositeCanvas = null;
    this.compositeCtx = null;
    this.decodeCanvas = null;
    this.decodeCtx = null;
    this.preloadQueue = [];
    this.initialized = false;
    this.mediabunny = null;
  }
}
let videoEngineInstance: VideoEngine | null = null;

/**
 * Gets or creates the singleton VideoEngine instance.
 * Does not initialize the engine - call initialize() separately.
 *
 * @returns The VideoEngine singleton instance
 */
export function getVideoEngine(): VideoEngine {
  if (!videoEngineInstance) {
    videoEngineInstance = new VideoEngine();
  }
  return videoEngineInstance;
}

/**
 * Gets the VideoEngine singleton and initializes it.
 * Use this for a single-call initialization pattern.
 *
 * @returns Promise resolving to initialized VideoEngine
 */
export async function initializeVideoEngine(): Promise<VideoEngine> {
  const engine = getVideoEngine();
  await engine.initialize();
  return engine;
}
