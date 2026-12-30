/**
 * The clip edits a person has on the timeline and in the clip menu that no
 * other tool does: slip, slide, roll, ripple delete, duplicate, separate audio and
 * paste effects. Move, trim, split, volume and plain delete have their own
 * tools.
 */
import type { Clip } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { allGraphicClips } from "../../services/clip-engine-state";
import { surface as color } from "./color-advanced";
import {
  areButted, canRoll, canSlip, clampRollDelta, clampSlipIn, sourceDurationOf, sourceSpan,
} from "../../components/editor/timeline/fine-edit";

export interface ClipEditsConfig {
  op: "slip" | "slide" | "roll" | "ripple-delete" | "duplicate" | "separate-audio" | "copy-effects";
  seconds?: number;
  fromClipId?: string;
}

const state = () => useProjectStore.getState();
const r2 = (n: number) => Math.round(n * 1000) / 1000;

export const surface: InspectorSurface<ClipEditsConfig> = {
  name: "clip-edits",
  description:
    "Timeline edits on a clip: slip (show another part of the source, same place and length), slide (move the clip while the clips on each side give or take the time), roll (move the cut to the next clip), ripple-delete (remove and close the gap), duplicate (titles and graphics too), separate-audio, copy-effects from another clip. Move, trim, split and plain delete have their own tools.",
  appliesTo: ["video", "audio", "image", "text", "shape", "svg", "sticker"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: {
        enum: ["slip", "slide", "roll", "ripple-delete", "duplicate", "separate-audio", "copy-effects"],
        description: "duplicate puts the copy on a new track, same time and place: move it after. Each call of slip, slide, roll or duplicate does it again.",
      },
      seconds: { type: "number", description: "For slip: positive shows later source. For slide: positive moves the clip later. For roll: positive moves the cut later. Refused past the end of the source." },
      fromClipId: { type: "string", description: "For copy-effects: the clip to copy the effects and colour from. They replace this clip's." },
    },
    additionalProperties: false,
    examples: [{ op: "slip", seconds: 0.5 }],
  },
  apply: async (target, { op, seconds, fromClipId }, ctx) => {
    const s = state();
    const fail = (error: string) => ({ ok: false, error });
    const track = s.project.timeline.tracks.find((t) => t.id === target.trackId || t.clips.some((c) => c.id === target.id));
    if (!track) return fail(`no clip "${target.id}"`);
    if (track.locked) return fail(`track ${track.id} is locked`);
    const done = (r: { success?: boolean; error?: { message: string } }, note: string) =>
      r?.success ? { ok: true, note } : fail(`${op}: ${r?.error?.message ?? "failed"}`);
    if (op === "duplicate") {
      const ids = () => [
        ...state().project.timeline.tracks.flatMap((t) => t.clips), ...state().getAllTextClips(), ...allGraphicClips(),
      ].map(({ id, trackId }) => ({ id, trackId }));
      const had = new Set(ids().map((c) => c.id));
      const r = await s.duplicateClip(target.id);
      const copy = ids().find((c) => !had.has(c.id));
      return done(r, `copy is ${copy?.id} on ${copy?.trackId}`);
    }
    const clip = s.getClip(target.id);
    if (!clip) return fail(`op ${op} works on footage, stills and sound, and this clip is a ${target.kind}. Allowed: duplicate`);
    const need = () => fail(`seconds: required for op ${op}, and not 0`);

    switch (op) {
      case "slip": {
        if (!seconds) return need();
        const media = s.getMediaItem(clip.mediaId);
        if (!canSlip(media)) return fail("slip: only a video or sound clip has other source to show");
        const span = sourceSpan(clip), length = sourceDurationOf(media);
        if (Math.abs(clampSlipIn(clip.inPoint + seconds, span, length) - clip.inPoint - seconds) > 1e-6) {
          return fail(`seconds is ${seconds}. Allowed: ${r2(clampSlipIn(-Infinity, span, length) - clip.inPoint)} to ${r2(clampSlipIn(Infinity, span, length) - clip.inPoint)}`);
        }
        return done(await s.slipClip(clip.id, seconds), `now shows ${r2(clip.inPoint + seconds)}s to ${r2(clip.inPoint + seconds + span)}s`);
      }
      case "slide": {
        if (!seconds) return need();
        const before = track.clips.find((c) => c.id !== clip.id && areButted(c, clip));
        const after = track.clips.find((c) => c.id !== clip.id && areButted(clip, c));
        if (!before || !after) return fail("slide: needs a clip right before and right after this one. To just move it use the move tool");
        if (!canRoll(before, after)) return fail("slide: not between clips with a changed speed");
        const length = sourceDurationOf(s.getMediaItem(before.mediaId));
        // The two outer clips meet at this clip, as they would at one cut.
        const limit = (d: number) => clampRollDelta(d, before, after, length);
        if (Math.abs(limit(seconds) - seconds) > 1e-6) return fail(`seconds is ${seconds}. Allowed: ${r2(limit(-1e9))} to ${r2(limit(1e9))}`);
        const steps = [
          () => state().trimClip(after.id, after.inPoint + seconds, undefined, after.startTime + seconds),
          () => state().moveClip(clip.id, clip.startTime + seconds),
          () => state().trimClip(before.id, undefined, before.outPoint + seconds),
        ];
        // The side it moves towards makes room first.
        for (const step of seconds > 0 ? steps : steps.reverse()) {
          const r = await step();
          if (!r.success) return done(r, "");
        }
        return { ok: true, note: `now starts at ${r2(clip.startTime + seconds)}s` };
      }
      case "roll": {
        if (!seconds) return need();
        const next = track.clips.find((c) => c.id !== clip.id && areButted(clip, c)) as Clip | undefined;
        if (!next) return fail("roll: no clip starts where this one ends");
        if (!canRoll(clip, next)) return fail("roll: not between clips with a changed speed");
        const length = sourceDurationOf(s.getMediaItem(clip.mediaId));
        const limit = (d: number) => clampRollDelta(d, clip, next, length);
        if (Math.abs(limit(seconds) - seconds) > 1e-6) return fail(`seconds is ${seconds}. Allowed: ${r2(limit(-1e9))} to ${r2(limit(1e9))}`);
        return done(await s.rollEdit(clip.id, next.id, seconds), `cut with ${next.id} is now at ${r2(next.startTime + seconds)}s`);
      }
      case "ripple-delete":
        return done(await s.rippleDeleteClip(clip.id), `removed, ${r2(clip.duration)}s closed on ${track.id}`);
      case "separate-audio":
        return done(await s.separateAudio(clip.id), "sound is on its own track, the picture clip is muted");
      case "copy-effects": {
        const from = fromClipId ? s.getClip(fromClipId) : undefined;
        if (!from) return fail(`fromClipId: ${fromClipId ? `no clip "${fromClipId}"` : "required for op copy-effects"}`);
        // Read as the colour tool reads it, so untouched wheels equal no wheels.
        const plain = (id: string) => JSON.stringify([
          s.getVideoEffects(id).map(({ type, params, enabled }) => ({ type, params, enabled })),
          color.read!({ ...target, id }, ctx), s.getColorGrading(id).lut?.data]);
        if (plain(from.id) === plain(clip.id)) return { ok: true, note: "same effects" };
        for (const e of s.getVideoEffects(clip.id)) s.removeVideoEffect(clip.id, e.id);
        for (const e of s.getVideoEffects(from.id)) {
          const made = s.addVideoEffect(clip.id, e.type, structuredClone(e.params));
          if (made && e.enabled === false) s.toggleVideoEffect(clip.id, made.id, false);
        }
        s.resetColorGrading(clip.id);
        s.updateColorGrading(clip.id, structuredClone(s.getColorGrading(from.id)));
        return { ok: true, note: `effects of ${from.id}` };
      }
    }
  },
};
