/**
 * Videos on slides.
 *
 * A video is an image layer whose picture is a frame of the video (the poster)
 * and whose `video` field says what to play. See `VideoSource` in image-core
 * for why it is a field and not a layer type. Everything here exists to make
 * that pair: take a frame, upload the file somewhere every device can stream
 * it, and put both on the page as ONE undo step.
 */
import { create } from 'zustand';
import { directUpload } from '@openreel/asset-browser';
import type { Layer, ImageLayer, MediaAsset, VideoSource, Artboard } from '../types/project';
import { useProjectStore } from '../stores/project-store';
import { getVoidspaceIdToken } from './voidspace-storage';

/** The video a layer plays, or null for every other layer. */
export function layerVideo(layer: Layer | null | undefined): VideoSource | null {
  if (!layer || layer.type !== 'image') return null;
  const v = (layer as ImageLayer).video;
  return v && typeof v.url === 'string' && v.url ? v : null;
}

export function isVideoLayer(layer: Layer | null | undefined): boolean {
  return layerVideo(layer) !== null;
}

/** "0:07" — minutes and seconds, for video times. */
export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** Only links every device can stream are stored; a blob: url dies with its tab. */
export function isDurableVideoUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

export interface VideoProbe {
  /** A JPEG data url of one frame, or a drawn placeholder when no frame could be read. */
  poster: string;
  width: number;
  height: number;
  durationSec?: number;
  /** False when the poster is the placeholder, not a real frame. */
  framed: boolean;
}

/** Longest side of a stored poster. The poster lives inside the project file. */
const POSTER_MAX = 1280;

function once<T extends Event>(el: HTMLElement, ok: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('The video took too long to load.')); }, timeoutMs);
    const onOk = (e: Event) => { cleanup(); resolve(e as T); };
    const onErr = () => { cleanup(); reject(new Error('This video could not be read. MP4 (H.264) or WebM work everywhere.')); };
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(ok, onOk);
      el.removeEventListener('error', onErr);
    };
    el.addEventListener(ok, onOk, { once: true });
    el.addEventListener('error', onErr, { once: true });
  });
}

/**
 * A dark frame with a play mark, for when a frame cannot be read (a host that
 * refuses cross-origin reads). The video still plays; only the poster is generic.
 */
export function placeholderPoster(width: number, height: number, label = 'Video'): string {
  const w = Math.max(16, Math.round(width));
  const h = Math.max(16, Math.round(height));
  const scale = Math.min(1, POSTER_MAX / Math.max(w, h));
  const cw = Math.round(w * scale);
  const ch = Math.round(h * scale);
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const g = c.getContext('2d');
  if (!g) return '';
  g.fillStyle = '#111318';
  g.fillRect(0, 0, cw, ch);
  const r = Math.min(cw, ch) * 0.12;
  g.fillStyle = 'rgba(255,255,255,0.14)';
  g.beginPath(); g.arc(cw / 2, ch / 2, r, 0, Math.PI * 2); g.fill();
  g.fillStyle = 'rgba(255,255,255,0.9)';
  g.beginPath();
  g.moveTo(cw / 2 - r * 0.32, ch / 2 - r * 0.45);
  g.lineTo(cw / 2 + r * 0.5, ch / 2);
  g.lineTo(cw / 2 - r * 0.32, ch / 2 + r * 0.45);
  g.closePath(); g.fill();
  g.font = `${Math.max(12, Math.round(r * 0.35))}px system-ui, sans-serif`;
  g.textAlign = 'center';
  g.fillStyle = 'rgba(255,255,255,0.7)';
  g.fillText(label.slice(0, 40), cw / 2, ch / 2 + r * 1.6);
  return c.toDataURL('image/jpeg', 0.85);
}

/**
 * Read a video's size and length and take one frame as its poster.
 *
 * The frame is taken a moment in (10%, at most one second): the very first
 * frame of most edits is black or a fade, and a black poster reads as broken.
 * A remote file is read with CORS so the frame can be drawn; if the host
 * refuses that, the size still comes back and the poster is the placeholder.
 */
export async function probeVideo(src: string, opts: { timeoutMs?: number; name?: string } = {}): Promise<VideoProbe> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  if (!src.startsWith('blob:') && !src.startsWith('data:')) v.crossOrigin = 'anonymous';
  try {
    const loaded = once(v, 'loadedmetadata', timeoutMs);
    v.src = src;
    await loaded;
    const width = v.videoWidth || 1920;
    const height = v.videoHeight || 1080;
    const durationSec = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined;
    try {
      const at = durationSec ? Math.min(1, durationSec * 0.1) : 0;
      const seeked = once(v, 'seeked', timeoutMs);
      v.currentTime = at;
      await seeked;
      const scale = Math.min(1, POSTER_MAX / Math.max(width, height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(width * scale));
      c.height = Math.max(1, Math.round(height * scale));
      const g = c.getContext('2d');
      if (!g) throw new Error('no canvas');
      g.drawImage(v, 0, 0, c.width, c.height);
      const poster = c.toDataURL('image/jpeg', 0.85); // throws on a tainted canvas
      return { poster, width, height, durationSec, framed: true };
    } catch {
      return { poster: placeholderPoster(width, height, opts.name), width, height, durationSec, framed: false };
    }
  } finally {
    v.removeAttribute('src');
    try { v.load(); } catch { /* released */ }
  }
}

