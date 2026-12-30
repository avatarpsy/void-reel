import { followScreenColours } from "./source-colour";
import { decodeSize } from "../video/picture-draw";
import type {
  MediaTrackInfo,
  ThumbnailResult,
  WaveformData,
  ExportSettings,
  ExportProgress,
  VideoFrameResult,
  FrameCacheEntry,
} from "./types";

import type {
  InputVideoTrack,
  InputAudioTrack,
  ConversionOptions,
} from "mediabunny";

export const SUPPORTED_VIDEO_FORMATS = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
];

export const SUPPORTED_AUDIO_FORMATS = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/ogg",
  "audio/aac",
  "audio/flac",
  "audio/webm",
];

export const SUPPORTED_IMAGE_FORMATS = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];

/**
 * MIME types that mean "bytes" and nothing more.
 *
 * ── WHY THIS SET EXISTS ─────────────────────────────────────────────────────
 * Real servers do not reliably label media. `application/octet-stream` is what
 * S3, GCS and most CDNs send when the object's content-type was never set —
 * which is the common case for generated media and for anything uploaded by an
 * API rather than a browser. `application/mp4` is a REGISTERED type for MP4
 * (RFC 4337) and is what several static servers emit, including the one this
 * repo's own dev server uses.
 *
 * Rejecting these means rejecting a perfectly good file because a header was
 * vague, and the user gets "Unsupported format: application/octet-stream" for
 * an ordinary .mp4 they can play in any other app. Worse for the agent, whose
 * `add_library_media` imports from arbitrary URLs it did not choose the headers
 * for — a failure it cannot diagnose or route around.
 *
 * So an ambiguous type is not a verdict; it is a missing answer, and the
 * filename is asked next.
 */
const AMBIGUOUS_MIME_TYPES = [
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/mp4",
  "application/x-mp4",
  "application/vnd.apple.mpegurl",
];

/** Extension → the type the bytes actually are. */
const EXTENSION_MIME: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime",
  webm: "video/webm", mkv: "video/x-matroska",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/aac", aac: "audio/aac",
  ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", gif: "image/gif",
};

