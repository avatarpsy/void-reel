/**
 * A picture, a recording or a clip of the board on a phone (28 Dec 2026): the one thing, full size.
 *
 * On the canvas these are cards made for a desk. A link to one (`&open=<block>`, what a row in a chat opens) used to
 * show the canvas zoomed to the card: a recording was a small tile with nothing to press, a picture a stamp. Here the
 * picture has the screen (a tap makes it larger, to look closely), a clip has its player, and a recording has play,
 * pause, where it is, how long it is, and its name. It draws the board's own block: there is no second copy.
 */
import { html, nothing, render } from 'lit';

import { displayReference } from '../board/local-reference';
import { withToken } from '../board/parent-auth';
import { boardMedia } from './media-inspector';

import type { MountedBoard } from '../blocksuite/editor';

export interface MediaPage {
  /** False when [id] is not a picture, recording or clip on this board: the caller shows it its old way. */
  open(id: string): boolean;
  close(): void;
  isOpen(): boolean;
}

/** 75.4 → "1:15". */
export const clock = (seconds: number): string => {
  const t = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

const KIND = { image: 'Picture', video: 'Clip', audio: 'Recording' } as const;

/** What it is called: its own name, or what kind of thing it is. Never a file's address or "canvas audio". */
export const mediaTitle = (m: { name?: string; kind: keyof typeof KIND }): string => {
  const name = (m.name ?? '').trim();
  return !name || /^canvas (image|video|audio)$/.test(name) || /^https?:\/\//.test(name) ? KIND[m.kind] : name;
};

export function installMediaPage(board: MountedBoard, container: HTMLElement): MediaPage {
  const el = document.createElement('div');
  el.className = 'vs-focus vs-media';
  el.hidden = true;
  container.append(el);

  let current = '';
  /** The picture at its own size, to look closely. */
  let close_up = false;
  let sound: HTMLAudioElement | null = null;
  let failed = false;
  let off: (() => void) | null = null;

  const find = (id: string) => boardMedia(board).find(m => m.id === id && !m.shotId) ?? null;
  const show = (src: string): string => { const u = src && displayReference(board.std, src, draw); return u ? withToken(u) : ''; };

  function player(src: string): HTMLAudioElement {
    if (sound && sound.dataset.src === src) return sound;
    hush();
    const a = new Audio();
    a.preload = 'metadata';
    a.dataset.src = src;
    for (const type of ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'pause', 'ended'] as const) a.addEventListener(type, draw);
    a.addEventListener('error', () => { failed = true; draw(); });
    a.src = src;
    failed = false;
    sound = a;
    return a;
  }
  function hush(): void {
    if (!sound) return;
    sound.pause();
    sound.removeAttribute('src');
    sound.load?.();
    sound = null;
  }

  function recording(src: string) {
    const a = player(src);
    const length = Number.isFinite(a.duration) ? a.duration : 0;
    const playing = !a.paused && !a.ended;
    return html`<div class="vs-media__sound">
      <button type="button" class="vs-media__play" aria-label=${playing ? 'Pause' : 'Play'}
        @click=${() => { if (playing) a.pause(); else void a.play().catch(() => { failed = true; draw(); }); }}>
        ${playing
          ? html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"></path></svg>`
          : html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"></path></svg>`}
      </button>
      <input type="range" class="vs-media__where" aria-label="Where it is" min="0" max=${length || 1} step="0.1"
        .value=${String(a.currentTime)} ?disabled=${!length}
        @input=${(e: Event) => { a.currentTime = Number((e.target as HTMLInputElement).value); draw(); }} />
      <div class="vs-media__time"><span>${clock(a.currentTime)}</span><span>${length ? clock(length) : ''}</span></div>
      ${failed ? html`<p role="status">This recording could not be played. Check your connection and try again.</p>` : nothing}
    </div>`;
  }

  function draw(): void {
    if (el.hidden) return;
    const m = find(current);
    const src = m ? show(m.url || m.src) : '';
    render(html`
      <header class="vs-focus__bar">
        <button type="button" class="vs-focus__back" @click=${close}>← Board</button>
        <div class="vs-focus__title"><strong>${m ? mediaTitle(m) : 'No longer on this board'}</strong></div>
      </header>
      <div class="vs-media__body ${close_up ? 'is-close' : ''}">${
        !m ? html`<p>It may have been deleted.</p>`
        : m.kind === 'image' ? html`<img class="vs-media__picture" src=${src || nothing} alt=${mediaTitle(m)} decoding="async"
            @click=${() => { close_up = !close_up; draw(); }} />`
        : m.kind === 'video' ? html`<video class="vs-media__clip" src=${src || nothing} poster=${show(m.poster ?? '') || nothing}
            controls playsinline preload="metadata"></video>`
        : recording(src)}</div>`, el);
  }

  // The canvas listens for keys, wheels and presses; none of these are for it.
  for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'wheel', 'touchstart', 'touchmove'] as const) {
    el.addEventListener(type, e => e.stopPropagation(), { passive: true });
  }

  function open(id: string): boolean {
    if (!find(id)) return false;
    if (id !== current) { hush(); close_up = false; }
    current = id;
    if (el.hidden) {
      el.hidden = false;
      document.body.setAttribute('data-doc-focus', '');
      const sub = board.store.slots.blockUpdated.subscribe(() => draw());
      off = () => sub.unsubscribe();
    }
    draw();
    return true;
  }

  function close(): void {
    if (el.hidden) return;
    hush();
    el.querySelector('video')?.pause();
    render(nothing, el);
    el.hidden = true;
    document.body.removeAttribute('data-doc-focus');
    off?.(); off = null;
  }

  return { open, close, isOpen: () => !el.hidden };
}
