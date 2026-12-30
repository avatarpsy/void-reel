/**
 * Multi-camera editing: cut between shots of the same moment. The panel's
 * groups are read by no renderer, so this edits the timeline itself with the
 * same split, remove and separate-audio a person uses.
 */
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface MulticamConfig {
  angles: string[];
  cuts: Array<{ time: number; angle: string }>;
  soundFrom?: string;
}

const NEAR = 0.02;
const s = () => useProjectStore.getState();

export const surface: InspectorSurface<MulticamConfig> = {
  name: "multicam",
  description:
    "Cut between cameras that filmed the same moment. Put each camera's clip on its own track first, moved so they are in step. The film starts on the first angle, changes at each cut, and keeps one camera's sound throughout. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["angles", "cuts"],
    properties: {
      angles: { type: "array", items: { type: "string" }, minItems: 2, uniqueItems: true, description: "Clip ids, one for each camera. The first opens the film." },
      cuts: {
        type: "array", minItems: 1, description: "In time order.",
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
    examples: [{ angles: ["clip-wide", "clip-close"], cuts: [{ time: 4.2, angle: "clip-close" }, { time: 9, angle: "clip-wide" }] }],
  },
  apply: async (_target, { angles, cuts, soundFrom = angles[0] }) => {
    const fail = (error: string) => ({ ok: false, error });
    const media = new Map(s().project.mediaLibrary.items.map((m) => [m.id, m]));
    const clips = angles.map((id) => s().getClip(id));
    for (const [i, clip] of clips.entries()) {
      if (!clip) return fail(`angles[${i}]: no clip "${angles[i]}"`);
      const track = s().project.timeline.tracks.find((t) => t.id === clip.trackId);
      if (media.get(clip.mediaId)?.type === "audio" || track?.type === "audio") return fail(`angles[${i}]: a sound clip is no camera`);
      if (track?.locked) return fail(`angles[${i}]: its track ${track.id} is locked`);
      if (clips.findIndex((c) => c?.trackId === clip.trackId) !== i) return fail(`angles[${i}]: shares track ${clip.trackId} with another angle. Each camera needs its own track`);
    }
    if (!angles.includes(soundFrom)) return fail(`soundFrom: "${soundFrom}" is not one of the angles`);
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
    return { ok: true, note: `${shots.length} shots, ${sound}` };
  },
};
