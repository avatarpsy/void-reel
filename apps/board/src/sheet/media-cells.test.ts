import { describe, expect, it } from 'vitest';
import { cellMedia, mediaKind } from './sheet-data';

const id = (v: string) => (/^https?:\/\//i.test(v) ? v : '');

describe('media cells', () => {
  it('tells clips, sound and pictures apart by file name', () => {
    expect(mediaKind('https://x.test/a/b.mp4')).toBe('video');
    expect(mediaKind('https://x.test/clip.webm?token=1')).toBe('video');
    expect(mediaKind('https://x.test/vo.mp3')).toBe('audio');
    expect(mediaKind('https://x.test/vo.M4A#t=2')).toBe('audio');
    expect(mediaKind('https://x.test/frame.png')).toBe('image');
    expect(mediaKind('https://x.test/no-extension')).toBe('image');
  });

  it('reads one item per line and skips what is not a link', () => {
    const items = cellMedia('https://x.test/a%20b.mp3\n\nnot a link\nhttps://x.test/c.mp4', id);
    expect(items.map(i => [i.kind, i.name])).toEqual([['audio', 'a b.mp3'], ['video', 'c.mp4']]);
  });

  it('is empty for empty or non-text cells', () => {
    expect(cellMedia(null, id)).toEqual([]);
    expect(cellMedia('', id)).toEqual([]);
    expect(cellMedia(3, id)).toEqual([]);
  });
});
