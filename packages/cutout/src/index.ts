/**
 * Cuts the subject out of a video or a picture, on the person's own device.
 * One worker does one job and is ended with it, which also gives the graphics
 * memory back; cancelling ends it at once.
 */
import type { MaskParams } from "@openreel/core/video/picture-effects";
import type { CutoutBox, CutoutSight } from "@openreel/core/types/project";
import { MODEL, modelHere } from "./model";

export { MODEL } from "./model";

export type CutoutStep = "download" | "prepare" | "cut";

export interface Cutout {
  /** The subject in white on black: an MP4 or WebM for a video, a PNG for a picture. */
  matte: Blob;
  /** Source seconds the matte covers; its own time 0 is `from`. */
  from: number;
  to: number;
  /** Share of the picture that is kept, 0..1. */
  kept: number;
  /** Source seconds where the subject changed at once. */
  jumps: number[];
  /** Source seconds of the frames where no subject was found. */
  empty: number[];
  /** What is kept, once a second. */
  seen: CutoutSight[];
}

export type CutoutRequest =
  | { kind: "video"; model: string; video: Blob; from: number; to: number; masks: MaskParams[] }
  | { kind: "picture"; model: string; picture: ImageBitmap; masks: MaskParams[] };

export type CutoutAnswer =
  | { type: "progress"; step: CutoutStep; done: number }
  | { type: "estimate"; seconds: number }
  | { type: "failed"; message: string }
  | ({ type: "done" } & Cutout);

export interface CutoutOptions {
  /** Around the subject to keep; several add up, inverted ones cut away. `motion` counts source seconds. */
  masks?: MaskParams[];
  onProgress?: (step: CutoutStep, done: number) => void;
  /** After two frames: how long the whole clip takes here. False stops it. */
  confirm?: (seconds: number) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

export class CutoutCancelled extends Error {
  constructor() { super("Cancelled"); }
}

/** Two at once would need twice the graphics memory. */
let line: Promise<unknown> = Promise.resolve();

function run(request: CutoutRequest, { onProgress, confirm, signal }: CutoutOptions, move: Transferable[]): Promise<Cutout> {
  const job = line.then(() => new Promise<Cutout>((resolve, reject) => {
    if (signal?.aborted) return reject(new CutoutCancelled());
    const worker = new Worker(new URL("./cutout.worker.ts", import.meta.url), { type: "module" });
    const end = (then: () => void) => {
      worker.terminate();
      signal?.removeEventListener("abort", cancel);
      then();
    };
    const cancel = () => end(() => reject(new CutoutCancelled()));
    signal?.addEventListener("abort", cancel);
    worker.onerror = (e) => end(() => reject(new Error(e.message || "Background removal could not start.")));
    worker.onmessage = async ({ data }: MessageEvent<CutoutAnswer>) => {
      if (data.type === "progress") onProgress?.(data.step, data.done);
      else if (data.type === "failed") end(() => reject(new Error(data.message)));
      else if (data.type === "done") end(() => resolve(data));
      else if (!confirm || (await confirm(data.seconds))) worker.postMessage({ kind: "go" });
      else cancel();
    };
    worker.postMessage(request, move);
  }));
  line = job.catch(() => {});
  return job;
}

const modelUrl = (base: string) => `${base}models/${MODEL.file}`;

/** Whether this device has the model already; the first use downloads `MODEL.firstUse`. */
export const cutoutIsHere = (base: string) => modelHere(modelUrl(base));

const at = (b: CutoutBox) => `x ${b.x.toFixed(2)}, y ${b.y.toFixed(2)}, width ${b.width.toFixed(2)}, height ${b.height.toFixed(2)}`;

/** The parts that are kept, by place, so a frame can be checked against it. */
export function partsInWords({ parts }: Pick<CutoutSight, "parts">): string {
  if (!parts.length) return "nothing";
  return `${parts.length === 1 ? "one part" : `${parts.length} separate parts`} at ${parts.slice(0, 4).map(at).join(" and at ")}`;
}

export const holeInWords = (hole: CutoutBox) =>
  `There is a closed hole in the subject at ${at(hole)}. A gap you can see through is right; a dark screen or panel is not: bring that area back with keep.`;

export function cutOutVideo(base: string, video: Blob, from: number, to: number, options: CutoutOptions = {}): Promise<Cutout> {
  return run({ kind: "video", model: modelUrl(base), video, from, to, masks: options.masks ?? [] }, options, []);
}

/** Takes over `picture`. */
export function cutOutPicture(base: string, picture: ImageBitmap, options: CutoutOptions = {}): Promise<Cutout> {
  return run({ kind: "picture", model: modelUrl(base), picture, masks: options.masks ?? [] }, options, [picture]);
}
