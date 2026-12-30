/**
 * Background removal on a clip. The Inspector panel and the agent's surface
 * both come through here. The cutting itself (package `cutout`) runs once for
 * the part of the footage a clip shows; its matte is a media item of the
 * project, so save, reload, export, split, trim, speed and copies all use it.
 */
import { create } from "zustand";
import { CUTOUT_DEFAULTS, MASK_DEFAULTS, coversMoment, isAdjustmentClip, maskAt, setCutoutMedia, type Clip, type CutoutParams, type CutoutRecord, type MaskParams, type MediaItem } from "@openreel/core";
import { CutoutCancelled, MODEL, cutOutPicture, cutOutVideo, cutoutIsHere, holeInWords, partsInWords, type Cutout } from "@openreel/cutout";
import { useProjectStore } from "../stores/project-store";
import { asUndoStep } from "./clip-engine-state";
import { fetchMediaBytes } from "./media-fetch-scheduler";
import { MaterializeError, materializeProjectMedia } from "./materialize-media";
import { useProcessingStore } from "./processing-manager";

const store = () => useProjectStore.getState();
const media = (id?: string) => store().project.mediaLibrary.items.find((m) => m.id === id);

setCutoutMedia((id) => {
  const item = media(id);
  return item ? { item, bytes: () => fetchMediaBytes(item) } : null;
});

const effectOf = (clipId: string) => store().getVideoEffects(clipId).find((e) => e.type === "cutout");
const masksOf = (clipId: string): MaskParams[] =>
  store().getVideoEffects(clipId).filter((e) => e.type === "mask" && e.enabled !== false).map((e) => ({ ...MASK_DEFAULTS, ...(e.params as Partial<MaskParams>) }));

/** The masks that choose the subject. One that only brings an area back needs no new matte. */
const choosing = (clipId: string) => masksOf(clipId).filter((m) => !m.keep);
/** What decides the matte about them: where they are, not how soft. */
const maskKey = (clipId: string) =>
  JSON.stringify(choosing(clipId).map(({ shape, x, y, width, height, rotation, points, expansion, inverted, motion }) => [shape, x, y, width, height, rotation, points, expansion, inverted, motion]));

export type BackgroundRemoval = CutoutParams & {
  enabled: boolean;
  /** Everything found, for the agent. Clip seconds. */
  notes: string[];
  /** The first thing a person should check, in at most two short sentences. Empty when all is well. */
  advice: string;
  /** The cutout is missing or no longer fits the clip or its masks. */
  again: boolean;
  kept: number;
  /** The kept parts by place and clip second, a line for each time their number changes. */
  parts: string;
};

const seconds = (times: readonly number[]) => {
  const groups: Array<[number, number]> = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const last = groups[groups.length - 1];
    if (last && t - last[1] < 0.3) last[1] = t;
    else groups.push([t, t]);
  }
  const say = groups.slice(0, 6).map(([a, b]) => (b - a < 0.15 ? `${a.toFixed(1)} s` : `${a.toFixed(1)} to ${b.toFixed(1)} s`));
  return say.join(", ") + (groups.length > 6 ? ` and ${groups.length - 6} more` : "");
};

/** "Check 2.8 s", at most two moments of them. */
const check = (times: readonly number[]) => `Check ${seconds(times).split(", ").slice(0, 2).map((t) => t.replace(/( s)? (to|and) .*/, " s")).join(" and ")}`;

/** When, on the clip, a moment of its footage shows. Null when it is trimmed away. */
const onClip = (clip: Clip, t: number) => {
  if (t < clip.inPoint - 1e-3 || t > clip.outPoint + 1e-3) return null;
  const part = (t - clip.inPoint) / Math.max(1e-6, clip.outPoint - clip.inPoint);
  return (clip.reversed ? 1 - part : part) * clip.duration;
};

