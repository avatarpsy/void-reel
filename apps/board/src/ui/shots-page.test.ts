// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ shots: [] as any[], change: () => {}, wrote: [] as any[] }));
vi.mock('../shot/shots', () => ({
  readShots: () => f.shots.map(s => ({ ...s })),
  readShot: (_: unknown, id: string) => f.shots.find(s => s.id === id) ?? null,
  setShotFields: (_: unknown, id: string, patch: any) => { f.wrote.push([id, patch]); Object.assign(f.shots.find(s => s.id === id), patch); f.change(); return true; },
}));
vi.mock('./copy-link', () => ({ copyBlockLink: vi.fn() }));
vi.mock('./focus-lock', () => ({ NARROW_PANE: 700 }));
import { installShotsPage, savedText, shotsPageFits, shownText } from './shots-page';

const shot = (id: string, more = {}) => ({ id, kind: 'clip', voiceover: `words ${id}`, lines: '', action: `seen ${id}`, camera: 'NEW SCENE — slow push in',
  takes: [], media: [], chosenTakeId: '', durationSec: 4, ...more });
const page = (readonly = false) => {
  document.body.innerHTML = '';
  const store = { readonly, slots: { blockUpdated: { subscribe: (fn: () => void) => { f.change = fn; return { unsubscribe() {} }; } } } };
  const p = installShotsPage({ std: {}, store } as any, document.body);
  p.open('shot_1');
  return p;
};
const areas = () => [...document.querySelectorAll('textarea')];
const type = (a: HTMLTextAreaElement, text: string) => { a.focus(); a.value = text; a.dispatchEvent(new Event('input', { bubbles: true })); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { fn(); return 1; });
  Element.prototype.scrollIntoView = vi.fn();
  f.shots = [shot('shot_1'), shot('shot_2')]; f.wrote = []; f.change = () => {};
});

describe('the shots as one page on a phone', () => {
  it('is only for a narrow screen', () => {
    expect([shotsPageFits({ innerWidth: 390 }), shotsPageFits({ innerWidth: 1200 })]).toEqual([true, false]);
  });
  it('shows every shot, and the join marker is kept but not shown', () => {
    page();
    expect(document.querySelectorAll('.vs-shots__shot')).toHaveLength(2);
    expect(areas().slice(0, 3).map(a => a.value)).toEqual(['words shot_1', 'seen shot_1', 'slow push in']);
    expect(savedText('camera', 'pull back', 'NEW SCENE — slow push in')).toBe('NEW SCENE — pull back');
    expect(shownText('action', 'New scene of a street')).toBe('New scene of a street');
  });
  it('saves typing after a pause, once, and nothing when nothing changed', () => {
    page();
    type(areas()[0]!, 'new'); type(areas()[0]!, 'new words');
    expect(f.wrote).toEqual([]);
    vi.advanceTimersByTime(600);
    expect(f.wrote).toEqual([['shot_1', { voiceover: 'new words' }]]);
    type(areas()[0]!, 'new words'); vi.advanceTimersByTime(600);
    expect(f.wrote).toHaveLength(1);
  });
  it('saves at once when the page is left or closed', () => {
    const p = page();
    type(areas()[1]!, 'a red door'); window.dispatchEvent(new Event('pagehide'));
    type(areas()[2]!, 'pull back'); p.close();
    expect(f.wrote).toEqual([['shot_1', { action: 'a red door' }], ['shot_1', { camera: 'NEW SCENE — pull back' }]]);
    expect(p.isOpen()).toBe(false);
  });
  it('takes a change from outside, but never over the field being typed in', () => {
    page();
    type(areas()[0]!, 'mine, half typed');
    f.shots[0].voiceover = 'theirs'; f.shots[0].action = 'agent changed this'; f.change();
    expect(areas()[0]!.value).toBe('mine, half typed');
    expect(areas()[1]!.value).toBe('agent changed this');
  });
  it('a clip that lands while a field is in use waits; a new shot too', () => {
    page();
    const a = areas()[0]!; type(a, 'mine');
    f.shots[0].takes = [{ id: 't', kind: 'video', status: 'ready', src: 'https://x/c.mp4', url: 'https://x/c.mp4', createdAt: 1 }];
    f.shots.push(shot('shot_3')); f.change();
    expect(document.contains(a)).toBe(true);
    a.blur(); f.change();
    expect(document.querySelectorAll('.vs-shots__shot')).toHaveLength(3);
    expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/c.mp4');
    expect(areas()[0]!.value).toBe('mine');
  });
  it('a person who may only look cannot type', () => { page(true); expect(areas().every(a => a.readOnly)).toBe(true); });
});
