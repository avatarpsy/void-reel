/**
 * THE SPINE'S LABELS MUST NOT PRINT THROUGH EACH OTHER.
 *
 * Reported from a real board: "sc 1 / INT. SOFIA'S ROOM — NIGHT" with "no shots
 * yet" struck straight across it, on every scene of a fresh script.
 *
 * The cause was a character budget standing in for a width. The heading was
 * trimmed at 34 CHARACTERS into a column of 128 PIXELS (`GUTTER 360 − SCENE_X
 * 232`), and 34 characters of the 19px label face is about 320px — so the trim
 * could never fit, every slugline ran past `GUTTER`, and `no shots yet` is drawn
 * at `GUTTER` on a baseline eleven pixels away.
 *
 * These tests are about WIDTHS, not characters, because that is the mistake.
 */
import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { writeScript } from '../shot/screenplay-doc';
import { boardPlan, createShots, setShotFields } from '../shot/shots';
import { LABEL_MAX_PX, LABEL_MIN_PX, labelPx, lodFor, paintSpine, strokePx, trimToWidth, wrapTwoLines } from './spine';

/** A stand-in font: every glyph one unit wide, so the arithmetic is visible. */
const unit = (s: string) => s.length;

/** Something closer to the real face — capitals and punctuation are wide. */
const proportional = (s: string) =>
  [...s].reduce((w, ch) => w + (/[A-Z0-9—.]/.test(ch) ? 12 : /[il.'’ ]/.test(ch) ? 4 : 9), 0);

describe('trimToWidth', () => {
  it('leaves text that already fits completely alone', () => {
    expect(trimToWidth('INT. KITCHEN', 100, unit)).toBe('INT. KITCHEN');
    // No ellipsis is added at the boundary, because nothing was cut.
    expect(trimToWidth('exactly-ten', 11, unit)).toBe('exactly-ten');
  });

  it('cuts to the WIDTH, and the result really fits', () => {
    const out = trimToWidth("INT. SOFIA'S ROOM — NIGHT", 10, unit);
    expect(out.endsWith('…')).toBe(true);
    expect(unit(out)).toBeLessThanOrEqual(10);
  });

  it('fits a proportional face, where a character count cannot', () => {
    // The reported slugline against the real 128px column. A 34-character budget
    // would have let all 25 characters through at ~260px; a width budget cannot.
    const heading = "INT. SOFIA'S ROOM — NIGHT";
    const out = trimToWidth(heading, 128, proportional);
    expect(proportional(out)).toBeLessThanOrEqual(128);
    expect(out.length).toBeLessThan(heading.length);
  });

  it('never returns a bare ellipsis when nothing can fit', () => {
    // "…" alone reads as a rendering fault rather than as a truncation.
    expect(trimToWidth('INT. KITCHEN', 1, unit)).toBe('');
    expect(trimToWidth('INT. KITCHEN', 0, unit)).toBe('');
    expect(trimToWidth('INT. KITCHEN', -50, unit)).toBe('');
  });

  it('does not leave a dangling space before the ellipsis', () => {
    expect(trimToWidth('INT. KITCHEN SINK', 7, unit)).not.toContain(' …');
  });

  it('is monotonic — more room never gives less text', () => {
    const heading = 'EXT. SATHYA MORNING MARKET — DAY';
    let last = -1;
    for (let w = 4; w <= 400; w += 7) {
      const len = trimToWidth(heading, w, proportional).length;
      expect(len).toBeGreaterThanOrEqual(last);
      last = len;
    }
    expect(trimToWidth(heading, 400, proportional)).toBe(heading);
  });
});

describe('wrapTwoLines', () => {
  it('keeps a heading that fits on one line', () => {
    expect(wrapTwoLines('INT. KITCHEN', 100, unit)).toEqual(['INT. KITCHEN']);
  });

  it('wraps at a word break and only ever cuts the SECOND line', () => {
    const out = wrapTwoLines('INT. FARMHOUSE KITCHEN — EARLY MORNING LIGHT', 20, unit);
    expect(out.length).toBe(2);
    expect(out[0]).toBe('INT. FARMHOUSE');
    expect(out[0]!.endsWith('…')).toBe(false);
    expect(out[1]!.endsWith('…')).toBe(true);
    for (const line of out) expect(unit(line)).toBeLessThanOrEqual(20);
  });

  it('cuts a single word longer than the line rather than overflowing', () => {
    const out = wrapTwoLines('SUPERCALIFRAGILISTIC', 8, unit);
    expect(out.length).toBe(1);
    expect(unit(out[0]!)).toBeLessThanOrEqual(8);
  });
});

/**
 * TYPE SIZED ON SCREEN, NOT ON THE BOARD. A 46-unit act title was 7px at 15%
 * zoom and 55px at 120%; every label is now 11–18 screen pixels at any zoom.
 */
describe('labels and rails at every zoom', () => {
  it('clamps every label to 11–18 screen px', () => {
    for (const zoom of [0.05, 0.15, 0.35, 0.7, 1.2, 4]) {
      for (const design of [12, 15, 20]) {
        const px = labelPx(design, zoom);
        expect(px).toBeGreaterThanOrEqual(LABEL_MIN_PX);
        expect(px).toBeLessThanOrEqual(LABEL_MAX_PX);
      }
      expect(strokePx(zoom)).toBeGreaterThanOrEqual(1.5);
      expect(strokePx(zoom)).toBeLessThanOrEqual(3);
    }
  });

  it('changes detail with zoom, the way a map hides street names', () => {
    expect(lodFor(0.15)).toBe('far');
    expect(lodFor(0.35)).toBe('mid');
    expect(lodFor(0.7)).toBe('near');
    expect(lodFor(1.2)).toBe('near');
  });
});

/**
 * THE WHOLE DRAWING, checked for collisions at the zooms a person uses.
 * The script is the one from the original report: a sequence, three scenes, no
 * shots on any of them.
 */
describe('the spine on the reported board', () => {
  const SCRIPT = [
    'Title: Sofia - Small Moments',
    '',
    '# ACT ONE',
    '',
    '## SEQUENCE 1 — THE MOMENT',
    '= Twenty seconds, vertical.',
    '',
    "INT. SOFIA'S ROOM — NIGHT",
    'Half-lit.',
    '',
    'EXT. SATHYA MORNING MARKET — DAY',
    'Warm morning light.',
    '',
    "INT. SOFIA'S ROOM — CONTINUOUS",
    'Back in the dim warmth.',
  ].join('\n');

  /**
   * A label's ink box. `y` is the BASELINE. A GLYPH BOX IS TALLER THAN ITS FONT
   * SIZE — measured in Chromium, about 1.22× with the top a full size above the
   * baseline — so a test that models it as `size` tall passes while real labels
   * overlap.
   */
  function boxOf(node: Element) {
    const size = Number(node.getAttribute('font-size'));
    const x = Number(node.getAttribute('x'));
    const y = Number(node.getAttribute('y'));
    const w = (node.textContent ?? '').length * size * 0.55;
    const left = node.getAttribute('text-anchor') === 'end' ? x - w : x;
    return { x: left, y: y - size, w, h: size * 1.22, size, text: node.textContent ?? '' };
  }
  const hit = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
    a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  for (const zoom of [0.15, 0.35, 0.7, 1.2]) {
    it(`draws no two labels on top of each other, and no rail through a label, at ${zoom}`, () => {
      const board = makeTestBoard();
      writeScript(board.std, board.surfaceId, SCRIPT);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      paintSpine(svg, boardPlan(board.std), zoom, board.std);

      const texts = [...svg.querySelectorAll('text')].filter(t => t.textContent);
      const boxes = texts.map(boxOf);
      // Every label is 11–18px ON SCREEN.
      for (const b of boxes) {
        expect(b.size * zoom).toBeGreaterThanOrEqual(LABEL_MIN_PX - 0.01);
        expect(b.size * zoom).toBeLessThanOrEqual(LABEL_MAX_PX + 0.01);
      }
      const clashes: string[] = [];
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          if (hit(boxes[i]!, boxes[j]!)) clashes.push(`"${boxes[i]!.text}" × "${boxes[j]!.text}"`);
        }
      }
      expect(clashes).toEqual([]);

      // No rail crosses a label.
      for (const line of svg.querySelectorAll('line')) {
        const x = Number(line.getAttribute('x1'));
        const y1 = Number(line.getAttribute('y1'));
        const y2 = Number(line.getAttribute('y2'));
        for (const b of boxes) {
          const crosses = x > b.x && x < b.x + b.w && b.y < y2 && b.y + b.h > y1;
          expect(crosses, `rail at ${x} through "${b.text}"`).toBe(false);
        }
      }

      // Detail follows the zoom.
      const all = texts.map(t => t.textContent).join(' | ');
      if (zoom < 0.3) {
        expect(all).toContain('ACT ONE');
        expect(all).not.toContain('Scene 1');
        expect(all).not.toContain('SOFIA');
      } else if (zoom <= 0.6) {
        expect(svg.querySelectorAll('.vs-spine__num').length).toBe(3);
        expect(all).not.toContain('SOFIA');
      } else {
        expect(all).toContain('Scene 1');
        expect(all).toContain('SOFIA');
        expect(all).toContain('No shots yet');
      }
      // Nothing drawn like a brace or a cut arrow any more.
      expect(svg.querySelectorAll('path').length).toBe(0);
    });
  }
});

/**
 * A NAME PILL NEVER SITS ON A SHOT CARD, down to the board's minimum zoom. The
 * pill is a fixed size on SCREEN, so the further out you are the more board it
 * covers; at 15% "The Long Chase Across Town" touched the cards above it.
 */
describe('pills and cards', () => {
  const SCRIPT = [
    '# ACT ONE',
    '',
    '## THE MORNING ROUTINE',
    '',
    'INT. KITCHEN — DAY',
    'Tea.',
    '',
    'EXT. CROSSING — DAY',
    'A train.',
    '',
    '## THE LONG CHASE ACROSS TOWN',
    '',
    'EXT. ROOFTOPS — NIGHT',
    'Running.',
  ].join('\n');

  for (const zoom of [0.1, 0.15, 0.35, 1.2]) {
    it(`keeps every pill off every card at ${zoom}`, () => {
      const board = makeTestBoard();
      writeScript(board.std, board.surfaceId, SCRIPT);
      const keys = boardPlan(board.std).rows.map(r => r.sceneKey);
      const ids = createShots(board.std, board.surfaceId, ['a', 'b', 'c', 'd', 'e', 'f']);
      ids.forEach((id, i) => setShotFields(board.std, id, { sceneKey: keys[i % 3]! }));
      const plan = boardPlan(board.std);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      paintSpine(svg, plan, zoom, board.std);
      const cards = [...plan.place.values()];
      const pills = [...svg.querySelectorAll('rect.vs-spine__pill')].map(r => ({
        x: Number(r.getAttribute('x')), y: Number(r.getAttribute('y')),
        w: Number(r.getAttribute('width')), h: Number(r.getAttribute('height')),
      }));
      expect(pills.length).toBe(3);
      for (const p of pills) {
        for (const c of cards) {
          const hit = p.x < c.x + c.w && p.x + p.w > c.x && p.y < c.y + c.h && p.y + p.h > c.y;
          expect(hit).toBe(false);
        }
      }
    });
  }
});