/** The poster as a project asset. Its pixels are what every non-presenting view shows. */
export function posterAsset(probe: VideoProbe, name: string): MediaAsset {
  const scale = Math.min(1, POSTER_MAX / Math.max(probe.width, probe.height));
  return {
    id: `video-poster-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: `${name} (poster)`,
    type: 'image',
    mimeType: 'image/jpeg',
    size: Math.round(probe.poster.length * 0.75),
    width: Math.max(1, Math.round(probe.width * scale)),
    height: Math.max(1, Math.round(probe.height * scale)),
    thumbnailUrl: probe.poster,
    dataUrl: probe.poster,
  };
}

/** Fit a video into a page: as large as fits, never larger than itself, centred on `anchor`. */
export function videoBox(
  page: Pick<Artboard, 'size'>,
  video: { width: number; height: number },
  anchor?: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const fit = Math.min(1, (page.size.width * 0.8) / video.width, (page.size.height * 0.8) / video.height);
  const width = Math.max(1, Math.round(video.width * fit));
  const height = Math.max(1, Math.round(video.height * fit));
  const cx = anchor?.x ?? page.size.width / 2;
  const cy = anchor?.y ?? page.size.height / 2;
  return { x: Math.round(cx - width / 2), y: Math.round(cy - height / 2), width, height };
}

// ── Upload progress, shown as a small pill in the editor ─────────────────────

export interface VideoUploadState {
  id: string;
  name: string;
  /** 0..1 while sending; 1 once placed. */
  fraction: number;
  error?: string;
}

export const useVideoUploads = create<{
  items: VideoUploadState[];
  set: (item: VideoUploadState) => void;
  remove: (id: string) => void;
}>((set) => ({
  items: [],
  set: (item) => set((s) => ({ items: [...s.items.filter((i) => i.id !== item.id), item] })),
  remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
}));

/** Videos up to this size upload; the server allows the same for Library originals. */
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

/**
 * Send a video file to the user's storage and return its durable link.
 * Stored as an ORIGINAL: kept as-is (never recompressed), content-addressed so
 * the same file twice is stored once, and filed in their Library.
 */
export async function uploadVideoFile(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<{ url: string; mimeType: string }> {
  if (file.size > MAX_VIDEO_BYTES) throw new Error('Videos up to 500 MB can be added. Export a smaller copy and try again.');
  const token = await getVoidspaceIdToken();
  if (!token) throw new Error('Sign in to add a video. It is stored in your account so it plays on any device.');
  const res = await directUpload(file, {
    purpose: 'original',
    surface: 'image',
    compress: false,
    headers: { authorization: `Bearer ${token}` },
    onProgress,
  });
  const body = await res.json().catch(() => ({} as Record<string, unknown>)) as Record<string, any>;
  const url = typeof body?.url === 'string' ? body.url : '';
  if (!res.ok || !url || !isDurableVideoUrl(url)) {
    throw new Error(String(body?.statusMessage || body?.note || body?.message || 'The video could not be uploaded.'));
  }
  return { url, mimeType: file.type || 'video/mp4' };
}

/**
 * Put a video on a page: poster asset + image layer + `video`, as ONE undo step.
 * Returns the new layer id.
 */
export function placeVideoLayer(
  page: Artboard,
  poster: MediaAsset,
  video: VideoSource,
  box: { x: number; y: number; width: number; height: number },
): string {
  const store = useProjectStore.getState();
  if (store.selectedArtboardId !== page.id) store.selectArtboard(page.id);
  return useProjectStore.getState().runTransaction('Add video', () => {
    const s = useProjectStore.getState();
    if (!s.project?.assets[poster.id]) s.addAsset(poster);
    const id = useProjectStore.getState().addImageLayer(poster.id, box);
    useProjectStore.getState().updateLayer<ImageLayer>(id, { name: video.name || 'Video', video });
    return id;
  });
}

/**
 * A video file the user dropped or picked: frame → upload → place → select.
 * Progress and failure show in the upload pill; never throws.
 */
export async function addVideoFile(file: File, anchor?: { x: number; y: number }): Promise<string | null> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const status = useVideoUploads.getState();
  status.set({ id, name: file.name, fraction: 0 });
  const local = URL.createObjectURL(file);
  try {
    const probe = await probeVideo(local, { name: file.name });
    const { url, mimeType } = await uploadVideoFile(file, (f) => {
      useVideoUploads.getState().set({ id, name: file.name, fraction: Math.min(0.99, f) });
    });
    const store = useProjectStore.getState();
    const page = store.project?.artboards.find((a) => a.id === store.selectedArtboardId)
      ?? store.project?.artboards[0];
    if (!page) throw new Error('Open a page first, then add the video.');
    const layerId = placeVideoLayer(page, posterAsset(probe, file.name), {
      url,
      name: file.name,
      mimeType,
      ...(probe.durationSec ? { durationSec: Math.round(probe.durationSec * 100) / 100 } : {}),
      width: probe.width,
      height: probe.height,
      autoplay: true,
      loop: false,
      muted: false,
    }, videoBox(page, probe, anchor));
    useProjectStore.getState().selectLayers([layerId]);
    useVideoUploads.getState().remove(id);
    return layerId;
  } catch (e: any) {
    useVideoUploads.getState().set({ id, name: file.name, fraction: 0, error: e?.message || 'The video could not be added.' });
    setTimeout(() => useVideoUploads.getState().remove(id), 8000);
    return null;
  } finally {
    URL.revokeObjectURL(local);
  }
}

export function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm)$/i.test(file.name);
}
