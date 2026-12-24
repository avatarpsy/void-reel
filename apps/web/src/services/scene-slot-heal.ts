/**
 * SCENE SLOTS THAT NEVER MATCHED THEIR FOOTAGE.
 *
 * Until 24 Dec 2026 the loader gave a scene with no recorded length a 6 s slot
 * (`DEFAULT_SCENE_DURATION`). Projects saved since then keep that layout,
 * because the saved arrangement wins on every reopen: a 3.9 s take plays 2.1 s
 * of black after it, a 0.9 s take plays 5.1 s of black, and a 9.4 s take loses
 * its last 3.4 s. The 24 Dec PPF ad had 16 such slots and went black between
 * almost every scene.
 *
 * This repairs them from the media library's measured lengths:
 *
 * - SHORTER FOOTAGE (always): the clip shrinks to the footage and everything
 *   after it, on every track, moves up by the same amount — the black tail
 *   was never content. Skipped when another item belongs to that tail (a
 *   voiceover that runs past the picture), because pulling the next scene in
 *   would put two voices on top of each other.
 * - LONGER FOOTAGE (only an untouched loader layout): grows back to the
 *   footage, everything after moves out. Only when EVERY `clip-video-*` still
 *   sits exactly as the loader placed it (in 0, 6 s), so nobody's deliberate
 *   6 s cut is ever undone.
 *
 * Pure: takes a snapshot, returns new start times / lengths, or null when
 * there is nothing to do. Idempotent — a healed clip no longer matches.
 */

const DEFAULT_SLOT = 6;
const EPS = 0.01;

export interface SlotHealInput {
  tracks: ReadonlyArray<{
    id: string;
    clips: ReadonlyArray<{
      id: string;
      mediaId: string;
      startTime: number;
      duration: number;
      inPoint: number;
      outPoint: number;
      speed?: number;
      reversed?: boolean;
    }>;
  }>;
  media: ReadonlyArray<{ id: string; type: string; metadata?: { duration?: number } | null }>;
  textClips: ReadonlyArray<{ id: string; startTime: number; duration: number }>;
  shapeClips: ReadonlyArray<{ id: string; startTime: number; duration: number }>;
  markers: ReadonlyArray<{ id: string; time: number }>;
}

export interface SlotHealPlan {
  /** clip id -> new { startTime, duration, outPoint } for media-track clips. */
  clips: Map<string, { startTime: number; duration: number; outPoint: number }>;
  /** text / shape clip id -> new start time. */
  textStarts: Map<string, number>;
  shapeStarts: Map<string, number>;
  /** marker id -> new time. */
  markerTimes: Map<string, number>;
  healed: Array<{ clipId: string; from: number; to: number }>;
}

const isLoaderSlot = (c: SlotHealInput["tracks"][number]["clips"][number]) =>
  c.id.startsWith("clip-video-") &&
  Math.abs(c.duration - DEFAULT_SLOT) < EPS &&
  c.inPoint <= EPS &&
  Math.abs(c.outPoint - c.inPoint - c.duration) < EPS &&
  (c.speed === undefined || Math.abs(c.speed - 1) < EPS) &&
  !c.reversed;

export function planSceneSlotHeal(input: SlotHealInput): SlotHealPlan | null {
  const realById = new Map<string, number>();
  for (const m of input.media) {
    const d = Number(m.metadata?.duration);
    if (m.type === "video" && Number.isFinite(d) && d > 0.05) realById.set(m.id, d);
  }

  const sceneClips = input.tracks.flatMap((t) => t.clips.filter((c) => c.id.startsWith("clip-video-")));
  const untouchedLayout = sceneClips.length > 0 && sceneClips.every(isLoaderSlot);

  // Mutable working copy of every timed item.
  type Item = { kind: "clip" | "text" | "shape" | "marker"; id: string; start: number; dur: number; outPoint?: number; inPoint?: number };
  const items: Item[] = [
    ...input.tracks.flatMap((t) => t.clips.map((c) => ({ kind: "clip" as const, id: c.id, start: c.startTime, dur: c.duration, outPoint: c.outPoint, inPoint: c.inPoint }))),
    ...input.textClips.map((c) => ({ kind: "text" as const, id: c.id, start: c.startTime, dur: c.duration })),
    ...input.shapeClips.map((c) => ({ kind: "shape" as const, id: c.id, start: c.startTime, dur: c.duration })),
    ...input.markers.map((m) => ({ kind: "marker" as const, id: m.id, start: m.time, dur: 0 })),
  ];
  const byId = new Map(items.map((i) => [`${i.kind}:${i.id}`, i] as const));

  const candidates = sceneClips
    .filter(isLoaderSlot)
    .map((c) => ({ c, real: realById.get(c.mediaId) ?? 0 }))
    .filter(({ c, real }) => real > 0.05 && (real < c.duration - 0.05 || (untouchedLayout && real > c.duration + 0.05)))
    // Last first: shifting later items never moves an earlier candidate.
    .sort((a, b) => b.c.startTime - a.c.startTime);

  const healed: SlotHealPlan["healed"] = [];
  for (const { c, real } of candidates) {
    const self = byId.get(`clip:${c.id}`)!;
    const oldEnd = self.start + self.dur;
    const newEnd = self.start + real;
    const delta = newEnd - oldEnd; // < 0 shrinks, > 0 grows

    if (delta < 0) {
      // Something else lives in the tail that is about to go away.
      const ownsTail = items.some((i) =>
        i !== self && i.kind !== "marker" &&
        i.start >= self.start - EPS && i.start < oldEnd - EPS &&
        i.start + i.dur > newEnd + 0.05 && i.start + i.dur <= oldEnd + 0.05,
      );
      if (ownsTail) continue;
    }

    for (const i of items) {
      if (i === self) continue;
      if (i.start >= oldEnd - EPS) i.start = Math.max(0, i.start + delta);
    }
    self.dur = real;
    self.outPoint = (self.inPoint ?? 0) + real;
    healed.push({ clipId: c.id, from: c.duration, to: real });
  }
  if (!healed.length) return null;

  const plan: SlotHealPlan = { clips: new Map(), textStarts: new Map(), shapeStarts: new Map(), markerTimes: new Map(), healed };
  for (const t of input.tracks) for (const c of t.clips) {
    const i = byId.get(`clip:${c.id}`)!;
    if (i.start !== c.startTime || i.dur !== c.duration) plan.clips.set(c.id, { startTime: i.start, duration: i.dur, outPoint: i.outPoint ?? c.outPoint });
  }
  for (const c of input.textClips) { const i = byId.get(`text:${c.id}`)!; if (i.start !== c.startTime) plan.textStarts.set(c.id, i.start); }
  for (const c of input.shapeClips) { const i = byId.get(`shape:${c.id}`)!; if (i.start !== c.startTime) plan.shapeStarts.set(c.id, i.start); }
  for (const m of input.markers) { const i = byId.get(`marker:${m.id}`)!; if (i.start !== m.time) plan.markerTimes.set(m.id, i.start); }
  return plan;
}
