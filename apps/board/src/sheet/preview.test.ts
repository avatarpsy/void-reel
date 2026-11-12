import { describe, expect, it } from 'vitest';

import { PREVIEW_MIN_W, previewColumns } from './preview';

const col = (name: string, width: number) => ({ name, width });

describe('the sheet card on the canvas', () => {
  // QA 30 Oct: a calendar showed five columns and the new "Why it works" was invisible.
  it('fits a calendar with an added column by narrowing the wide ones', () => {
    const cols = [
      col('Date', 120), col('Time', 90), col('Platforms', 160), col('Direction', 300),
      col('Status', 120), col('Post', 160), col('Post link', 200), col('Why it works', 260),
    ];
    const p = previewColumns(cols, 916);
    expect(p.shown.map(s => s.col.name)).toContain('Why it works');
    expect(p.more).toBe(0);
    expect(p.shown.reduce((s, x) => s + x.w, 0)).toBeLessThanOrEqual(916);
    expect(Math.min(...p.shown.map(s => s.w))).toBeGreaterThanOrEqual(PREVIEW_MIN_W);
  });

  it('counts the columns it cannot show', () => {
    const cols = Array.from({ length: 14 }, (_, i) => col(`C${i}`, 200));
    const p = previewColumns(cols, 916);
    expect(p.shown.length).toBe(Math.floor(916 / PREVIEW_MIN_W));
    expect(p.more).toBe(14 - p.shown.length);
  });

  it('keeps narrow columns at their own width when there is room', () => {
    const p = previewColumns([col('A', 100), col('B', 120)], 916);
    expect(p.shown.map(s => s.w)).toEqual([100, 120]);
  });
});

// A6 (Creator Course 3.3): the card drew a Media cell as its raw link; only
// "Open sheet" showed the picture. The card now reads the cell the way the grid does.
describe('a media cell on the sheet card', () => {
  it('is the cell\'s pictures, clips and sound, never its raw link text', async () => {
    const { previewMedia } = await import('./preview');
    const { encodeMediaRef } = await import('../board/media-ref');
    const photo = 'https://storage.googleapis.com/b/by-hash/f95ed602.jpg';
    expect(previewMedia(photo)).toEqual([{ src: photo, url: photo, name: 'f95ed602.jpg', kind: 'image' }]);
    const ref = encodeMediaRef({ src: 'https://x.test/small.png', kind: 'image' });
    expect(previewMedia(`${ref}\nhttps://x.test/clip.mp4`).map(p => [p.kind, p.src])).toEqual([
      ['image', 'https://x.test/small.png'], ['video', 'https://x.test/clip.mp4'],
    ]);
    expect(previewMedia('not a link')).toEqual([]);
    expect(previewMedia(null)).toEqual([]);
  });
});
