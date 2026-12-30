/**
 * Duck the music under the voice: the agent's tool and the panel's button.
 *
 * It finds the voice by LISTENING to the voice clips through the export's own
 * mixer (`hearClips`), so trims, speed and nested sequences are right, and
 * writes an ordinary volume line on the music: seen in the Keyframes panel and
 * on the timeline, saved, undoable, and in the file. The points are marked
 * `duck-`, and the line the clip had before is kept beside them, so ducking
 * again replaces the old duck and clearing it gives the first line back.
 */
import { VOLUME_BEFORE_DUCK, clipLevels, gainAt, mergeRanges, speechIn, type Clip, type Keyframe, type Project, type SoundRange } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface AutoDuckConfig {
  duckTo?: number;
  attackSec?: number;
  releaseSec?: number;
  leadSec?: number;
  tailSec?: number;
  mergeGapSec?: number;
  /** The Inspector's "source track" picker passes this. */
  againstTrackId?: string;
  clear?: boolean;
  analyze?: boolean;
  silenceThresholdDb?: number;
}

/** Tracks whose clips count as "voice" for the purpose of ducking. */
const VOICE_HINT = /narration|voice|vo\b|dialogue|speech|vocal/i;

/**
 * Speech ranges in ABSOLUTE timeline seconds.
 *
 * Exported for tests: the merge/clamp behaviour here is the part worth pinning
 * down, and it is pure.
 */
export function speechRangesFrom(
  project: { timeline?: { tracks?: Array<Record<string, unknown>> } },
  opts: { mergeGapSec: number; excludeTrackId?: string; onlyTrackId?: string },
): SoundRange[] {
  return mergeRanges(
    voiceClipsFrom(project, opts).map((c) => ({
      start: c.startTime,
      end: c.startTime + c.duration,
    })),
    opts.mergeGapSec,
  );
}

/** One voice clip, with what is needed to go and read its audio. */
export interface VoiceClip {
  clipId: string;
  mediaId: string;
  startTime: number;
  duration: number;
  inPoint: number;
  outPoint: number;
}

/**
 * The outer tracks PLUS every nested sequence's inner tracks, placed where
 * each instance plays them (offset, clipped to the instance's in/out).
 *
 * Board films nest each screenplay sequence, so the narration lives INSIDE the
 * sequences while the music stays on the master. Reading the outer tracks only
 * found no voice at all, and the music never ducked. The inner tracks keep
 * their own names and roles, so the voice rules below apply unchanged.
 */
function tracksWithNested(
  project: { timeline?: { tracks?: Array<Record<string, unknown>> }; compoundClips?: Array<any> },
): Array<Record<string, unknown>> {
  const outer = project.timeline?.tracks ?? [];
  const compounds = new Map((project.compoundClips ?? []).map((c: any) => [c.id, c] as const));
  if (!compounds.size) return outer;
  const extra: Array<Record<string, unknown>> = [];
  const visit = (inst: any, depth: number, seen: Set<string>) => {
    const cid = inst?.metadata?.compoundClipId
      ?? (typeof inst?.mediaId === "string" && inst.mediaId.startsWith("compound:") ? inst.mediaId.slice(9) : null);
    const comp = cid ? compounds.get(cid) : null;
    if (!comp || depth > 8 || seen.has(cid)) return;
    const next = new Set(seen).add(cid);
    const winStart = Number(inst.inPoint) || 0;
    const winEnd = winStart + Number(inst.duration);
    for (const t of comp.content?.tracks ?? []) {
      const clips: any[] = [];
      for (const c of t.clips ?? []) {
        const s = Number(c.startTime), e = s + Number(c.duration);
        if (e <= winStart || s >= winEnd) continue;
        const head = Math.max(0, winStart - s), tail = Math.max(0, e - winEnd);
        const placed = {
          ...c,
          id: `${inst.id}::${c.id}`,
          startTime: Number(inst.startTime) + (s + head - winStart),
          duration: Number(c.duration) - head - tail,
          inPoint: (Number(c.inPoint) || 0) + head,
          outPoint: (Number(c.inPoint) || 0) + head + (Number(c.duration) - head - tail),
          muted: c.muted || inst.muted,
        };
        clips.push(placed);
        visit(placed, depth + 1, next);
      }
      extra.push({ ...t, id: `${inst.id}::${t.id}`, clips });
    }
  };
  for (const t of outer as any[]) for (const c of t.clips ?? []) visit(c, 0, new Set());
  return [...outer, ...extra];
}

