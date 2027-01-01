// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ shots: [] as any[], change: () => {}, wrote: [] as any[], steps: [] as any[] }));
vi.mock('../shot/shots', () => ({
  readShots: () => f.shots.map(s => ({ ...s })),
  readShot: (_: unknown, id: string) => f.shots.find(s => s.id === id) ?? null,
  chooseTake: (_: unknown, id: string, take: string) => { f.wrote.push([id, { chosenTakeId: take }]); return true; },
  removeMedia: (_: unknown, id: string, media: string) => { f.wrote.push([id, { removed: media }]); return true; },
  addMedia: vi.fn(),
  putShotBack: (_: unknown, _s: string, id: string, card: any) => { f.shots = [...f.shots, { ...f.shots[0], ...card, id }]; f.wrote.push([id, 'back']); f.change(); return true; },
  deleteShot: (_: unknown, id: string) => { const was = f.shots; f.steps.push(() => { f.shots = was; }); f.shots = f.shots.filter(s => s.id !== id); f.wrote.push([id, 'out']); f.change(); return true; },
  setShotFields: (_: unknown, id: string, patch: any) => { f.wrote.push([id, patch]); Object.assign(f.shots.find(s => s.id === id), patch); f.change(); return true; },
}));
vi.mock('../board/document-export', () => ({ uploadBlob: vi.fn() }));
vi.mock('../board/parent-auth', () => ({ withToken: (u: string) => u }));
vi.mock('./copy-link', () => ({ copyBlockLink: vi.fn() }));
vi.mock('./focus-lock', () => ({ NARROW_PANE: 700 }));
import { setCreditConversion, setModelCatalogue, type ModelCaps } from '../shot/models';
import { installShotsPage, madeByVideo, notesOf, savedText, shotsPageFits, shownText } from './shots-page';

const model = (id: string, more: Partial<ModelCaps> = {}): ModelCaps => ({ id, label: id, pricePerSec: { '480p': 5, '720p': 10 }, minDurationSec: 4, maxDurationSec: 8,
  allowedDurations: [4, 8], resolutions: ['480p', '720p'], aspectRatios: ['9:16', '16:9'], nativeDialogue: false, nativeAudio: true, acceptsVoiceReference: false,
  supportsLastFrame: false, usesReferenceTags: false, referenceTagSyntax: 'Image', textOnly: true, deliveryModes: ['first-frame'], defaultDelivery: 'first-frame', ...more });

const shot = (id: string, more = {}) => ({ id, kind: 'clip', voiceover: `words ${id}`, action: `seen ${id}`, camera: 'NEW SCENE — slow push in',
  takes: [], media: [], chosenTakeId: '', durationSec: 4, model: '', resolution: '', aspect: '', inputMode: '', lines: '', ...more });
