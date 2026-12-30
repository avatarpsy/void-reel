/**
 * Follow something in a video and make a mask, title, graphic or clip go with
 * it. Same calls as the Motion Tracking panel (services/tracking).
 */
import { animateTransform, clipSourceTime, maskAt, type Clip } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { masksOf, toFramePixels } from "../../services/picture-tools";
import { clipFollows, maskFollows, track, trackNotes, useTracking, type TrackedBox } from "../../services/tracking";
import { findClip } from "../../services/motion-path";

export interface TrackConfig {
  op?: "track" | "cancel";
  box?: TrackedBox;
  time?: number;
  maskId?: string;
  pinClipId?: string;
  followSize?: boolean;
  smoothing?: number;
  strictness?: number;
  continue?: boolean;
}

/** How long a call waits for the result before it answers "still running". */
const WAIT = 20_000;
const LATE = Symbol("late");
const n = (minimum: number, maximum: number, description: string) => ({ type: "number", minimum, maximum, description });

export const surface: InspectorSurface<TrackConfig> = {
  name: "track",
  description:
    "Follows a thing in a video clip (a face, product, logo, car) and makes a `mask` of that clip move with it, or a title, graphic or clip (pinClipId) stay beside it. FIRST look at a frame and put the box close round the thing: a loose box follows the background. Put the title where it should stand at `time` before you pin it: it keeps that distance. Give neither maskId nor pinClipId to only see how well it can be followed. It stops where it loses the thing (hidden, turned away, out of the picture, a cut) and says when. The answer names the seconds to check: look at frames there before you go on, and never tell the person those are right without looking. It does not follow turning. About 0.3 s per second of video. A pinned clip is not updated when the tracked one is trimmed, moved or sped up afterwards; run it again. A mask is.",
  appliesTo: ["video"],
  schema: {
    type: "object",
    properties: {
      op: { enum: ["track", "cancel"], description: "Default track. cancel stops a running one." },
      box: {
        type: "object", required: ["x", "y", "width", "height"], additionalProperties: false,
        description: "Round the thing at `time`, 0-1 of the clip's own picture, x and y its middle, like a mask. Left out with maskId: the mask's own place.",
        properties: { x: n(0, 1, "0 = left edge, 1 = right."), y: n(0, 1, "0 = top, 1 = bottom."), width: n(0.01, 1, "1 = the whole width."), height: n(0.01, 1, "1 = the whole height.") },
      },
      time: { type: "number", minimum: 0, description: "Seconds from the start of the CLIP where the box is right. It is followed from there both ways. Default 0. Choose a moment where the thing is sharp and whole." },
      maskId: { type: "string", description: "The mask of this clip that goes with it. From a read of `mask`. A path it had is replaced." },
      pinClipId: { type: "string", description: "The title, graphic or clip that goes with it. Its position path is replaced. It stays on the thing when this clip is trimmed, moved, split or sped up later." },
      followSize: { type: "boolean", description: "It grows and shrinks with the thing. Default true." },
      smoothing: n(0, 1, "Evens out the way. 0 is exact, the default. 0.3 for a shaky thing."),
      strictness: n(0.3, 0.95, "How sure it has to be. Default 0.7. Lower goes on longer and may wander off."),
      continue: { type: "boolean", description: "After it was lost: true adds to the last track of this clip. Give the box at a `time` where the thing shows again, and the same maskId or pinClipId. Works until the project is closed." },
    },
    additionalProperties: false,
    examples: [{ box: { x: 0.45, y: 0.4, width: 0.12, height: 0.08 }, time: 1.5, pinClipId: "the title's id" }],
  },

  apply: async (target, { op = "track", box, time = 0, maskId, pinClipId, followSize, smoothing, strictness, continue: goOn }, ctx) => {
    const fail = (error: string) => ({ ok: false, error });
    const clip = (ctx.store as { getClip: (id: string) => Clip }).getClip(target.id);
    if (op === "cancel") {
      const job = useTracking.getState().jobs[clip.id];
      job?.cancel();
      return { ok: true, note: job ? "stopped" : "nothing was running" };
    }
    if (time >= clip.duration) return fail(`time: ${time} is past the end of the clip (${clip.duration.toFixed(2)}s long). It counts from the start of the clip.`);
    if (maskId && pinClipId) return fail("maskId: give maskId or pinClipId, not both. Run it once for each");
    const last = useTracking.getState().tracks[clip.id];
    if (goOn && !last) return fail("continue: nothing was tracked on this clip since the project was opened. Track it from the start");
    if (goOn && time <= last.to) return fail(`continue: time has to be after ${last.to.toFixed(1)} s, where the last track ends`);
    const masks = masksOf(clip.id), mask = masks.find((m) => m.id === maskId);
    if (maskId && !mask) return fail(`maskId: no mask "${maskId}" on this clip. There are: ${masks.map((m) => `${m.id} (${m.shape})`).join(", ") || "none"}`);
    if (pinClipId) {
      const pinned = findClip(pinClipId)?.clip;
      if (!pinned) return fail(`pinClipId: no title, graphic or clip "${pinClipId}"`);
      if (pinClipId === clip.id) return fail("pinClipId: this is the tracked clip itself. Name the one that goes with the thing");
      if (pinned.startTime >= clip.startTime + clip.duration || pinned.startTime + pinned.duration <= clip.startTime) return fail("pinClipId: that clip does not show at the same time as this one");
    }
    const place = mask && maskAt(mask, clipSourceTime(clip, time));
    const where = box ?? (place && { x: place.x, y: place.y, width: place.width, height: place.height });
    if (!where) return fail("box: required, like {x:0.5,y:0.4,width:0.2,height:0.15}, close round the thing at `time`");

    const run = track(clip.id, where, { time, strictness, goOn: goOn ? last : undefined }).then((found) => {
      const use = { followSize, smoothing };
      const points = maskId ? maskFollows(found, maskId, use) : pinClipId ? clipFollows(found, pinClipId, use) : 0;
      const { settings } = useProjectStore.getState().project;
      const at = toFramePixels({ ...clip, transform: animateTransform(clip.transform, clip.keyframes, time) }, where, settings.width, settings.height);
      return [
        `Followed from ${found.from.toFixed(1)} s to ${found.to.toFixed(1)} s of ${clip.duration.toFixed(1)} s.`, ...trackNotes(found),
        points ? `The ${maskId ? "mask" : "pinned clip"} goes with it (${points} points).` : `Nothing was changed. At ${time} s it is at x ${Math.round(at.x)}, y ${Math.round(at.y)} in frame pixels from the middle.`,
      ].join(" ");
    });
    try {
      const note = await Promise.race([run, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), WAIT))]);
      if (note !== LATE) return { ok: true, note };
      run.catch(() => undefined);
      return { ok: true, pending: true, note: "still following it; it is applied when it is done. Read the clip for the progress" };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },

  read: (target) => {
    const { jobs: { [target.id]: job }, tracks: { [target.id]: found } } = useTracking.getState();
    if (!job && !found) return null;
    return {
      ...(job ? { running: true, done: Math.round(job.done * 100) / 100 } : {}),
      ...(found ? { followedFrom: found.from, followedTo: found.to, lostAfter: found.lostAfter, lostBefore: found.lostBefore, checkFrom: found.checkFrom, checkBefore: found.checkBefore, notes: trackNotes(found) } : {}),
    };
  },
};