/** The state of a clip's background removal in plain words, or null when it has none. */
export function backgroundRemovalOf(clipId: string): BackgroundRemoval | null {
  const effect = effectOf(clipId);
  const clip = store().getClip(clipId);
  if (!effect || !clip) return null;
  const params = { ...CUTOUT_DEFAULTS, ...(effect.params as Partial<CutoutParams>) } as CutoutParams;
  const item = media(params.matteId);
  const record = item?.metadata.cutout;
  const notes: string[] = [];
  const advice: string[] = [];
  let again = true;
  let parts = "";
  if (!record) notes.push("The saved cutout is missing on this device, so the background shows. Run it again."), advice.push("The cutout is not on this device, so the background shows. Run it again.");
  else {
    const shown = (times: readonly number[]) => times.map((t) => onClip(clip, t)).filter((t): t is number => t !== null);
    const covered = item!.type !== "video" || (coversMoment(record, clip.inPoint) && coversMoment(record, clip.outPoint));
    const follows = record.masks === maskKey(clipId);
    again = !covered || !follows;
    if (!covered) advice.push("Part of this clip is not cut out yet, so its background shows there. Run it again.");
    if (!follows) advice.push("The masks changed after the background was removed. Run it again.");
    const jumps = shown(record.jumps), empty = shown(record.empty);
    if (jumps.length) notes.push(`A part of the subject comes or goes at once at ${seconds(jumps)}. Look at these moments; a mask around the subject usually helps.`);
    if (empty.length) notes.push(`No subject was found at ${seconds(empty)}. The clip is empty there.`);
    if (empty.length) advice.push(`${check(empty)}: nothing was found to keep, so the clip is empty there. Drawing a mask around the person or product usually fixes it.`);
    if (jumps.length) advice.push(`${check(jumps)}: part of the person or product disappears for a moment. Drawing a mask around them usually fixes it.`);
    const sights = (record.seen ?? []).flatMap((s) => {
      const time = item!.type === "image" ? 0 : onClip(clip, s.time);
      return time === null ? [] : [{ ...s, at: time }];
    }).sort((a, b) => a.at - b.at);
    parts = sights.filter((s, i) => !i || s.parts.length !== sights[i - 1].parts.length).slice(0, 4).map((s) => `at ${s.at.toFixed(1)} s ${partsInWords(s)}`).join("; ");
    const back = masksOf(clipId).filter((m) => m.keep);
    const open = sights.map((s) => ({
      at: s.at,
      hole: s.holes.find((h) => !back.some((m) => {
        const k = maskAt(m, s.time);
        return Math.abs(h.x - k.x) < k.width / 2 && Math.abs(h.y - k.y) < k.height / 2;
      })),
    })).filter((s) => s.hole);
    if (open.length) advice.push(`${item!.type === "video" ? `${check(open.map((s) => s.at))}: there` : "There"} is a see-through gap inside the person or product. If it should be solid, put a mask on it and turn on Keep area.`);
    if (open.length) notes.push(`${holeInWords(open[0].hole!)} Seen at ${seconds(open.map((s) => s.at))}.`);
    if (!covered) notes.push("The clip now shows footage that was not cut out yet. Its background shows there until you run it again.");
    if (!follows) notes.push("The masks changed after the cutout was made. Run it again so it follows them.");
  }
  const why = useCutoutJobs.getState().onlyHere[params.matteId!];
  if (why) {
    const said = `The cutout is on this computer only, so on another device the background shows. ${why}`;
    notes.push(said);
    advice.push(said);
  }
  return { ...params, enabled: effect.enabled !== false, notes, advice: advice[0] ?? "", again, kept: record?.kept ?? 0, parts };
}

export type CutoutLook = Partial<Omit<CutoutParams, "matteId">> & { enabled?: boolean };

/** Changes how the cutout looks. It never runs the model. */
export function setBackgroundRemoval(clipId: string, { enabled, ...look }: CutoutLook): boolean {
  const effect = effectOf(clipId);
  if (!effect) return false;
  if (Object.keys(look).length) store().updateVideoEffect(clipId, effect.id, look);
  if (enabled !== undefined && enabled !== (effect.enabled !== false)) store().toggleVideoEffect(clipId, effect.id, enabled);
  return true;
}

// ── Running it ─────────────────────────────────────────────────────────────

export interface CutoutJob {
  /** "ask": it has measured this computer and waits for a yes. */
  state: "running" | "ask";
  text: string;
  done: number;
  seconds?: number;
  answer?: (go: boolean) => void;
  cancel: () => void;
}

/** What is being cut out now, by clip, and why a matte could not be saved online, by its media id. */
export const useCutoutJobs = create<{ jobs: Record<string, CutoutJob>; onlyHere: Record<string, string> }>(() => ({ jobs: {}, onlyHere: {} }));
const running = new Map<string, Promise<string>>();

const setJob = (clipId: string, patch: Partial<CutoutJob> | null) =>
  useCutoutJobs.setState(({ jobs }) => {
    const { [clipId]: job, ...rest } = jobs;
    return { jobs: patch ? { ...rest, [clipId]: { ...job, ...patch } as CutoutJob } : rest };
  });

export const inWords = (s: number) => (s < 90 ? `about ${Math.max(5, Math.round(s / 5) * 5)} seconds` : `about ${Math.round(s / 60)} minutes`);

const STEPS = { download: `Getting the model (${MODEL.firstUse}, once per device)`, prepare: "Starting the model", cut: "Cutting out the subject" } as const;

/** What the first run costs this device, or nothing once it has the model. */
export const firstUse = async (): Promise<string> =>
  (await cutoutIsHere(import.meta.env.BASE_URL)) ? "" : `The first use downloads ${MODEL.firstUse}, once per device.`;

/** Why this clip cannot have its background removed, or null. */
function refusal(clip: Clip | undefined, item: MediaItem | undefined): string | null {
  if (!clip) return "The clip is gone.";
  if (isAdjustmentClip(clip) || !item) return "This clip has no footage of its own. Open it and remove the background on the clips inside.";
  return item.type === "video" || item.type === "image" ? null : "Background removal works on video and pictures.";
}

