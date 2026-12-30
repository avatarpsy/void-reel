/**
 * Follows one marked patch through a video by comparing pixels. No model: it
 * knows what the patch looks like, not what it is. When the picture there no
 * longer matches it says so and stops, it never guesses on.
 */

/** A picture as brightness, one byte a pixel. */
export interface GrayFrame { data: Uint8Array; width: number; height: number }
/** The patch, in pixels of the frame. x,y is its middle. */
export interface TrackBox { x: number; y: number; width: number; height: number }
export interface TrackStep extends TrackBox { found: boolean; /** 0-1, how alike it is to what was marked. It falls as a thing turns or changes. */ match: number }

interface Pose { x: number; y: number; scale: number }
type Pyramid = GrayFrame[];
/** What the patch looked like once: GRID x GRID samples at each pyramid level. */
interface Look { levels: Float32Array[]; }

const GRID = 24;
const LEVELS = 3;
const CELLS = 4;
const CELL = GRID / CELLS;

/** Samples near the middle count more: a marked box always holds some background at its edges. */
const WEIGHT = Float32Array.from({ length: GRID * GRID }, (_, i) => {
  const x = ((i % GRID) + 0.5) / GRID - 0.5, y = (Math.floor(i / GRID) + 0.5) / GRID - 0.5;
  return Math.exp(-(x * x + y * y) * 11);
});

const EVEN = new Float32Array(GRID * GRID).fill(1);

function halved({ data, width, height }: GrayFrame): GrayFrame {
  const w = width >> 1, h = height >> 1, out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0, i = y * 2 * width; x < w; x++, i += 2) {
    out[y * w + x] = (data[i] + data[i + 1] + data[i + width] + data[i + width + 1] + 2) >> 2;
  }
  return { data: out, width: w, height: h };
}

function pyramidOf(frame: GrayFrame): Pyramid {
  const out = [frame];
  while (out.length < LEVELS) out.push(halved(out[out.length - 1]));
  return out;
}

function sample(frame: GrayFrame, level: number, pose: Pose, box: TrackBox, into: Float32Array): Float32Array {
  const { data, width, height } = frame, f = 1 / (1 << level);
  const w = box.width * pose.scale * f, h = box.height * pose.scale * f;
  const left = pose.x * f - w / 2 - 0.5, top = pose.y * f - h / 2 - 0.5;
  for (let j = 0, n = 0; j < GRID; j++) {
    const y = Math.max(0, Math.min(height - 1.001, top + ((j + 0.5) / GRID) * h)), y0 = y | 0, fy = y - y0;
    for (let i = 0; i < GRID; i++, n++) {
      const x = Math.max(0, Math.min(width - 1.001, left + ((i + 0.5) / GRID) * w)), x0 = x | 0, fx = x - x0;
      const at = y0 * width + x0;
      const a = data[at] + (data[at + 1] - data[at]) * fx, b = data[at + width] + (data[at + width + 1] - data[at + width]) * fx;
      into[n] = a + (b - a) * fy;
    }
  }
  return into;
}

const wholeOf = (frame: GrayFrame): Float32Array => {
  const out = new Float32Array(GRID * GRID), cw = frame.width / GRID, ch = frame.height / GRID;
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
    let sum = 0;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      sum += frame.data[Math.floor((j + (y + 0.5) / 4) * ch) * frame.width + Math.floor((i + (x + 0.5) / 4) * cw)];
    }
    out[j * GRID + i] = sum / 16;
  }
  return out;
};

/** -1 to 1: how alike two patches are, whatever the light. */
function alike(a: Float32Array, b: Float32Array, weight = WEIGHT): number {
  let w = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
  for (let i = 0; i < a.length; i++) {
    const k = weight[i], x = a[i], y = b[i];
    w += k; sa += k * x; sb += k * y; aa += k * x * x; bb += k * y * y; ab += k * x * y;
  }
  const va = aa - (sa * sa) / w, vb = bb - (sb * sb) / w;
  // A flat patch is like every other flat patch: nothing to go by.
  return va < 2 * w || vb < 2 * w ? 0 : (ab - (sa * sb) / w) / Math.sqrt(va * vb);
}

/** The share of the patch, cell by cell, that still shows what it showed. Something passing in front takes cells away. */
function stillThere(a: Float32Array, b: Float32Array): number {
  let kept = 0, all = 0;
  for (let cy = 0; cy < CELLS; cy++) for (let cx = 0; cx < CELLS; cx++) {
    let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, weight = 0;
    for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) {
      const i = (cy * CELL + y) * GRID + cx * CELL + x, p = a[i], q = b[i];
      sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; weight += WEIGHT[i];
    }
    const n = CELL * CELL, va = aa / n - (sa / n) ** 2, vb = bb / n - (sb / n) ** 2;
    const same = va < 9 && vb < 9
      ? Math.abs(sa - sb) / n < 25
      : (ab / n - (sa / n) * (sb / n)) / Math.sqrt(Math.max(va, 9) * Math.max(vb, 9)) > 0.35;
    all += weight;
    if (same) kept += weight;
  }
  return kept / all;
}

export class PatchTracker {
  private readonly box: TrackBox;
  private pose: Pose;
  private speed = { x: 0, y: 0 };
  private recent: Look;
  /** The patch as marked, then as it turned into, each taken where the one before still agreed. */
  private readonly known: Look[];
  private readonly buffer = new Float32Array(GRID * GRID);
  private missed = 0;
  private whole: Float32Array;
  private over = false;
  private readonly extra: number;

  /** `strictness` 0-1: how sure it has to be. Higher gives up sooner, lower may wander onto something else. */
  constructor(first: GrayFrame, box: TrackBox, strictness = 0.7) {
    this.extra = (strictness - 0.7) * 0.8;
    this.box = box;
    this.pose = { x: box.x, y: box.y, scale: 1 };
    this.whole = wholeOf(first);
    this.recent = this.lookAt(pyramidOf(first), this.pose);
    this.known = [this.recent];
  }