const page = (readonly = false, board = 'b1') => {
  history.replaceState(null, '', `/?board=${board}`);
  document.body.innerHTML = '';
  const store = { readonly, history: { undoManager: { undoStack: f.steps } }, captureSync: () => {}, undo: () => { f.steps.pop()(); f.change(); }, slots: { blockUpdated: { subscribe: (fn: () => void) => { f.change = fn; return { unsubscribe() {} }; } } } };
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
  setModelCatalogue([model('Fast'), model('Grand', { textOnly: false })], 'Fast');
  setCreditConversion(null);
  f.shots = [shot('shot_1'), shot('shot_2')]; f.wrote = []; f.steps.length = 0; f.change = () => {};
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
  it('opens on the shot a chat named by its number', () => {
    const p = page(); p.open('shot_1', 2);
    expect(document.querySelector('.vs-focus__title')?.textContent).toBe('Shot 2 of 2');
    p.open('shot_1', 9);
    expect(document.querySelector('.vs-focus__title')?.textContent).toBe('Shot 1 of 2');
  });
  it('a tap on a picture the shot starts from shows it full size, and a tap closes it', () => {
    f.shots[0].media = [{ id: 'm1', kind: 'image', role: 'firstFrame', src: 'https://x/first.jpg', poster: 'https://x/small.jpg' }];
    page();
    document.querySelector<HTMLImageElement>('.vs-shots__pics img')!.click();
    expect(document.querySelector('.vs-shots__look img')?.getAttribute('src')).toBe('https://x/first.jpg');
    document.querySelector<HTMLElement>('.vs-shots__look')!.click();
    expect(document.querySelector('.vs-shots__look')).toBeNull();
  });

  const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent!.replace(/\s+/g, ' ').includes(text))!;
  const take = (id: string, more = {}) => ({ id, kind: 'video', status: 'ready', src: `https://x/${id}.mp4`, url: `https://x/${id}.mp4`, createdAt: id, ...more });

  it('one button makes the shot, with the price of what is chosen on it', () => {
    const sent = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    page();
    expect(document.querySelector('.vs-shots__go')!.textContent).toMatch(/Make it\s*20 cr/);
    button('Fast').click();
    button('720p').click();
    expect(f.wrote.pop()).toEqual(['shot_1', { resolution: '720p' }]);
    expect(document.querySelector('.vs-shots__go')!.textContent).toMatch(/40 cr/);
    (document.querySelector('.vs-shots__go') as HTMLButtonElement).click();
    expect(sent).toHaveBeenCalledWith({ type: 'voidspace:shot-generate', shotId: 'shot_1' }, '*');
    expect((document.querySelector('.vs-shots__go') as HTMLButtonElement).disabled).toBe(true);
    // The page said no: the reason is on the shot, and the button works again.
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'voidspace:shot-said', shotId: 'shot_1', ok: false, message: 'Not enough credits.' }, source: window.parent }));
    expect(document.querySelector('.vs-shots__note')!.textContent).toContain('Not enough credits.');
    expect((document.querySelector('.vs-shots__go') as HTMLButtonElement).disabled).toBe(false);
    sent.mockRestore();
  });
  it('says what a model cannot do, with the one fix', () => {
    f.shots[0].model = 'Fast'; f.shots[0].durationSec = 12;
    page();
    expect(document.querySelector('.vs-shots__note')!.textContent).toContain('Fast makes clips up to 8 s.');
    button('Use 8 s').click();
    expect(f.wrote).toEqual([['shot_1', { durationSec: 8 }]]);
    expect(notesOf(shot('x', { model: 'Grand', camera: '' }) as any, model('Grand', { textOnly: false }))[0]!.text).toContain('needs a picture to start from');
  });
  it('a shot the agreed video will make has no button to pay for it twice', () => {
    page(false, 'bv_1');
    expect(document.querySelector('.vs-shots__go')).toBeNull();
    expect(document.querySelector('.vs-shots__foot')!.textContent).toContain('already on the video');
    f.shots[0].takes = [take('vs_take_1')]; f.change();
    expect(document.querySelector('.vs-shots__go')!.textContent).toContain('Make again');
    expect(madeByVideo('b1', shot('x') as any)).toBe(false);
  });
  it('one bar puts every change into the finished video, with its price', () => {
    f.shots[0].takes = [take('vs_take_1')];
    const sent = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    const hear = (data: object) => window.dispatchEvent(new MessageEvent('message', { source: window.parent, data }));
    page(false, 'bv_p1');
    expect(sent).toHaveBeenLastCalledWith({ type: 'voidspace:video-changes', projectId: 'p1' }, '*');
    hear({ type: 'voidspace:video-changes', finished: true, changes: '' });
    expect(document.querySelector('.vs-video-bar')).toBeNull();
    type(areas()[0]!, 'other words'); vi.advanceTimersByTime(600);
    expect(sent).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4000);
    expect(sent).toHaveBeenCalledTimes(2);
    hear({ type: 'voidspace:video-changes', finished: true, changes: 'Shot 1: new words.', credits: 1 });
    expect(document.querySelector('.vs-video-bar')!.textContent).toMatch(/Shot 1: new words\..*Update the video.*about 1 credit/s);
    (document.querySelector('.vs-video-bar button') as HTMLButtonElement).click();
    expect(sent).toHaveBeenLastCalledWith({ type: 'voidspace:video-update', projectId: 'p1' }, '*');
    hear({ type: 'voidspace:video-updated', ok: true, message: 'Updating.' });
    expect(document.querySelector('.vs-video-bar')!.textContent).toBe('Updating.');
    sent.mockRestore();
  });
  it('a shot is taken out on the second tap, and the next one is in view', () => {
    f.shots[0].takes = [take('vs_take_1')]; f.shots[1].takes = [take('vs_take_2')];
    page(false, 'bv_p1');
    button('Take this shot out').click();
    expect(f.wrote).toEqual([]);
    button('Tap again to take this shot out').click();
    expect(f.wrote).toEqual([['shot_1', 'out']]);
    expect(document.querySelectorAll('.vs-shots__shot')).toHaveLength(1);
  });
  it('a shot taken out can be put back, until something else is changed', () => {
    f.shots[0].takes = [take('vs_take_1')]; f.shots[1].takes = [take('vs_take_2')];
    page(false, 'bv_p1');
    const out = () => { button('Take this shot out').click(); button('Tap again to take this shot out').click(); };
    out();
    expect(document.body.textContent).toContain('Shot 1 is out.');
    button('Put it back').click();
    expect(document.querySelectorAll('.vs-shots__shot')).toHaveLength(2);
    expect(document.body.textContent).toContain('Shot 1 of 2');
    expect(document.body.textContent).not.toContain('Put it back');
    out();
    f.steps.push(() => {}); f.change();
    expect(document.body.textContent).not.toContain('Put it back');
  });
  it('a shot taken out before the last update can still be put back, offered once', () => {
    f.shots[0].takes = [take('vs_take_1')]; f.shots[1].takes = [take('vs_take_2')];
    page(false, 'bv_p1');
    const hear = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, source: window.parent as Window }));
    const out = [{ id: 'shot_4', n: 4, card: { voiceover: 'Come by' } }, { id: 'shot_2', n: 2, card: {} }, { id: 'x', n: 1, card: {} }];
    hear({ type: 'voidspace:video-changes', finished: true, changes: '', out });
    const offers = () => [...document.querySelectorAll('.vs-shots__shot:first-child .vs-shots__out')].map(b => b.textContent);
    expect(offers()).toEqual(['Take this shot out', 'Put shot 4 back']);
    button('Put shot 4 back').click();
    expect(f.wrote).toEqual([['shot_4', 'back']]);
    expect(document.body.textContent).toContain('Shot 3 of 3');
    expect(offers()).toEqual(['Take this shot out']);
  });
  it('picks a take', () => {
    f.shots[0].takes = [take('vs_take_1'), take('z')];
    page(false, 'bv_1');
    button('Take 1').click();
    expect(f.wrote).toEqual([['shot_1', { chosenTakeId: 'vs_take_1' }]]);
  });
  it('while a take is made it says so and cannot be asked twice', () => {
    f.shots[0].takes = [take('a'), take('b', { status: 'running', src: '', url: '' })];
    page();
    expect(document.querySelector('.vs-shots__state')!.textContent).toContain('Making this shot');
    expect((document.querySelector('.vs-shots__go') as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/a.mp4');
  });
});