/** A matte the project already has that fits this clip: a copy, or a second go after an undo. */
function madeBefore(clip: Clip, masks: string): MediaItem | undefined {
  return store().project.mediaLibrary.items.find(({ type, metadata: { cutout: c } = {} as MediaItem["metadata"] }) =>
    c && c.of === clip.mediaId && c.masks === masks && (type === "image" || (coversMoment(c, clip.inPoint) && coversMoment(c, clip.outPoint))));
}

const putOn = (clipId: string, matteId: string, look: CutoutLook) =>
  asUndoStep(clipId, "Remove background", () => {
    const effect = effectOf(clipId);
    if (effect) setBackgroundRemoval(clipId, { ...look, enabled: true, matteId } as CutoutLook);
    else store().addVideoEffect(clipId, "cutout", { ...CUTOUT_DEFAULTS, ...look, matteId });
  }, true);

export interface RunOptions {
  /** Asked with the seconds it will take on this computer. Left out: the job asks through `useCutoutJobs`. */
  confirm?: (seconds: number) => boolean;
}

/** Cuts the clip out. Throws in plain words. */
export async function removeBackground(clipId: string, options: RunOptions & { look?: CutoutLook } = {}): Promise<void> {
  putOn(clipId, await matteFor(clipId, options), options.look ?? {});
}

/** The media item with the clip's matte. A second call while one runs waits for the same one. */
function matteFor(clipId: string, options: RunOptions): Promise<string> {
  const now = running.get(clipId);
  if (now) return now;
  const job = cut(clipId, options).finally(() => {
    running.delete(clipId);
    setJob(clipId, null);
  });
  running.set(clipId, job);
  return job;
}

async function cut(clipId: string, { confirm }: RunOptions): Promise<string> {
  const clip = store().getClip(clipId);
  const item = media(clip?.mediaId);
  const no = refusal(clip, item);
  if (no) throw new Error(no);
  const masks = choosing(clipId), key = maskKey(clipId);
  const ready = madeBefore(clip!, key);
  if (ready) return ready.id;

  const stop = new AbortController();
  const tasks = useProcessingStore.getState();
  const task = tasks.addTask(clipId, "background-removal");
  const say = (text: string, done: number) => {
    setJob(clipId, { state: "running", text, done, cancel: () => stop.abort() });
    tasks.updateTaskProgress(task, Math.round(done * 100), text);
  };
  try {
    say(STEPS.prepare, 0);
    const projectId = store().project.id;
    const bytes = await fetchMediaBytes(item!);
    if (!bytes) throw new Error("The footage could not be read.");
    const options = {
      masks, signal: stop.signal,
      onProgress: (step: keyof typeof STEPS, done: number) => say(STEPS[step], step === "prepare" ? 0 : done),
      confirm: (time: number) => confirm ? confirm(time) : new Promise<boolean>((answer) => {
        if (time < 15) return answer(true);
        setJob(clipId, { state: "ask", seconds: time, text: `This clip takes ${inWords(time)} on this computer.`, answer: (go) => { if (go) say(STEPS.cut, 0); answer(go); } });
      }),
    };
    const base = import.meta.env.BASE_URL;
    const result = item!.type === "image"
      ? await cutOutPicture(base, await createImageBitmap(bytes), options)
      : await cutOutVideo(base, bytes, clip!.inPoint, clip!.outPoint, options);
    if (store().project.id !== projectId || !store().getClip(clipId)) throw new CutoutCancelled();
    const matteId = await keep(item!, result, key);
    tasks.completeTask(task);
    return matteId;
  } catch (error) {
    if (error instanceof CutoutCancelled) tasks.removeTask(task);
    else tasks.failTask(task, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Puts the matte among the project's media, where it is saved like any other file. */
async function keep(of: MediaItem, { matte, ...found }: Cutout, masks: string): Promise<string> {
  const ext = matte.type.split("/")[1];
  const had = new Set(store().project.mediaLibrary.items.map((m) => m.id));
  const added = await store().importMedia(new File([matte], `Cutout of ${of.name.replace(/\.[^.]+$/, "")}.${ext}`, { type: matte.type }));
  const item = store().project.mediaLibrary.items.find((m) => !had.has(m.id));
  if (!added.success || !item) throw new Error("The cutout was made but could not be saved in the project.");
  const { from, to, kept, jumps, empty, seen } = found;
  const cutout: CutoutRecord = { of: of.id, from, to, kept, jumps, empty, seen, masks };
  useProjectStore.setState((s) => ({
    project: {
      ...s.project,
      mediaLibrary: { ...s.project.mediaLibrary, items: s.project.mediaLibrary.items.map((m) => (m.id === item.id ? { ...m, category: "Cutouts", metadata: { ...m.metadata, cutout } } : m)) },
      modifiedAt: Date.now(),
    },
  }));
  // Footage that opens on the person's other devices needs its cutout there too.
  if (of.originalUrl) void materializeProjectMedia(item.id, { madeHere: true }).catch((error) => {
    console.warn("[cutout] kept on this device only:", error);
    const why = error instanceof MaterializeError ? error.message : "It could not be saved online.";
    useCutoutJobs.setState(({ onlyHere }) => ({ onlyHere: { ...onlyHere, [item.id]: why } }));
  });
  return item.id;
}