function extensionOf(name: string | undefined): string | null {
  if (!name) return null;
  // Works on a bare filename and on a URL with a query string or fragment.
  const clean = name.split(/[?#]/)[0];
  const m = /\.([A-Za-z0-9]+)$/.exec(clean);
  return m ? m[1].toLowerCase() : null;
}

/**
 * The best MIME we can determine, preferring a specific header and falling back
 * to the filename when the header says nothing useful.
 */
export function resolveMimeType(mimeType: string, name?: string): string {
  const base = (mimeType || "").split(";")[0].trim().toLowerCase();
  const known =
    SUPPORTED_VIDEO_FORMATS.includes(base) ||
    SUPPORTED_AUDIO_FORMATS.includes(base) ||
    SUPPORTED_IMAGE_FORMATS.includes(base);
  if (known) return base;
  // Only consult the filename when the header is useless — a header that says
  // "image/tiff" is a real answer, and guessing past it would be worse.
  if (AMBIGUOUS_MIME_TYPES.includes(base)) {
    const fromExt = EXTENSION_MIME[extensionOf(name) ?? ""];
    if (fromExt) return fromExt;
  }
  return base;
}

export function isSupportedFormat(mimeType: string, name?: string): boolean {
  const baseMimeType = resolveMimeType(mimeType, name);
  return (
    SUPPORTED_VIDEO_FORMATS.includes(baseMimeType) ||
    SUPPORTED_AUDIO_FORMATS.includes(baseMimeType) ||
    SUPPORTED_IMAGE_FORMATS.includes(baseMimeType)
  );
}

export function inferMediaType(
  mimeType: string,
  name?: string,
): "video" | "audio" | "image" | null {
  const baseMimeType = resolveMimeType(mimeType, name);
  if (SUPPORTED_VIDEO_FORMATS.includes(baseMimeType)) return "video";
  if (SUPPORTED_AUDIO_FORMATS.includes(baseMimeType)) return "audio";
  if (SUPPORTED_IMAGE_FORMATS.includes(baseMimeType)) return "image";
  return null;
}
type MediaBunnyInput = {
  computeDuration(): Promise<number>;
  getMimeType(): Promise<string>;
  getPrimaryVideoTrack(): Promise<InputVideoTrack | null>;
  getPrimaryAudioTrack(): Promise<InputAudioTrack | null>;
  getAudioTracks(): Promise<InputAudioTrack[]>;
  getFormat(): Promise<unknown>;
  [Symbol.dispose]?: () => void;
};

type CanvasSinkInstance = InstanceType<typeof import("mediabunny").CanvasSink>;
type WrappedCanvasLike = {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  timestamp: number;
  duration: number;
};

/** Timestamps closer than this are the same instant (mediabunny uses 1e-10). */
const FRAME_EPSILON = 1e-6;
/**
 * How far ahead a cursor may be asked to run before a fresh one (which seeks to
 * the nearest key frame) is cheaper. Running forward costs one decode per
 * source frame skipped; a seek costs the decode from the key frame, which is
 * half a GOP on average (our clips carry a key frame every 2-5 s).
 */
const MAX_FORWARD_SECONDS = 3;
/** Cursors per file. More than one only when the same file plays twice at once. */
const MAX_CURSORS_PER_FILE = 3;
/** Pool per cursor: the cursor holds `current` + `next`, the third is free. */
const CURSOR_CANVAS_POOL = 3;
export const PLAYING_POOL = CURSOR_CANVAS_POOL;

/**
 * One forward-only pass through a file, from a start time onwards.
 *
 * Built on `CanvasSink.canvases(start)`, which keeps ONE decoder running and
 * decodes every packet once. The old path called `getCanvas(t)` per output
 * frame, and in mediabunny that opens a fresh decode from the previous key
 * frame each time: one output frame cost dozens of decoded frames (measured
 * 124 ms/frame vs 2.4 ms/frame on a 1080p clip with 5 s key frames).
 */
class ExportFrameCursor {
  private readonly iter: AsyncGenerator<WrappedCanvasLike, void, unknown>;
  private current: WrappedCanvasLike | null = null;
  private next: WrappedCanvasLike | null = null;
  private done = false;
  private primed = false;
  lastUsed = 0;

  constructor(sink: CanvasSinkInstance, readonly start: number) {
    this.iter = sink.canvases(start) as AsyncGenerator<WrappedCanvasLike, void, unknown>;
  }

  /** The source time this cursor has reached; it can serve any t >= this. */
  get position(): number {
    return this.current ? this.current.timestamp : this.start;
  }

  private async pull(): Promise<void> {
    const r = await this.iter.next();
    if (r.done) {
      this.done = true;
      this.next = null;
    } else {
      this.next = r.value;
    }
  }

  /**
   * The last frame whose timestamp is <= t — exactly what `getCanvas(t)`
   * returns. Before the file's first frame it returns that first frame rather
   * than nothing; past the end it keeps returning the last frame (still holds).
   */
  async frameAt(t: number): Promise<WrappedCanvasLike | null> {
    if (!this.primed) {
      this.primed = true;
      await this.pull();
    }
    while (this.next && this.next.timestamp <= t + FRAME_EPSILON) {
      this.current = this.next;
      this.next = null;
      if (!this.done) await this.pull();
    }
    return this.current ?? this.next;
  }

  close(): void {
    this.done = true;
    this.current = null;
    this.next = null;
    void this.iter.return?.(undefined).catch(() => {});
  }
}

/**
 * A file read forwards while it plays: `getCanvas(t)` answers like a sink's, from one running decoder.
 * Only a step back or a long jump opens a new one. The canvas is valid until the next call.
 */
export class PlayingFrames {
  private cursor: ExportFrameCursor | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** `open` makes a sink with a pool of `PLAYING_POOL` canvases. */
  constructor(private readonly open: () => CanvasSinkInstance) {}

  getCanvas(t: number): Promise<WrappedCanvasLike | null> {
    const run = this.queue.then(() => {
      const at = this.cursor?.position ?? Infinity;
      if (!this.cursor || at > t + FRAME_EPSILON || t - at > MAX_FORWARD_SECONDS) {
        this.cursor?.close();
        this.cursor = new ExportFrameCursor(this.open(), t);
      }
      return this.cursor.frameAt(t);
    });
    this.queue = run.catch(() => { this.cursor?.close(); this.cursor = null; });
    return run;
  }

  close(): void {
    this.cursor?.close();
    this.cursor = null;
  }
}

type FrameSize = { width: number; height: number };

export class ExportFrameDecoder {
  private input: MediaBunnyInput | null = null;
  private videoTrack: InputVideoTrack | null = null;
  private sinkOptions: Record<string, unknown> = {};
  /** One-off random access: the fallback when a cursor fails. */
  private sink: CanvasSinkInstance | null = null;
  private cursors: ExportFrameCursor[] = [];
  /** getFrame calls are serialised: a cursor is a single stream. */
  private queue: Promise<unknown> = Promise.resolve();
  private mediabunny: typeof import("mediabunny");
  private file: File | Blob;
  private frame?: FrameSize;
  private initialized = false;
  /** The engine's count of frame requests when this file was last asked for (what idleness is measured in). */
  request = 0;

  constructor(mediabunny: typeof import("mediabunny"), file: File | Blob, frame?: FrameSize) {
    this.mediabunny = mediabunny;
    this.file = file;
    this.frame = frame;
  }

  async initialize(): Promise<boolean> {
    if (this.initialized) return true;

    const { Input, ALL_FORMATS, BlobSource, CanvasSink } = this.mediabunny;

    this.input = new Input({
      source: new BlobSource(this.file),
      formats: ALL_FORMATS,
    }) as unknown as MediaBunnyInput;

    const videoTrack = await this.input.getPrimaryVideoTrack();
    if (!videoTrack) {
      this.dispose();
      return false;
    }

    const canDecode = await videoTrack.canDecode();
    if (!canDecode) {
      this.dispose();
      return false;
    }

    await followScreenColours(videoTrack);
    const sinkOptions: Record<string, unknown> = { poolSize: 4 };
    if (this.frame) {
      Object.assign(sinkOptions, decodeSize(videoTrack.displayWidth, videoTrack.displayHeight, this.frame), { fit: "fill" });
    }

    sinkOptions.alpha = await Promise.resolve((videoTrack as any).canBeTransparent?.()).then((v) => v === true, () => false);
    this.videoTrack = videoTrack;
    this.sinkOptions = sinkOptions;
    this.sink = new CanvasSink(videoTrack, sinkOptions);
    this.initialized = true;
    return true;
  }

  /**
   * The frame at `timestamp` (source seconds). The canvas is valid until the
   * next call for this file — callers turn it into a bitmap straight away.
   *
   * Export asks for rising timestamps, so each request is served by a cursor
   * that only ever moves forward. A request behind every cursor (a clip that
   * replays an earlier part of the file, reverse playback) or far ahead of all
   * of them gets a new cursor, which seeks to the key frame — the old cost, paid
   * once per jump instead of once per frame. The same file playing twice at
   * once (overlapping clips, a transition between two cuts of one shot) keeps
   * a cursor per stream, so the two never make each other seek.
   */
  getFrame(timestamp: number): Promise<OffscreenCanvas | null> {
    const run = this.queue.then(() => this.frameNow(timestamp));
    this.queue = run.catch(() => {});
    return run;
  }

  private async frameNow(t: number): Promise<OffscreenCanvas | null> {
    if (!this.sink || !this.videoTrack) return null;
    const now = this.request;

    let cursor: ExportFrameCursor | null = null;
    for (const c of this.cursors) {
      const pos = c.position;
      if (pos <= t + FRAME_EPSILON && t - pos <= MAX_FORWARD_SECONDS) {
        if (!cursor || pos > cursor.position) cursor = c;
      }
    }
    if (!cursor) {
      const { CanvasSink } = this.mediabunny;
      cursor = new ExportFrameCursor(
        new CanvasSink(this.videoTrack, { ...this.sinkOptions, poolSize: CURSOR_CANVAS_POOL }),
        t,
      );
      this.cursors.push(cursor);
      if (this.cursors.length > MAX_CURSORS_PER_FILE) {
        const oldest = this.cursors.reduce((a, b) => (a.lastUsed <= b.lastUsed ? a : b));
        if (oldest !== cursor) {
          oldest.close();
          this.cursors = this.cursors.filter((c) => c !== oldest);
        }
      }
    }
    cursor.lastUsed = now;

    try {
      const frame = await cursor.frameAt(t);
      return (frame?.canvas as OffscreenCanvas | undefined) ?? null;
    } catch (err) {
      // A stream that broke must not break the export: drop it and answer this
      // frame the old way. The next request opens a fresh cursor.
      console.warn("[ExportFrameDecoder] cursor failed, using random access:", err);
      cursor.close();
      this.cursors = this.cursors.filter((c) => c !== cursor);
      const result = await this.sink.getCanvas(t);
      return (result?.canvas as OffscreenCanvas | undefined) ?? null;
    }
  }

  /**
   * Close cursors nobody has asked for in `maxIdle` frame requests. A cursor holds a live
   * decoder and a few decoded frames; a 100-clip timeline would otherwise end
   * with 100 decoders open, one per clip that has finished playing.
   */
  releaseIdleCursors(request: number, maxIdle: number): void {
    if (this.cursors.length === 0) return;
    const keep: ExportFrameCursor[] = [];
    for (const c of this.cursors) {
      if (request - c.lastUsed > maxIdle) c.close();
      else keep.push(c);
    }
    this.cursors = keep;
  }

  dispose(): void {
    for (const c of this.cursors) c.close();
    this.cursors = [];
    if (this.input) {
      this.input[Symbol.dispose]?.();
      this.input = null;
    }
    this.sink = null;
    this.videoTrack = null;
    this.initialized = false;
  }
}

/**
 * A cursor nobody asked for in this many frame requests belongs to a clip that
 * has finished playing (120 = 4 s of a single-layer 30 fps export).
 *
 * Counted in REQUESTS, never in wall-clock time (26 Dec 2026). It was 4 s on the
 * clock: on a phone one hiccup longer than that closed the cursor in use, opening
 * it again meant decoding from the key frame, which took longer than 4 s too, so
 * every later frame closed and re-opened it. A two-shot reel ran at a steady pace
 * to 75% and then 30 times slower to the end (measured in an Android web view).
 */
const EXPORT_CURSOR_IDLE_REQUESTS = 120;

export class MediaBunnyEngine {
  private initialized = false;
  private mediabunny: typeof import("mediabunny") | null = null;
  private frameCache: Map<string, FrameCacheEntry> = new Map();
  private readonly MAX_CACHE_SIZE = 5;
  private exportDecoders: Map<string, ExportFrameDecoder> = new Map();
  /** Frame requests the running export has made, over every file. */
  private exportRequests = 0;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      // Dynamic import to support lazy loading
      this.mediabunny = await import("mediabunny");
      this.initialized = true;
    } catch (error) {
      console.warn("MediaBunny not available, will use fallback");
      throw new Error("MediaBunny initialization failed");
    }
  }

  isAvailable(): boolean {
    return this.initialized && this.mediabunny !== null;
  }

  clearFrameCache(): void {
    for (const entry of this.frameCache.values()) {
      if (entry.image instanceof OffscreenCanvas) {
        entry.image.width = 0;
        entry.image.height = 0;
      }
    }
    this.frameCache.clear();
  }

  getFrameCacheSize(): number {
    return this.frameCache.size;
  }

  async createExportDecoder(mediaId: string, file: File | Blob, frame?: FrameSize): Promise<ExportFrameDecoder | null> {
    this.ensureInitialized();

    const existing = this.exportDecoders.get(mediaId);
    if (existing) {
      return existing;
    }

    const decoder = new ExportFrameDecoder(this.mediabunny!, file, frame);
    const success = await decoder.initialize();
    if (!success) {
      return null;
    }

    this.exportDecoders.set(mediaId, decoder);
    return decoder;
  }

  getExportDecoder(mediaId: string): ExportFrameDecoder | null {
    const request = ++this.exportRequests;
    if (request % 30 === 0) {
      for (const d of this.exportDecoders.values()) {
        d.releaseIdleCursors(request, EXPORT_CURSOR_IDLE_REQUESTS);
      }
    }
    const decoder = this.exportDecoders.get(mediaId) || null;
    if (decoder) decoder.request = request;
    return decoder;
  }

  disposeExportDecoder(mediaId: string): void {
    const decoder = this.exportDecoders.get(mediaId);
    if (decoder) {
      decoder.dispose();
      this.exportDecoders.delete(mediaId);
    }
  }

  disposeAllExportDecoders(): void {
    for (const decoder of this.exportDecoders.values()) {
      decoder.dispose();
    }
    this.exportDecoders.clear();
  }

  private ensureInitialized(): void {
    if (!this.mediabunny) {
      throw new Error("MediaBunny not initialized. Call initialize() first.");
    }
  }

  /**
   * `file` may also be a ready mediabunny Source (the host's ranged reader
   * for remote media), so thumbnails read only the bytes they decode.
   */
  async createInput(file: File | Blob): Promise<MediaBunnyInput> {
    this.ensureInitialized();
    const { Input, ALL_FORMATS, BlobSource } = this.mediabunny!;

    return new Input({
      source: file instanceof Blob ? new BlobSource(file) : (file as never),
      formats: ALL_FORMATS,
    });
  }

  async validateFormat(file: File | Blob): Promise<{
    supported: boolean;
    format: string | null;
    error?: string;
  }> {
    // SECOND copy of this check — the import service has one too, and this is
    // the one that actually fires on a URL import. Both must use the same rule,
    // or a file passes one gate and is refused by the other with a message
    // about a MIME type the user never chose.
    const name = (file as File).name;
    const mimeType = resolveMimeType(file.type, name);
    if (!isSupportedFormat(file.type, name)) {
      return {
        supported: false,
        format: null,
        error: `Unsupported format: ${
          file.type || "unknown"
        }${name ? ` (${name})` : ""}. Supported formats: MP4, WebM, MOV, MP3, WAV, AAC, JPG, PNG, WebP`,
      };
    }

    // Images don't need MediaBunny validation - they're already supported
    if (mimeType.startsWith("image/")) {
      return {
        supported: true,
        format: mimeType,
      };
    }

    try {
      const input = await this.createInput(file);
      const format = await input.getFormat();

      input[Symbol.dispose]?.();

      if (!format) {
        return {
          supported: false,
          format: null,
          error: "Could not determine file format. The file may be corrupted.",
        };
      }

      return {
        supported: true,
        format: mimeType,
      };
    } catch (error) {
      return {
        supported: false,
        format: null,
        error: `Failed to parse file: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      };
    }
  }

  private async extractImageMetadata(
    file: File | Blob,
    mimeType: string,
  ): Promise<MediaTrackInfo> {
    // Load image to get dimensions
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    try {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to load image"));
        img.src = objectUrl;
      });

      return {
        duration: 0, // Images have no duration
        width: img.naturalWidth,
        height: img.naturalHeight,
        frameRate: 0,
        codec: "",
        sampleRate: 0,
        channels: 0,
        fileSize: file.size,
        mimeType,
        hasVideo: false,
        hasAudio: false,
        rotation: 0,
        canDecode: true,
        videoBitrate: 0,
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async extractMetadata(file: File | Blob): Promise<MediaTrackInfo> {
    // Special handling for images - MediaBunny doesn't process static images well
    const fileType = file instanceof File ? file.type : "";
    if (fileType.startsWith("image/")) {
      return await this.extractImageMetadata(file, fileType);
    }

    const input = await this.createInput(file);

    try {
      const duration = await input.computeDuration();
      const mimeType = await input.getMimeType();

      const videoTrack = await input.getPrimaryVideoTrack();
      const audioTrack = await input.getPrimaryAudioTrack();

      let width = 0;
      let height = 0;
      let frameRate = 0;
      let videoCodec = "";
      let rotation = 0;
      let canDecodeVideo = false;
      let videoBitrate = 0;

      if (videoTrack) {
        width = videoTrack.displayWidth;
        height = videoTrack.displayHeight;
        rotation = videoTrack.rotation || 0;
        videoCodec = videoTrack.codec || "";
        canDecodeVideo = await videoTrack.canDecode();

        // Compute frame rate and bitrate from packet stats
        try {
          const stats = await videoTrack.computePacketStats(100);
          frameRate = stats.averagePacketRate || 30;
          videoBitrate = stats.averageBitrate || 0;
        } catch {
          frameRate = 30; // Default
        }
      }

      let sampleRate = 0;
      let channels = 0;
      let audioCodec = "";
      let canDecodeAudio = false;
      let audioTrackCount = 0;

      if (audioTrack) {
        sampleRate = audioTrack.sampleRate;
        channels = audioTrack.numberOfChannels;
        audioCodec = audioTrack.codec || "";
        canDecodeAudio = await audioTrack.canDecode();
      }

      try {
        const allAudioTracks = await input.getAudioTracks();
        audioTrackCount = allAudioTracks.length;
      } catch {
        audioTrackCount = audioTrack ? 1 : 0;
      }

      return {
        duration,
        width,
        height,
        frameRate,
        codec: videoCodec || audioCodec,
        sampleRate,
        channels,
        fileSize: file.size,
        mimeType,
        hasVideo: !!videoTrack,
        hasAudio: !!audioTrack,
        rotation,
        canDecode: canDecodeVideo || canDecodeAudio,
        videoBitrate,
        audioTrackCount,
      };
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async generateThumbnails(
    file: File | Blob,
    count: number = 5,
    width: number = 320,
  ): Promise<ThumbnailResult[]> {
    this.ensureInitialized();
    const { CanvasSink } = this.mediabunny!;
    const input = await this.createInput(file);

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return [];
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        throw new Error("Cannot decode video track");
      }
      const aspectRatio = videoTrack.displayHeight / videoTrack.displayWidth;
      const height = Math.round(width * aspectRatio);

      const sink = new CanvasSink(videoTrack, {
        width,
        height,
        fit: "contain" as const,
        poolSize: Math.min(count, 10), // Limit pool size for memory efficiency
      });

      const startTimestamp = await videoTrack.getFirstTimestamp();
      const endTimestamp = await videoTrack.computeDuration();
      const duration = endTimestamp - startTimestamp;
      const timestamps =
        count === 1
          ? [startTimestamp]
          : Array.from(
              { length: count },
              (_, i) => startTimestamp + (i / (count - 1)) * duration,
            );

      const thumbnails: ThumbnailResult[] = [];

      for await (const result of sink.canvasesAtTimestamps(timestamps)) {
        if (result) {
          // Clone the canvas since the pool reuses them
          const clone = new OffscreenCanvas(
            result.canvas.width,
            result.canvas.height,
          );
          const ctx = clone.getContext("2d");
          if (ctx) {
            ctx.drawImage(result.canvas, 0, 0);
          }
          let dataUrl: string | undefined;
          try {
            const blob = await clone.convertToBlob({
              type: "image/jpeg",
              quality: 0.7,
            });
            dataUrl = URL.createObjectURL(blob);
          } catch {}

          thumbnails.push({
            timestamp: result.timestamp,
            canvas: clone,
            dataUrl,
          });
        }
      }

      return thumbnails;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async generateFilmstripThumbnails(
    file: File | Blob,
    duration: number,
    thumbnailWidth: number = 80,
    interval: number = 1,
  ): Promise<ThumbnailResult[]> {
    this.ensureInitialized();
    const { CanvasSink } = this.mediabunny!;
    const input = await this.createInput(file);

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return [];
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        throw new Error("Cannot decode video track");
      }
      const aspectRatio = videoTrack.displayHeight / videoTrack.displayWidth;
      const height = Math.round(thumbnailWidth * aspectRatio);
      const count = Math.max(1, Math.ceil(duration / interval));

      const sink = new CanvasSink(videoTrack, {
        width: thumbnailWidth,
        height,
        fit: "cover" as const,
        poolSize: Math.min(count, 20),
      });

      const startTimestamp = await videoTrack.getFirstTimestamp();
      const timestamps = Array.from(
        { length: count },
        (_, i) => startTimestamp + i * interval,
      );

      const thumbnails: ThumbnailResult[] = [];

      for await (const result of sink.canvasesAtTimestamps(timestamps)) {
        if (result) {
          // Clone the canvas
          const clone = new OffscreenCanvas(
            result.canvas.width,
            result.canvas.height,
          );
          const ctx = clone.getContext("2d");
          if (ctx) {
            ctx.drawImage(result.canvas, 0, 0);
          }
          let dataUrl: string | undefined;
          try {
            const blob = await clone.convertToBlob({
              type: "image/jpeg",
              quality: 0.6,
            });
            dataUrl = URL.createObjectURL(blob);
          } catch {}

          thumbnails.push({
            timestamp: result.timestamp,
            canvas: clone,
            dataUrl,
          });
        }
      }

      return thumbnails;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async getFrameAtTime(
    file: File | Blob,
    timestamp: number,
    frame?: FrameSize,
  ): Promise<VideoFrameResult | null> {
    this.ensureInitialized();
    const { CanvasSink } = this.mediabunny!;
    const fileName = "name" in file ? file.name : "blob";
    const cacheKey = `${fileName}-${file.size}-${timestamp}-${frame ? `${frame.width}x${frame.height}` : "auto"}`;
    const cached = this.frameCache.get(cacheKey);
    if (cached) {
      cached.lastAccessed = Date.now();
      return {
        timestamp: cached.timestamp,
        duration: 0, // Cached frames might not have duration stored, or we can add it to cache
        canvas: cached.image,
        width: cached.width,
        height: cached.height,
      };
    }

    const input = await this.createInput(file);

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return null;
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        throw new Error("Cannot decode video track");
      }

      const sinkOptions: Record<string, unknown> = { poolSize: 1 };
      if (frame) {
        Object.assign(sinkOptions, decodeSize(videoTrack.displayWidth, videoTrack.displayHeight, frame), { fit: "fill" });
      }

      sinkOptions.alpha = await Promise.resolve((videoTrack as any).canBeTransparent?.()).then((v) => v === true, () => false);
      const sink = new CanvasSink(videoTrack, sinkOptions);
      const result = await sink.getCanvas(timestamp);

      if (!result) {
        return null;
      }

      // Clone the canvas
      const clone = new OffscreenCanvas(
        result.canvas.width,
        result.canvas.height,
      );
      const ctx = clone.getContext("2d");
      if (ctx) {
        ctx.drawImage(result.canvas, 0, 0);
      }

      // Cache the result
      if (this.frameCache.size >= this.MAX_CACHE_SIZE) {
        let oldestKey = "";
        let oldestTime = Infinity;
        for (const [key, entry] of this.frameCache.entries()) {
          if (entry.lastAccessed < oldestTime) {
            oldestTime = entry.lastAccessed;
            oldestKey = key;
          }
        }
        if (oldestKey) {
          this.frameCache.delete(oldestKey);
        }
      }

      this.frameCache.set(cacheKey, {
        timestamp: result.timestamp,
        image: clone,
        width: clone.width,
        height: clone.height,
        lastAccessed: Date.now(),
      });

      return {
        timestamp: result.timestamp,
        duration: result.duration,
        canvas: clone,
        width: clone.width,
        height: clone.height,
      };
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async generateWaveform(
    file: File | Blob,
    samplesPerSecond: number = 100,
  ): Promise<WaveformData> {
    this.ensureInitialized();
    const { AudioSampleSink } = this.mediabunny!;
    const input = await this.createInput(file);

    try {
      const audioTrack = await input.getPrimaryAudioTrack();
      if (!audioTrack) {
        throw new Error("No audio track found");
      }

      const canDecode = await audioTrack.canDecode();
      if (!canDecode) {
        throw new Error("Cannot decode audio track");
      }

      const sink = new AudioSampleSink(audioTrack);
      const duration = await audioTrack.computeDuration();
      const totalSamples = Math.ceil(duration * samplesPerSecond);

      const peaks: number[] = [];
      const rms: number[] = [];
      const timestamps = Array.from(
        { length: totalSamples },
        (_, i) => i / samplesPerSecond,
      );

      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) {
          peaks.push(0);
          rms.push(0);
          continue;
        }
        const bytesNeeded = sample.allocationSize({
          format: "f32",
          planeIndex: 0,
        });
        const floats = new Float32Array(bytesNeeded / 4);
        sample.copyTo(floats, { format: "f32", planeIndex: 0 });
        let peak = 0;
        let sumSquares = 0;
        for (let i = 0; i < floats.length; i++) {
          const abs = Math.abs(floats[i]);
          peak = Math.max(peak, abs);
          sumSquares += floats[i] * floats[i];
        }

        peaks.push(peak);
        rms.push(Math.sqrt(sumSquares / floats.length));

        sample.close();
      }

      return {
        peaks: new Float32Array(peaks),
        rms: new Float32Array(rms),
        sampleRate: samplesPerSecond,
        duration,
        samplesPerSecond,
      };
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async convertMedia(
    file: File | Blob,
    settings: ExportSettings,
    onProgress?: (progress: ExportProgress) => void,
    signal?: AbortSignal,
  ): Promise<Blob> {
    this.ensureInitialized();
    const {
      Input,
      Output,
      Conversion,
      ALL_FORMATS,
      BlobSource,
      BufferTarget,
      Mp4OutputFormat,
      WebMOutputFormat,
      MovOutputFormat,
      Mp3OutputFormat,
      QUALITY_HIGH,
      QUALITY_MEDIUM,
    } = this.mediabunny!;

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const input = new Input({
      source: new BlobSource(file),
      formats: ALL_FORMATS,
    });
    let outputFormat;
    switch (settings.format) {
      case "webm":
        outputFormat = new WebMOutputFormat();
        break;
      case "mov":
        outputFormat = new MovOutputFormat();
        break;
      case "mp3":
        outputFormat = new Mp3OutputFormat();
        break;
      case "mp4":
      default:
        outputFormat = new Mp4OutputFormat({ fastStart: "in-memory" });
        break;
    }

    const output = new Output({
      format: outputFormat,
      target: new BufferTarget(),
    });
    const conversionOptions: Record<string, unknown> = {
      input,
      output,
    };

    // Video options
    if (settings.width || settings.height || settings.videoBitrate) {
      conversionOptions.video = {
        ...(settings.width && { width: settings.width }),
        ...(settings.height && { height: settings.height }),
        ...(settings.width && settings.height && { fit: "contain" }),
        ...(settings.frameRate && { frameRate: settings.frameRate }),
        bitrate: settings.videoBitrate || QUALITY_HIGH,
      };
    }

    // Audio options
    if (settings.audioBitrate || settings.sampleRate || settings.channels) {
      conversionOptions.audio = {
        ...(settings.audioBitrate && { bitrate: settings.audioBitrate }),
        ...(settings.sampleRate && { sampleRate: settings.sampleRate }),
        ...(settings.channels && { numberOfChannels: settings.channels }),
      };
    }

    // Discard audio for video-only export
    if (
      settings.format === "mp4" ||
      settings.format === "webm" ||
      settings.format === "mov"
    ) {
      if (!conversionOptions.audio) {
        conversionOptions.audio = { bitrate: QUALITY_MEDIUM };
      }
    }

    const conversion = await Conversion.init(
      conversionOptions as ConversionOptions,
    );

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks
        .map((t: { reason: string }) => t.reason)
        .join(", ");
      throw new Error(`Conversion invalid: ${reasons}`);
    }

    // Warn about discarded tracks that were not explicitly discarded
    if (conversion.discardedTracks.length > 0) {
      console.warn(
        "Some tracks were discarded during conversion:",
        conversion.discardedTracks,
      );
    }
    if (onProgress) {
      let lastProgress = 0;
      conversion.onProgress = (progress: number) => {
        if (progress > lastProgress) {
          lastProgress = progress;
          onProgress({
            phase: progress < 1 ? "encoding" : "complete",
            progress,
            currentFrame: 0,
            totalFrames: 0,
            estimatedTimeRemaining: 0,
          });
        }
      };
    }
    if (signal) {
      signal.addEventListener("abort", () => {
        conversion.cancel();
      });
    }

    try {
      await conversion.execute();
    } catch (error) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw error;
    }
    const buffer = output.target.buffer;
    if (!buffer) {
      throw new Error("Output buffer is empty");
    }
    const mimeType = this.getMimeTypeForFormat(settings.format);

    return new Blob([buffer], { type: mimeType });
  }

  async extractAudio(
    file: File | Blob,
    format: "mp3" | "wav" | "aac" = "mp3",
    onProgress?: (progress: ExportProgress) => void,
    signal?: AbortSignal,
  ): Promise<Blob> {
    return this.convertMedia(
      file,
      {
        format: format as ExportSettings["format"],
        audioBitrate: 128000,
        sampleRate: 48000,
        channels: 2,
      },
      onProgress,
      signal,
    );
  }

  async trimMedia(
    file: File | Blob,
    startTime: number,
    endTime: number,
    settings?: Partial<ExportSettings>,
    onProgress?: (progress: ExportProgress) => void,
    signal?: AbortSignal,
  ): Promise<Blob> {
    this.ensureInitialized();
    const {
      Input,
      Output,
      Conversion,
      ALL_FORMATS,
      BlobSource,
      BufferTarget,
      Mp4OutputFormat,
    } = this.mediabunny!;

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const input = new Input({
      source: new BlobSource(file),
      formats: ALL_FORMATS,
    });

    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: "in-memory" }),
      target: new BufferTarget(),
    });

    const conversion = await Conversion.init({
      input,
      output,
      trim: {
        start: startTime,
        end: endTime,
      },
      ...(settings?.videoBitrate && {
        video: { bitrate: settings.videoBitrate },
      }),
      ...(settings?.audioBitrate && {
        audio: { bitrate: settings.audioBitrate },
      }),
    });

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks
        .map((t: { reason: string }) => t.reason)
        .join(", ");
      throw new Error(`Trim conversion invalid: ${reasons}`);
    }

    if (onProgress) {
      conversion.onProgress = (progress: number) => {
        onProgress({
          phase: progress < 1 ? "encoding" : "complete",
          progress,
          currentFrame: 0,
          totalFrames: 0,
          estimatedTimeRemaining: 0,
        });
      };
    }
    if (signal) {
      signal.addEventListener("abort", () => {
        conversion.cancel();
      });
    }

    try {
      await conversion.execute();
    } catch (error) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw error;
    }

    if (!output.target.buffer) {
      throw new Error("Output buffer is empty");
    }
    return new Blob([output.target.buffer], { type: "video/mp4" });
  }

  private getMimeTypeForFormat(format: ExportSettings["format"]): string {
    switch (format) {
      case "mp4":
        return "video/mp4";
      case "webm":
        return "video/webm";
      case "mov":
        return "video/quicktime";
      case "mp3":
        return "audio/mpeg";
      case "wav":
        return "audio/wav";
      case "aac":
        return "audio/aac";
      default:
        return "video/mp4";
    }
  }

  async checkCodecSupport(): Promise<{
    video: string[];
    audio: string[];
  }> {
    this.ensureInitialized();
    const { getEncodableVideoCodecs, getEncodableAudioCodecs } =
      this.mediabunny!;

    const [videoCodecs, audioCodecs] = await Promise.all([
      getEncodableVideoCodecs(),
      getEncodableAudioCodecs(),
    ]);

    return {
      video: videoCodecs,
      audio: audioCodecs,
    };
  }

  async getBestVideoCodec(
    width: number,
    height: number,
  ): Promise<string | null> {
    this.ensureInitialized();
    const { getFirstEncodableVideoCodec, Mp4OutputFormat } = this.mediabunny!;

    const format = new Mp4OutputFormat();
    const supportedCodecs = format.getSupportedVideoCodecs();

    try {
      const codec = await getFirstEncodableVideoCodec(supportedCodecs, {
        width,
        height,
      });
      return codec || null;
    } catch {
      return null;
    }
  }

  async exportFrame(
    file: File | Blob,
    timestamp: number,
    format: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg",
    quality: number = 0.8,
  ): Promise<Blob> {
    const frame = await this.getFrameAtTime(file, timestamp);
    if (!frame) {
      throw new Error("Could not extract frame");
    }

    const { canvas } = frame;
    let blob: Blob | null = null;

    if (canvas instanceof OffscreenCanvas) {
      blob = await canvas.convertToBlob({ type: format, quality });
    } else if (canvas instanceof HTMLCanvasElement) {
      blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, format, quality),
      );
    } else if (canvas instanceof ImageBitmap) {
      const offscreen = new OffscreenCanvas(canvas.width, canvas.height);
      const ctx = offscreen.getContext("2d");
      if (ctx) {
        ctx.drawImage(canvas, 0, 0);
        blob = await offscreen.convertToBlob({ type: format, quality });
      }
    }

    if (!blob) {
      throw new Error("Failed to create image blob");
    }

    return blob;
  }

  async generateProxy(
    file: File | Blob,
    onProgress?: (progress: ExportProgress) => void,
    signal?: AbortSignal,
  ): Promise<Blob> {
    // Proxy settings: 540p, lower bitrate, faster encoding
    const proxySettings: ExportSettings = {
      format: "mp4",
      height: 540,
      videoBitrate: 1_000_000, // 1 Mbps
      audioBitrate: 96_000, // 96 kbps
    };

    return this.convertMedia(file, proxySettings, onProgress, signal);
  }

  async exportImageSequence(
    file: File | Blob,
    startTime: number,
    endTime: number,
    frameRate: number,
    format: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg",
    quality: number = 0.8,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal,
  ): Promise<Blob[]> {
    this.ensureInitialized();
    const { CanvasSink } = this.mediabunny!;
    const input = await this.createInput(file);

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        throw new Error("No video track found");
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        throw new Error("Cannot decode video track");
      }

      const duration = endTime - startTime;
      const frameCount = Math.ceil(duration * frameRate);
      const timestamps = Array.from(
        { length: frameCount },
        (_, i) => startTime + i / frameRate,
      );

      const sink = new CanvasSink(videoTrack, {
        alpha: await Promise.resolve((videoTrack as any).canBeTransparent?.()).then((v) => v === true, () => false),
        fit: "contain",
        poolSize: 5,
      });

      const blobs: Blob[] = [];
      let processed = 0;

      for await (const result of sink.canvasesAtTimestamps(timestamps)) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        if (result) {
          const { canvas } = result;
          let blob: Blob | null = null;
          if (canvas instanceof OffscreenCanvas) {
            blob = await canvas.convertToBlob({ type: format, quality });
          }

          if (blob) {
            blobs.push(blob);
          }
        }

        processed++;
        onProgress?.(processed / frameCount);
      }

      return blobs;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async getBestAudioCodec(): Promise<string | null> {
    this.ensureInitialized();
    const { getFirstEncodableAudioCodec, Mp4OutputFormat } = this.mediabunny!;

    const format = new Mp4OutputFormat();
    const supportedCodecs = format.getSupportedAudioCodecs();

    try {
      const codec = await getFirstEncodableAudioCodec(supportedCodecs);
      return codec || null;
    } catch {
      return null;
    }
  }
}
let engineInstance: MediaBunnyEngine | null = null;

export function getMediaEngine(): MediaBunnyEngine {
  if (!engineInstance) {
    engineInstance = new MediaBunnyEngine();
  }
  return engineInstance;
}

export async function initializeMediaEngine(): Promise<MediaBunnyEngine> {
  const engine = getMediaEngine();
  await engine.initialize();
  return engine;
}
