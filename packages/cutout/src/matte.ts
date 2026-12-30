/**
 * What happens to the model's mattes between frames. A matte is one byte a
 * pixel, 255 = subject.
 */

import type { CutoutBox, CutoutSight } from "@openreel/core/types/project";

/** Longest side of the small pictures `Steady` compares. */
export const SMALL_SIDE = 640;
/** Frames on each side that `Steady` looks at, so it answers this many late. */
const REACH = 2;

/**
 * Drops what is not the subject: a piece stays when it has a solid part of at
 * least 5% of the largest one. `chosen` is where to look for the subject.
 */
export function tidy(a: Uint8Array, w: number, h: number, chosen?: Uint8Array): void {
  const FAINT = 25, SOLID = 127;
  const label = new Int32Array(a.length);
  const parent = [0];
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  for (let p = 0, y = 0; y < h; y++) {
    for (let x = 0; x < w; x++, p++) {
      if (a[p] <= FAINT) continue;
      let l = 0;
      const join = (q: number) => {
        const m = label[q];
        if (!m) return;
        if (!l) l = root(m);
        else if (l !== m) {
          const r = root(m);
          if (r < l) l = parent[l] = r;
          else parent[r] = l;
        }
      };
      if (x) join(p - 1);
      if (y) {
        if (x) join(p - w - 1);
        join(p - w);
        if (x < w - 1) join(p - w + 1);
      }
      if (!l) parent.push((l = parent.length));
      label[p] = l;
    }
  }
  const solid = new Float64Array(parent.length);
  for (let p = 0; p < a.length; p++) if (a[p] > SOLID && (!chosen || chosen[p] > SOLID)) solid[root(label[p])]++;
  const least = Math.max(1, 0.05 * solid.reduce((m, v) => Math.max(m, v), 0));
  const keep = (p: number) => label[p] !== 0 && solid[root(label[p])] >= least;
  const drop: number[] = [];
  for (let p = 0, y = 0; y < h; y++) {
    for (let x = 0; x < w; x++, p++) {
      if (a[p] === 0 || keep(p)) continue;
      // The faintest rim of a kept piece is part of its soft edge.
      const rim = !label[p] && ((x > 0 && keep(p - 1)) || (x < w - 1 && keep(p + 1)) || (y > 0 && keep(p - w)) || (y < h - 1 && keep(p + w)));
      if (!rim) drop.push(p);
    }
  }
  for (const p of drop) a[p] = 0;
}

/** Longest side `sight` looks at. */
const LOOK = 256;

/** The separate parts of a matte, and the closed holes of at least 4% of the subject. */
export function sight(a: Uint8Array, w: number, h: number): Pick<CutoutSight, "parts" | "holes"> {
  const s = Math.min(1, LOOK / Math.max(w, h));
  const W = Math.max(1, Math.round(w * s)), H = Math.max(1, Math.round(h * s));
  // One subject pixel fills its cell, or the thin rim of a screen would leak.
  const solid = new Uint8Array(W * H);
  for (let p = 0, y = 0; y < h; y++) {
    const row = Math.min(H - 1, ((y * H) / h) | 0) * W;
    for (let x = 0; x < w; x++, p++) if (a[p] > 127) solid[row + Math.min(W - 1, ((x * W) / w) | 0)] = 1;
  }
  const subject = solid.reduce((n, v) => n + v, 0);
  const seen = new Uint8Array(W * H);
  const parts: Array<{ size: number; box: CutoutBox }> = [], holes: typeof parts = [];
  for (let from = 0; from < seen.length; from++) {
    if (seen[from]) continue;
    const kind = solid[from], stack = [from];
    let size = 0, left = W, right = 0, top = H, bottom = 0;
    seen[from] = 1;
    while (stack.length) {
      const p = stack.pop()!, x = p % W, y = (p / W) | 0;
      size++;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const [ok, q] of [[x > 0, p - 1], [x < W - 1, p + 1], [y > 0, p - W], [y < H - 1, p + W]] as const) {
        if (ok && !seen[q] && solid[q] === kind) { seen[q] = 1; stack.push(q); }
      }
    }
    const found = { size, box: { x: (left + right + 1) / 2 / W, y: (top + bottom + 1) / 2 / H, width: (right - left + 1) / W, height: (bottom - top + 1) / H } };
    if (kind) parts.push(found);
    else if (left > 0 && top > 0 && right < W - 1 && bottom < H - 1 && size >= 0.04 * subject) holes.push(found);
  }
  const boxes = (list: typeof parts, least: number) => list.filter((f) => f.size >= least).sort((x, y) => y.size - x.size).map((f) => f.box);
  return { parts: boxes(parts, Math.max(4, 0.01 * subject)), holes: boxes(holes, 0) };
}

export interface MatteFrame {
  time: number;
  alpha: Uint8Array;
  /** The picture itself, RGBA, `Steady.sw` by `Steady.sh`. */
  small: Uint8ClampedArray;
}

/** Where the picture stands still, a matte is the median of its neighbours: a mistake of a frame or two goes, a moving edge stays sharp. */
export class Steady {
  readonly sw: number;
  readonly sh: number;
  private frames: Array<MatteFrame & { low: Uint8Array; high: Uint8Array }> = [];
  private still = new Map<string, Uint8Array>();
  private count = 0;

  constructor(readonly w: number, readonly h: number) {
    const s = Math.min(1, SMALL_SIDE / Math.max(w, h));
    this.sw = Math.max(1, Math.round(w * s));
    this.sh = Math.max(1, Math.round(h * s));
  }

