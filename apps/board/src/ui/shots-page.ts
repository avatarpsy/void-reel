/**
 * The shots of a video as one page, for a phone (26 Dec 2026).
 *
 * A shot card is a desktop card: on a phone the canvas fits it to the screen and its words come out a few pixels tall,
 * under the drawing tools. So a link to a shot (`&open=<shot>`, what a video's card in the chat opens) shows this
 * instead: every shot in order, its clip or picture, and its words in full-size fields. It draws the board's own shot
 * cards and writes to them, so there is no second copy: the canvas, the agent and the video read what is typed here.
 */
import { copyBlockLink } from './copy-link';
import { NARROW_PANE } from './focus-lock';
import { chosenTake, takeAsMedia, takeThumb } from '../shot/model';
import { readShot, readShots, setShotFields, type ShotView } from '../shot/shots';

import type { MountedBoard } from '../blocksuite/editor';

type Field = 'voiceover' | 'lines' | 'action' | 'camera';

const LABEL: Record<Field, string> = {
  voiceover: 'Words', lines: 'Said on camera', action: 'What is seen', camera: 'Movement',
};
/** Typing is saved this long after the last key, and at once when the field or the page is left. */
const SAVE_MS = 500;
/** How a clip joins the one before it, kept at the head of the movement line. Not the person's words, so not shown. */
const MODE = /^\s*(continuous|bridged|new[\s-]+scene)\b\s*[—–:-]*\s*/i;

export const shownText = (key: Field, value: string): string => (key === 'camera' ? value.replace(MODE, '') : value);
export const savedText = (key: Field, typed: string, before: string): string =>
  (key === 'camera' ? (MODE.exec(before)?.[0] ?? '') : '') + typed.trim();

/** The fields a shot shows: the ones it uses, plus what every shot has. */
export function fieldsOf(s: ShotView): Field[] {
  if (s.kind === 'hyperframes') return ['action'];
  return ['voiceover', ...(s.lines ? ['lines' as const] : []), 'action', 'camera'];
}

export interface ShotsPage { open(id: string): void; close(): void; isOpen(): boolean }

export const shotsPageFits = (win: { innerWidth: number } = window): boolean => win.innerWidth < NARROW_PANE;

