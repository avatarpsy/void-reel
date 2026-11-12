import { useRef, useState } from 'react';
import { useProjectStore } from '../../../stores/project-store';
import { formatClock } from '../../../services/video-layer';
import type { ImageLayer, VideoSource } from '../../../types/project';

interface Props {
  layer: ImageLayer;
}

/**
 * The video a layer plays when presenting: how it starts, a preview, and a way
 * back to a plain picture.
 *
 * Everything else about the layer — position, size, opacity, effects, masks —
 * is handled by the ordinary image sections, because the poster composites
 * exactly like an image layer. That is the point of keeping it one.
 */
export function VideoSection({ layer }: Props) {
  const { updateLayer, project, addAsset } = useProjectStore();
  const video = layer.video as VideoSource;
  const previewRef = useRef<HTMLVideoElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const set = (patch: Partial<VideoSource>) => updateLayer<ImageLayer>(layer.id, { video: { ...video, ...patch } });

  /** Use the frame the preview is paused on as the poster everyone sees on the canvas. */
  const usePreviewFrame = async () => {
    const el = previewRef.current;
    if (!el) return;
    setBusy(true);
    setNotice('');
    try {
      // The preview is loaded with CORS, so the frame it is showing can be drawn.
      if (el.readyState < 2) throw new Error('not loaded');
      const w = el.videoWidth || 1920;
      const h = el.videoHeight || 1080;
      const scale = Math.min(1, 1280 / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      c.getContext('2d')!.drawImage(el, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/jpeg', 0.85); // throws if the host refused CORS
      const id = `video-poster-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      useProjectStore.getState().runTransaction('Set video poster', () => {
        addAsset({
          id, name: `${video.name || 'Video'} (poster)`, type: 'image', mimeType: 'image/jpeg',
          size: Math.round(dataUrl.length * 0.75), width: c.width, height: c.height,
          thumbnailUrl: dataUrl, dataUrl,
        });
        useProjectStore.getState().updateLayer<ImageLayer>(layer.id, { sourceId: id });
      });
      setNotice('Poster updated.');
    } catch {
      setNotice('That frame could not be read. The video still plays.');
    } finally {
      setBusy(false);
    }
  };

  const removeVideo = () => updateLayer<ImageLayer>(layer.id, { video: undefined });

  const row = 'flex items-center justify-between py-1.5 text-xs';
  const posterAsset = project?.assets[layer.sourceId];

  return (
    <div className="space-y-2">
      <p className="text-[11px] text-muted-foreground leading-relaxed">
        Plays in this spot when you present. The canvas, thumbnails and PDF show its poster.
      </p>
      <div className="text-xs truncate" title={video.url}>
        {video.name || 'Video'}
        {video.durationSec ? <span className="text-muted-foreground"> · {formatClock(video.durationSec)}</span> : null}
      </div>

      <video
        ref={previewRef}
        src={video.url}
        poster={posterAsset?.dataUrl || posterAsset?.thumbnailUrl}
        controls
        preload="metadata"
        playsInline
        crossOrigin="anonymous"
        className="w-full rounded-md bg-black max-h-48"
      />

      <label className={row}>
        <span>Play when the slide appears</span>
        <input type="checkbox" checked={video.autoplay !== false} onChange={(e) => set({ autoplay: e.target.checked })} />
      </label>
      <label className={row}>
        <span>Loop</span>
        <input type="checkbox" checked={!!video.loop} onChange={(e) => set({ loop: e.target.checked })} />
      </label>
      <label className={row}>
        <span>No sound</span>
        <input type="checkbox" checked={!!video.muted} onChange={(e) => set({ muted: e.target.checked })} />
      </label>

      <div className="flex gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={usePreviewFrame}
          className="flex-1 px-2 py-1.5 text-xs rounded-md border border-input hover:bg-muted disabled:opacity-50"
          title="Pause the preview on the frame you want, then click"
        >
          {busy ? 'Reading frame…' : 'Use this frame as poster'}
        </button>
        <button
          type="button"
          onClick={removeVideo}
          className="px-2 py-1.5 text-xs rounded-md border border-input hover:bg-muted"
          title="Keep the picture, stop playing the video"
        >
          Remove video
        </button>
      </div>
      {notice && <p className="text-[11px] text-muted-foreground">{notice}</p>}
    </div>
  );
}