  /** Takes the next frame; gives back the one that is now finished, if any. */
  push(frame: MatteFrame): MatteFrame | null {
    this.frames.push({ ...frame, ...spread(frame.small, this.sw, this.sh) });
    const at = this.frames.length - 1 - REACH;
    if (at < 0) return null;
    const done = this.at(at);
    if (this.frames.length > 2 * REACH) {
      this.frames.shift();
      this.count++;
    }
    return done;
  }

  /** The frames still held back when the clip ends. */
  *rest(): Generator<MatteFrame> {
    for (let i = Math.max(0, this.frames.length - REACH); i < this.frames.length; i++) yield this.at(i);
  }

  private at(i: number): MatteFrame {
    const f = this.frames[i];
    if (i < REACH || i + REACH >= this.frames.length) return f;
    const { w, h, sw, sh } = this;
    const near = [-2, -1, 1, 2].map((d) => ({ alpha: this.frames[i + d].alpha, still: this.stillness(i, i + d) }));
    const out = f.alpha.slice();
    const v = new Uint8Array(5);
    for (let p = 0, y = 0; y < h; y++) {
      const row = Math.min(sh - 1, ((y * sh) / h) | 0) * sw;
      for (let x = 0; x < w; x++, p++) {
        const own = f.alpha[p];
        if (near[0].alpha[p] === own && near[1].alpha[p] === own && near[2].alpha[p] === own && near[3].alpha[p] === own) continue;
        const s = row + Math.min(sw - 1, ((x * sw) / w) | 0);
        v[4] = own;
        for (let k = 0; k < 4; k++) v[k] = near[k].still[s] ? near[k].alpha[p] : own;
        v.sort();
        out[p] = v[2];
      }
    }
    return { ...f, alpha: out };
  }

  /** 1 where frame `i` shows what frame `j` shows, give or take a small shift. */
  private stillness(i: number, j: number): Uint8Array {
    const [a, b] = [this.count + i, this.count + j];
    const key = `${a}:${b}`;
    let map = this.still.get(key);
    if (map) return map;
    const { small } = this.frames[i], { low, high } = this.frames[j];
    const { sw, sh } = this;
    const diff = new Uint8Array(sw * sh);
    for (let p = 0; p < diff.length; p++) {
      let worst = 0;
      for (let c = 0; c < 3; c++) {
        const s = small[p * 4 + c];
        worst = Math.max(worst, s - high[p * 3 + c], low[p * 3 + c] - s);
      }
      diff[p] = worst;
    }
    const sum = new Uint32Array((sw + 1) * (sh + 1));
    for (let y = 0; y < sh; y++) {
      let line = 0;
      for (let x = 0; x < sw; x++) {
        line += diff[y * sw + x];
        sum[(y + 1) * (sw + 1) + x + 1] = sum[y * (sw + 1) + x + 1] + line;
      }
    }
    map = new Uint8Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      const y0 = Math.max(0, y - 2), y1 = Math.min(sh, y + 3);
      for (let x = 0; x < sw; x++) {
        const x0 = Math.max(0, x - 2), x1 = Math.min(sw, x + 3);
        const total = sum[y1 * (sw + 1) + x1] - sum[y0 * (sw + 1) + x1] - sum[y1 * (sw + 1) + x0] + sum[y0 * (sw + 1) + x0];
        map[y * sw + x] = total < 5 * (y1 - y0) * (x1 - x0) ? 1 : 0;
      }
    }
    this.still.set(key, map);
    if (this.still.size > 32) this.still.delete(this.still.keys().next().value!);
    return map;
  }
}

/** Lowest and highest colour within two pixels, three bytes a pixel. */
function spread(rgba: Uint8ClampedArray, w: number, h: number): { low: Uint8Array; high: Uint8Array } {
  let low = new Uint8Array(w * h * 3);
  for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) low[p * 3 + c] = rgba[p * 4 + c];
  let high = low.slice();
  for (const [step, size, at] of [[3, w, (p: number) => p % w], [w * 3, h, (p: number) => (p / w) | 0]] as const) {
    const l = low.slice(), g = high.slice();
    for (let p = 0; p < w * h; p++) {
      const i = at(p);
      for (let d = -2; d <= 2; d++) {
        if (!d || i + d < 0 || i + d >= size) continue;
        for (let c = 0; c < 3; c++) {
          const o = p * 3 + c, q = o + d * step;
          if (low[q] < l[o]) l[o] = low[q];
          if (high[q] > g[o]) g[o] = high[q];
        }
      }
    }
    low = l;
    high = g;
  }
  return { low, high };
}

/**
 * How much of the subject changed between two frames while the picture stood
 * still there, 0..1. A person who moves changes the picture too; a cutout that
 * goes from one person to another does not.
 */
export function jumpBetween(a: MatteFrame, b: MatteFrame, w: number, h: number, sw: number, sh: number): number {
  let areaA = 0, areaB = 0, jumped = 0;
  for (let y = 0; y < sh; y++) {
    const row = Math.min(h - 1, (((y + 0.5) * h) / sh) | 0) * w;
    for (let x = 0; x < sw; x++) {
      const p = row + Math.min(w - 1, (((x + 0.5) * w) / sw) | 0);
      const inA = a.alpha[p] > 127, inB = b.alpha[p] > 127;
      if (inA) areaA++;
      if (inB) areaB++;
      if (inA === inB) continue;
      const s = (y * sw + x) * 4;
      if (Math.abs(a.small[s] - b.small[s]) + Math.abs(a.small[s + 1] - b.small[s + 1]) + Math.abs(a.small[s + 2] - b.small[s + 2]) < 45) jumped++;
    }
  }
  return jumped / Math.max(1, areaA, areaB);
}
