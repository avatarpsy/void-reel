/**
 * The shots of a video on a phone (26 Dec 2026): one shot fills the screen, a swipe is the next one.
 *
 * A shot card is a desktop card: on a phone the canvas fits it to the screen and its words come out a few pixels tall.
 * So a link to a shot (`&open=<shot>`, what a video's card in the chat opens) shows this instead: a strip of the shots,
 * the clip and its takes, the words in full-size fields, one line that says what makes the shot, and one button with
 * its price. Everything about a model (what it takes, its lengths, its price, what is wrong and the one fix) is asked
 * of `shot/models.ts`, as the web card asks it, so the two never say different things. It draws the board's own shots
 * and writes to them: there is no second copy.
 */
import { html, nothing, render } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { uploadBlob } from '../board/document-export';
import { displayReference } from '../board/local-reference';
import { withToken } from '../board/parent-auth';
import { chosenTake, readyTakes, takeAsMedia, takeThumb, type ShotMedia, type ShotTake } from '../shot/model';
import {
  allModels, aspectFor, buttonPrice, cardNotes, effectiveModel, estimateShotCredits, findModel, generationMedia, generationTag,
  inputModesOf, inputProblems, isFrameRole, isTextOnly, lengthChoices, modelLine, needsPicture, onModelCatalogue, plannedSeconds,
  priceLine, priceSize, refKindsTaken, refLimit, resolutionFor, resolveInputMode, sentMedia, takeLengthNote, takesFirstFrame,
  takesLastFrame, type CardNote, type ModelCaps, type NoteFix,
} from '../shot/models';
import { addMedia, chooseTake, deleteShot, putShotBack, readShot, readShots, removeMedia, setShotFields, type ShotView } from '../shot/shots';
import { onTakeProgress, takeProgress } from '../shot/take-progress';
import { copyBlockLink } from './copy-link';
import { NARROW_PANE } from './focus-lock';
import { videoChanges, type ShotOut } from './video-changes';

import type { MountedBoard } from '../blocksuite/editor';

type Field = 'voiceover' | 'lines' | 'action' | 'camera';

