/**
 * Fit frames the work, not the work plus a margin of empty canvas.
 * QA 29 Oct: Fit left the board small in the middle of the pane.
 */
import { describe, expect, it } from 'vitest';

import { FIT_MAX_ZOOM, fitViewport } from './viewport';

const view = { width: 1100, height: 760 };
const pad = { top: 72, right: 48, bottom: 72, left: 68 };

/** Where a model point lands on screen for a given fit. */
function toScreen(fit: { zoom: number; centerX: number; centerY: number }, x: number, y: number) {
  return {
    x: (x - fit.centerX) * fit.zoom + view.width / 2,
    y: (y - fit.centerY) * fit.zoom + view.height / 2,
  };
}

describe('fitViewport', () => {
  it('fills the padded area on the tighter side', () => {
    const bounds = { x: -800, y: 0, w: 3000, h: 1200 };
    const fit = fitViewport(bounds, view, pad);
    const tl = toScreen(fit, bounds.x, bounds.y);
    const br = toScreen(fit, bounds.x + bounds.w, bounds.y + bounds.h);
    // Width is the tighter side here: it spans exactly left pad → right pad.
    expect(tl.x).toBeCloseTo(pad.left, 5);
    expect(br.x).toBeCloseTo(view.width - pad.right, 5);
    // And it is centred vertically inside the padded band.
    expect(tl.y - pad.top).toBeCloseTo(view.height - pad.bottom - br.y, 5);
    expect(tl.y).toBeGreaterThanOrEqual(pad.top - 1e-6);
  });

  it('uses most of the pane — far more than BlockSuite fit with 110px insets did', () => {
    const bounds = { x: 0, y: 0, w: 2000, h: 1400 };
    const fit = fitViewport(bounds, view, pad);
    // Old: min((1100-100-178)/2000, (760-100-220)/1400) = 0.314.
    expect(fit.zoom).toBeCloseTo(Math.min((1100 - 116) / 2000, (760 - 144) / 1400), 6);
    expect(fit.zoom).toBeGreaterThan(0.43);
  });

  it('never zooms a single small note past 100%', () => {
    const fit = fitViewport({ x: 10, y: 10, w: 300, h: 120 }, view, pad);
    expect(fit.zoom).toBe(FIT_MAX_ZOOM);
    const mid = toScreen(fit, 160, 70);
    // Centred in the padded area, not the raw view.
    expect(mid.x).toBeCloseTo(pad.left + (view.width - pad.left - pad.right) / 2, 5);
    expect(mid.y).toBeCloseTo(pad.top + (view.height - pad.top - pad.bottom) / 2, 5);
  });

  it('keeps a sane zoom for degenerate input', () => {
    const fit = fitViewport({ x: 0, y: 0, w: 0, h: 0 }, { width: 0, height: 0 }, pad);
    expect(Number.isFinite(fit.zoom)).toBe(true);
    expect(fit.zoom).toBeGreaterThan(0);
  });
});
