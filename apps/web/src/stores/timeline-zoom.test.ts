import { describe, it, expect, beforeEach } from "vitest";
import { useTimelineStore, minZoomFor, fitZoomFor, TRACK_HEADER_PX } from "./timeline-store";
import { rulerTickConfig } from "../components/editor/timeline/TimeRuler";

/**
 * Founder: "I can't fully zoom out the timeline — at the furthest zoom-out I
 * can't fit all the clips." The floor was a fixed 10 px/s (~1.5 min per
 * screen). The furthest zoom-out now always fits the whole timeline.
 */
const t = () => useTimelineStore.getState();

describe("timeline zoom fits any length", () => {
  beforeEach(() => {
    t().setViewportDimensions(1400, 300);
    t().setContentDuration(25 * 60);
    t().setZoom(50);
  });

  it("the furthest zoom-out shows a 25-minute film whole, with a margin", () => {
    t().setZoom(0); // as far out as it goes
    const pps = t().pixelsPerSecond;
    const lanes = 1400 - TRACK_HEADER_PX;
    expect(25 * 60 * pps).toBeLessThanOrEqual(lanes);
    expect(25 * 60 * pps).toBeGreaterThan(lanes * 0.9);
  });

  it("works for a 3-hour film too, and never below a sane floor", () => {
    expect(3 * 3600 * minZoomFor(3 * 3600, 1400)).toBeLessThanOrEqual(1400 - TRACK_HEADER_PX);
    expect(minZoomFor(1e9, 1400)).toBeGreaterThan(0);
  });

  it("short timelines keep the usual 10 px/s floor", () => {
    expect(minZoomFor(30, 1400)).toBe(10);
  });

  it("zoom to fit (\\ / fit button) uses the content on screen", () => {
    t().zoomToFit();
    expect(t().pixelsPerSecond).toBeCloseTo(fitZoomFor(25 * 60, 1400));
    expect(t().scrollX).toBe(0);
    t().setContentDuration(30);
    t().zoomToFit();
    expect(30 * t().pixelsPerSecond).toBeLessThanOrEqual(1400 - TRACK_HEADER_PX);
  });

  it("zoom out steps stop at the fit, not before", () => {
    for (let i = 0; i < 40; i++) t().zoomOut();
    expect(t().pixelsPerSecond).toBeCloseTo(minZoomFor(25 * 60, 1400));
  });
});

describe("ruler at extreme zoom-out", () => {
  it("keeps labels >= 72px and ticks >= 6px apart, labels on ticks", () => {
    for (const pps of [20, 5, 1, 0.6, 0.1, 0.03]) {
      const c = rulerTickConfig(pps);
      expect(c.labelEvery * pps).toBeGreaterThanOrEqual(72);
      expect(c.minor * pps).toBeGreaterThanOrEqual(Math.min(6, c.labelEvery * pps));
      expect(Math.abs(c.labelEvery / c.minor - Math.round(c.labelEvery / c.minor))).toBeLessThan(1e-9);
    }
    expect(rulerTickConfig(100)).toEqual({ minor: 0.5, major: 1, labelEvery: 5 });
  });
});