  /** Is there enough in this patch to follow at all? */
  static canFollow(frame: GrayFrame, box: TrackBox): boolean {
    const s = sample(frame, 0, { x: box.x, y: box.y, scale: 1 }, box, new Float32Array(GRID * GRID));
    const mean = s.reduce((a, b) => a + b, 0) / s.length;
    return s.reduce((a, b) => a + (b - mean) ** 2, 0) / s.length > 20;
  }

  private lookAt(pyramid: Pyramid, pose: Pose): Look {
    return { levels: pyramid.map((f, l) => sample(f, l, pose, this.box, new Float32Array(GRID * GRID))) };
  }

  private score(pyramid: Pyramid, look: Look, level: number, pose: Pose): number {
    return alike(look.levels[level], sample(pyramid[level], level, pose, this.box, this.buffer));
  }

  /** Every place round `from`, on the smallest picture. */
  private sweep(pyramid: Pyramid, look: Look, from: Pose, reach: number): Pose {
    const level = LEVELS - 1, step = 1 << level;
    let best = from, top = -2;
    for (let dy = -reach; dy <= reach; dy += step) for (let dx = -reach; dx <= reach; dx += step) {
      const pose = { ...from, x: from.x + dx, y: from.y + dy };
      // Nearer wins a tie, so a repeating pattern does not make it jump.
      const s = this.score(pyramid, look, level, pose) - 0.08 * (Math.hypot(dx, dy) / reach);
      if (s > top) [best, top] = [pose, s];
    }
    return best;
  }

  /** Uphill from `from` to the best place and size, down to a fraction of a pixel. */
  private settle(pyramid: Pyramid, look: Look, from: Pose, size = from.scale): { pose: Pose; match: number } {
    let pose = from, match = 0;
    // Nothing doubles between two frames. A patch that turns away would otherwise shrink onto the part it still knows.
    const score = (level: number, at: Pose) => this.score(pyramid, look, level, at) - 6 * Math.log(at.scale / size) ** 2;
    for (let level = LEVELS - 2; level >= 0; level--) {
      match = score(level, pose);
      for (let step = 1 << level, grow = 0.04; step >= (level ? 1 : 0.1); step /= 2, grow /= 2) {
        for (let tries = 0; tries < 12; tries++) {
          const here = pose;
          for (const next of [
            { ...here, x: here.x + step }, { ...here, x: here.x - step }, { ...here, y: here.y + step }, { ...here, y: here.y - step },
            { ...here, scale: here.scale * (1 + grow) }, { ...here, scale: here.scale / (1 + grow) },
          ]) {
            const s = score(level, next);
            if (s > match + 1e-5) [pose, match] = [next, s];
          }
          if (pose === here) break;
        }
      }
    }
    return { pose, match };
  }

  next(frame: GrayFrame): TrackStep {
    // After a cut the next shot may hold something that looks the same. It is another shot all the same.
    const whole = wholeOf(frame), cut = alike(this.whole, whole, EVEN) < 0.6;
    this.whole = whole;
    if (cut) this.over = true;
    if (this.over) return { ...this.placed(), found: false, match: 0 };
    const pyramid = pyramidOf(frame);
    const size = Math.min(this.box.width, this.box.height) * this.pose.scale;
    const reach = Math.min(Math.max(12, size * 0.5 + Math.hypot(this.speed.x, this.speed.y)) * (1 + this.missed / 2), size * 2);
    const from = { ...this.pose, x: this.pose.x + this.speed.x, y: this.pose.y + this.speed.y };
    let found = this.settle(pyramid, this.recent, this.sweep(pyramid, this.recent, from, reach));

    // From one frame to the next small errors add up. An older look has none of them: where it still fits, it decides.
    let sure = 0;
    for (const look of this.known) {
      const at = this.settle(pyramid, look, found.pose, from.scale);
      const near = Math.hypot(at.pose.x - found.pose.x, at.pose.y - found.pose.y) < size * 0.12 && Math.abs(at.pose.scale / found.pose.scale - 1) < 0.15;
      if (near && at.match > 0.8) { found = at; sure = at.match; break; }
      if (near) sure = Math.max(sure, at.match);
    }

    const now = this.lookAt(pyramid, found.pose);
    const inFrame = found.pose.x > 0 && found.pose.y > 0 && found.pose.x < frame.width && found.pose.y < frame.height;
    const seen = Math.max(...this.known.map((l) => stillThere(l.levels[0], now.levels[0])));
    const match = Math.max(0, this.score(pyramid, this.known[0], 0, found.pose));
    // To take it up again after a gap it has to be the same thing without doubt, not something like it.
    const again = this.missed > 0;
    const ok = inFrame && found.match - this.extra > 0.6 && sure - this.extra > (again ? 0.8 : 0.45)
      && seen - this.extra > (again ? 0.7 : 0.45) && match - this.extra > 0.25;
    if (!ok) {
      this.missed++;
      return { ...this.placed(), found: false, match };
    }
    this.speed = this.missed ? { x: 0, y: 0 } : { x: found.pose.x - this.pose.x, y: found.pose.y - this.pose.y };
    this.missed = 0;
    this.pose = found.pose;
    this.recent = now;
    if (sure < 0.8 && seen > 0.6) {
      this.known.push(now);
      if (this.known.length > 6) this.known.splice(1, 1);
    }
    return { ...this.placed(), found: true, match };
  }

  private placed(): TrackBox {
    const { x, y, scale } = this.pose;
    return { x, y, width: this.box.width * scale, height: this.box.height * scale };
  }
}