export function voiceClipsFrom(
  project: { timeline?: { tracks?: Array<Record<string, unknown>> } },
  opts: { excludeTrackId?: string; onlyTrackId?: string },
): VoiceClip[] {
  const out: VoiceClip[] = [];
  for (const tr of tracksWithNested(project as never)) {
    const t = tr as any;
    if (opts.excludeTrackId && t.id === opts.excludeTrackId) continue;
    if (t.muted === true) continue;
    // An explicitly chosen track is taken at its word — it does not have to be
    // NAMED like a voice track to be the one the user means.
    if (opts.onlyTrackId) {
      if (t.id !== opts.onlyTrackId) continue;
    } else {
      /**
       * ROLE FIRST, NAME ONLY AS A FALLBACK.
       *
       * Matching on text was how a voice sitting on "Audio 1" became invisible
       * to this — no error, just music that never ducked. `Track.role` says
       * what a track IS, so a dialogue track is found whatever it is called and
       * a music track called "Dialogue stem" is not mistaken for one.
       *
       * The name test stays for every project written before roles existed,
       * which is all of them. Same shape upstream uses for captions:
       * `track.role === "captions" || track.name === "Captions"`.
       */
      const role = String(t.role ?? "");
      if (role) {
        if (role !== "dialogue") continue;
      } else {
        const hay = `${String(t.id ?? "")} ${String(t.name ?? "")}`;
        if (!VOICE_HINT.test(hay)) continue;
      }
    }
    for (const c of t.clips ?? []) {
      if (c?.muted === true) continue;
      const start = Number(c?.startTime);
      const dur = Number(c?.duration);
      if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) continue;
      const inPoint = Number(c?.inPoint);
      const outPoint = Number(c?.outPoint);
      out.push({
        clipId: String(c?.id ?? ""),
        mediaId: String(c?.mediaId ?? ""),
        startTime: start,
        duration: dur,
        inPoint: Number.isFinite(inPoint) ? inPoint : 0,
        outPoint: Number.isFinite(outPoint)
          ? outPoint
          : (Number.isFinite(inPoint) ? inPoint : 0) + dur,
      });
    }
  }
  return out;
}

const isDuck = (points: Keyframe[], volume: number): boolean => {
  if (points.length > 0 && points.every((k) => k.id.startsWith("duck-"))) return true;
  // Ducks from before the mark: only ever at two levels, the upper one the
  // clip's own volume.
  const values = [...new Set(points.map((k) => Number(k.value).toFixed(3)))].map(Number).sort((a, b) => a - b);
  return points.length >= 3 && values.length === 2 && Math.abs(values[1] - volume) < 0.002;
};

/** The clip as it was without ducking. */
function unducked(clip: Clip): Clip {
  const points = (clip.keyframes ?? []).filter((k) => k.property === "volume");
  const rest = (clip.keyframes ?? []).filter((k) => k.property !== "volume" && k.property !== VOLUME_BEFORE_DUCK);
  const before = isDuck(points, clip.volume ?? 1)
    ? (clip.keyframes ?? []).filter((k) => k.property === VOLUME_BEFORE_DUCK).map((k) => ({ ...k, property: "volume" }))
    : points;
  return { ...clip, keyframes: [...rest, ...before] };
}

const same = (a: Keyframe[], b: Keyframe[]) => {
  const plain = (list: Keyframe[]) => JSON.stringify(list
    .map((k) => [k.property, Number(k.time).toFixed(3), typeof k.value === "number" ? k.value.toFixed(3) : k.value]).sort());
  return plain(a) === plain(b);
};

/** The level through time, 1 = the clip's own, in seconds from the clip's start. */
export type DuckGeometry = Pick<
  Required<AutoDuckConfig>,
  "duckTo" | "attackSec" | "releaseSec" | "leadSec" | "tailSec" | "mergeGapSec"
>;

