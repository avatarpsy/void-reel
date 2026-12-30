/** Everything heavy, away from the page: decode, model, clean-up, encode. */
import * as ort from "onnxruntime-web/webgpu";
import { ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, CanvasSource, Input, Mp4OutputFormat, Output, WebMOutputFormat, getFirstEncodableVideoCodec } from "mediabunny";
import { applyMasks, maskAt, type MaskParams } from "@openreel/core/video/picture-effects";
import { MODEL, loadModel } from "./model";
import { Steady, jumpBetween, sight, tidy, type MatteFrame } from "./matte";
import type { CutoutSight } from "@openreel/core/types/project";
import type { CutoutAnswer, CutoutRequest } from "./index";

/** Room around the chosen part, so the model sees what it is cut from. */
const MARGIN = 0.15;
/** Largest side of a kept matte. */
const MATTE_SIDE = 1920;
/** Share of the subject that changes under a still picture: from here it is worth a look, */
const JUMP = 0.05;
/** and from here it is another subject. */
const SWAP = 0.25;

const say = (answer: CutoutAnswer, move: Transferable[] = []) => (self as unknown as Worker).postMessage(answer, move);
const canvas = (w: number, h: number) => new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true })!;

async function openModel(url: string, video: boolean): Promise<ort.InferenceSession> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(o: object): Promise<{ features: Set<string>; isFallbackAdapter?: boolean; info?: { isFallbackAdapter?: boolean } } | null> } }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  const card = !!adapter && !adapter.isFallbackAdapter && !adapter.info?.isFallbackAdapter && adapter.features.has("shader-f16");
  if (video && !card) {
    throw new Error("Background removal on video needs a graphics card that this browser can use, and it found none here. It works on single pictures; for video use Chrome or the Voidspace app on a computer with a graphics card.");
  }
  const bytes = await loadModel(url, (done) => say({ type: "progress", step: "download", done }));
  say({ type: "progress", step: "prepare", done: 0 });
  ort.env.logLevel = "error";
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, navigator.hardwareConcurrency >> 1)) : 1;
  ort.env.webgpu.powerPreference = "high-performance";
  return ort.InferenceSession.create(bytes, { executionProviders: [card ? "webgpu" : "wasm"] });
}

const square = canvas(MODEL.side, MODEL.side);
const MEAN = [0.485, 0.456, 0.406], SPREAD = [0.229, 0.224, 0.225];

type Box = { x: number; y: number; w: number; h: number };

/** The matte of one box of a picture, drawn into `onto` at the same place. */
async function matteOf(session: ort.InferenceSession, picture: CanvasImageSource, box: Box, onto: OffscreenCanvasRenderingContext2D): Promise<Uint8Array> {
  const N = MODEL.side, size = N * N, { width, height } = onto.canvas;
  square.imageSmoothingQuality = "high";
  square.fillRect(0, 0, N, N);
  square.drawImage(picture, box.x, box.y, box.w, box.h, 0, 0, N, N);
  const pixels = square.getImageData(0, 0, N, N);
  const x = new Float32Array(size * 3);
  for (let p = 0; p < size; p++) for (let c = 0; c < 3; c++) x[c * size + p] = (pixels.data[p * 4 + c] / 255 - MEAN[c]) / SPREAD[c];
  const input = new ort.Tensor("float32", x, [1, 3, N, N]);
  const { output_image: output } = await session.run({ input_image: input });
  const y = (await output.getData()) as Float32Array;
  for (let p = 0; p < size; p++) {
    pixels.data[p * 4] = pixels.data[p * 4 + 1] = pixels.data[p * 4 + 2] = 255 / (1 + Math.exp(-y[p])) + 0.5;
    pixels.data[p * 4 + 3] = 255;
  }
  output.dispose();
  square.putImageData(pixels, 0, 0);
  onto.fillRect(0, 0, width, height);
  onto.imageSmoothingQuality = "high";
  onto.drawImage(square.canvas, box.x, box.y, box.w, box.h);
  return red(onto);
}

function red(g: OffscreenCanvasRenderingContext2D): Uint8Array {
  const { data } = g.getImageData(0, 0, g.canvas.width, g.canvas.height);
  const out = new Uint8Array(data.length / 4);
  for (let p = 0; p < out.length; p++) out[p] = data[p * 4];
  return out;
}

