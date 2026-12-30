/**
 * Background removal, and a subject in front of titles and graphics.
 * Same calls as the Background Removal panel (services/background-removal).
 */
import type { Clip, CutoutMode } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { backgroundRemovalOf, firstUse, inWords, removeBackground, setBackgroundRemoval, useCutoutJobs, type CutoutLook } from "../../services/background-removal";

export interface BackgroundRemovalConfig {
  op?: "on" | "off" | "estimate" | "cancel";
  background?: CutoutMode;
  blur?: number;
  color?: string;
  imageMediaId?: string;
  edgeSoftness?: number;
  edgeCut?: number;
  inFront?: boolean;
  frontOfTrackId?: string;
}

/** How long a call waits for the result before it answers "still running". */
const WAIT = 20_000;
const LATE = Symbol("late");
const within = <T>(job: Promise<T>) => Promise.race([job, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), WAIT))]);

const say = (clipId: string) => {
  const job = useCutoutJobs.getState().jobs[clipId];
  const now = backgroundRemovalOf(clipId);
  if (!now && !job) return null;
  return {
    ...(job ? { running: job.text, done: Math.round(job.done * 100) / 100 } : {}),
    ...(now ? {
      on: now.enabled, inFront: !!now.inFront, ...(typeof now.inFront === "string" ? { frontOfTrackId: now.inFront } : {}), background: now.mode, blur: now.blurAmount / 50, color: now.backgroundColor,
      ...(now.backgroundImageId ? { imageMediaId: now.backgroundImageId } : {}),
      edgeSoftness: now.edgeBlur / 10, edgeCut: now.threshold, keptShareOfPicture: Math.round(now.kept * 100) / 100, ...(now.parts ? { kept: now.parts } : {}), warnings: now.notes,
    } : {}),
  };
};
const result = (clipId: string) => {
  const now = backgroundRemovalOf(clipId)!;
  return [`Kept: ${Math.round(now.kept * 100)}% of the picture${now.parts ? `, ${now.parts}` : ""}.`, ...now.notes, "Look at a frame before you go on: is this the subject, whole, and nobody else?"].join(" ");
};

export const surface: InspectorSurface<BackgroundRemovalConfig> = {
  name: "background-removal",
  description:
    "Takes the background away behind the main subject of a clip (person, product, car), or puts blur, a colour or a picture there. Runs once on this computer, needs a graphics card for video, and stays with the project. The first use on a device downloads about 125 MB; tell the person. With more than one person or thing in the picture, FIRST put a `mask` around the one to keep (it can be a drawn polygon and move along a path): the mask chooses the subject. inFront true makes titles and graphics pass BEHIND the subject while the clip keeps its own background. AFTERWARDS look at a frame before you go on: people or things that touch are kept together. The answer says what was kept, where, and which seconds to check. If a part of the subject is missing, like a dark screen, put a `mask` with keep true over it; that needs no second run.",
  appliesTo: ["video", "image"],
  schema: {
    type: "object",
    properties: {
      op: { enum: ["on", "off", "estimate", "cancel"], description: "Default on. estimate: only says how long it takes here. cancel: stops a running one." },
      background: { enum: ["original", "transparent", "blur", "color", "image"], description: "What stands behind the subject. Default transparent: the track below shows. original: the clip's own background stays, which only makes sense with inFront and is the default there." },
      blur: { type: "number", minimum: 0, maximum: 1, description: "For background blur. Default 0.3." },
      color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "For background color, like #1E3A8A." },
      imageMediaId: { type: "string", description: "For background image: a picture of the media library." },
      edgeSoftness: { type: "number", minimum: 0, maximum: 1, description: "Default 0." },
      edgeCut: { type: "number", minimum: 0, maximum: 1, description: "0.5 is the edge as found. More cuts closer to the subject, less keeps more around it." },
      inFront: { type: "boolean", description: "true: the subject stands in front of the titles and graphics." },
      frontOfTrackId: { type: "string", description: "With inFront: only in front of this text or graphics track, so a logo on another one stays on top. Left out: all of them." },
    },
    additionalProperties: false,
    examples: [{ background: "blur", blur: 0.4 }, { inFront: true }],
  },

  apply: async (target, { op = "on", background, blur, color, imageMediaId, edgeSoftness, edgeCut, inFront, frontOfTrackId }, ctx) => {
    const fail = (error: string) => ({ ok: false, error });
    const clip = (ctx.store as { getClip: (id: string) => Clip }).getClip(target.id);
    const job = useCutoutJobs.getState().jobs[clip.id];
    if (op === "cancel") {
      job?.cancel();
      return { ok: true, note: job ? "stopped" : "nothing was running" };
    }
    if (op === "off") {
      const was = backgroundRemovalOf(clip.id);
      if (!was?.enabled) return { ok: true, note: "it was not on" };
      setBackgroundRemoval(clip.id, { enabled: false });
      return { ok: true, note: "the background shows again; on brings the cutout back at once" };
    }
    const picture = imageMediaId ? useProjectStore.getState().getMediaItem(imageMediaId) : undefined;
    if (imageMediaId && picture?.type !== "image") return fail(`imageMediaId: no picture "${imageMediaId}" in the media library`);
    if (background === "image" && !imageMediaId && !backgroundRemovalOf(clip.id)?.backgroundImageId) return fail("imageMediaId: required for background image");
    if (frontOfTrackId) {
      if (inFront === false) return fail("frontOfTrackId: only with inFront true");
      const over = useProjectStore.getState().project.timeline.tracks.filter((t) => t.type === "text" || t.type === "graphics");
      if (!over.some((t) => t.id === frontOfTrackId)) return fail(`frontOfTrackId: no text or graphics track "${frontOfTrackId}". There are: ${over.map((t) => `${t.id} (${t.name})`).join(", ") || "none"}`);
    }

    const look: CutoutLook = Object.fromEntries(Object.entries({
      mode: background ?? (imageMediaId ? "image" : color ? "color" : blur !== undefined ? "blur" : (inFront || frontOfTrackId) && !backgroundRemovalOf(clip.id) ? "original" : undefined),
      blurAmount: blur === undefined ? undefined : blur * 50, backgroundColor: color, backgroundImageId: imageMediaId,
      edgeBlur: edgeSoftness === undefined ? undefined : edgeSoftness * 10, threshold: edgeCut,
      inFront: frontOfTrackId ?? inFront,
    }).filter(([, v]) => v !== undefined));

    const first = await firstUse();
    if (op === "estimate" && first) return { ok: true, note: `${first} How long the clip takes is known after that` };
    let time = 0;
    const confirm = (seconds: number) => { time = seconds; return op !== "estimate"; };
    try {
      const now = backgroundRemovalOf(clip.id);
      const again = now?.notes.some((n) => /again/i.test(n));
      if (now && !again && op === "on") {
        setBackgroundRemoval(clip.id, { ...look, enabled: true });
        return { ok: true, note: result(clip.id) };
      }
      const done = await within(removeBackground(clip.id, { look, confirm }));
      if (done === LATE) return { ok: true, pending: true, note: `${first ? `${first} ` : ""}cutting out the subject${time ? `, ${inWords(time)} in all` : ""}. It shows when it is done; read the clip for the progress` };
      return { ok: true, note: result(clip.id) };
    } catch (error) {
      if (op === "estimate" && time) return { ok: true, note: `${inWords(time)} on this computer` };
      return fail(error instanceof Error ? error.message : String(error));
    }
  },

  read: (target) => say(target.id),
};