export function duckEnvelope(
  speech: SoundRange[],
  music: { startTime: number; duration: number },
  cfg: DuckGeometry,
): Array<{ time: number; value: number }> {
  const clipStart = music.startTime;
  const clipEnd = music.startTime + music.duration;
  const points: Array<{ time: number; value: number }> = [];

  const local = (abs: number) => Math.max(0, Math.min(music.duration, abs - clipStart));

  // Only the speech that actually overlaps this clip matters; a narration clip
  // an hour later must not put a keyframe on this one.
  const overlapping = speech
    .filter((s) => s.end > clipStart && s.start < clipEnd)
    .map((s) => ({
      start: s.start - cfg.leadSec,
      end: s.end + cfg.tailSec,
    }));
  if (overlapping.length === 0) return [];

  // Padding brings neighbours closer. Where the music could not get all the way
  // back up before the next line it stays down; half a rise is pumping.
  const padded = mergeRanges(overlapping, cfg.releaseSec);

  const push = (time: number, value: number) => {
    const t = Number(time.toFixed(3));
    // Two keyframes at the same instant make the ramp ambiguous; the later
    // write wins, which is what a ramp arriving at a held value should do.
    const existing = points.find((p) => Math.abs(p.time - t) < 1e-3);
    if (existing) existing.value = value;
    else points.push({ time: t, value: Number(value.toFixed(4)) });
  };

  // Start at full level unless the clip opens already inside speech.
  const opensDucked = padded[0].start <= clipStart;
  push(0, opensDucked ? cfg.duckTo : 1);

  for (const r of padded) {
    const downStart = local(r.start);
    const downEnd = local(r.start + cfg.attackSec);
    const upStart = local(r.end);
    const upEnd = local(r.end + cfg.releaseSec);

    if (r.start > clipStart) {
      push(downStart, 1);
      push(downEnd, cfg.duckTo);
    }
    if (r.end < clipEnd) {
      push(upStart, cfg.duckTo);
      push(upEnd, 1);
    } else {
      // Speech runs past the end of the music: stay ducked to the last frame
      // rather than ramping up over silence that is not there.
      push(music.duration, cfg.duckTo);
    }
  }

  return points.sort((a, b) => a.time - b.time);
}

const DEFAULTS = { duckTo: 0.25, attackSec: 0.3, releaseSec: 0.5, tailSec: 0.25, mergeGapSec: 1.2 };

