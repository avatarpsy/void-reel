/**
 * Multi-camera editing: cut between shots of the same moment. The panel's
 * groups are read by no renderer, so this edits the timeline itself with the
 * same split, remove and separate-audio a person uses.
 */
import { isRetimed, type Clip } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { soundForOffset, soundOffset } from "../../services/sound-offset";
import { useProjectStore } from "../../stores/project-store";

export interface MulticamConfig {
  angles: string[];
  syncBySound?: boolean;
  cuts?: Array<{ time: number; angle: string }>;
  soundFrom?: string;
}

const NEAR = 0.02;
const s = () => useProjectStore.getState();

/** Moves every other angle to where it hears the same as the first. All of them or none. */
async function inStep([first, ...others]: Clip[]): Promise<{ ok: boolean; why: string }> {
  const no = (why: string) => ({ ok: false, why });
  const heard = async (clip: Clip) => {
    const item = s().getMediaItem(clip.mediaId);
    return item ? soundForOffset(item, clip.audioTrackIndex ?? 0) : null;
  };
  for (const c of [first, ...others]) if (isRetimed({ ...c, clipId: c.id })) return no(`${c.id} does not play at normal speed`);
  const reference = await heard(first);
  if (!reference) return no(`${first.id} has no sound that can be read`);
  const places: Array<{ clip: Clip; start: number; cut: number; by: number }> = [];
  for (const clip of others) {
    const own = await heard(clip);
    if (!own) return no(`${clip.id} has no sound that can be read`);
    const { seconds, clear } = soundOffset(reference, own);
    if (!clear) return no(`${clip.id} has no clear match with ${first.id}: they may not have recorded the same moment. Move it by hand`);
    const start = first.startTime + clip.inPoint + seconds - first.inPoint;
    // What was filmed before the timeline begins is cut off.
    const cut = Math.max(0, -start);
    if (cut > clip.duration - 0.1) return no(`${clip.id} ends before the timeline begins`);
    const end = start + clip.duration;
    const track = s().project.timeline.tracks.find((t) => t.id === clip.trackId)!;
    const other = track.clips.find((c) => c.id !== clip.id && c.startTime < end - 1e-3 && c.startTime + c.duration > start + cut + 1e-3);
    if (other) return no(`${clip.id} belongs at ${(start + cut).toFixed(2)}s, where ${other.id} is on its track`);
    places.push({ clip, start: start + cut, cut, by: start - clip.startTime });
  }
  for (const { clip, start, cut } of places) {
    const r = await s().trimClip(clip.id, clip.inPoint + cut, clip.outPoint, start);
    if (!r.success) return no(`${clip.id}: ${r.error?.message ?? "could not be moved"}`);
  }
  return { ok: true, why: places.map((p) => `${p.clip.id} moved by ${p.by.toFixed(3)}s${p.cut ? `, its first ${p.cut.toFixed(2)}s cut off` : ""}`).join(", ") };
}

