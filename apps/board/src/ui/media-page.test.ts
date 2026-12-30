// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ media: [] as any[] }));
vi.mock('./media-inspector', () => ({ boardMedia: () => f.media }));
vi.mock('../board/parent-auth', () => ({ withToken: (u: string) => u }));
import { clock, installMediaPage, mediaTitle } from './media-page';

const item = (id: string, kind: string, more = {}) => ({ id, kind, src: `https://x/${id}`, url: `https://x/${id}`, name: '', shotId: '', ...more });
const page = () => {
  document.body.innerHTML = '';
  const store = { slots: { blockUpdated: { subscribe: () => ({ unsubscribe() {} }) } } };
  return installMediaPage({ std: {}, store } as any, document.body);
};
const text = (q: string) => document.querySelector(q)?.textContent?.trim();

beforeEach(() => {
  f.media = [item('pic', 'image', { name: 'Mascot sheet' }), item('voice', 'audio', { name: 'Narration, take 2' }), item('clip', 'video'),
    item('ref', 'image', { shotId: 'shot_1' })];
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

describe('one picture, recording or clip of the board on a phone', () => {
  it('says how long in minutes and seconds', () => {
    expect([clock(0), clock(9.9), clock(75.4), clock(NaN)]).toEqual(['0:00', '0:09', '1:15', '0:00']);
  });
  it('is called by its own name, or by what it is', () => {
    expect(mediaTitle({ name: ' Mascot sheet ', kind: 'image' })).toBe('Mascot sheet');
    expect(mediaTitle({ name: 'canvas audio', kind: 'audio' })).toBe('Recording');
    expect(mediaTitle({ name: 'https://x/a.mp4', kind: 'video' })).toBe('Clip');
  });
  it('opens only what is a picture, recording or clip on the board itself', () => {
    const p = page();
    expect([p.open('nothing'), p.open('ref'), p.isOpen()]).toEqual([false, false, false]);
    expect(p.open('pic')).toBe(true);
    expect(p.isOpen()).toBe(true);
  });
  it('a picture has the screen, with its name once, and a tap shows it closer', () => {
    const p = page(); p.open('pic');
    const img = document.querySelector<HTMLImageElement>('.vs-media__picture')!;
    expect(img.getAttribute('src')).toBe('https://x/pic');
    expect(text('.vs-focus__title')).toBe('Mascot sheet');
    expect(document.body.textContent?.match(/Mascot sheet/g)).toHaveLength(1);
    img.click();
    expect(document.querySelector('.vs-media__body')?.classList.contains('is-close')).toBe(true);
  });
  it('a recording has play and pause, where it is, how long, and its name', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: false, configurable: true }); this.dispatchEvent(new Event('play')); return Promise.resolve();
    });
    const p = page(); p.open('voice');
    expect(text('.vs-focus__title')).toBe('Narration, take 2');
    const button = () => document.querySelector<HTMLButtonElement>('.vs-media__play')!;
    expect(button().getAttribute('aria-label')).toBe('Play');
    expect(text('.vs-media__time')).toBe('0:00');
    button().click();
    expect(play).toHaveBeenCalledOnce();
    expect(button().getAttribute('aria-label')).toBe('Pause');
    expect(document.querySelector('.vs-media__where')).not.toBeNull();
  });
  it('a clip has its player', () => {
    const p = page(); p.open('clip');
    expect(document.querySelector('video.vs-media__clip')?.hasAttribute('controls')).toBe(true);
    expect(text('.vs-focus__title')).toBe('Clip');
  });
  it('closing stops the sound and leaves nothing drawn', () => {
    const p = page(); p.open('voice'); p.close();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect([p.isOpen(), document.querySelector('.vs-media__sound')]).toEqual([false, null]);
  });
});