export const surface: InspectorSurface<AutoDuckConfig> = {
  name: "auto-duck",
  description:
    "Lower this music or ambience clip while somebody speaks, and bring it back in the pauses. It listens to every narration or dialogue track (nested sequences too) and writes a volume line on the clip: visible in the Inspector and on the timeline, and in the export. Run it again after the voice or the cut changes: the old ducking is replaced, never doubled. Do this for the music AND the ambience of every film with a voice.",
  appliesTo: ["audio"],
  schema: {
    type: "object",
    properties: {
      duckTo: { type: "number", minimum: 0, maximum: 1, description: "Level under the voice, as a fraction of the clip's own level. Default 0.25 (12 dB down). 0.2 for a dense voiceover, 0.4 to keep the music present. Below 0.2 the music is lost on a phone." },
      attackSec: { type: "number", minimum: 0, maximum: 3, description: "How long the music takes to go down. Default 0.3." },
      releaseSec: { type: "number", minimum: 0, maximum: 5, description: "How long it takes to come back. Default 0.5." },
      leadSec: { type: "number", minimum: 0, maximum: 2, description: "Start going down this long before the voice. Default: as long as attackSec, so the music is down at the first word." },
      tailSec: { type: "number", minimum: 0, maximum: 3, description: "Stay down this long after the voice. Default 0.25." },
      mergeGapSec: { type: "number", minimum: 0, maximum: 10, description: "Pauses shorter than this do not bring the music back. Default 1.2." },
      againstTrackId: { type: "string", description: "Listen to this one track instead of every narration and dialogue track. Rarely needed." },
      clear: { type: "boolean", description: "Take the ducking off. The volume line from before it comes back. A line that is no ducking is removed." },
      analyze: { type: "boolean", description: "Default true: listen for the real pauses. False: duck from the start to the end of each voice clip." },
      silenceThresholdDb: { type: "number", minimum: -90, maximum: 0, description: "Quieter than this is a pause. Default: worked out from the recording." },
    },
    additionalProperties: false,
    examples: [{ duckTo: 0.25 }],
  },

  apply: async (target, config, ctx) => {
    const music = target.raw as unknown as Clip;
    if (!(music.duration > 0)) return { ok: false, error: "clip has no duration" };
    const save = (keyframes: Keyframe[], note: string) => {
      if (same(keyframes, music.keyframes ?? [])) return { ok: true, note: "nothing changed" };
      useProjectStore.getState().updateClipKeyframes(target.id, keyframes);
      return { ok: true, note };
    };

    const base = unducked(music);
    const isVolume = (k: Keyframe) => k.property === "volume";
    if (config.clear) {
      const wasDucked = !same(base.keyframes, music.keyframes ?? []);
      const kept = wasDucked ? base.keyframes : base.keyframes.filter((k) => !isVolume(k));
      return save(kept, wasDucked ? "ducking cleared" : "volume line removed, it was no ducking");
    }

    const attackSec = config.attackSec ?? DEFAULTS.attackSec;
    const cfg = {
      ...DEFAULTS, leadSec: attackSec,
      ...Object.fromEntries(Object.entries(config).filter(([, v]) => typeof v === "number")),
    } as DuckGeometry & { silenceThresholdDb?: number };

    const pick = { excludeTrackId: target.trackId, onlyTrackId: config.againstTrackId };
    const voices = voiceClipsFrom(ctx.project as never, pick)
      .filter((v) => v.startTime < music.startTime + music.duration && v.startTime + v.duration > music.startTime);
    if (!voices.length) {
      const tracks = ctx.project.timeline.tracks.filter((t) => t.id !== target.trackId && (t.type === "audio" || t.type === "video"));
      return {
        ok: false,
        error: `no narration/dialogue clips under this clip. Place the voice first, or name its track in againstTrackId: ${tracks.map((t) => `${t.id} (${t.name})`).join(", ") || "there is no other sound track"}`,
      };
    }

    let speech = mergeRanges(voices.map((v) => ({ start: v.startTime, end: v.startTime + v.duration })), cfg.mergeGapSec);
    let how = "clip extents";
    if (config.analyze !== false) {
      try {
        const { hearClips } = await import("../../services/timeline-sound");
        // A little of the voice before and after the music sets the levels right.
        const from = Math.max(0, Math.min(...voices.map((v) => v.startTime)), music.startTime - 10);
        const to = Math.min(Math.max(...voices.map((v) => v.startTime + v.duration)), music.startTime + music.duration + 10);
        const { samples, sampleRate } = await hearClips(ctx.project as Project, voices.map((v) => v.clipId), from, to);
        const heard = speechIn([samples], sampleRate, { thresholdDb: config.silenceThresholdDb });
        if (!heard.length) return { ok: false, error: "nothing is said under this clip: the voice clips there are silent" };
        speech = mergeRanges(heard.map((r) => ({ start: r.start + from, end: r.end + from })), cfg.mergeGapSec);
        how = "waveform";
      } catch (error) {
        how = `clip extents, because the voice could not be read (${error instanceof Error ? error.message : error})`;
      }
    }

    const dips = duckEnvelope(speech, music, cfg);
    if (!dips.length) return { ok: false, error: "nobody speaks while this clip plays: nothing to duck under" };

    // On top of the clip's own level or line: 30% of where it sits.
    const own = clipLevels({ ...base, muted: false, fade: undefined });
    const factor = { volume: 1, automationVolume: dips };
    const times = new Set(dips.map((p) => p.time));
    if (own.automationVolume?.length) {
      for (const p of own.automationVolume) if (p.time > 0 && p.time < music.duration) times.add(p.time);
      // Two slopes at once make a curve.
      dips.slice(1).forEach((p, i) => { for (let q = 1; q < 4; q++) times.add(dips[i].time + ((p.time - dips[i].time) * q) / 4); });
    }
    const stamp = Date.now().toString(36);
    const points: Keyframe[] = [...times].sort((a, b) => a - b).map((time, i) => ({
      id: `duck-${stamp}-${i}`, time, property: "volume", easing: "linear",
      value: Number((gainAt(own, music.duration, time) * gainAt(factor, music.duration, time)).toFixed(4)),
    }));
    return save([
      ...base.keyframes.map((k) => (isVolume(k) ? { ...k, property: VOLUME_BEFORE_DUCK } : k)),
      ...points,
    ], `ducked to ${Math.round(cfg.duckTo * 100)}% of ${own.automationVolume?.length ? "its volume line" : own.volume} under ${speech.length} voice passage(s) found from ${how}, ${points.length} keyframes`);
  },

  read: (target) => {
    const clip = target.raw as unknown as Clip;
    const points = (clip.keyframes ?? []).filter((k) => k.property === "volume");
    if (!points.length) return null;
    const values = points.map((k) => Number(k.value)).filter(Number.isFinite);
    return {
      ducked: isDuck(points, clip.volume ?? 1),
      volumeKeyframes: points.length,
      duckedTo: values.length ? Number(Math.min(...values).toFixed(3)) : null,
      peak: values.length ? Number(Math.max(...values).toFixed(3)) : null,
    };
  },
};