export const surface: InspectorSurface<MulticamConfig> = {
  name: "multicam",
  description:
    "Cut between cameras that filmed the same moment. Put each camera's clip on its own track first. syncBySound lines them up by what they all heard. The film starts on the first angle, changes at each cut, and keeps one camera's sound throughout. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["angles"],
    anyOf: [{ required: ["cuts"] }, { required: ["syncBySound"] }],
    properties: {
      angles: { type: "array", items: { type: "string" }, minItems: 2, uniqueItems: true, description: "Clip ids, one for each camera. The first opens the film." },
      syncBySound: { type: "boolean", description: "First move the other angles into step with the first one, which stays. Moves nothing if the match is not clear. Alone, without cuts, it only does this." },
      cuts: {
        type: "array", minItems: 1, description: "In time order, timed after the sync.",
        items: {
          type: "object", required: ["time", "angle"], additionalProperties: false,
          properties: {
            time: { type: "number", minimum: 0, description: "Timeline seconds." },
            angle: { type: "string", description: "The clip id to show from here." },
          },
        },
      },
      soundFrom: { type: "string", description: "The clip id whose sound is kept. Default: the first angle." },
    },
    additionalProperties: false,
    examples: [{ angles: ["clip-wide", "clip-close"], syncBySound: true, cuts: [{ time: 4.2, angle: "clip-close" }, { time: 9, angle: "clip-wide" }] }],
  },
  apply: async (_target, { angles, cuts, syncBySound, soundFrom = angles[0] }) => {
    const fail = (error: string) => ({ ok: false, error });
    const media = new Map(s().project.mediaLibrary.items.map((m) => [m.id, m]));
    let clips = angles.map((id) => s().getClip(id));
    for (const [i, clip] of clips.entries()) {
      if (!clip) return fail(`angles[${i}]: no clip "${angles[i]}"`);
      const track = s().project.timeline.tracks.find((t) => t.id === clip.trackId);
      if (media.get(clip.mediaId)?.type === "audio" || track?.type === "audio") return fail(`angles[${i}]: a sound clip is no camera`);
      if (track?.locked) return fail(`angles[${i}]: its track ${track.id} is locked`);
      if (track?.hidden) return fail(`angles[${i}]: its track ${track.id} is hidden, so its shots would be black. Show the track first (tracks, op update, hidden false)`);
      if (clips.findIndex((c) => c?.trackId === clip.trackId) !== i) return fail(`angles[${i}]: shares track ${clip.trackId} with another angle. Each camera needs its own track`);
    }
    if (!angles.includes(soundFrom)) return fail(`soundFrom: "${soundFrom}" is not one of the angles`);
    let moved = "";
    if (syncBySound) {
      const r = await inStep(clips.map((c) => c!));
      if (!r.ok) return fail(`syncBySound: ${r.why}. Nothing was moved.`);
      moved = r.why;
      clips = angles.map((id) => s().getClip(id));
    }
    if (!cuts?.length) return { ok: true, note: moved || "nothing to do" };
    const span = clips.map((c) => [c!.startTime, c!.startTime + c!.duration]);
    const end = Math.max(...span.map((x) => x[1]));
    // [from, to, angle] for every stretch of the film.
    const shots = [{ time: span[0][0], angle: angles[0] }, ...cuts].map((c, i) => ({ from: c.time, to: cuts[i]?.time ?? end, at: angles.indexOf(c.angle), i: i - 1 }));
    for (const x of shots) {
      const name = x.i < 0 ? "cuts[0].time" : `cuts[${x.i}]`;
      if (x.at < 0) return fail(`${name}.angle: "${cuts[x.i].angle}" is not one of the angles`);
      if (x.to - x.from < 0.1) return fail(`${x.i + 1 < cuts.length ? `cuts[${x.i + 1}].time` : name}: a shot needs at least 0.1s, and cuts must be in time order`);
      const [a, b] = span[x.at];
      const to = x.i === cuts.length - 1 ? b : x.to;
      if (x.from < a - NEAR || to > b + NEAR || to <= x.from) return fail(`${name}: ${angles[x.at]} covers ${+a.toFixed(2)}s to ${+b.toFixed(2)}s, not ${x.from}s to ${+to.toFixed(2)}s`);
      x.to = to;
    }

    const check = (r: { success: boolean; error?: { message: string } }) => { if (!r.success) throw new Error(r.error?.message ?? "an edit failed"); };
    const hasSound = (i: number) => !clips[i]!.muted && !!media.get(clips[i]!.mediaId)?.metadata?.channels;
    const keeps = angles.indexOf(soundFrom);
    try {
      if (hasSound(keeps)) {
        const ids = () => s().project.timeline.tracks.filter((t) => t.type === "audio").flatMap((t) => t.clips);
        const had = new Set(ids().map((c) => c.id));
        check(await s().separateAudio(soundFrom));
        // Heard as long as the film runs, not before or after it.
        for (const { id } of ids().filter((c) => !had.has(c.id))) {
          let clip = s().getClip(id)!;
          const film = [shots[0].from, shots[shots.length - 1].to];
          for (const time of film) {
            if (time <= clip.startTime + NEAR || time >= clip.startTime + clip.duration - NEAR) continue;
            const known = new Set(ids().map((c) => c.id));
            check(await s().splitClip(clip.id, time));
            const rest = ids().find((c) => !known.has(c.id))!;
            check(await s().removeClip(time === film[0] ? clip.id : rest.id));
            if (time === film[0]) clip = rest;
          }
        }
      }
      for (const [i, id] of angles.entries()) {
        if (i !== keeps && hasSound(i)) check(await s().executeAction({ type: "audio/setMuted", id: crypto.randomUUID(), timestamp: Date.now(), params: { clipId: id, muted: true } } as never));
        const { trackId } = clips[i]!;
        const [a, b] = span[i];
        const mine = () => s().project.timeline.tracks.find((t) => t.id === trackId)!.clips.filter((c) => c.startTime >= a - NEAR && c.startTime + c.duration <= b + NEAR);
        const kept = shots.filter((x) => x.at === i);
        for (const time of new Set(kept.flatMap((x) => [x.from, x.to]))) {
          const whole = mine().find((c) => time > c.startTime + NEAR && time < c.startTime + c.duration - NEAR);
          if (whole) check(await s().splitClip(whole.id, time));
        }
        for (const c of mine()) {
          const middle = c.startTime + c.duration / 2;
          if (!kept.some((x) => middle > x.from && middle < x.to)) check(await s().removeClip(c.id));
        }
      }
    } catch (e) {
      return fail(String((e as Error).message));
    }
    const sound = hasSound(keeps) ? `sound of ${soundFrom} on its own track, the others muted` : `${soundFrom} has no sound`;
    return { ok: true, note: [moved, `${shots.length} shots, ${sound}`].filter(Boolean).join("; ") };
  },
};
