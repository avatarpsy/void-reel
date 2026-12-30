/** How a cut out subject is painted, given its matte. Video editor and picture editor share it. */
import { applyMasks, type MaskParams } from "./picture-effects";

/** "original": the clip keeps its own background, for a subject in front of titles. */
export type CutoutMode = "original" | "transparent" | "blur" | "color" | "image";

export interface CutoutParams {
  /** Media item with the matte. */
  matteId: string;
  mode: CutoutMode;
  /** Pixels at a frame whose shorter side is 1080. */
  blurAmount: number;
  backgroundColor: string;
  /** Media item that stands behind the subject in mode "image". */
  backgroundImageId?: string;
  /** Softens the edge, 0..10. */
  edgeBlur: number;
  /** 0..1. 0.5 is the edge as found, more cuts closer, less keeps more. */
  threshold: number;
  /** The subject stands in front of the titles and graphics: all of them, or those of one track (`paintOrder`). */
  inFront?: boolean | string;
}

export const CUTOUT_DEFAULTS = { mode: "transparent" as CutoutMode, blurAmount: 15, backgroundColor: "#00ff00", edgeBlur: 0, threshold: 0.5 };

/**
 * The picture without its background. The clip's masks choose the subject here,
 * so a new background is not cut by them.
 */
export function paintCutout(
  picture: ImageBitmap | OffscreenCanvas,
  matte: CanvasImageSource,
  params: Partial<CutoutParams>,
  masks: MaskParams[] = [],
  behind?: ImageBitmap | null,
): OffscreenCanvas {
  const { width, height } = picture;
  const { mode, blurAmount, backgroundColor, edgeBlur, threshold } = { ...CUTOUT_DEFAULTS, ...params };
  const unit = Math.min(width, height) / 1080;

  const subject = shaded(picture, matte, edgeBlur * unit, threshold);
  if (masks.length) applyMasks(subject, width, height, masks);
  const kept = masks.findIndex((m) => m.keep);
  if (kept >= 0) {
    const back = new OffscreenCanvas(width, height).getContext("2d")!;
    back.drawImage(picture, 0, 0);
    applyMasks(back, width, height, [{ ...masks[kept], keep: false, inverted: false }, ...masks.slice(kept + 1).filter((m) => m.inverted || m.keep)]);
    subject.drawImage(back.canvas, 0, 0);
  }
  if (mode === "transparent") return subject.canvas;

  const out = new OffscreenCanvas(width, height).getContext("2d")!;
  if (mode === "color") {
    out.fillStyle = backgroundColor;
    out.fillRect(0, 0, width, height);
  } else if (mode === "image") {
    if (behind) {
      const s = Math.max(width / behind.width, height / behind.height);
      out.drawImage(behind, (width - behind.width * s) / 2, (height - behind.height * s) / 2, behind.width * s, behind.height * s);
    } else out.drawImage(picture, 0, 0);
  } else {
    // The subject is taken out before the blur, or its colours glow around it;
    // drawn over itself a few times, what is left closes the hole.
    const hole = new OffscreenCanvas(width, height).getContext("2d")!;
    hole.drawImage(picture, 0, 0);
    hole.globalCompositeOperation = "destination-out";
    for (let i = 0; i < 3; i++) hole.drawImage(subject.canvas, 0, 0);
    out.filter = `blur(${blurAmount * unit}px)`;
    out.drawImage(picture, 0, 0);
    const soft = new OffscreenCanvas(width, height).getContext("2d")!;
    soft.filter = out.filter;
    soft.drawImage(hole.canvas, 0, 0);
    soft.filter = "none";
    for (let i = 0; i < 5; i++) soft.drawImage(soft.canvas, 0, 0);
    out.filter = "none";
    out.drawImage(soft.canvas, 0, 0);
  }
  out.drawImage(subject.canvas, 0, 0);
  return out.canvas;
}

const VERTEX = `#version 300 es
out vec2 at;
void main() {
  at = vec2(gl_VertexID == 1 ? 2. : 0., gl_VertexID == 2 ? 2. : 0.);
  gl_Position = vec4(at.x * 2. - 1., 1. - at.y * 2., 0., 1.);
}`;

/** A half covered pixel holds some of the old background's colour. It takes the colour of the solid subject beside it instead. */
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
out vec4 result;
uniform sampler2D picture, matte;
uniform vec2 pixel;
uniform float reach, soft, low, high;
float cover(vec2 p) { return clamp((texture(matte, p).r - .02) / .96, 0., 1.); }
vec2 spot(int i, int n) { float r = sqrt((float(i) + .5) / float(n)), t = float(i) * 2.399963; return vec2(cos(t), sin(t)) * r; }
void main() {
  float a = cover(at);
  if (soft > 0.) {
    float sum = a;
    for (int i = 0; i < 16; i++) sum += cover(at + spot(i, 16) * soft * pixel);
    a = sum / 17.;
  }
  a = clamp((a - low) / (high - low), 0., 1.);
  vec4 own = texture(picture, at);
  if (a > 0. && a < 1.) {
    vec4 sum = vec4(0.);
    float weight = 0.;
    for (int i = 0; i < 32; i++) {
      vec2 p = at + spot(i, 32) * reach * pixel;
      float w = smoothstep(.9, 1., cover(p));
      sum += texture(picture, p) * w;
      weight += w;
    }
    if (weight > 0.) own = mix(own, sum / weight, min(1., weight / 6.) * (1. - a));
  }
  result = own * a;
}`;

type Shader = { gl: WebGL2RenderingContext; canvas: OffscreenCanvas; at: (name: string) => WebGLUniformLocation | null };
let shader: Shader | null = null;

function openShader(): Shader {
  if (shader && !shader.gl.isContextLost()) return shader;
  const canvas = new OffscreenCanvas(1, 1);
  const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, antialias: false });
  if (!gl) throw new Error("no WebGL2 for the cutout");
  const program = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const part = gl.createShader(type)!;
    gl.shaderSource(part, text);
    gl.compileShader(part);
    gl.attachShader(program, part);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`cutout shader: ${gl.getProgramInfoLog(program)}`);
  gl.useProgram(program);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  for (const unit of [0, 1]) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    for (const size of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, size, gl.LINEAR);
  }
  gl.uniform1i(gl.getUniformLocation(program, "matte"), 1);
  return (shader = { gl, canvas, at: (name) => gl.getUniformLocation(program, name) });
}

/** Runs in one go, so clips drawn side by side can share the one canvas. */
function shaded(picture: ImageBitmap | OffscreenCanvas, matte: CanvasImageSource, soft: number, threshold: number): OffscreenCanvasRenderingContext2D {
  const { gl, canvas, at } = openShader();
  const { width, height } = picture;
  if (canvas.width !== width || canvas.height !== height) [canvas.width, canvas.height] = [width, height];
  gl.viewport(0, 0, width, height);
  for (const [unit, image] of [picture, matte].entries()) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image as TexImageSource);
  }
  const shift = (threshold - 0.5) * 1.8;
  gl.uniform2f(at("pixel"), 1 / width, 1 / height);
  gl.uniform1f(at("reach"), Math.max(2, Math.min(width, height) / 110));
  gl.uniform1f(at("soft"), soft);
  gl.uniform1f(at("low"), Math.max(0, shift));
  gl.uniform1f(at("high"), Math.min(1, 1 + shift));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const out = new OffscreenCanvas(width, height).getContext("2d")!;
  out.drawImage(canvas, 0, 0);
  return out;
}
