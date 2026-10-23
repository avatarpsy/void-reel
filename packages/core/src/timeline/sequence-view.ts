import type { Project } from "../types/project";
import type { Clip, Timeline, Track } from "../types/timeline";
import type { CompoundClip, CompoundClipContent } from "./nested-sequence-engine";
import { compoundIdOfClip } from "../types/timeline";

/**
 * OPENING A NESTED SEQUENCE IN THE TIMELINE (Premiere's sequence tabs).
 *
 * ── THE MODEL: SWAP, THEN FOLD BACK ─────────────────────────────────────────
 * Every edit in this editor — trim, move, replace media, transitions, volume,
 * the agent's RPCs — addresses `project.timeline`. Teaching hundreds of call
 * sites a second address ("or inside compound X") would be the fragile way.
 * Instead, while a sequence is open its own tracks ARE `project.timeline`, and
 * the master's timeline waits in a `SequenceFrame`. Every tool then works
 * inside a sequence for free, and the preview plays whichever sequence is open.
 *
 * The price is one rule: anything that leaves the editor — a save, an export,
 * an agent's read of the whole film — must see the CANONICAL project, made by
 * `foldSequenceView`. The store's save getter and the exporters do exactly that.
 *
 * Only one frame exists at a time. All compounds live in one flat list on the
 * project (a sequence inside a sequence is an instance pointing into the same
 * list), so any sequence can be opened straight from the master; switching tabs
 * is fold-then-open.
 */

/** Titles, shapes, SVG and stickers — the overlays that live beside tracks. */
export interface SequenceOverlays {
  textClips?: any[];
  shapeClips?: any[];
  svgClips?: any[];
  stickerClips?: any[];
}

export interface SequenceFrame {
  /** The compound being edited. */
  readonly compoundId: string;
  /** The master's timeline, untouched while the sequence is open. */
  readonly masterTimeline: Timeline;
  /** The master's overlays, which the engines stop holding while inside. */
  readonly masterOverlays: SequenceOverlays;
}

export interface OpenedSequence {
  /** The project as the editor should hold it: the sequence's tracks on top. */
  readonly project: Project;
  readonly frame: SequenceFrame;
  /** The sequence's own overlays, for the title/graphics engines to load. */
  readonly overlays: SequenceOverlays;
}

const end = (c: { startTime: number; duration: number }) => c.startTime + c.duration;

/** How long a sequence's content runs: its last clip or overlay end. */
export function sequenceContentDuration(
  tracks: readonly Track[],
  overlays: SequenceOverlays = {},
): number {
  let max = 0;
  for (const t of tracks) for (const c of t.clips) max = Math.max(max, end(c));
  for (const list of [overlays.textClips, overlays.shapeClips, overlays.svgClips, overlays.stickerClips]) {
    for (const o of list ?? []) {
      if (typeof o?.startTime === "number" && typeof o?.duration === "number") max = Math.max(max, end(o));
    }
  }
  return max;
}

/**
 * Put a sequence's tracks where the editor edits, keeping the master aside.
 *
 * `masterOverlays` are passed in because they live in the title and graphics
 * engines, not on the project, while the editor is running. Returns null for a
 * compound id the project does not have.
 */
export function openSequenceView(
  project: Project,
  compoundId: string,
  masterOverlays: SequenceOverlays,
): OpenedSequence | null {
  const compound = project.compoundClips?.find((c) => c.id === compoundId);
  if (!compound) return null;
  const content = compound.content;
  const timeline: Timeline = {
    tracks: content.tracks,
    // Subtitles, markers and the beat grid belong to the master's clock.
    subtitles: [],
    markers: [],
    duration: content.duration,
  };
  const overlays = {
    textClips: content.textClips ?? [],
    shapeClips: content.shapeClips ?? [],
    svgClips: content.svgClips ?? [],
    stickerClips: content.stickerClips ?? [],
  };
  return {
    project: { ...project, timeline, ...overlays, modifiedAt: Date.now() } as Project,
    frame: { compoundId, masterTimeline: project.timeline, masterOverlays },
    overlays,
  };
}

/**
 * Write the open sequence back into its compound and restore the master.
 *
 * The outer INSTANCES are deliberately left as they are: Premiere keeps a
 * nest's in/out when its contents change length, and extending it is a trim.
 * Rippling the master because something changed inside a scene would move work
 * the person never touched.
 */