const LABEL: Record<Field, string> = {
  voiceover: 'Words', lines: 'Said on camera', action: 'What is seen', camera: 'Movement',
};
const EMPTY: Record<Field, string> = {
  voiceover: 'What is said over this shot', lines: 'What you say to the camera', action: 'Who, where, and what happens', camera: 'How the camera moves',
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

/** What stops this shot or needs saying, in the web card's words: what would be refused first, then the rest. */
export function notesOf(s: ShotView, caps: ModelCaps | null, ratio: number | null = null): CardNote[] {
  const notes = cardNotes(s, caps, ratio);
  const picture = needsPicture(s, caps);
  const saidAlready = notes.some(n => n.fix?.kind === 'remove');
  return [
    ...(picture ? [{ text: picture }] : []),
    ...inputProblems(s, caps).filter(p => !(p.reason === 'input_ignored' && saidAlready)).map(p => ({ text: p.message })),
    ...notes,
  ];
}

/**
 * A video agreed in the chat makes its own shots, at the price on its card: until one is made there is nothing to
 * press here, or the person would pay for it twice. Its board is `bv_<project>`.
 */
export const madeByVideo = (boardId: string, s: ShotView): boolean => boardId.startsWith('bv_') && !readyTakes(s.takes).length;

/** `nth` (1 for the first) names the shot by its place: a chat knows its shots by number, not by their ids. */
export interface ShotsPage { open(id: string, nth?: number): void; close(): void; isOpen(): boolean }

export const shotsPageFits = (win: { innerWidth: number } = window): boolean => win.innerWidth < NARROW_PANE;

export function installShotsPage(board: MountedBoard, container: HTMLElement): ShotsPage {
  const { std, store } = board;
  const boardId = new URLSearchParams(location.search).get('board') ?? '';
  const el = document.createElement('div');
  el.className = 'vs-focus vs-shots';
  el.hidden = true;
  container.append(el);

  const subs: Array<() => void> = [];
  let current = '';
  let sheet = false;
  /** A picture being looked at full size. */
  let look = '';
  const see = (src: string) => { look = show(src); draw(); };
  /** Shots just asked for, until their take appears or the page says why not. */
  const asked = new Set<string>();
  const said = new Map<string, string>();
  /** The shot a first tap on "Take this shot out" was for. */
  let leaving = '';
  /** The shot just taken out, and its undo step: it can be put back until something else is changed. */
  let gone: { id: string; n: number; step: unknown } | null = null;
  const lastStep = (): unknown => store.history.undoManager.undoStack.at(-1);
  const adding = new Set<string>();
  const ratios = new Map<string, number>();
  const waiting = new Map<HTMLTextAreaElement, ReturnType<typeof setTimeout>>();

  const pager = () => el.querySelector<HTMLElement>('.vs-shots__pager');
  const grow = (area: HTMLTextAreaElement) => {
    // Measuring makes it short for a moment, which would pull a page that is scrolled to its end upwards.
    const shot = area.closest('.vs-shots__shot'); const at = shot?.scrollTop ?? 0;
    area.style.height = 'auto'; area.style.height = `${area.scrollHeight}px`;
    if (shot && shot.scrollTop !== at) shot.scrollTop = at;
  };
  const show = (src: string): string => { const u = src && displayReference(std, src, draw); return u ? withToken(u) : ''; };

  // ── typing ────────────────────────────────────────────────────────────────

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
  const video = videoChanges(() => draw(), saveAll);

  /** Words that changed elsewhere (another person, the agent). The field being typed in is never touched. */
  function fill(shots: ShotView[]): void {
    const by = new Map(shots.map(s => [s.id, s]));
    el.querySelectorAll('textarea').forEach(area => {
      const { shot = '', field } = area.dataset as { shot?: string; field: Field };
      const s = by.get(shot);
      if (!s || area === document.activeElement || waiting.has(area)) return;
      const text = shownText(field, s[field]);
      if (area.value !== text) area.value = text;
      grow(area);
    });
  }

  // ── what a shot is made with ──────────────────────────────────────────────

  const change = (s: ShotView, patch: Record<string, unknown>) => { setShotFields(std, s.id, patch as never); };
  function chooseModel(s: ShotView, id: string): void {
    if (id === s.model) return;
    // A model that mixes frames and references shows both: a choice made for one that does not must not keep filtering.
    change(s, inputModesOf(findModel(id)) === 'mixed' ? { model: id, inputMode: '' } : { model: id });
  }
  function fix(s: ShotView, f: NoteFix): void {
    if (f.kind === 'aspect') change(s, { aspect: f.value });
    else if (f.kind === 'duration') change(s, { durationSec: f.value });
    else removeMedia(std, s.id, f.mediaId);
  }

  /** The first frame's own shape, measured once: a mismatch is said before it is paid for. */
  function ratioFor(s: ShotView, caps: ModelCaps | null): number | null {
    const first = sentMedia(s, caps).find(m => m.role === 'firstFrame' && m.kind === 'image');
    const src = first ? show(first.src) : '';
    if (!src) return null;
    if (!ratios.has(src)) {
      ratios.set(src, 0);
      const img = new Image();
      img.onload = () => { if (img.naturalHeight) { ratios.set(src, img.naturalWidth / img.naturalHeight); draw(); } };
      img.src = src;
    }
    return ratios.get(src) || null;
  }

  function ask(s: ShotView): void {
    saveAll();
    said.delete(s.id);
    asked.add(s.id);
    window.parent?.postMessage({ type: 'voidspace:shot-generate', shotId: s.id }, '*');
    draw();
  }

  async function addPicture(s: ShotView, role: 'firstFrame' | 'lastFrame' | 'reference', input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = '';
    if (!file || adding.has(s.id)) return;
    adding.add(s.id);
    said.delete(s.id);
    draw();
    try {
      const url = await uploadBlob(file, file.name || 'picture', 'durable');
      addMedia(std, s.id, { kind: 'image', role, src: url, url, name: file.name || 'Picture' } as Omit<ShotMedia, 'id'>);
    } catch (e) { said.set(s.id, e instanceof Error ? e.message : 'That picture could not be added.'); }
    adding.delete(s.id);
    draw();
  }

  // ── the page ──────────────────────────────────────────────────────────────

  const still = (s: ShotView): string => {
    const pictures = s.media.filter(m => m.kind === 'image');
    return (pictures.find(m => m.role === 'firstFrame') ?? pictures[0])?.src ?? '';
  };
  const poster = (s: ShotView): string => {
    const take = chosenTake(s.takes, s.chosenTakeId);
    return show((take && takeThumb(take)) || still(s));
  };
  const newest = (s: ShotView): ShotTake | null =>
    s.takes.reduce<ShotTake | null>((a, t) => (!a || t.createdAt > a.createdAt ? t : a), null);
  const running = (s: ShotView): ShotTake | null => { const t = newest(s); return t?.status === 'running' ? t : null; };

  function stage(s: ShotView, near: boolean) {
    const take = chosenTake(s.takes, s.chosenTakeId);
    const making = running(s);
    const failed = !making && newest(s)?.status === 'failed' ? newest(s) : null;
    const pic = poster(s);
    const src = take ? show(takeAsMedia(take).src) : '';
    const body = take && take.kind !== 'image'
      ? html`<video class="vs-shots__media" src=${near ? src : nothing} poster=${pic || nothing} controls playsinline preload="none"></video>`
      : (src || pic) ? html`<img class="vs-shots__media" src=${src || pic} alt="" loading="lazy" decoding="async"
          @click=${() => { look = src || pic; draw(); }} />` : nothing;
    const progress = making ? takeProgress(making.id) : null;
    return html`
      ${body === nothing && !making && !failed && !asked.has(s.id) ? html`<div class="vs-shots__none">Nothing made yet</div>` : body}
      ${making || asked.has(s.id) ? html`<div class="vs-shots__state" role="status"><i></i><span>${progress?.label || 'Making this shot…'}</span>${
        making && progress?.cancellable ? html`<button type="button" @click=${() =>
          window.parent?.postMessage({ type: 'voidspace:take-cancel', shotId: s.id, takeId: making.id }, '*')}>Stop</button>` : nothing}</div>` : nothing}
      ${failed ? html`<p class="vs-shots__bad" role="status">The last try failed. ${failed.error || ''}</p>` : nothing}
      ${takes(s, take)}`;
  }

  function takes(s: ShotView, chosen: ShotTake | null) {
    const ready = readyTakes(s.takes);
    if (ready.length < 2) return nothing;
    return html`<div class="vs-shots__takes" role="radiogroup" aria-label="Takes">${repeat(ready, t => t.id, (t, i) => {
      const thumb = show(takeThumb(t));
      return html`<button type="button" role="radio" aria-checked=${t.id === chosen?.id ? 'true' : 'false'} ?disabled=${store.readonly}
        @click=${() => chooseTake(std, s.id, t.id)}>${thumb ? html`<img src=${thumb} alt="" loading="lazy" />` : nothing}<span>Take ${i + 1}</span></button>`;
    })}</div>`;
  }

  /** The pictures the model starts from, only the kinds it takes. */
  function inputs(s: ShotView, caps: ModelCaps | null) {
    const mode = resolveInputMode(s, caps);
    const sent = new Set(generationMedia(s, caps).sent.map(m => m.id));
    const pictures = s.media.filter(m => m.kind === 'image' && (mode === null || (mode === 'frames') === isFrameRole(m.role)));
    const has = (role: string) => s.media.some(m => m.role === role);
    const refs = s.media.filter(m => m.kind === 'image' && !isFrameRole(m.role)).length;
    const add = (role: 'firstFrame' | 'lastFrame' | 'reference', label: string) => html`<label class="vs-shots__add">
      <input type="file" accept="image/*" @change=${(e: Event) => void addPicture(s, role, e.target as HTMLInputElement)} /><b>+</b>${label}</label>`;
    const adds = store.readonly || adding.has(s.id) ? [] : [
      ...(mode !== 'refs' && takesFirstFrame(caps) && !has('firstFrame') ? [add('firstFrame', 'First picture')] : []),
      ...(mode !== 'refs' && takesLastFrame(caps) && has('firstFrame') && !has('lastFrame') ? [add('lastFrame', 'Last picture')] : []),
      ...(mode !== 'frames' && refKindsTaken(caps).includes('image') && refs < (refLimit(caps, 'image') ?? Infinity) ? [add('reference', 'Person or thing to keep')] : []),
    ];
    if (!pictures.length && !adds.length && !adding.has(s.id)) return nothing;
    const name = (m: ShotMedia) => (m.role === 'firstFrame' ? 'First' : m.role === 'lastFrame' ? 'Last' : generationTag(s, caps, m.id) || m.name || 'Picture');
    return html`<div class="vs-shots__in">
      <h3>Starts from</h3>
      ${inputModesOf(caps) === 'framesOrRefs' && !store.readonly ? html`<div class="vs-shots__chips" role="radiogroup" aria-label="Starts from">${
        ([['frames', 'A picture'], ['refs', 'People and things to keep']] as const).map(([m, label]) =>
          chip(label, mode === m, () => change(s, { inputMode: m })))}</div>` : nothing}
      <div class="vs-shots__pics">
        ${repeat(pictures, m => m.id, m => html`<figure class=${sent.has(m.id) ? '' : 'is-off'}><img src=${show(m.poster || m.src) || nothing} alt="" loading="lazy"
          @click=${() => see(m.src || m.poster || '')} />
          <figcaption>${name(m)}</figcaption>${store.readonly ? nothing : html`<button type="button" aria-label="Remove this picture"
            @click=${() => removeMedia(std, s.id, m.id)}>✕</button>`}</figure>`)}
        ${adding.has(s.id) ? html`<span class="vs-shots__add">Adding…</span>` : adds}
      </div>
    </div>`;
  }

  const chip = (label: string, on: boolean, run: () => void) =>
    html`<button type="button" role="radio" class="vs-shots__chip" aria-checked=${on ? 'true' : 'false'} @click=${run}>${label}</button>`;

  function takeOut(s: ShotView): void {
    if (leaving !== s.id) { leaving = s.id; draw(); return; }
    leaving = '';
    const shots = readShots(std); const at = shots.findIndex(x => x.id === s.id);
    current = (shots[at + 1] ?? shots[at - 1])?.id ?? '';
    if (deleteShot(std, s.id)) {
      // What they change next is a step of its own.
      store.captureSync();
      gone = { id: s.id, n: at + 1, step: lastStep() };
    }
    draw();
  }

  function putBack(): void {
    if (!gone) return;
    const { id } = gone;
    gone = null;
    store.undo();
    current = id;
    draw();
    stay();
  }

  /** Taken out in an earlier visit: the video keeps such a shot whole, so it comes back as it was. */
  function putBackKept(s: ShotOut): void {
    if (!putShotBack(std, board.surfaceId, s.id, s.card)) return;
    store.captureSync();
    gone = null;
    current = s.id;
    draw();
    stay();
  }

  /** Quiet, under "Take this shot out": most shots that are out are meant to be. */
  function keptShots(shots: ShotView[]) {
    if (store.readonly) return nothing;
    return video.out().filter(s => s.id !== gone?.id && !shots.some(x => x.id === s.id))
      .map(s => html`<button type="button" class="vs-shots__out" @click=${() => putBackKept(s)}>Put shot ${s.n} back</button>`);
  }

  function backBar() {
    if (gone && (gone.step === undefined || lastStep() !== gone.step)) gone = null;
    return gone ? html`<div class="vs-video-bar" role="status"><span>Shot ${gone.n} is out.</span><button type="button" @click=${putBack}>Put it back</button></div>` : nothing;
  }

  function shotPage(s: ShotView, i: number, at: number, shots: ShotView[]) {
    const count = shots.length;
    const graphic = s.kind === 'hyperframes';
    const caps = graphic ? null : effectiveModel(s.model);
    const theirs = madeByVideo(boardId, s);
    const take = chosenTake(s.takes, s.chosenTakeId);
    const notes = graphic || theirs || store.readonly ? [] : notesOf(s, caps, ratioFor(s, caps));
    const first = said.has(s.id) ? { text: said.get(s.id)! } as CardNote : notes[0];
    return html`<section class="vs-shots__shot" data-shot=${s.id} aria-label="Shot ${i + 1}">
      <div class="vs-shots__in-shot">
        ${stage(s, Math.abs(i - at) < 2)}
        ${first ? html`<div class="vs-shots__note" role="status"><span>${first.text}</span>${first.fix
          ? html`<button type="button" @click=${() => fix(s, first.fix!)}>${first.fix.label}</button>` : nothing}</div>` : nothing}
        ${repeat(fieldsOf(s), k => k, key => html`<label>${LABEL[key]}<textarea rows="1" data-shot=${s.id} data-field=${key}
          placeholder=${EMPTY[key]} ?readonly=${store.readonly}></textarea></label>`)}
        ${graphic || theirs ? nothing : inputs(s, caps)}
        ${store.readonly || !take ? nothing : html`<p>${takeLengthNote(take) || 'What is seen and how it moves change when the shot is made again.'}</p>`}
        ${store.readonly || theirs || !boardId.startsWith('bv_') || count < 2 ? nothing : html`<button type="button" class="vs-shots__out"
          @click=${() => takeOut(s)}>${leaving === s.id ? 'Tap again to take this shot out' : 'Take this shot out'}</button>`}
        ${keptShots(shots)}
      </div>
    </section>`;
  }

  /** What makes this shot, and the one button that spends: the price is on it. */
  function foot(s: ShotView) {
    if (store.readonly || s.kind === 'hyperframes') return nothing;
    const caps = effectiveModel(s.model);
    if (madeByVideo(boardId, s)) {
      return html`<footer class="vs-shots__foot"><p>${running(s) ? 'Your video is making this shot.' : 'Your video makes this shot. Its price is already on the video’s card.'}</p></footer>`;
    }
    const seconds = plannedSeconds(s);
    const line = caps ? [seconds ? `${seconds} s` : '', aspectFor(s, caps), (caps.resolutions?.length ?? 0) > 1 ? resolutionFor(s, caps) : '',
      caps.nativeAudio || caps.nativeDialogue ? 'sound' : 'no sound'].filter(Boolean).join(' · ') : 'What makes this shot';
    const price = buttonPrice(estimateShotCredits(s));
    const busy = !!running(s) || asked.has(s.id);
    const words = !!s.action.trim();
    return html`<footer class="vs-shots__foot">
      <button type="button" class="vs-shots__setup" aria-haspopup="dialog" aria-expanded=${sheet ? 'true' : 'false'}
        @click=${() => { sheet = true; draw(); }}><b>${caps?.label ?? 'Choose a model'}</b><span>${line}</span></button>
      <button type="button" class="vs-shots__go" ?disabled=${busy || !words || !caps} @click=${() => ask(s)}>${
        busy ? 'Making…' : readyTakes(s.takes).length ? 'Make again' : 'Make it'}${!busy && price ? html`<small>${price}</small>` : nothing}</button>
    </footer>`;
  }

  /** Only real choices, all from the model's own data, each model priced at the size this shot would be made in. */
  function setup(s: ShotView) {
    if (!sheet || store.readonly) return nothing;
    const caps = effectiveModel(s.model);
    const shut = () => { sheet = false; draw(); };
    const seconds = plannedSeconds(s);
    const shapes = caps?.aspectRatios ?? [];
    const sizes = caps?.resolutions ?? [];
    const group = (title: string, body: unknown) => html`<h3>${title}</h3><div class="vs-shots__chips" role="radiogroup" aria-label=${title}>${body}</div>`;
    return html`<div class="vs-shots__shade" @click=${shut}></div>
      <div class="vs-shots__sheet" role="dialog" aria-label="What makes this shot">
        <header><strong>What makes this shot</strong><button type="button" @click=${shut}>Done</button></header>
        <div class="vs-shots__sheetbody">
          ${caps ? group('Length', lengthChoices(caps).map(n => chip(`${n} s`, n === seconds, () => change(s, { durationSec: n })))) : nothing}
          ${shapes.length > 1 ? group('Shape', shapes.map(a => chip(a, a === aspectFor(s, caps!), () => change(s, { aspect: a })))) : nothing}
          ${sizes.length > 1 ? group('Quality', sizes.map(r => chip(r, r === resolutionFor(s, caps!), () => change(s, { resolution: r })))) : nothing}
          <h3>Model</h3>
          <div class="vs-shots__models" role="radiogroup" aria-label="Model">${repeat(allModels(), m => m.id, m => {
            const res = resolutionFor({ resolution: s.resolution, model: m.id }, m);
            const at = priceSize(m, res);
            return html`<button type="button" role="radio" aria-checked=${m.id === caps?.id ? 'true' : 'false'} @click=${() => chooseModel(s, m.id)}>
              <span><b>${m.label}</b><small>${modelLine(m)}${isTextOnly(m) ? '' : ', needs a picture'}</small></span>
              <em>${priceLine(m, res)}${at ? html`<i>${at}</i>` : nothing}</em></button>`;
          })}</div>
        </div>
      </div>`;
  }

  function draw(): void {
    if (el.hidden) return;
    const shots = readShots(std);
    for (const s of shots) if (running(s)) asked.delete(s.id);
    const at = Math.max(0, shots.findIndex(s => s.id === current));
    const s = shots[at];
    render(html`
      <header class="vs-focus__bar">
        <button type="button" class="vs-focus__back" @click=${close}>← Board</button>
        <div class="vs-focus__title"><strong>${shots.length ? `Shot ${at + 1} of ${shots.length}` : 'No shots yet'}</strong></div>
        <div class="vs-focus__actions"><button type="button" class="vs-focus__btn" @click=${() => void copyBlockLink(current)}>Copy link</button></div>
      </header>
      ${shots.length > 1 ? html`<nav class="vs-shots__strip" aria-label="Shots">${repeat(shots, x => x.id, (x, i) => {
        const pic = poster(x);
        return html`<button type="button" aria-label="Shot ${i + 1}" aria-current=${i === at ? 'true' : nothing}
          class=${running(x) || asked.has(x.id) ? 'is-making' : ''} @click=${() => go(i)}>${pic ? html`<img src=${pic} alt="" loading="lazy" />` : nothing}<span>${i + 1}</span></button>`;
      })}</nav>` : nothing}
      <div class="vs-shots__pager" @scroll=${onSwipe}>${repeat(shots, x => x.id, (x, i) => shotPage(x, i, at, shots))}</div>
      ${backBar()}
      ${video.bar()}
      ${s ? foot(s) : nothing}
      ${s ? setup(s) : nothing}
      ${look ? html`<div class="vs-shots__look" role="dialog" aria-label="Picture" @click=${() => { look = ''; draw(); }}>
        <img src=${look} alt="" /><button type="button">Close</button></div>` : nothing}`, el);
    fill(shots);
  }

  // ── moving between shots ──────────────────────────────────────────────────

  function go(i: number, smooth = true): void {
    const p = pager();
    if (!p) return;
    p.scrollTo?.({ left: i * p.clientWidth, behavior: smooth ? 'smooth' : 'instant' });
  }
  let swiping = false;
  function onSwipe(): void {
    if (swiping) return;
    swiping = true;
    requestAnimationFrame(() => {
      swiping = false;
      const p = pager();
      if (!p?.clientWidth) return;
      const id = p.children[Math.round(p.scrollLeft / p.clientWidth)]?.getAttribute('data-shot') ?? '';
      if (!id || id === current) return;
      current = id;
      el.querySelectorAll('video').forEach(v => { if (!v.paused && !v.closest(`[data-shot="${id}"]`)) v.pause(); });
      draw();
      const here = el.querySelector<HTMLElement>('.vs-shots__strip [aria-current]');
      const strip = here?.parentElement;
      if (here && strip) strip.scrollTo?.({ left: here.offsetLeft - (strip.clientWidth - here.offsetWidth) / 2, behavior: 'smooth' });
    });
  }
  /** The keyboard, a rotation: the shot in view stays in view. */
  const stay = () => {
    const at = [...(pager()?.children ?? [])].findIndex(x => x.getAttribute('data-shot') === current);
    if (at >= 0) go(at, false);
    el.querySelectorAll('textarea').forEach(grow);
  };

  let queued = false;
  const onChange = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; draw(); });
  };

  el.addEventListener('input', e => {
    const area = e.target as HTMLTextAreaElement;
    if (area.tagName !== 'TEXTAREA') return;
    grow(area);
    clearTimeout(waiting.get(area));
    waiting.set(area, setTimeout(() => save(area), SAVE_MS));
  });
  // While a field is typed in, the strip and the button make room for the words.
  el.addEventListener('focusin', e => el.toggleAttribute('data-typing', (e.target as HTMLElement).tagName === 'TEXTAREA'));
  el.addEventListener('focusout', e => {
    el.removeAttribute('data-typing');
    if (waiting.has(e.target as HTMLTextAreaElement)) save(e.target as HTMLTextAreaElement);
  });
  // The canvas listens for keys, wheels and presses; none of these are for it.
  for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'wheel', 'paste', 'copy', 'cut', 'touchstart', 'touchmove'] as const) {
    el.addEventListener(type, e => e.stopPropagation(), { passive: true });
  }
  // Before the board's own last save on the way out (cloud-sync listens on the same events, later in the path).
  window.addEventListener('pagehide', saveAll, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveAll(); }, true);
  // The host page's answer to "make this shot": only a refusal needs words, a take speaks for itself.
  window.addEventListener('message', e => {
    if (e.source !== window.parent || e.data?.type !== 'voidspace:shot-said') return;
    const id = String(e.data.shotId ?? '');
    asked.delete(id);
    if (e.data.ok === false && !newest(readShot(std, id) ?? ({ takes: [] } as never))?.error) said.set(id, String(e.data.message || 'This shot could not be made.'));
    draw();
  });

  function open(id: string, nth?: number): void {
    const shut = el.hidden;
    current = (nth && readShots(std)[nth - 1]?.id) || id;
    id = current;
    el.hidden = false;
    document.body.setAttribute('data-doc-focus', '');
    draw();
    go(Math.max(0, readShots(std).findIndex(s => s.id === id)), false);
    if (!shut) return;
    const sub = store.slots.blockUpdated.subscribe(() => { onChange(); video.changed(); });
    video.start();
    subs.push(() => sub.unsubscribe(), video.stop, onModelCatalogue(onChange), onTakeProgress(onChange));
    window.addEventListener('resize', stay);
    subs.push(() => window.removeEventListener('resize', stay));
  }

  function close(): void {
    if (el.hidden) return;
    saveAll();
    render(nothing, el);
    el.hidden = true;
    sheet = false;
    look = '';
    document.body.removeAttribute('data-doc-focus');
    subs.splice(0).forEach(off => off());
  }

  return { open, close, isOpen: () => !el.hidden };
}