/** What the masks choose, as bytes, and the box around it. Null when it is outside the picture. */
function choose(masks: MaskParams[], g: OffscreenCanvasRenderingContext2D, time: number): { box: Box; chosen: Uint8Array } | null {
  const { width: W, height: H } = g.canvas;
  g.globalCompositeOperation = "source-over";
  g.fillStyle = "#fff";
  g.fillRect(0, 0, W, H);
  applyMasks(g, W, H, masks.map((m) => maskAt(m, time)));
  g.globalCompositeOperation = "destination-over";
  g.fillStyle = "#000";
  g.fillRect(0, 0, W, H);
  const chosen = red(g);
  let left = W, top = H, right = -1, bottom = -1;
  for (let p = 0, y = 0; y < H; y++) {
    for (let x = 0; x < W; x++, p++) {
      if (chosen[p] < 8) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  const w = right - left + 1, h = bottom - top + 1;
  if (w < 8 || h < 8) return null;
  const x0 = Math.max(0, left - w * MARGIN), y0 = Math.max(0, top - h * MARGIN);
  return { chosen, box: { x: x0, y: y0, w: Math.min(W, right + 1 + w * MARGIN) - x0, h: Math.min(H, bottom + 1 + h * MARGIN) - y0 } };
}

async function cutPicture(request: CutoutRequest & { kind: "picture" }): Promise<void> {
  const session = await openModel(request.model, false);
  const { picture, masks } = request;
  const { width: w, height: h } = picture;
  const g = canvas(w, h);
  const part = masks.length ? choose(masks, g, 0) : { box: { x: 0, y: 0, w, h }, chosen: undefined };
  if (!part) throw new Error("The mask is outside the picture. Put it around the subject.");
  say({ type: "progress", step: "cut", done: 0 });
  const alpha = await matteOf(session, picture, part.box, canvas(w, h));
  tidy(alpha, w, h, part.chosen);
  const image = new ImageData(w, h);
  let kept = 0;
  for (let p = 0; p < alpha.length; p++) {
    image.data[p * 4] = image.data[p * 4 + 1] = image.data[p * 4 + 2] = alpha[p];
    image.data[p * 4 + 3] = 255;
    if (part.chosen && part.chosen[p] < 128) alpha[p] = 0;
    else if (alpha[p] > 127) kept++;
  }
  g.putImageData(image, 0, 0);
  say({ type: "done", matte: await g.canvas.convertToBlob({ type: "image/png" }), from: 0, to: 0, kept: kept / alpha.length, jumps: [], empty: [], seen: [{ time: 0, ...sight(alpha, w, h) }] });
}

async function cutVideo(request: CutoutRequest & { kind: "video" }, goAhead: Promise<void>): Promise<void> {
  const { masks, from, to } = request;
  const track = await new Input({ source: new BlobSource(request.video), formats: ALL_FORMATS }).getPrimaryVideoTrack();
  if (!track || !(await track.canDecode())) throw new Error("This browser cannot read the video.");
  const scale = Math.min(1, MATTE_SIDE / Math.max(track.displayWidth, track.displayHeight));
  const w = Math.round((track.displayWidth * scale) / 2) * 2, h = Math.round((track.displayHeight * scale) / 2) * 2;
  const codec = await getFirstEncodableVideoCodec(["avc", "vp9", "vp8"], { width: w, height: h });
  if (!codec) throw new Error("This browser cannot save the cutout: it has no video encoder.");
  const session = await openModel(request.model, true);

  const steady = new Steady(w, h);
  const small = canvas(steady.sw, steady.sh), region = canvas(w, h), onto = canvas(w, h);
  const target = new BufferTarget();
  const output = new Output({ format: codec === "avc" ? new Mp4OutputFormat({ fastStart: "in-memory" }) : new WebMOutputFormat(), target });
  const page = canvas(w, h);
  const source = new CanvasSource(page.canvas, { codec, bitrate: Math.round((w * h * 6e6) / (1080 * 1920)), keyFrameInterval: 1 });
  output.addVideoTrack(source);
  await output.start();

  const image = new ImageData(w, h);
  const chosenAt = new Map<number, Uint8Array>();
  const empty: number[] = [], jumps: number[] = [], seen: CutoutSight[] = [];
  let start: number | null = null, before: MatteFrame | null = null, kept = 0, frames = 0, end = from;
  const finish = async (frame: MatteFrame, duration: number) => {
    const chosen = chosenAt.get(frame.time);
    chosenAt.delete(frame.time);
    let solid = 0;
    for (let p = 0; p < frame.alpha.length; p++) {
      const o = p * 4;
      image.data[o] = image.data[o + 1] = image.data[o + 2] = frame.alpha[p];
      image.data[o + 3] = 255;
      if (chosen && chosen[p] < 128) frame.alpha[p] = 0;
      else if (frame.alpha[p] > 127) solid++;
    }
    page.putImageData(image, 0, 0);
    await source.add(frame.time - start!, duration);
    kept += solid / frame.alpha.length;
    frames++;
    end = frame.time + duration;
    if (solid < frame.alpha.length * 0.001) empty.push(frame.time);
    else if (!seen.length || frame.time >= seen[seen.length - 1].time + 1) seen.push({ time: frame.time, ...sight(frame.alpha, w, h) });
    const jump = before ? jumpBetween(before, frame, w, h, steady.sw, steady.sh) : 0;
    if (jump > JUMP) {
      jumps.push(frame.time);
      if (jump > SWAP && !masks.length) {
        throw new Error(`There is more than one subject in the picture, and at ${frame.time.toFixed(1)} s of the footage the cutout went from one to another. Put a mask around the one to keep, then run it again.`);
      }
    }
    before = frame;
  };

  let took = 0;
  let duration = 1 / 30;
  for await (const shot of new CanvasSink(track, { width: w, height: h, fit: "fill", poolSize: 1 }).canvases(from, to)) {
    const began = performance.now();
    start ??= shot.timestamp;
    duration = shot.duration || duration;
    const part = masks.length ? choose(masks, region, shot.timestamp) : { box: { x: 0, y: 0, w, h }, chosen: undefined };
    let alpha: Uint8Array;
    if (part) {
      alpha = await matteOf(session, shot.canvas as OffscreenCanvas, part.box, onto);
      tidy(alpha, w, h, part.chosen);
      if (part.chosen) chosenAt.set(shot.timestamp, part.chosen);
    } else alpha = new Uint8Array(w * h);
    small.drawImage(shot.canvas as OffscreenCanvas, 0, 0, steady.sw, steady.sh);
    const done = steady.push({ time: shot.timestamp, alpha, small: small.getImageData(0, 0, steady.sw, steady.sh).data });
    if (done) await finish(done, duration);
    took++;
    if (took === 2) {
      // The first frame also compiles the model for this card; the second is the pace.
      say({ type: "estimate", seconds: ((to - from) / duration) * ((performance.now() - began) / 1000) });
      await goAhead;
    }
    say({ type: "progress", step: "cut", done: Math.min(1, (shot.timestamp - from) / Math.max(1e-3, to - from)) });
  }
  for (const last of steady.rest()) await finish(last, duration);
  if (!frames) throw new Error("There is no picture in this part of the video.");
  await output.finalize();
  if (empty.length === frames) throw new Error(masks.length ? "No subject was found inside the mask." : "No subject was found in the picture. Put a mask around what to keep, then run it again.");
  say({ type: "done", matte: new Blob([target.buffer!], { type: codec === "avc" ? "video/mp4" : "video/webm" }), from: start!, to: end, kept: kept / frames, jumps, empty, seen });
}

let start: () => void;
const goAhead = new Promise<void>((resolve) => { start = resolve; });
// In a build the runtime is part of this file, and starts this file again for
// each of its own threads. Those listen to the runtime, not to us.
if (!self.name.startsWith("em-pthread")) self.onmessage = ({ data }: MessageEvent<CutoutRequest | { kind: "go" }>) => {
  if (data.kind === "go") return start();
  (data.kind === "video" ? cutVideo(data, goAhead) : cutPicture(data)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const plain = /^(There is|The |This |No |Background)/.test(message);
    console.error("[cutout]", error);
    say({ type: "failed", message: plain ? message : `The cutout could not be made on this computer. Its graphics card may not have enough free memory (about 4 GB is needed). (${message.slice(0, 160)})` });
  });
};