export function foldSequenceView(
  view: Project,
  frame: SequenceFrame,
  innerOverlays: SequenceOverlays,
): { project: Project; masterOverlays: SequenceOverlays } {
  const tracks = view.timeline.tracks;
  const nonEmpty = <T,>(l: T[] | undefined) => (l && l.length ? l : undefined);
  const content: CompoundClipContent = {
    clips: tracks.flatMap((t) => t.clips),
    tracks,
    duration: sequenceContentDuration(tracks, innerOverlays),
    ...(nonEmpty(innerOverlays.textClips) ? { textClips: innerOverlays.textClips } : {}),
    ...(nonEmpty(innerOverlays.shapeClips) ? { shapeClips: innerOverlays.shapeClips } : {}),
    ...(nonEmpty(innerOverlays.svgClips) ? { svgClips: innerOverlays.svgClips } : {}),
    ...(nonEmpty(innerOverlays.stickerClips) ? { stickerClips: innerOverlays.stickerClips } : {}),
  };
  const compoundClips = (view.compoundClips ?? []).map((c) =>
    c.id === frame.compoundId ? { ...c, content, modifiedAt: Date.now() } : c,
  );
  return {
    project: {
      ...view,
      timeline: frame.masterTimeline,
      compoundClips,
      textClips: frame.masterOverlays.textClips ?? [],
      shapeClips: frame.masterOverlays.shapeClips ?? [],
      svgClips: frame.masterOverlays.svgClips ?? [],
      stickerClips: frame.masterOverlays.stickerClips ?? [],
    } as Project,
    masterOverlays: frame.masterOverlays,
  };
}

/** Where a clip id lives: on the master (`null`) or inside which compound. */
export function locateClip(
  project: Project,
  clipId: string,
): { compoundId: string | null; clip: Clip } | null {
  for (const t of project.timeline.tracks) {
    const c = t.clips.find((x) => x.id === clipId);
    if (c) return { compoundId: null, clip: c };
  }
  for (const comp of project.compoundClips ?? []) {
    for (const t of comp.content.tracks) {
      const c = t.clips.find((x) => x.id === clipId);
      if (c) return { compoundId: comp.id, clip: c };
    }
  }
  return null;
}

/**
 * Make a sequence out of the given clips, in place (Premiere's "Nest…").
 *
 * The clips leave their tracks and one instance takes their place on the
 * topmost (lowest-index) track among them, starting where the first began.
 * Overlays are left alone: a selection is media clips.
 */
export function nestClips(
  project: Project,
  clipIds: readonly string[],
  options: { id: string; name: string; color?: string },
): { project: Project; compound: CompoundClip; instance: Clip } | null {
  const ids = new Set(clipIds);
  const picked: Clip[] = [];
  let hostIndex = -1;
  project.timeline.tracks.forEach((t, i) => {
    for (const c of t.clips) {
      if (!ids.has(c.id)) continue;
      picked.push(c);
      if (hostIndex < 0) hostIndex = i;
    }
  });
  if (!picked.length || hostIndex < 0) return null;
  const start = Math.min(...picked.map((c) => c.startTime));
  const duration = Math.max(...picked.map(end)) - start;
  const innerTracks: Track[] = [];
  for (const t of project.timeline.tracks) {
    const mine = t.clips.filter((c) => ids.has(c.id)).map((c) => ({ ...c, startTime: c.startTime - start }));
    if (!mine.length) continue;
    const mineIds = new Set(mine.map((c) => c.id));
    innerTracks.push({
      ...t,
      clips: mine,
      transitions: t.transitions.filter((x) => mineIds.has(x.clipAId) && (!x.clipBId || mineIds.has(x.clipBId))),
    });
  }
  const now = Date.now();
  const compound: CompoundClip = {
    id: options.id,
    name: options.name,
    content: { clips: innerTracks.flatMap((t) => t.clips), tracks: innerTracks, duration },
    createdAt: now,
    modifiedAt: now,
    color: options.color ?? "#8b5cf6",
  };
  const host = project.timeline.tracks[hostIndex]!;
  const instance: Clip = {
    id: `inst-${options.id}`,
    mediaId: `compound:${options.id}`,
    metadata: { compoundClipId: options.id },
    trackId: host.id,
    startTime: start,
    duration,
    inPoint: 0,
    outPoint: duration,
    effects: [],
    audioEffects: [],
    transform: {
      position: { x: 0, y: 0 },
      scale: { x: 1, y: 1 },
      rotation: 0,
      anchor: { x: 0.5, y: 0.5 },
      opacity: 1,
    },
    volume: 1,
    keyframes: [],
  };
  const tracks = project.timeline.tracks.map((t, i) => {
    const kept = t.clips.filter((c) => !ids.has(c.id));
    const clips = i === hostIndex ? [...kept, instance].sort((a, b) => a.startTime - b.startTime) : kept;
    if (clips.length === t.clips.length && i !== hostIndex) return t;
    return {
      ...t,
      clips,
      transitions: t.transitions.filter((x) => !ids.has(x.clipAId) && (!x.clipBId || !ids.has(x.clipBId))),
    };
  });
  return {
    project: {
      ...project,
      timeline: { ...project.timeline, tracks },
      compoundClips: [...(project.compoundClips ?? []), compound],
      modifiedAt: now,
    },
    compound,
    instance,
  };
}

