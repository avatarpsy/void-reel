import { describe, expect, it } from "vitest";
import { headingAt, insertPathPoint, pathLine, pathOf, positionAt, smoothPath, straightPath, withPath, type PathPoint } from "./motion-path";
import { animateTransform } from "./picture-draw";

const at = (time: number, x: number, y: number, easing: PathPoint["easing"] = "linear"): PathPoint => ({ time, x, y, easing });
const rest = { x: 0, y: 0 };
const base = { position: rest, scale: { x: 1, y: 1 }, rotation: 0, opacity: 1 } as never;
/** Once round a circle of 100 in four seconds. */
const circle = smoothPath([at(0, 100, 0), at(1, 0, 100), at(2, -100, 0), at(3, 0, -100), at(4, 100, 0)]);

describe("motion path", () => {
  it("goes round a circle at one speed", () => {
    const keyframes = withPath([], circle);
    let last = positionAt(rest, keyframes, 0);
    const steps: number[] = [];
    for (let t = 0.05; t <= 4.001; t += 0.05) {
      const p = positionAt(rest, keyframes, t);
      expect(Math.abs(Math.hypot(p.x, p.y) - 100)).toBeLessThan(1);
      steps.push(Math.hypot(p.x - last.x, p.y - last.y));
      last = p;
    }
    expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(1.03);
  });

  it("leaves straight keyframes as they always were, x and y apart", () => {
    const keyframes = [{ id: "a", time: 0, property: "position.x", value: 0, easing: "linear" as const }, { id: "b", time: 2, property: "position.x", value: 50, easing: "linear" as const }];
    expect(positionAt({ x: 9, y: 7 }, keyframes, 1)).toEqual({ x: 25, y: 7 });
  });

  it("survives storing and reading, and keeps the ids and the other keyframes", () => {
    const other = { id: "o", time: 1, property: "opacity", value: 0.5, easing: "linear" as const };
    const once = withPath([other], circle), twice = withPath(once, pathOf(once, rest));
    expect(pathOf(once, rest)).toEqual(circle);
    expect(twice).toEqual(once);
    expect(once[0]).toBe(other);
  });

  it("knows what line it is", () => {
    expect(pathLine(circle)).toBe("smooth");
    expect(pathLine(straightPath(circle))).toBe("straight");
    expect(pathLine(circle.map((p, i) => (i === 1 ? { ...p, out: { x: 0, y: 90 } } : p)))).toBe("curves");
  });

  it("takes a point more without changing the line or the timing", () => {
    for (const path of [circle, straightPath(circle), [at(0, 0, 0, "ease-in-out"), { ...at(2, 300, 0), in: { x: -20, y: -200 } }]]) {
      const more = insertPathPoint(path, 0.7)!;
      expect(more).toHaveLength(path.length + 1);
      const p = positionAt(rest, withPath([], path), 0.7), q = positionAt(rest, withPath([], more), 0.7);
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(0.5);
    }
    expect(insertPathPoint(circle, 1)).toBeNull();
    expect(insertPathPoint(circle, 9)).toBeNull();
  });

  it("points the way it goes, also where it stands", () => {
    const keyframes = withPath([], circle);
    expect(headingAt(rest, keyframes, 1)).toBeCloseTo(180, 0);
    const stops = withPath([], [at(0, 0, 0), at(1, 0, 100), at(2, 0, 100)]);
    expect(headingAt(rest, stops, 1.7)).toBeCloseTo(90);
    expect(headingAt(rest, stops, 5)).toBeCloseTo(90);
    expect(animateTransform({ ...(base as object), followPath: true, rotation: 5 } as never, stops, 0.5) as { rotation: number }).toMatchObject({ rotation: 95 });
    expect((animateTransform(base, stops, 0.5) as { rotation: number }).rotation).toBe(0);
  });

  it("keeps an even speed for a title, whose units are shares of a tall frame", () => {
    const frame = { width: 1000, height: 2000 };
    const keyframes = withPath([], circle.map((p) => ({
      ...p, x: p.x / 1000, y: p.y / 2000,
      ...(p.in ? { in: { x: p.in.x / 1000, y: p.in.y / 2000 } } : {}), ...(p.out ? { out: { x: p.out.x / 1000, y: p.out.y / 2000 } } : {}),
    })));
    for (const t of [0.3, 1.6, 3.2]) {
      const title = positionAt(rest, keyframes, t, { x: frame.width, y: frame.height }), footage = positionAt(rest, withPath([], circle), t);
      expect(title.x * 1000).toBeCloseTo(footage.x, 1);
      expect(title.y * 2000).toBeCloseTo(footage.y, 1);
    }
  });
});
