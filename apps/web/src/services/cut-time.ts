/**
 * TIME TAKEN OUT OF THE WHOLE CUT, OR PUT INTO IT.
 *
 * The editor's own ripple closes a gap on one track; the voice, captions, graphics and music on the others stayed where
 * they were. Here every track moves together: what plays later comes earlier (or later) by the same time, what runs
 * under the whole video (music, a logo) gets shorter at its end, and its volume dips stay under the words they were for.
 * A voice is never cut: one that runs across the time taken out is a refusal, in words the person can read.
 */
import type { ClipEngineState } from "@openreel/core";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import { allGraphicClips, applyClipEngineState, captureClipEngineState } from "./clip-engine-state";

type Kind = "picture" | "voice" | "music" | "overlay";
type Point = { time: number; value: unknown; property?: string };
interface Timed {
  id: string; startTime: number; duration: number;
  inPoint?: number; outPoint?: number; speed?: number;
  keyframes?: readonly Point[]; automation?: Record<string, readonly Point[] | undefined>;
}
export interface CutItem { kind: Kind; clip: Timed; /** What the file holds, in seconds (0: no end). */ media?: number }
export type CutPlan = { refused: string } | { set: Timed[]; remove: string[] };

const E = 1e-3;
const endOf = (c: Timed) => c.startTime + c.duration;

/** One line of points without the time between `a` and `b`; what it said at each side is kept, so a dip ends where it ended. */
function pointsWithout(points: readonly Point[], a: number, b: number): Point[] {
  const out: Point[] = [];
  for (const property of new Set(points.map((p) => p.property))) {
    const line = points.filter((p) => p.property === property).sort((x, y) => x.time - y.time);
    const at = (t: number): Point | null => {
      const i = line.findIndex((p) => p.time >= t);
      const q = line[i < 0 ? line.length - 1 : i]!;
      const p = line[i - 1];
      if (i <= 0 || typeof p!.value !== "number" || typeof q.value !== "number" || q.time <= p!.time) return i === 0 || i < 0 ? null : q;
      return { ...q, value: p!.value + ((q.value - p!.value) * (t - p!.time)) / (q.time - p!.time) };
    };
    const inside = line.some((p) => p.time > a && p.time < b);
    const [before, after] = inside ? [at(a), at(b)] : [null, null];
    const named = (p: Point, time: number, side: string) => ({ ...p, time, ...("id" in p ? { id: `${(p as { id?: string }).id}-${side}` } : {}) });
    out.push(
      ...line.filter((p) => p.time <= a),
      ...(before ? [named(before, a, "a")] : []),
      ...(after ? [named(after, a + E, "b")] : []),
      ...line.filter((p) => p.time >= b).map((p) => ({ ...p, time: p.time - (b - a) })),
    );
  }
  return out;
}

const withPoints = (c: Timed, change: (p: readonly Point[]) => Point[]): Partial<Timed> => ({
  ...(c.keyframes?.length ? { keyframes: change(c.keyframes) } : {}),
  ...(c.automation ? { automation: Object.fromEntries(Object.entries(c.automation).map(([k, v]) => [k, v ? change(v) : v])) } : {}),
});

/** The clip at another length, cut (or let run on) at its end. */
const lasting = (c: Timed, duration: number): Timed =>
  ({ ...c, duration, ...(c.outPoint !== undefined ? { outPoint: (c.inPoint ?? 0) + duration * (c.speed || 1) } : {}) });

/** The cut without the time from `from` to `to`. */
export function planTakeOut(items: readonly CutItem[], from: number, to: number): CutPlan {
  const len = to - from;
  const set: Timed[] = [];
  const remove: string[] = [];
  for (const { kind, clip } of items) {
    const start = clip.startTime;
    const end = endOf(clip);
    if (end <= from + E) continue;
    if (start >= to - E) set.push({ ...clip, startTime: Math.max(0, start - len) });
    else if (start >= from - E && end <= to + E) remove.push(clip.id);
    else if (start < from && end > to + E) {
      if (kind === "voice") return { refused: "the voice or a sound runs on across it" };
      if (kind === "picture") return { refused: "another picture plays under it" };
      set.push({ ...lasting(clip, clip.duration - len), ...withPoints(clip, (p) => pointsWithout(p, from - start, to - start)) });
    } else if (start < from) {
      if (kind !== "voice") set.push(lasting(clip, from - start));
    } else if (kind === "picture") {
      const gone = to - start;
      set.push({ ...clip, startTime: from, duration: clip.duration - gone,
        ...(clip.inPoint !== undefined ? { inPoint: clip.inPoint + gone * (clip.speed || 1) } : {}) });
    } else set.push({ ...clip, startTime: Math.max(0, start - len) });
  }
  return { set, remove };
}