/**
 * Reconcile a freshly REBUILT project (the board loader's output) with what
 * the editor already holds, before the additive merge runs.
 *
 * The rebuild nests screenplay sequences; the editor may already hold:
 *  • the same sequence — then the editor's copy wins (the person may have
 *    opened and edited it), so the rebuild's compound is dropped and its
 *    instance is merged by id like any other clip;
 *  • the same shots FLAT (a project saved before sequences existed, or one the
 *    person flattened) — then the rebuild's instance is unwrapped back into
 *    those flat clips, so nothing is added twice and their cut is not touched.
 * A sequence neither side has seen comes through unchanged.
 */
export function reconcileFreshSequences(fresh: Project, current: Project): Project {
  const freshCompounds = fresh.compoundClips ?? [];
  if (!freshCompounds.length) return fresh;
  const known = new Set<string>();
  for (const t of current.timeline.tracks) for (const c of t.clips) known.add(c.id);
  const currentCompoundIds = new Set((current.compoundClips ?? []).map((c) => c.id));
  for (const comp of current.compoundClips ?? []) {
    for (const t of comp.content.tracks) for (const c of t.clips) known.add(c.id);
  }

  const unwrap = new Map<string, CompoundClip>();
  const keep: CompoundClip[] = [];
  for (const comp of freshCompounds) {
    if (currentCompoundIds.has(comp.id)) continue; // editor's copy wins
    const inner = comp.content.tracks.flatMap((t) => t.clips);
    if (inner.some((c) => known.has(c.id))) unwrap.set(comp.id, comp);
    else keep.push(comp);
  }
  if (!unwrap.size && keep.length === freshCompounds.length) return fresh;

  let tracks = fresh.timeline.tracks;
  if (unwrap.size) {
    const byTrack = new Map<string, Clip[]>();
    const instanceIds = new Set<string>();
    for (const t of tracks) {
      for (const c of t.clips) {
        const cid = compoundIdOfClip(c);
        const comp = cid ? unwrap.get(cid) : undefined;
        if (!comp) continue;
        instanceIds.add(c.id);
        for (const it of comp.content.tracks) {
          const list = byTrack.get(it.id) ?? [];
          list.push(...it.clips.map((x) => ({ ...x, startTime: x.startTime + c.startTime })));
          byTrack.set(it.id, list);
        }
      }
    }
    const seen = new Set<string>();
    tracks = tracks.map((t) => {
      seen.add(t.id);
      const add = byTrack.get(t.id) ?? [];
      const kept = t.clips.filter((c) => !instanceIds.has(c.id));
      if (!add.length && kept.length === t.clips.length) return t;
      return { ...t, clips: [...kept, ...add].sort((a, b) => a.startTime - b.startTime) };
    });
    // An inner track the outer rebuild no longer has (all its clips went in).
    for (const comp of unwrap.values()) {
      for (const it of comp.content.tracks) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        tracks = [...tracks, { ...it, clips: byTrack.get(it.id) ?? [] }];
      }
    }
  }
  const out: Project = { ...fresh, timeline: { ...fresh.timeline, tracks } };
  if (keep.length) return { ...out, compoundClips: keep };
  const { compoundClips: _drop, ...rest } = out as Project & { compoundClips?: CompoundClip[] };
  return rest as Project;
}

/**
 * A whole other PROJECT as a nested sequence (Premiere: drag a sequence into
 * another). The result is a COPY that becomes part of the target project —
 * like Premiere's imported sequences — so later changes to the source project
 * do not reach it, and nothing here can change the source.
 *
 * Every clip, text clip and inner sequence id is prefixed, so two imports of
 * the same project (or a project whose ids happen to match this one's) never
 * collide. Media items keep their ids where the target already has the SAME
 * file under that id; a different file under the same id is renamed.
 */
