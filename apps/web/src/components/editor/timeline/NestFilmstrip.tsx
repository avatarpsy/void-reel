import React, { useEffect, useMemo } from "react";
import type { Clip, CompoundClip, MediaItem } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { ensureMediaFilmstrip } from "../../../services/filmstrip-service";

const TILE_W = 64;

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

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" data-nest-filmstrip>
      {layers.flatMap((t) =>
        t.clips
          .filter((c) => c.startTime < windowEnd && c.startTime + c.duration > offset)
          .map((c) => (
            <Segment key={`${t.id}:${c.id}`} clip={c} media={byId.get(c.mediaId)} left={(c.startTime - offset) * pps} pps={pps} />
          )),
      )}
    </div>
  );
};

const Segment: React.FC<{ clip: Clip; media?: MediaItem; left: number; pps: number }> = ({ clip, media, left, pps }) => {
  const width = clip.duration * pps;
  const tiles = useMemo(() => {
    const strip = media?.filmstripThumbnails ?? [];
    const still = media?.thumbnailUrl;
    const count = Math.max(1, Math.min(Math.ceil(width / TILE_W), 300));
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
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
  }, [media?.filmstripThumbnails, media?.thumbnailUrl, width, pps, clip.inPoint, clip.speed]);

  if (!tiles.some(Boolean)) return null;
  return (
    <div className="absolute top-0 bottom-0 overflow-hidden flex opacity-70" style={{ left, width }}>
      {tiles.map((url, i) => (
        <div key={i} className="h-full flex-none bg-cover bg-center" style={{ width: TILE_W, backgroundImage: url ? `url(${url})` : undefined }} />
      ))}
    </div>
  );
};