/** The cut with `len` seconds more at `at`: what plays later waits, and what runs to the end of the video still does. */
export function planPutIn(items: readonly CutItem[], at: number, len: number): { set: Timed[]; remove: string[] } {
  const last = Math.max(0, ...items.map((i) => endOf(i.clip)));
  const set: Timed[] = [];
  for (const { kind, clip, media } of items) {
    if (clip.startTime >= at - E) { set.push({ ...clip, startTime: clip.startTime + len }); continue; }
    if (endOf(clip) < last - 0.5 || endOf(clip) <= at + E || (kind !== "music" && kind !== "overlay")) continue;
    const room = media ? (media - (clip.inPoint ?? 0)) / (clip.speed || 1) : Infinity;
    const here = at - clip.startTime;
    set.push({ ...lasting(clip, Math.max(clip.duration, Math.min(clip.duration + len, room))),
      ...withPoints(clip, (p) => p.map((x) => (x.time >= here ? { ...x, time: x.time + len } : x))) });
  }
  return { set, remove: [] };
}

const titles = () => useEngineStore.getState().getTitleEngine();

/** Everything on the timeline now, footage, titles and graphics alike. `without`: clips that are going anyway. */
export function cutItems(without: ReadonlySet<string> = new Set()): CutItem[] {
  const { project, getMediaItem } = useProjectStore.getState();
  const out: CutItem[] = [];
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      const media = getMediaItem(clip.mediaId);
      const music = track.id === "track-music" || media?.category === "Music" || /\bmusic\b/i.test(track.name ?? "");
      const kind: Kind = track.type === "audio" ? (music ? "music" : "voice") : media?.type === "image" ? "overlay" : "picture";
      out.push({ kind, clip: clip as unknown as Timed, media: media && media.type !== "image" ? Number(media.metadata?.duration) || 0 : 0 });
    }
  }
  for (const clip of [...(titles()?.getAllTextClips() ?? project.textClips ?? []), ...allGraphicClips()]) out.push({ kind: "overlay", clip: clip as unknown as Timed });
  return out.filter((i) => !without.has(i.clip.id));
}

/** Put a plan on the timeline. Call inside `asOneUndoStep`: everything here joins that step. */
export async function applyCutPlan(label: string, plan: { set: Timed[]; remove: string[] }): Promise<void> {
  const store = useProjectStore.getState();
  const params = (clips: Timed[]) => {
    const out = { label, clips: [] as object[], textClips: [] as object[], engines: [] as Array<{ clipId: string; state: ClipEngineState }> };
    for (const clip of clips) {
      const state = structuredClone(clip);
      if (store.getClip(clip.id)) out.clips.push({ clipId: clip.id, state });
      else if (titles()?.getTextClip(clip.id)) out.textClips.push({ clipId: clip.id, state });
      else out.engines.push({ clipId: clip.id, state: { ...captureClipEngineState(clip.id), graphic: state } as unknown as ClipEngineState });
    }
    return out;
  };
  const was = new Map(cutItems().map((i) => [i.clip.id, i.clip]));
  for (const id of plan.remove) {
    if (store.getClip(id)) await store.removeClip(id);
    else if (titles()?.getTextClip(id)) await store.removeTextClip(id);
    else {
      const before = captureClipEngineState(id);
      const gone: ClipEngineState = { effects: null, speed: null, graphic: null };
      applyClipEngineState(id, gone);
      pushStep({ label, engines: [{ clipId: id, state: gone }] }, { label, engines: [{ clipId: id, state: before }] });
    }
  }
  if (!plan.set.length) return;
  const now = params(plan.set);
  const before = params(plan.set.map((c) => was.get(c.id)!));
  const states = new Map(plan.set.map((c) => [c.id, c]));
  const engine = titles();
  if (now.textClips.length && engine) engine.loadTextClips(engine.getAllTextClips().map((c) => (states.get(c.id) as unknown as typeof c) ?? c));
  for (const g of now.engines) applyClipEngineState(g.clipId, g.state);
  useProjectStore.setState((s) => {
    const tracks = s.project.timeline.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (states.get(c.id) as unknown as typeof c) ?? c) }));
    const ends = [...tracks.flatMap((t) => t.clips), ...(engine?.getAllTextClips() ?? []), ...(allGraphicClips() as unknown as Timed[])].map((c) => c.startTime + c.duration);
    return { project: { ...s.project, ...(engine ? { textClips: engine.getAllTextClips() } : {}),
      timeline: { ...s.project.timeline, tracks, duration: Math.max(0, ...ends) }, modifiedAt: Date.now() } };
  });
  pushStep(now, before);
}

let steps = 0;
function pushStep(params: object, back: object): void {
  const entry = (p: object) => ({ id: `cut-time-${Date.now().toString(36)}-${steps++}`, type: "clip/applyState", timestamp: Date.now(), params: p });
  useProjectStore.getState().actionHistory.push(entry(params) as never, entry(back) as never);
}
