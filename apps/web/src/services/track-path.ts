/** The way something went, as points in time. */

/** 0..1 of the clip's own picture, x,y its middle, like a mask. */
export interface TrackedBox { x: number; y: number; width: number; height: number }

/** As few points as say the same: none left out is further off than `within` says. */
export function thinned<T extends object>(points: T[], time: (p: T) => number, within: Partial<Record<keyof T, number>>): T[] {
  const keep = new Set([0, points.length - 1]);
  const split = (a: number, b: number) => {
    let worst = 1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const f = (time(points[i]) - time(points[a])) / (time(points[b]) - time(points[a]));
      for (const k in within) {
        const value = (p: T) => p[k] as number;
        const off = Math.abs(value(points[i]) - value(points[a]) - (value(points[b]) - value(points[a])) * f) / within[k]!;
        if (off > worst) [worst, at] = [off, i];
      }
    }
    if (at < 0) return;
    keep.add(at);
    split(a, at);
    split(at, b);
  };
  split(0, points.length - 1);
  return points.filter((_, i) => keep.has(i));
}

/** Where the thing is at a source second; at an end it waits. */
export const placeAt = <P extends TrackedBox & { t: number }>(points: P[], t: number): P => {
  const after = points.findIndex((p) => p.t >= t);
  if (after <= 0) return points[after === 0 ? 0 : points.length - 1];
  const a = points[after - 1], b = points[after], f = (t - a.t) / (b.t - a.t);
  const mix = (k: keyof TrackedBox) => a[k] + (b[k] - a[k]) * f;
  return { ...a, t, x: mix("x"), y: mix("y"), width: mix("width"), height: mix("height") };
};
