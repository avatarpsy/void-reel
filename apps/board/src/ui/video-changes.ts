/**
 * What changed on a video's board since the video was made, and the one button that puts it in: another take, a shorter
 * shot, new words, a shot taken out. The website says what changed and what it costs (`/api/studio/video-route`
 * `changes`), so the bar never guesses; the shots page and the script page show the same one.
 */
import { html, nothing } from 'lit';

import type { ShotCard } from '../shot/shots';

/** The board's own save goes first; the answer is read from what was saved. */
const ASK_AFTER_MS = 3500;

/** A shot taken out of the video that it still keeps whole. */
export interface ShotOut { id: string; n: number; card: ShotCard }

export interface VideoChanges { bar(): unknown; out(): ShotOut[]; changed(): void; start(): void; stop(): void }

export function videoChanges(draw: () => void, saveAll: () => void): VideoChanges {
  const boardId = new URLSearchParams(location.search).get('board') ?? '';
  const projectId = boardId.startsWith('bv_') ? boardId.slice(3) : '';
  let now: { finished?: boolean; changes?: string; note?: string; credits?: number; /** Done by the agent in the chat, not by this button alone. */ in_chat?: boolean; out?: ShotOut[] } = {};
  let state: '' | 'sending' | 'sent' = '';
  let said = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tell = (type: string) => window.parent?.postMessage({ type, projectId }, '*');
  const ask = () => { clearTimeout(timer); timer = undefined; tell('voidspace:video-changes'); };
  const hear = (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    if (e.data?.type === 'voidspace:video-changes') { now = e.data; draw(); }
    if (e.data?.type === 'voidspace:video-updated') {
      state = e.data.ok ? 'sent' : '';
      said = String(e.data.message || '');
      if (!e.data.ok) ask();
      draw();
    }
  };
  return {
    start() { if (projectId) { state = ''; said = ''; window.addEventListener('message', hear); ask(); } },
    stop() { clearTimeout(timer); window.removeEventListener('message', hear); },
    changed() {
      if (!projectId || !now.finished) return;
      if (state === 'sent') { state = ''; said = ''; }
      clearTimeout(timer);
      timer = setTimeout(ask, ASK_AFTER_MS);
    },
    out: () => (now.finished && Array.isArray(now.out) ? now.out.filter(s => /^shot_\d+$/.test(String(s?.id)) && s.n > 0 && !!s.card) : []),
    bar() {
      if (!projectId || (!said && !(now.finished && (now.changes || now.note)))) return nothing;
      const free = !(now.credits! > 0);
      return html`<div class="vs-video-bar" role="status"><span>${said || [now.changes, now.note].filter(Boolean).join(' ')}</span>${
        state === 'sent' || !now.changes ? nothing : html`<button type="button" ?disabled=${state === 'sending'} @click=${() => {
          saveAll(); state = 'sending'; said = ''; draw(); tell('voidspace:video-update');
        }}>${state === 'sending' ? 'Updating…' : 'Update the video'}<small>${now.in_chat ? 'in the chat' : free ? 'free' : `about ${now.credits} credit${now.credits === 1 ? '' : 's'}`}</small></button>`}</div>`;
    },
  };
}