export function installShotsPage(board: MountedBoard, container: HTMLElement): ShotsPage {
  const { std, store } = board;
  const el = document.createElement('div');
  el.className = 'vs-focus vs-shots';
  el.hidden = true;
  container.append(el);

  let sub: { unsubscribe(): void } | null = null;
  let current = '';
  const waiting = new Map<HTMLTextAreaElement, ReturnType<typeof setTimeout>>();

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  const grow = (area: HTMLTextAreaElement) => { area.style.height = 'auto'; area.style.height = `${area.scrollHeight}px`; };

  function save(area: HTMLTextAreaElement): void {
    clearTimeout(waiting.get(area));
    waiting.delete(area);
    const { shot = '', field } = area.dataset as { shot?: string; field?: Field };
    const now = field && readShot(std, shot);
    if (!now || store.readonly) return;
    const next = savedText(field, area.value, now[field]);
    if (next !== now[field]) setShotFields(std, shot, { [field]: next });
  }
  const saveAll = () => { for (const area of [...waiting.keys()]) save(area); };

  function media(s: ShotView): HTMLElement | null {
    const take = chosenTake(s.takes, s.chosenTakeId);
    const pictures = s.media.filter(m => m.kind === 'image');
    const still = (pictures.find(m => m.role === 'firstFrame') ?? pictures[0])?.src ?? '';
    if (take && take.kind !== 'image') {
      const video = make('video', 'vs-shots__media');
      Object.assign(video, { src: takeAsMedia(take).src, controls: true, playsInline: true, preload: 'none', poster: takeThumb(take) || still });
      return video;
    }
    const src = take ? takeAsMedia(take).src : still;
    if (!src) return null;
    const img = make('img', 'vs-shots__media');
    Object.assign(img, { src, alt: '', loading: 'lazy' });
    return img;
  }

  function card(s: ShotView, n: number): HTMLElement {
    const box = make('section', 'vs-shots__shot');
    box.dataset.shot = s.id;
    const head = make('h2', '', `Shot ${n}`);
    if (s.durationSec) head.append(make('span', '', `${s.durationSec} s`));
    box.append(head);
    const shown = media(s);
    if (shown) box.append(shown);
    for (const key of fieldsOf(s)) {
      const label = make('label', '', LABEL[key]);
      const area = make('textarea');
      Object.assign(area, { value: shownText(key, s[key]), rows: 1, readOnly: store.readonly });
      Object.assign(area.dataset, { shot: s.id, field: key });
      label.append(area);
      box.append(label);
    }
    if (chosenTake(s.takes, s.chosenTakeId)) {
      box.append(make('p', '', 'This clip is made. To use a change here, ask for the shot again in the chat.'));
    }
    return box;
  }

  function paint(): void {
    const shots = readShots(std);
    const bar = make('header', 'vs-focus__bar');
    const back = make('button', 'vs-focus__back', '← Board');
    const title = make('div', 'vs-focus__title');
    title.append(make('strong', '', shots.length === 1 ? '1 shot' : `${shots.length} shots`));
    const actions = make('div', 'vs-focus__actions');
    const copy = make('button', 'vs-focus__btn', 'Copy link');
    back.type = copy.type = 'button';
    back.onclick = close;
    copy.onclick = () => void copyBlockLink(current);
    actions.append(copy);
    bar.append(back, title, actions);
    const list = make('div', 'vs-shots__list');
    list.append(...shots.map((s, i) => card(s, i + 1)));
    el.replaceChildren(bar, list);
    el.querySelectorAll('textarea').forEach(grow);
  }

  /** The board changed under the page: another person, the agent, a clip that landed. The field being typed in stays. */
  function refresh(): void {
    const shots = readShots(std);
    const had = [...el.querySelectorAll<HTMLElement>('.vs-shots__shot')];
    const typing = document.activeElement as HTMLElement | null;
    if (had.length !== shots.length || had.some((x, i) => x.dataset.shot !== shots[i]!.id)) {
      if (el.contains(typing) && typing?.tagName === 'TEXTAREA') return;
      const at = el.querySelector('.vs-shots__list')?.scrollTop ?? 0;
      paint();
      el.querySelector('.vs-shots__list')!.scrollTop = at;
      return;
    }
    shots.forEach((s, i) => {
      const box = had[i]!;
      const old = box.querySelector<HTMLMediaElement | HTMLImageElement>('.vs-shots__media');
      const now = media(s) as HTMLMediaElement | HTMLImageElement | null;
      if ((old?.getAttribute('src') ?? '') !== (now?.getAttribute('src') ?? '')) {
        const fresh = card(s, i + 1);
        if (!box.contains(typing)) { box.replaceWith(fresh); fresh.querySelectorAll('textarea').forEach(grow); return; }
      }
      box.querySelectorAll('textarea').forEach(area => {
        const text = shownText(area.dataset.field as Field, s[area.dataset.field as Field]);
        if (area === typing || waiting.has(area) || area.value === text) return;
        area.value = text;
        grow(area);
      });
    });
  }

  let queued = false;
  const onChange = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; if (!el.hidden) refresh(); });
  };

  el.addEventListener('input', e => {
    const area = e.target as HTMLTextAreaElement;
    if (area.tagName !== 'TEXTAREA') return;
    grow(area);
    clearTimeout(waiting.get(area));
    waiting.set(area, setTimeout(() => save(area), SAVE_MS));
  });
  el.addEventListener('focusout', e => { if (waiting.has(e.target as HTMLTextAreaElement)) save(e.target as HTMLTextAreaElement); });
  // The canvas listens for keys, wheels and presses; none of these are for it.
  for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'wheel', 'paste', 'copy', 'cut', 'touchstart', 'touchmove'] as const) {
    el.addEventListener(type, e => e.stopPropagation(), { passive: true });
  }
  // Before the board's own last save on the way out (cloud-sync listens on the same events, later in the path).
  window.addEventListener('pagehide', saveAll, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveAll(); }, true);

  function open(id: string): void {
    current = id;
    el.hidden = false;
    document.body.setAttribute('data-doc-focus', '');
    paint();
    const at = [...el.querySelectorAll<HTMLElement>('.vs-shots__shot')].findIndex(x => x.dataset.shot === id);
    if (at > 0) el.querySelectorAll('.vs-shots__shot')[at]!.scrollIntoView();
    sub ??= store.slots.blockUpdated.subscribe(onChange);
  }

  function close(): void {
    if (el.hidden) return;
    saveAll();
    el.hidden = true;
    el.replaceChildren();
    document.body.removeAttribute('data-doc-focus');
    sub?.unsubscribe();
    sub = null;
  }

  return { open, close, isOpen: () => !el.hidden };
}
