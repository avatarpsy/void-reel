import React, { useEffect, useMemo } from "react";
import { expandCompoundPictures, type Clip, type CompoundClip, type MediaItem, type Project } from "@openreel/core";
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
 * clip's source.
 *
 * The inside is resolved with the SAME expansion the playback loop uses
 * (`expandCompoundPictures`): trimmed to the instance's in/out, layered
 * bottom-up, and RECURSIVE — a project inserted as a sequence is itself made
 * of sequences, and drawing only one level showed an empty bar.
 *
 * Filmstrips are the same per-media strips ordinary clips use (remote media
 * resolves through the media proxy). Only what is on screen is drawn, and
 * only the media on screen is asked for a strip — a 76-video nest must not
 * download 76 files to draw one screenful.
 */
export const NestFilmstrip: React.FC<{
  nest: CompoundClip;
  instance: Clip;
  pixelsPerSecond: number;
}> = ({ nest, instance, pixelsPerSecond }) => {
  const items = useProjectStore((s) => s.project.mediaLibrary.items);
  const compounds = useProjectStore((s) => s.project.compoundClips);
  const setMediaFilmstrip = useProjectStore((s) => s.setMediaFilmstrip);
  const projectId = useProjectStore((s) => s.project.id);

  const byId = useMemo(() => new Map(items.map((m) => [m.id, m] as const)), [items]);

  // The instance's inner picture at MASTER time, bottom layer first.
  const layers = useMemo(() => {
    // The strip shows the CONTENT; the instance's own look (transform, effects)
    // is irrelevant here, so expand it as a plain instance.
    const plain = { ...instance, transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, effects: [], keyframes: [] } as Clip;
    const solo = {
      timeline: { tracks: [{ id: "__nest", type: "video", name: "", clips: [plain], transitions: [], locked: false, hidden: false, muted: false, solo: false }], subtitles: [], duration: 0, markers: [] },
      compoundClips: compounds ?? [nest],
    } as unknown as Project;
    return expandCompoundPictures(solo)
      .filter((t) => (t.type === "video" || t.type === "image") && !t.hidden && t.id !== "__nest")
      .reverse();
  }, [instance, compounds, nest]);

  const pps = pixelsPerSecond || 1;
  const clipLeftPx = instance.startTime * pps;

  // VIRTUALISED: only what is on screen (plus a margin) is drawn.
  const scrollBucket = useTimelineStore((s) => Math.floor(s.scrollX / BUCKET));
  const viewportWidth = useTimelineStore((s) => s.viewportWidth) || 2000;
  const view = {
    from: scrollBucket * BUCKET - MARGIN - clipLeftPx,
    to: scrollBucket * BUCKET + BUCKET + viewportWidth + MARGIN - clipLeftPx,
  };
  const visible = layers.flatMap((t) =>
    t.clips
      .map((c) => ({ c, left: (c.startTime - instance.startTime) * pps, key: `${t.id}:${c.id}` }))
      .filter(({ c, left }) => left < view.to && left + c.duration * pps > view.from),
  );

  // Strips for the media on screen only.
  const visibleMediaKey = [...new Set(visible.map(({ c }) => c.mediaId))].join("|");
  useEffect(() => {
    let cancelled = false;
    for (const id of visibleMediaKey ? visibleMediaKey.split("|") : []) {
      const m = byId.get(id);
      if (!m || m.type !== "video" || (m.filmstripThumbnails?.length ?? 0) > 0) continue;
      void ensureMediaFilmstrip(m, projectId).then((thumbs) => {
        if (!cancelled && thumbs && thumbs.length) setMediaFilmstrip(m.id, thumbs);
      });
    }
    return () => { cancelled = true; };
  }, [visibleMediaKey, byId, projectId, setMediaFilmstrip]);

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" data-nest-filmstrip>
      {visible.map(({ c, left, key }) => (
        <Segment key={key} clip={c} media={byId.get(c.mediaId)} left={left} pps={pps} view={view} />
      ))}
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
