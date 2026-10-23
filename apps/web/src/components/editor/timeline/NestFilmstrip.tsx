import React, { useEffect, useMemo } from "react";
import type { Clip, CompoundClip, MediaItem } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { useTimelineStore } from "../../../stores/timeline-store";
import { ensureMediaFilmstrip } from "../../../services/filmstrip-service";

const TILE_W = 64;
/** Scroll is bucketed so a nest re-renders every 512px of scroll, not every px. */
const BUCKET = 512;
/** Tiles kept beyond each edge of the viewport, so a scroll never shows a gap. */
const MARGIN = 1024;

/**
 * The picture inside a nested sequence, drawn the way a video clip draws its
 * own: fixed 64px filmstrip tiles, each the frame at that point of the inner
 * clip's source. Every visible picture track inside is painted bottom-up, so
 * the strip shows what the sequence shows (a graphic over a shot sits on top).
 *
 * The filmstrips are the same per-media strips ordinary clips use, generated
 * on demand here for inner media that has never been on the master.
 */
export const NestFilmstrip: React.FC<{
  nest: CompoundClip;
  instance: Clip;
  pixelsPerSecond: number;
}> = ({ nest, instance, pixelsPerSecond }) => {
  const items = useProjectStore((s) => s.project.mediaLibrary.items);
  const setMediaFilmstrip = useProjectStore((s) => s.setMediaFilmstrip);
  const projectId = useProjectStore((s) => s.project.id);

  const byId = useMemo(() => new Map(items.map((m) => [m.id, m] as const)), [items]);

  // Pictures bottom-up: a lower array index paints on top.
  const layers = useMemo(
    () =>
      nest.content.tracks
        .map((t, index) => ({ t, index }))
        .filter(({ t }) => (t.type === "video" || t.type === "image") && !t.hidden)
        .sort((a, b) => b.index - a.index)
        .map(({ t }) => t),
    [nest],
  );

  // Make sure every inner video has a filmstrip, exactly as a clip on the
  // master would ask for its own.
  useEffect(() => {
    let cancelled = false;
    for (const t of layers) {
      for (const c of t.clips) {
        const m = byId.get(c.mediaId);
        if (!m || m.type !== "video" || (m.filmstripThumbnails?.length ?? 0) > 0) continue;
        void ensureMediaFilmstrip(m, projectId).then((thumbs) => {
          if (!cancelled && thumbs && thumbs.length) setMediaFilmstrip(m.id, thumbs);
        });
      }
    }
    return () => { cancelled = true; };
  }, [layers, byId, projectId, setMediaFilmstrip]);

  const pps = pixelsPerSecond || 1;
  const offset = instance.inPoint || 0;
  const windowEnd = offset + instance.duration;

  // VIRTUALISED: only what is on screen (plus a margin) is drawn. A 25-minute
  // film at normal zoom is ~75,000px of filmstrip; drawing all of it cost
  // thousands of DOM tiles per nest. The window is in this clip's own px.
  const scrollBucket = useTimelineStore((s) => Math.floor(s.scrollX / BUCKET));
  const viewportWidth = useTimelineStore((s) => s.viewportWidth) || 2000;
  const clipLeftPx = instance.startTime * pps;
  const view = {
    from: scrollBucket * BUCKET - MARGIN - clipLeftPx,
    to: scrollBucket * BUCKET + BUCKET + viewportWidth + MARGIN - clipLeftPx,
  };

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" data-nest-filmstrip>
      {layers.flatMap((t) =>
        t.clips
          .filter((c) => c.startTime < windowEnd && c.startTime + c.duration > offset)
          .filter((c) => {
            const l = (c.startTime - offset) * pps;
            return l < view.to && l + c.duration * pps > view.from;
          })
          .map((c) => (
            <Segment key={`${t.id}:${c.id}`} clip={c} media={byId.get(c.mediaId)} left={(c.startTime - offset) * pps} pps={pps} view={view} />
          )),
      )}
    </div>
  );
};

const Segment: React.FC<{ clip: Clip; media?: MediaItem; left: number; pps: number; view: { from: number; to: number } }> = ({ clip, media, left, pps, view }) => {
  const width = clip.duration * pps;
  const count = Math.max(1, Math.ceil(width / TILE_W));
  const first = Math.max(0, Math.floor((view.from - left) / TILE_W));
  const last = Math.min(count, Math.ceil((view.to - left) / TILE_W));
  const tiles = useMemo(() => {
    const strip = media?.filmstripThumbnails ?? [];
    const still = media?.thumbnailUrl;
    const out: string[] = [];
    for (let i = first; i < last; i++) {
      if (!strip.length) { out.push(still ?? ""); continue; }
      const t = (clip.inPoint || 0) + ((i * TILE_W) / pps) * (clip.speed || 1);
      let best = strip[0]!;
      for (const th of strip) {
        if (Math.abs(th.timestamp - t) < Math.abs(best.timestamp - t)) best = th;
        else if (th.timestamp > t) break;
      }
      out.push(best.url);
    }
    return out;
  }, [media?.filmstripThumbnails, media?.thumbnailUrl, first, last, pps, clip.inPoint, clip.speed]);

  if (!tiles.some(Boolean)) return null;
  return (
    <div className="absolute top-0 bottom-0 overflow-hidden flex opacity-70" style={{ left, width }}>
      <div className="flex-none" style={{ width: first * TILE_W }} />
      {tiles.map((url, i) => (
        <div key={i} className="h-full flex-none bg-cover bg-center" style={{ width: TILE_W, backgroundImage: url ? `url(${url})` : undefined }} />
      ))}
    </div>
  );
};