export function sequenceFromProject(
  source: Project,
  target: Project,
  options: { id: string; name: string; prefix: string; color?: string },
): { compound: CompoundClip; extraCompounds: CompoundClip[]; media: Project["mediaLibrary"]["items"] } {
  const { prefix } = options;
  const targetMedia = new Map(target.mediaLibrary.items.map((m) => [m.id, m] as const));
  const mediaIdMap = new Map<string, string>();
  const media: Project["mediaLibrary"]["items"] = [];
  for (const m of source.mediaLibrary.items) {
    const have = targetMedia.get(m.id);
    if (have && (have.originalUrl ?? "") === (m.originalUrl ?? "") && !!m.originalUrl) {
      mediaIdMap.set(m.id, m.id);
      continue;
    }
    const id = have ? `${prefix}${m.id}` : m.id;
    mediaIdMap.set(m.id, id);
    media.push({ ...m, id });
  }

  const compoundIdMap = new Map<string, string>(
    (source.compoundClips ?? []).map((c) => [c.id, `${prefix}${c.id}`] as const),
  );
  const mapClip = (c: Clip): Clip => {
    const inner = compoundIdOfClip(c);
    const nid = inner ? compoundIdMap.get(inner) : undefined;
    return {
      ...c,
      id: `${prefix}${c.id}`,
      mediaId: nid ? `compound:${nid}` : (mediaIdMap.get(c.mediaId) ?? c.mediaId),
      ...(nid ? { metadata: { ...(c.metadata ?? {}), compoundClipId: nid } } : {}),
    } as Clip;
  };
  const mapTracks = (tracks: readonly Track[]): Track[] =>
    tracks.map((t) => ({
      ...t,
      clips: t.clips.map(mapClip),
      transitions: t.transitions.map((x) => ({
        ...x,
        id: `${prefix}${x.id}`,
        clipAId: `${prefix}${x.clipAId}`,
        ...(x.clipBId ? { clipBId: `${prefix}${x.clipBId}` } : {}),
      })),
    }));
  const mapOverlays = (list: any[] | undefined) =>
    list?.length ? list.map((o) => ({ ...o, id: `${prefix}${o.id}` })) : undefined;

  const tracks = mapTracks(source.timeline.tracks);
  const overlays: SequenceOverlays = {
    textClips: mapOverlays(source.textClips),
    shapeClips: mapOverlays(source.shapeClips),
    svgClips: mapOverlays(source.svgClips),
    stickerClips: mapOverlays(source.stickerClips),
  };
  const now = Date.now();
  const compound: CompoundClip = {
    id: options.id,
    name: options.name,
    content: {
      clips: tracks.flatMap((t) => t.clips),
      tracks,
      duration: sequenceContentDuration(tracks, overlays),
      ...(overlays.textClips ? { textClips: overlays.textClips } : {}),
      ...(overlays.shapeClips ? { shapeClips: overlays.shapeClips } : {}),
      ...(overlays.svgClips ? { svgClips: overlays.svgClips } : {}),
      ...(overlays.stickerClips ? { stickerClips: overlays.stickerClips } : {}),
    },
    createdAt: now,
    modifiedAt: now,
    color: options.color ?? "#06b6d4",
  };
  const extraCompounds: CompoundClip[] = (source.compoundClips ?? []).map((c) => {
    const ts = mapTracks(c.content.tracks);
    return {
      ...c,
      id: compoundIdMap.get(c.id)!,
      content: {
        ...c.content,
        tracks: ts,
        clips: ts.flatMap((t) => t.clips),
        ...(c.content.textClips ? { textClips: mapOverlays(c.content.textClips) } : {}),
        ...(c.content.shapeClips ? { shapeClips: mapOverlays(c.content.shapeClips) } : {}),
        ...(c.content.svgClips ? { svgClips: mapOverlays(c.content.svgClips) } : {}),
        ...(c.content.stickerClips ? { stickerClips: mapOverlays(c.content.stickerClips) } : {}),
      },
    };
  });
  return { compound, extraCompounds, media };
}

/** An instance clip of a compound, on `trackId` at `startTime`, full length. */
export function compoundInstanceClip(compound: CompoundClip, trackId: string, startTime: number): Clip {
  const duration = compound.content.duration;
  return {
    id: `inst-${compound.id}`,
    mediaId: `compound:${compound.id}`,
    metadata: { compoundClipId: compound.id },
    trackId,
    startTime,
    duration,
    inPoint: 0,
    outPoint: duration,
    effects: [],
    audioEffects: [],
    transform: {
      position: { x: 0, y: 0 },
      scale: { x: 1, y: 1 },
      rotation: 0,
      anchor: { x: 0.5, y: 0.5 },
      opacity: 1,
    },
    volume: 1,
    keyframes: [],
  };
}
