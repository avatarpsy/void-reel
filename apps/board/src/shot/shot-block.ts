/**
 * The shot panel, rendered.
 *
 * WHY THE INTERACTION RULES BELOW ARE THE WHOLE FILE
 * A block on an infinite canvas is fighting for the same pointer and keyboard
 * events the canvas wants: dragging moves the block, wheel zooms the viewport,
 * typing goes to the editor's own dispatcher. A panel you can actually WORK in
 * has to claim those events back — but only in the places where the user is
 * working, or the shot stops being movable and the board feels stuck.
 *
 * So the split is explicit and it is the design:
 *
 *   HEADER   — the drag handle. Events pass THROUGH to the canvas, so the shot
 *              moves exactly like any other object.
 *   BODY     — claimed. Clicks select tiles, wheel scrolls a lane instead of
 *              zooming, keys type into a field instead of reaching the canvas.
 *
 * That one rule is what makes the panel usable without breaking the canvas.
 */
import { GfxBlockComponent } from '@blocksuite/std';
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { css, html, nothing } from 'lit';
import { state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import { withToken } from '../board/parent-auth';
import { displayReference } from '../board/local-reference';
import {
  claimFieldClipboard,
  claimFormField,
  focusField,
  takeCaret,
} from '../ui/field-caret';
import { toast } from '../ui/toast';
import { blockScrollWheel, claimScrollWheel } from '../ui/wheel';
import {
  FIELD_SPECS, isFieldShown, REF_KIND_LABEL, roleLabel, SHOT_KIND_HINT, SHOT_KIND_LABEL, SHOT_KINDS,
  checkGraphic, chosenTake, formatTime, isTimed, readyTakes, rolesFor, takeAsMedia, takeThumb, trimWindow,
  type MediaRole, type ShotBlockModel, type ShotGraphic, type ShotKind, type ShotMedia,
  type ShotTake,
} from './model';
import { allBlocks, findBlock, onBlockCatalogue, searchBlocks, type BlockInfo } from './blocks';
import { ASSET_DRAG_TYPE, type AssetDragEntity } from './drop';
import {
  addGraphic, chooseTake, removeGraphic, removeTake, reorderGraphic, setMediaRole, setShotFields,
  shotNumberOf, updateGraphic,
} from './shots';
import { onTakeProgress, setTakeProgress, takeProgress } from './take-progress';
import { resolveLayerSlots, resolveSlots, slotFills } from './slots';
import { readParsed } from './screenplay-doc';
import { lazyBlockPreview, openBlockLightbox, type LazyPreview } from '@openreel/asset-browser';
import {
  allModels, aspectFor, buttonPrice, cardNotes, checkShot, dropRefusal, effectiveModel, findModel,
  estimateShotCredits, generationMedia, takeLengthNote, GRAPHIC_LENGTHS, inputModesOf, isEditOnlyAudio, isFrameRole, isTextOnly,
  lengthChoices, modelLine, onModelCatalogue, plannedSeconds, priceLine, priceSize, referenceTag, refKindsTaken,
  refLimit, resolutionFor, resolveInputMode, sentMedia, snapDuration, takesFirstFrame, takesLastFrame,
  type CardInputMode, type CardNote, type ModelCaps, type NoteFix, type RefKindOfMedia,
} from './models';

/** The form controls on this card, for the no-render-under-the-caret rule. See
 *  `typing` — an `<input>` reports `isContentEditable === false`. */
const FORM_FIELDS = /^(INPUT|TEXTAREA|SELECT)$/;

/**
 * A written box shows this many lines until it is being edited or opened with
 * "Show all", so a long prompt never pushes the picture and media out of the
 * card (6 Dec 2026). Must match the 6em in the `.field` styles (1.5 line height).
 */
const FIELD_FOLD_LINES = 4;

/**
 * WHAT INSIDE THE CARD ACTUALLY WANTS THE POINTER — see `bodyPointerDown`.
 *
 * Everything NOT on this list is empty space, and a press on empty space belongs
 * to the canvas: it selects the shot, and dragging from it moves the shot, which
 * is what a person expects of any object on any board.
 *
 * Deliberately a list of what CLAIMS the gesture rather than a list of what does
 * not. A missing entry here makes one control feel dead — visible, reportable,
 * one line to fix. The inverse list would make a whole card undraggable the
 * moment anybody added a `<div>`.
 */
const CLAIMS_POINTER = [
  'button', 'input', 'textarea', 'select', 'a[href]',
  '[contenteditable]',
  '.tile',            // a reference — click opens it, drag moves it
  '.take',            // a result — click chooses it, drag copies it out
  '.field',           // the written boxes place their own caret
  '.shot__frame:not(.shot__frame--empty)',   // click to watch the take
  '.shot__preview',   // a graphic's live composition
  '.shot__scene',     // the scene line
].join(',');

/** The order a model receives references in — see the note in `screenplay.ts`.
 *  Kept identical to compile's, because the prompt tags are numbered from it. */
const ROLE_ORDER: MediaRole[] = [
  'firstFrame', 'lastFrame', 'motionRef',
  'background', 'figure', 'inset', 'logo', 'texture',
  'reference', 'sfx', 'bgm',
];

/**
 * A graphic's generic wells, for a block that declares no media slots of its
 * own (the baked-in designs). A block that declares slots gets those instead.
 */
const GRAPHIC_SLOTS = [
  { role: 'background', label: 'Background' },
  { role: 'figure', label: 'Figure' },
  { role: 'logo', label: 'Logo' },
] as const;

/** What the tray and the counts call each kind of reference. */
const KIND_WORDS: Record<RefKindOfMedia, [string, string]> = {
  image: ['picture', 'pictures'],
  video: ['clip', 'clips'],
  audio: ['sound', 'sounds'],
};

/** "pictures, clips or sounds" — only the kinds this model takes. */
function trayWords(kinds: RefKindOfMedia[]): string {
  const words = (kinds.length ? kinds : (['image', 'video', 'audio'] as RefKindOfMedia[]))
    .map(k => KIND_WORDS[k][1]);
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}` : words[0]!;
}

/**
 * "INT. FARMHOUSE KITCHEN - EARLY MORNING" → "Farmhouse kitchen".
 * The full heading stays in the tooltip; the card line is for recognising it.
 */
export function sceneName(heading: string): string {
  const place = String(heading || '')
    .replace(/^\s*(INT\.?\s*\/\s*EXT\.?|EXT\.?\s*\/\s*INT\.?|I\s*\/\s*E\.?|INT\.?|EXT\.?|EST\.?)\s+/i, '')
    .split(/\s+[-–—]\s+/)[0]!
    .trim()
    .toLowerCase();
  return place ? place.charAt(0).toUpperCase() + place.slice(1) : String(heading || '').trim();
}

/** 8 → "0:08". */
function clock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Picture url → width / height, measured once (0 while loading). */
const RATIO_CACHE = new Map<string, number>();

/**
 * FAR ZOOM: below this the card shows only its picture, number and title.
 *
 * One watcher for the whole board, shared by every card (counted), writing two
 * things on the root: the zoom as --vs-zoom (so the title can grow as the board
 * shrinks and stay readable) and data-vs-shot-far. CSS does the rest, so a zoom
 * gesture re-renders no card at all.
 */
const FAR_ZOOM = 0.4;
let zoomUsers = 0;
let zoomStop: (() => void) | null = null;

function watchBoardZoom(std: ShotBlockComponent['std']): () => void {
  zoomUsers += 1;
  if (!zoomStop) {
    try {
      const gfx = std.get(GfxControllerIdentifier);
      const root = document.documentElement;
      let raf = 0;
      let far: boolean | null = null;
      const apply = () => {
        raf = 0;
        const z = gfx.viewport.zoom || 1;
        root.style.setProperty('--vs-zoom', z.toFixed(3));
        const isFar = z < FAR_ZOOM;
        if (isFar !== far) {
          far = isFar;
          root.toggleAttribute('data-vs-shot-far', isFar);
        }
      };
      const schedule = () => { if (!raf) raf = requestAnimationFrame(apply); };
      const sub = gfx.viewport.viewportUpdated.subscribe(schedule);
      apply();
      zoomStop = () => {
        if (raf) cancelAnimationFrame(raf);
        try { sub.unsubscribe(); } catch { /* already gone */ }
        root.removeAttribute('data-vs-shot-far');
      };
    } catch { /* no viewport (a headless test): cards stay full */ }
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    zoomUsers -= 1;
    if (zoomUsers <= 0) {
      zoomUsers = 0;
      zoomStop?.();
      zoomStop = null;
    }
  };
}

/**
 * When a layer plays, in words, on a card that does not know how long the shot
 * is.
 *
 * It genuinely cannot know: the shot's length is whatever take the user ends up
 * picking, and the whole point of anchoring is that the layer survives that
 * changing. So the label says the RULE ("last 2s") rather than a pair of
 * timecodes that would be wrong the moment a different take was chosen — and
 * the common case, a graphic that runs the whole shot, says exactly that
 * instead of "0s → 0s".
 */
function timingLabel(g: Pick<ShotGraphic, 'offsetSec' | 'durationSec' | 'anchor'>): string {
  const off = Math.max(0, Number(g.offsetSec) || 0);
  const dur = Math.max(0, Number(g.durationSec) || 0);
  const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  if (g.anchor === 'end') {
    if (!dur) return off ? `ends ${n(off)}s early` : 'as designed, at the end';
    return off ? `${n(dur)}s, ending ${n(off)}s early` : `last ${n(dur)}s`;
  }
  // NO LENGTH MEANS THE BLOCK'S OWN, not the shot's.
  //
  // It said "whole shot", which read as a promise the render does not keep: a
  // lower third animates in, holds and animates OUT in about five seconds, and
  // stretching it across a ten-second shot renders five seconds of nothing
  // after the bar has left. Unforced, the block runs the way it was drawn.
  if (!off && !dur) return 'as designed';
  if (!dur) return `from ${n(off)}s, as designed`;
  return `${n(off)}s → ${n(off + dur)}s`;
}

export class ShotBlockComponent extends GfxBlockComponent<ShotBlockModel> {
  static override styles = css`
    voidspace-shot {
      display: block;
      width: 100%;
      height: 100%;
    }
    /* NO BACKTICKS ANYWHERE IN THIS BLOCK: it is a css tagged template, and one
       backtick in a comment ends it.

       THE CARD READS TOP TO BOTTOM THE WAY A SHOT IS MADE: what you see, what
       happens, what it starts from, then one line with the model and one
       button. Everything else appears only when it is used. Text is at least
       12px at 100% zoom; at far zoom only the picture, number and title show
       (see the far-zoom rules at the end). */
    .shot {
      position: relative;
      display: flex;
      flex-direction: column;
      height: 100%;
      box-sizing: border-box;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 16px;
      background: var(--vs-shot-bg, #23262c);
      box-shadow: 0 14px 40px rgba(0, 0, 0, 0.22);
      overflow: hidden;
      font: 400 13px/1.45 var(--affine-font-family, Inter, sans-serif);
      color: var(--vs-text, #f3f5f8);
    }
    .shot *, .shot *::before, .shot *::after { box-sizing: border-box; }

    /* THE DRAG HANDLE. Deliberately does NOT claim pointer events: the shot
       moves like any other object, and the header is where a person grabs a
       card. The scene line and the menu button claim their own. */
    .shot__head {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 12px 10px 14px;
      cursor: grab;
      flex: none;
    }
    .shot__n {
      flex: none;
      min-width: 28px;
      height: 28px;
      padding: 0 6px;
      border-radius: 8px;
      display: grid;
      place-items: center;
      background: var(--vs-shot-raise, rgba(255, 255, 255, 0.08));
      color: var(--vs-text, #f3f5f8);
      font: 600 14px/1 var(--affine-font-family, sans-serif);
      font-variant-numeric: tabular-nums;
    }
    .shot__ttl { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .shot__title {
      font: 600 15px/1.3 var(--affine-font-family, sans-serif);
      outline: none;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      /* Not selectable until it is being edited: a drag across the header is a
         request to move the card. */
      user-select: none;
      cursor: grab;
    }
    .shot__title:focus {
      user-select: text;
      cursor: text;
      white-space: normal;
      background: var(--vs-shot-bg, #23262c);
      box-shadow: 0 0 0 2px var(--vs-accent-a, #4a9bd9);
      border-radius: 6px;
      margin: -2px -4px;
      padding: 2px 4px;
    }
    .shot__title:empty::before {
      content: attr(data-placeholder);
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.42));
    }
    /* The scene, as a quiet second line. A button, so it opens the scene list. */
    .shot__scene {
      align-self: flex-start;
      max-width: 100%;
      appearance: none;
      border: 0;
      background: none;
      padding: 0;
      margin: 0;
      font: 400 12px/1.35 var(--affine-font-family, sans-serif);
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      text-align: left;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      cursor: pointer;
    }
    .shot__scene:hover { color: var(--vs-text-dim, rgba(255, 255, 255, 0.75)); text-decoration: underline; }
    .shot__scene--lost { color: var(--vs-warn, #e0a72c); }
    .shot__iconbtn {
      flex: none;
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      appearance: none;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      font: 600 18px/1 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .shot__iconbtn:hover,
    .shot__iconbtn.is-open {
      background: var(--vs-shot-raise, rgba(255, 255, 255, 0.08));
      color: var(--vs-text, #f3f5f8);
    }

    /* MENUS UNDER THE HEADER: the scene list and the more menu. Bounded and
       scrolling, because a card is a fixed-size canvas object. */
    .shot__menu {
      position: absolute;
      z-index: 24;
      top: 54px;
      right: 12px;
      min-width: 240px;
      max-width: calc(100% - 24px);
      max-height: 420px;
      overflow-y: auto;
      background: var(--vs-panel, #202329);
      border: 1px solid var(--vs-border-strong, rgba(255, 255, 255, 0.16));
      border-radius: 12px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.32);
      padding: 6px;
    }
    .shot__menu--scene { left: 12px; right: 12px; }
    .shot__menuitem {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      text-align: left;
      appearance: none;
      border: none;
      background: none;
      border-radius: 8px;
      padding: 8px 10px;
      cursor: pointer;
      color: var(--vs-text, #f3f5f8);
      font: 400 13px/1.35 var(--affine-font-family, sans-serif);
    }
    .shot__menuitem:hover { background: var(--vs-shot-raise, rgba(255, 255, 255, 0.08)); }
    .shot__menuitem[aria-current='true'] { background: var(--vs-shot-tint, rgba(74, 155, 217, 0.16)); }
    .shot__menuitem .shot__tick { width: 14px; flex: none; color: var(--vs-accent-a, #4a9bd9); }
    .shot__menuitem small { display: block; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); font-size: 12px; }
    .shot__menusep { height: 1px; margin: 5px 4px; background: var(--vs-border, rgba(255, 255, 255, 0.1)); }
    .shot__menuempty { padding: 10px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); font-size: 13px; }

    /* THE FRAME THE SHEETS ARE PINNED TO, and it does NOT scroll: a sheet stays
       where it was opened however far the content behind it scrolls. */
    .shot__main {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    /* THE BODY CLAIMS ITS EVENTS — see the file header. It scrolls rather than
       swallows, so nothing is ever cut off, only below the fold. */
    .shot__body {
      flex: 1;
      min-height: 0;
      overflow-x: hidden;
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 0 14px 14px;
    }

    /* ── THE FRAME ──────────────────────────────────────────────────────────
       The latest take, big. Its own shape, letterboxed, never cropped. */
    .shot__frame {
      position: relative;
      flex: none;
      height: 300px;
      border-radius: 12px;
      overflow: hidden;
      background: #0e1116;
      display: grid;
      place-items: center;
      cursor: zoom-in;
    }
    /* Out of the grid: as a grid item its 100% was the picture's own height, so an upright clip was cut to a wide strip. */
    .shot__frame img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
      pointer-events: none;
      user-select: none;
    }
    .shot__frame--empty {
      cursor: default;
      background: var(--vs-shot-frame, rgba(255, 255, 255, 0.04));
      border: 1.5px dashed var(--vs-border-strong, rgba(255, 255, 255, 0.18));
      padding: 20px 28px;
      text-align: center;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      font-size: 13px;
    }
    .shot__frame--empty b {
      display: block;
      margin-bottom: 4px;
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.75));
      font-weight: 600;
      font-size: 14px;
    }
    .shot__frame.is-over {
      border-color: var(--vs-accent-a, #4a9bd9);
      background: var(--vs-shot-tint, rgba(74, 155, 217, 0.14));
    }
    .shot__framepill {
      position: absolute;
      left: 10px;
      bottom: 10px;
      padding: 5px 8px;
      border-radius: 7px;
      background: rgba(0, 0, 0, 0.6);
      color: #fff;
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      font-variant-numeric: tabular-nums;
      pointer-events: none;
    }
    .shot__framestate {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      align-content: center;
      gap: 10px;
      padding: 18px;
      text-align: center;
      background: rgba(9, 12, 18, 0.72);
      color: #fff;
      font-size: 13px;
    }
    .shot__framestate--failed { background: rgba(110, 24, 24, 0.78); }
    .shot__framestate--strip {
      inset: 0 0 auto 0;
      grid-template-columns: auto 1fr auto;
      gap: 10px;
      padding: 8px 10px;
      font-size: 12px;
      text-align: left;
      background: linear-gradient(rgba(9, 12, 18, 0.78), rgba(9, 12, 18, 0));
      pointer-events: none;
    }
    .shot__framestate--strip .shot__bar { width: 100%; }
    .shot__framestate--strip button { pointer-events: auto; padding: 4px 9px; }
    .shot__framestate button {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.4);
      border-radius: 8px;
      background: transparent;
      color: #fff;
      padding: 6px 12px;
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .shot__framestate button:hover { background: rgba(255, 255, 255, 0.14); }
    .shot__bar {
      width: 60%;
      height: 4px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.18);
      overflow: hidden;
    }
    .shot__bar i {
      display: block;
      height: 100%;
      width: 40%;
      background: var(--vs-accent-a, #4a9bd9);
      animation: vs-shot-bar 1.6s ease-in-out infinite;
    }
    @keyframes vs-shot-bar {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(250%); }
    }
    @media (prefers-reduced-motion: reduce) { .shot__bar i { animation: none; width: 100%; opacity: 0.5; } }

    /* ── TAKES, small, under the frame ──────────────────────────────────── */
    .takes { display: flex; align-items: center; gap: 6px; flex: none; margin-top: -4px; }
    .takes__strip {
      display: flex;
      gap: 6px;
      min-width: 0;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: none;
      padding: 3px;
    }
    .take {
      position: relative;
      flex: none;
      width: 60px;
      height: 38px;
      border-radius: 6px;
      overflow: hidden;
      background: #12161f;
      border: 0;
      padding: 0;
      cursor: pointer;
      opacity: 0.6;
      transition: opacity 0.12s ease, box-shadow 0.12s ease;
    }
    .take:hover { opacity: 1; }
    .take.is-on { opacity: 1; box-shadow: 0 0 0 2px var(--vs-accent-a, #4a9bd9); }
    .take__thumb { width: 100%; height: 100%; object-fit: cover; display: block; pointer-events: none; }
    .take__state {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      color: #fff;
      font: 600 12px/1 var(--affine-font-family, sans-serif);
      background: rgba(9, 12, 18, 0.6);
    }
    .take--failed .take__state { background: rgba(120, 22, 22, 0.8); }
    .take--running .take__state::after {
      content: '';
      position: absolute;
      left: 6px; right: 6px; bottom: 5px;
      height: 3px;
      border-radius: 3px;
      background: var(--vs-accent-a, #4a9bd9);
      opacity: 0.8;
    }
    .take__x,
    .take__stop {
      position: absolute;
      top: 2px; right: 2px;
      width: 16px; height: 16px;
      display: grid;
      place-items: center;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.72);
      color: #fff;
      font-size: 10px;
      line-height: 1;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.12s ease;
    }
    .take:hover .take__x { opacity: 1; }
    .take__stop { opacity: 1; right: auto; left: 2px; font-size: 8px; }
    .take__stop:hover { background: rgba(150, 30, 30, 0.9); }
    .takes__count {
      margin-left: auto;
      flex: none;
      padding-left: 6px;
      font-size: 12px;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      white-space: nowrap;
    }

    /* ── WRITING ────────────────────────────────────────────────────────── */
    .fields { display: flex; flex-direction: column; gap: 10px; flex: none; }
    /* THE WHOLE BOX IS THE TARGET, not just the text node inside it. */
    .field { display: flex; flex-direction: column; gap: 5px; flex: none; cursor: text; }
    .field__label {
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      pointer-events: none;
      user-select: none;
    }
    .field:focus-within .field__label { color: var(--vs-accent-a, #4a9bd9); }
    .field__box {
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 10px;
      padding: 9px 11px;
      background: var(--vs-shot-field, rgba(255, 255, 255, 0.035));
      transition: border-color 0.12s ease, box-shadow 0.12s ease, background 0.12s ease;
    }
    .field:hover .field__box { border-color: var(--vs-border-strong, rgba(255, 255, 255, 0.18)); }
    .field:focus-within .field__box {
      border-color: var(--vs-accent-a, #4a9bd9);
      box-shadow: 0 0 0 2px var(--vs-shot-tint, rgba(74, 155, 217, 0.22));
      background: var(--vs-shot-bg, #23262c);
    }
    /* Grows with its text, no scrollbar of its own: the body is the one place
       overflow goes. */
    .field__text {
      font: 400 13px/1.5 var(--affine-font-family, sans-serif);
      outline: none;
      min-height: 1.5em;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      user-select: text;
      -webkit-user-select: text;
      color: var(--vs-text, #f3f5f8);
    }
    .field__text::selection { background: rgba(74, 155, 217, 0.32); }
    .field__text:empty::before {
      content: attr(data-placeholder);
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.4));
    }
    .field[data-field='action'] .field__text { min-height: 4.5em; }
    /* FOLDED: four lines until edited or opened (FIELD_FOLD_LINES). "What
       happens" is always exactly four, so every card's picture and media sit at
       the same height. */
    .field:not(.is-full):not(:has(.field__text:focus)) .field__text { max-height: 6em; overflow: hidden; }
    .field[data-field='action']:not(.is-full):not(:has(.field__text:focus)) .field__text { height: 6em; }
    .field.is-long:not(.is-full):not(:has(.field__text:focus)) .field__text {
      -webkit-mask-image: linear-gradient(#000 calc(100% - 1.5em), transparent);
      mask-image: linear-gradient(#000 calc(100% - 1.5em), transparent);
    }
    .field__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 14px; }
    .field__more {
      display: none;
      appearance: none;
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--vs-accent-a, #4a9bd9);
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .field__more:hover { text-decoration: underline; }
    .field.is-long .field__more { display: inline; }
    .field:has(.field__text:focus) .field__more { display: none; }
    .field[data-field='camera'] { opacity: 0.75; }
    .field[data-field='camera']:focus-within { opacity: 1; }

    .shot__adds { display: flex; gap: 6px; flex-wrap: wrap; flex: none; margin-top: -2px; }
    .shot__add {
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 999px;
      background: transparent;
      padding: 5px 11px;
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      font: 500 12px/1.2 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .shot__add:hover { border-color: var(--vs-accent-a, #4a9bd9); color: var(--vs-text, #f3f5f8); }

    /* ── WHAT IT STARTS FROM ────────────────────────────────────────────── */
    .shot__inputs { display: flex; flex-direction: column; gap: 8px; flex: none; }
    .shot__inputshead { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 26px; }
    .shot__inputshead > span { font-size: 12px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .shot__seg {
      display: inline-flex;
      background: var(--vs-shot-field, rgba(255, 255, 255, 0.05));
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.08));
      border-radius: 9px;
      padding: 2px;
    }
    .shot__seg button {
      appearance: none;
      border: 0;
      border-radius: 7px;
      background: transparent;
      padding: 5px 11px;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.55));
      font: 500 12px/1.1 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .shot__seg button:hover { color: var(--vs-text, #f3f5f8); }
    .shot__seg button.is-on {
      background: var(--vs-shot-raise, rgba(255, 255, 255, 0.1));
      color: var(--vs-text, #f3f5f8);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
    }
    .shot__slots { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .shot__slot {
      position: relative;
      height: 150px;
      border: 1.5px dashed var(--vs-border-strong, rgba(255, 255, 255, 0.18));
      border-radius: 10px;
      display: grid;
      place-items: center;
      overflow: hidden;
      transition: border-color 0.12s ease, background 0.12s ease;
    }
    .shot__slot.is-filled { border: 0; background: #0e1116; }
    .shot__slot.is-over {
      border-color: var(--vs-accent-a, #4a9bd9);
      background: var(--vs-shot-tint, rgba(74, 155, 217, 0.14));
    }
    .shot__slotlabel {
      text-align: center;
      font: 500 13px/1.35 var(--affine-font-family, sans-serif);
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      pointer-events: none;
    }
    .shot__slotlabel small { display: block; font-size: 12px; font-weight: 400; color: var(--vs-text-mute, rgba(255, 255, 255, 0.45)); }
    .shot__slot .tile { width: 100%; height: 100%; border-radius: 0; }
    .shot__slotcap {
      position: absolute;
      left: 8px;
      bottom: 8px;
      padding: 4px 7px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.6);
      color: #fff;
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      pointer-events: none;
    }

    /* THE REFERENCE TRAY. One row, every kind, scrolling sideways. */
    .shot__tray {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: thin;
      padding: 2px 2px 4px;
      min-height: 84px;
      border: 1.5px dashed transparent;
      border-radius: 10px;
      transition: border-color 0.12s ease, background 0.12s ease;
    }
    .shot__tray.is-empty { border-color: var(--vs-border-strong, rgba(255, 255, 255, 0.18)); align-items: center; justify-content: center; }
    .shot__tray.is-over {
      border-color: var(--vs-accent-a, #4a9bd9);
      background: var(--vs-shot-tint, rgba(74, 155, 217, 0.12));
    }
    .shot__trayempty { font-size: 13px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); pointer-events: none; }
    .shot__counts, .shot__aside { font-size: 12px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }

    /* ONE TILE, EVERY MEDIUM. */
    .tile {
      position: relative;
      flex: none;
      width: 78px;
      height: 78px;
      border-radius: 9px;
      overflow: hidden;
      background: #161a22 center/cover no-repeat;
      cursor: pointer;
    }
    .tile--fit { background-size: contain; background-color: #0e1116; }
    .tile--audio {
      width: 164px;
      background: var(--vs-shot-raise, #2a2f3a);
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
    }
    .tile.is-unused { opacity: 0.45; }
    .tile__badge {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      color: #fff;
      font-size: 15px;
      text-shadow: 0 1px 4px rgba(0, 0, 0, 0.6);
      pointer-events: none;
    }
    .tile--audio .tile__badge { place-items: start; padding: 8px 10px; color: var(--vs-accent-a, #4a9bd9); text-shadow: none; }
    .tile__wave {
      position: absolute;
      left: 34px; right: 10px; top: 10px;
      height: 22px;
      display: flex;
      align-items: center;
      gap: 3px;
      pointer-events: none;
    }
    .tile__wave i { flex: 1; border-radius: 2px; background: var(--vs-accent-a, #4a9bd9); opacity: 0.75; }
    .tile__name {
      position: absolute;
      inset: auto 0 0 0;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      font: 500 12px/1.2 var(--affine-font-family, sans-serif);
      color: #fff;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.78));
    }
    .tile--audio .tile__name { position: static; background: none; color: var(--vs-text, #f3f5f8); padding: 0 8px 7px; }
    .tile__label { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tile__label.is-tagged { font-weight: 600; }
    /* What the prompt calls this reference. */
    .tile__tagno {
      flex: none;
      padding: 1px 5px;
      border-radius: 4px;
      font: 700 12px/1.35 var(--affine-font-family, sans-serif);
      background: var(--vs-accent-a, #4a9bd9);
      color: #fff;
      cursor: help;
    }
    /* Remove and role: quiet until the pointer is on the tile. */
    .tile__x {
      position: absolute;
      top: 3px; right: 3px;
      width: 18px; height: 18px;
      display: grid;
      place-items: center;
      border: 0;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.66);
      color: #fff;
      font-size: 10px;
      line-height: 1;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.12s ease;
    }
    .tile__role {
      position: absolute;
      top: 3px; left: 3px;
      max-width: calc(100% - 26px);
      border: 0;
      border-radius: 5px;
      padding: 2px 5px;
      font: 500 12px/1.2 var(--affine-font-family, sans-serif);
      background: rgba(0, 0, 0, 0.66);
      color: #fff;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.12s ease;
    }
    .tile:hover .tile__x,
    .tile:hover .tile__role { opacity: 1; }
    .tile__trim,
    .tile__note {
      position: absolute;
      top: 3px;
      padding: 1px 5px;
      border-radius: 4px;
      font: 600 12px/1.35 var(--affine-font-family, sans-serif);
      background: rgba(74, 155, 217, 0.9);
      color: #fff;
      pointer-events: none;
    }
    .tile__trim { right: 3px; }
    .tile__note { left: 3px; background: rgba(0, 0, 0, 0.62); pointer-events: auto; cursor: help; }
    .tile:hover .tile__trim,
    .tile:hover .tile__note { opacity: 0; }

    /* ── A GRAPHIC: its live composition and the block's own wells ──────── */
    .shot__previewwrap { position: relative; flex: none; }
    .shot__preview {
      position: relative;
      height: 300px;
      border-radius: 12px;
      overflow: hidden;
      background: #05070b;
      display: grid;
      place-items: center;
      cursor: zoom-in;
    }
    .shot__preview .vs-blockprev__frame { pointer-events: none; }
    .shot__preview__empty {
      padding: 0 24px;
      text-align: center;
      font-size: 13px;
      color: rgba(255, 255, 255, 0.6);
    }
    .shot__expand {
      position: absolute;
      top: 8px;
      right: 8px;
      width: 28px;
      height: 28px;
      display: grid;
      place-items: center;
      appearance: none;
      border: 0;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.55);
      color: #fff;
      font: 400 14px/1 var(--affine-font-family, sans-serif);
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.12s ease;
    }
    .shot__previewwrap:hover .shot__expand { opacity: 1; }
    .shot__blockrow { display: flex; align-items: center; gap: 8px; flex: none; }
    .shot__comp,
    .shot__fillbtn {
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 9px;
      padding: 7px 11px;
      background: var(--vs-shot-field, rgba(255, 255, 255, 0.035));
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      font: 500 13px/1.2 var(--affine-font-family, sans-serif);
      text-align: left;
      cursor: pointer;
      white-space: nowrap;
    }
    .shot__comp { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .shot__comp.is-set { color: var(--vs-text, #f3f5f8); }
    .shot__comp:hover,
    .shot__fillbtn:hover { border-color: var(--vs-accent-a, #4a9bd9); }
    .shot__fillbtn { flex: none; font-variant-numeric: tabular-nums; }
    .shot__fillbtn.is-done { color: var(--vs-ok, #57b98a); }
    .shot__gwells { display: flex; gap: 8px; flex-wrap: wrap; }
    .shot__gwells .shot__slot { width: calc((100% - 16px) / 3); height: 96px; }

    /* ── PROBLEMS, as one plain sentence with a fix ─────────────────────── */
    .shot__note {
      display: flex;
      gap: 8px;
      align-items: flex-start;
      flex: none;
      background: var(--vs-warn-tint, rgba(224, 167, 44, 0.12));
      color: var(--vs-warn-ink, #f1cd7d);
      border-radius: 10px;
      padding: 9px 11px;
      font-size: 13px;
      line-height: 1.45;
    }
    .shot__notefix {
      appearance: none;
      border: 0;
      background: none;
      padding: 0;
      margin-left: 4px;
      color: var(--vs-text, #f3f5f8);
      font: 600 13px/1.45 var(--affine-font-family, sans-serif);
      white-space: nowrap;
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .shot__notemore { color: inherit; opacity: 0.75; white-space: nowrap; }

    /* ── GRAPHIC LAYERS (only when the shot has some) ───────────────────── */
    .graphics { flex: none; display: flex; flex-direction: column; gap: 6px; }
    .graphics.is-over .glayer { border-color: var(--vs-accent-a, #4a9bd9); background: var(--vs-shot-tint, rgba(74, 155, 217, 0.1)); }
    .graphics__head { display: flex; align-items: center; gap: 8px; }
    .graphics__head > span { flex: 1; font-size: 12px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .graphics__add {
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 999px;
      background: transparent;
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      font: 500 12px/1.2 var(--affine-font-family, sans-serif);
      padding: 4px 10px;
      cursor: pointer;
    }
    .graphics__add:hover { border-color: var(--vs-accent-a, #4a9bd9); color: var(--vs-text, #f3f5f8); }
    .glayer {
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 10px;
      padding: 7px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      background: var(--vs-shot-well, rgba(255, 255, 255, 0.04));
    }
    .glayer__top { display: flex; align-items: center; gap: 5px; }
    .glayer__block,
    .glayer__time,
    .glayer__fill,
    .glayer__mode,
    .glayer__btn {
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 7px;
      background: var(--vs-shot-field, rgba(255, 255, 255, 0.035));
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      padding: 6px 8px;
      cursor: pointer;
      flex: none;
      white-space: nowrap;
    }
    .glayer__block { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; text-align: left; }
    .glayer__block.is-set { color: var(--vs-text, #f3f5f8); }
    .glayer__block:not(.is-set) { font-style: italic; }
    .glayer__fill.is-done { color: var(--vs-ok, #57b98a); }
    .glayer__mode { min-width: 46px; text-align: center; }
    .glayer__mode.is-bake { background: var(--vs-accent-b, #2f6fa3); border-color: transparent; color: #fff; }
    .glayer__warn { font-size: 12px; line-height: 1.4; color: var(--vs-danger, #e07a64); padding: 0 2px; }
    .glayer__btn--x:hover { border-color: var(--vs-danger, #c8553d); color: var(--vs-danger, #c8553d); }
    .glayer__block:hover,
    .glayer__time:hover,
    .glayer__mode:hover,
    .glayer__fill:hover,
    .glayer__btn:hover { border-color: var(--vs-accent-a, #4a9bd9); color: var(--vs-text, #f3f5f8); }
    .glayer__slots { display: flex; gap: 6px; flex-wrap: wrap; }
    .gslot {
      position: relative;
      width: 90px;
      aspect-ratio: 16 / 9;
      border: 1px dashed var(--vs-border-strong, rgba(255, 255, 255, 0.18));
      border-radius: 7px;
      overflow: hidden;
      display: grid;
      place-items: center;
      background: var(--vs-shot-well, rgba(255, 255, 255, 0.04));
      flex: none;
    }
    .gslot.is-over { border-color: var(--vs-accent-a, #4a9bd9); background: var(--vs-shot-tint, rgba(74, 155, 217, 0.12)); }
    .gslot.is-filled { border-style: solid; }
    .gslot__thumb { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .gslot__label {
      position: relative;
      font: 500 12px/1.2 var(--affine-font-family, sans-serif);
      text-align: center;
      padding: 2px;
      pointer-events: none;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
    }
    .gslot.is-filled .gslot__label { align-self: end; justify-self: stretch; background: rgba(6, 10, 20, 0.62); color: #fff; }
    .gslot__x {
      position: absolute;
      top: 2px; right: 2px;
      width: 16px; height: 16px;
      padding: 0;
      border: 0;
      border-radius: 4px;
      background: rgba(6, 10, 20, 0.6);
      color: #fff;
      font-size: 10px;
      line-height: 1;
      cursor: pointer;
      opacity: 0;
    }
    .gslot:hover .gslot__x { opacity: 1; }
    .glayer__timing { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .glayer__timelabel { font-size: 12px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .glayer__num {
      width: 60px;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 7px;
      background: var(--vs-shot-field, rgba(255, 255, 255, 0.035));
      color: var(--vs-text, #f3f5f8);
      font: 400 12px/1 var(--affine-font-family, sans-serif);
      padding: 5px 6px;
    }

    /* ── THE FOOTER: one setup line and one button ──────────────────────
       Outside the scrolling body, so it can never be pushed off the card. */
    .shot__foot {
      position: relative;
      display: flex;
      align-items: center;
      gap: 8px;
      flex: none;
      padding: 10px 14px 12px;
      border-top: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
    }
    .shot__setup {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 10px;
      background: transparent;
      padding: 8px 10px;
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      font: 400 13px/1.2 var(--affine-font-family, sans-serif);
      white-space: nowrap;
      overflow: hidden;
      text-align: left;
      cursor: pointer;
    }
    .shot__setup:hover,
    .shot__setup.is-open { border-color: var(--vs-accent-a, #4a9bd9); }
    .shot__setup b { color: var(--vs-text, #f3f5f8); font-weight: 600; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .shot__setup .shot__dot { color: var(--vs-text-mute, rgba(255, 255, 255, 0.4)); }
    .shot__setup .shot__caretsm { margin-left: auto; padding-left: 4px; opacity: 0.6; font-size: 12px; }
    .shot__go {
      flex: none;
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      appearance: none;
      border: 0;
      border-radius: 10px;
      padding: 10px 14px;
      background: var(--vs-shot-go-bg, #4a9bd9);
      color: var(--vs-shot-go-ink, #0d2233);
      font: 600 14px/1 var(--affine-font-family, sans-serif);
      white-space: nowrap;
      cursor: pointer;
    }
    .shot__go small { font-weight: 500; font-size: 12px; opacity: 0.8; }
    .shot__go:hover { filter: brightness(1.08); }
    .shot__go[disabled] {
      cursor: default;
      filter: none;
      background: var(--vs-shot-raise, rgba(255, 255, 255, 0.08));
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.45));
    }

    /* ── SHEETS OVER THE CARD (setup, block library, fill) ──────────────── */
    .shot__pick {
      position: absolute;
      top: 6px; left: 8px; right: 8px; bottom: auto;
      max-height: calc(100% - 12px);
      z-index: 3;
      display: flex;
      flex-direction: column;
      border: 1px solid var(--vs-border-strong, rgba(255, 255, 255, 0.16));
      border-radius: 14px;
      background: var(--vs-panel, #202329);
      box-shadow: 0 18px 44px rgba(0, 0, 0, 0.36);
    }
    /* A sheet opens from the thing that opened it: the setup line is in the
       footer, so its sheet sits on the bottom edge. */
    .shot__pick--down { top: auto; bottom: 6px; }
    .shot__pickhead {
      flex: none;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 10px 10px 14px;
      border-bottom: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
    }
    .shot__picktitle { flex: none; font: 600 13px/1 var(--affine-font-family, sans-serif); color: var(--vs-text, #f3f5f8); }
    .shot__pickhint {
      flex: 1;
      min-width: 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 12px;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
    }
    .shot__pickq {
      flex: 1;
      min-width: 0;
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 8px;
      padding: 6px 9px;
      background: transparent;
      color: var(--vs-text, #f3f5f8);
      font: 400 13px/1.2 var(--affine-font-family, sans-serif);
      outline: none;
    }
    .shot__pickq:focus { border-color: var(--vs-accent-a, #4a9bd9); }
    .shot__pickx {
      flex: none;
      appearance: none;
      width: 28px; height: 28px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
      font: 400 14px/1 var(--affine-font-family, sans-serif);
      cursor: pointer;
    }
    .shot__pickx:hover { background: var(--vs-shot-raise, rgba(255, 255, 255, 0.08)); color: var(--vs-text, #f3f5f8); }
    .shot__pickbody {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 10px 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .shot__sheeth { margin: 0 0 7px; font: 500 12px/1 var(--affine-font-family, sans-serif); color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .shot__sheetmodels { display: flex; flex-direction: column; gap: 2px; }
    .shot__sheetmodel {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      appearance: none;
      border: 0;
      border-radius: 10px;
      padding: 8px 10px;
      background: transparent;
      color: var(--vs-text, #f3f5f8);
      text-align: left;
      cursor: pointer;
    }
    .shot__sheetmodel:hover { background: var(--vs-shot-raise, rgba(255, 255, 255, 0.07)); }
    .shot__sheetmodel.is-on {
      background: var(--vs-shot-tint, rgba(74, 155, 217, 0.16));
      box-shadow: inset 0 0 0 1px rgba(74, 155, 217, 0.45);
    }
    .shot__sheetmodel > span { flex: 1; min-width: 0; }
    .shot__sheetmodel b { display: block; font: 600 13px/1.3 var(--affine-font-family, sans-serif); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .shot__sheetmodel small { display: block; font-size: 12px; line-height: 1.35; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .shot__sheetmodel em {
      flex: none;
      font: 500 12px/1 var(--affine-font-family, sans-serif);
      font-style: normal;
      font-variant-numeric: tabular-nums;
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.7));
      white-space: nowrap;
      text-align: right;
    }
    .shot__sheetmodel em i {
      display: block;
      margin-top: 3px;
      font: 400 11px/1 var(--affine-font-family, sans-serif);
      font-style: normal;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
    }
    .shot__chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .shot__chip {
      appearance: none;
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 7px 10px;
      min-width: 40px;
      background: var(--vs-shot-raise, rgba(255, 255, 255, 0.06));
      color: var(--vs-text-dim, rgba(255, 255, 255, 0.75));
      font: 500 13px/1 var(--affine-font-family, sans-serif);
      font-variant-numeric: tabular-nums;
      cursor: pointer;
    }
    .shot__chip:hover { border-color: var(--vs-accent-a, #4a9bd9); }
    .shot__chip.is-on { background: var(--vs-text, #f3f5f8); color: var(--vs-shot-bg, #23262c); }
    .shot__sheetrow { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 13px; color: var(--vs-text-dim, rgba(255, 255, 255, 0.75)); }
    .shot__sheetrow span:last-child { color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .shot__pickempty { padding: 14px 4px; font-size: 13px; color: var(--vs-text-mute, rgba(255, 255, 255, 0.5)); }
    .shot__blocklist { display: flex; flex-direction: column; gap: 2px; }

    .shot__fills { display: flex; flex-direction: column; gap: 8px; }
    .shot__fill { display: flex; align-items: center; gap: 8px; }
    .shot__fillkey {
      flex: 0 0 34%;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 12px;
      color: var(--vs-text-mute, rgba(255, 255, 255, 0.5));
    }
    .shot__fillinput {
      flex: 1;
      min-width: 0;
      appearance: none;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 8px;
      padding: 6px 9px;
      background: transparent;
      color: var(--vs-text, #f3f5f8);
      font: 400 13px/1.3 var(--affine-font-family, sans-serif);
      outline: none;
    }
    .shot__fillinput:focus { border-color: var(--vs-accent-a, #4a9bd9); }
    .shot__fillcolor {
      flex: none;
      width: 44px; height: 28px;
      padding: 0;
      border: 1px solid var(--vs-border, rgba(255, 255, 255, 0.1));
      border-radius: 7px;
      background: transparent;
      cursor: pointer;
    }

    /* ── FAR ZOOM: the picture, the number and the title ───────────────────
       Set on the root by the board-wide zoom watcher in this file. The title
       and number grow as the board shrinks, so they stay readable on screen. */
    :root[data-vs-shot-far] .shot__body > :not(.shot__frame):not(.shot__previewwrap),
    :root[data-vs-shot-far] .shot__foot,
    :root[data-vs-shot-far] .shot__scene,
    :root[data-vs-shot-far] .shot__iconbtn,
    :root[data-vs-shot-far] .shot__pick,
    :root[data-vs-shot-far] .shot__menu,
    :root[data-vs-shot-far] .shot__frame--empty > div,
    :root[data-vs-shot-far] .shot__framepill { display: none; }
    :root[data-vs-shot-far] .shot__body { overflow: hidden; padding-bottom: 14px; }
    :root[data-vs-shot-far] .shot__frame,
    :root[data-vs-shot-far] .shot__previewwrap,
    :root[data-vs-shot-far] .shot__preview { flex: 1 1 auto; height: auto; min-height: 0; }
    :root[data-vs-shot-far] .shot__head { padding: 16px 16px 14px; gap: 14px; }
    :root[data-vs-shot-far] .shot__title {
      font-size: clamp(15px, calc(13px / var(--vs-zoom, 1)), 64px);
      white-space: normal;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    :root[data-vs-shot-far] .shot__n {
      font-size: clamp(14px, calc(13px / var(--vs-zoom, 1)), 60px);
      height: auto;
      min-width: 0;
      padding: 0.3em 0.45em;
      border-radius: 0.35em;
    }
  `;

  /** Zone currently under a drag, so the drop target is obvious before release. */
  @state() private accessor _over: string | null = null;

  /** The setup sheet (model, length, shape, quality), open. */
  @state() private accessor _setup = false;
  /** The ⋯ menu, open. */
  @state() private accessor _more = false;
  /** Written boxes opened from their "+" chip but not yet written in. */
  @state() private accessor _opened: ReadonlySet<string> = new Set();
  /** Written boxes the person opened to full length with "Show all". */
  @state() private accessor _fullFields: ReadonlySet<string> = new Set();
  /** The block list, open. */
  @state() private accessor _pickingBlock = false;
  /** True while the scene menu is open on this card. */
  @state() private accessor _pickingSeq = false;
  /** The block's text and colour slots, open for filling. */
  @state() private accessor _filling = false;
  /**
   * WHICH COMPOSITION THE PICKER AND THE FILL PANEL ARE ACTING ON.
   *
   * `''` is the shot's own graphic — the bed that fills the frame. Anything else
   * is a GRAPHIC LAYER's id.
   *
   * One sheet, one target, rather than a picker per layer. A shot can carry
   * several layers and the sheets are card-sized overlays; drawing one per layer
   * would stack them, and giving each its own open/closed state would mean four
   * places that have to remember to close the other three. The target is the
   * only thing that actually differs between them.
   */
  @state() private accessor _target = '';
  /** What has been typed into the block filter. Deliberately NOT stored on the
   *  shot: it is how you find one block among 128, not a property of the scene. */
  @state() private accessor _blockQuery = '';
  /** The layer whose timing controls are open, or ''. */
  @state() private accessor _timing = '';

  /**
   * The blocks worth showing right now.
   *
   * Matches name, description, category and tags, because people look for a
   * block by what it DOES — "stat", "lower third", "transition" — far more
   * often than by whatever name its author gave it.
   */
  private visibleBlocks(): BlockInfo[] {
    return searchBlocks(this._blockQuery, allBlocks());
  }

  /**
   * Switch what this shot IS.
   *
   * The media stay put deliberately. Their roles may no longer be legal — a
   * first frame means nothing on a graphic — and `checkShot` says so rather
   * than this silently rewriting them: the references are the user's work, and
   * quietly re-labelling someone's work while they change a dropdown is how a
   * tool loses trust. Changing back restores exactly what was there.
   */
  private setKind(kind: ShotKind): void {
    if (kind === this.shotKind) return;
    this._setup = false;
    this._pickingBlock = false;
    this._filling = false;
    this.store.captureSync();
    this.store.updateBlock(this.model, { kind });
  }

  /**
   * Set one of the block's declared values.
   *
   * Committed on `change` (blur or Enter) rather than per keystroke: every
   * write is an undo step and re-renders the card, and a preview that remounts
   * on every letter is unusable to type next to.
   */
  private setSlotValue(key: string, raw: string): void {
    if (this.targetLost()) return;
    const value = raw.trim();
    const layer = this.targetGraphic();
    if (layer) {
      const slots = { ...(layer.slots ?? {}) };
      if (value) slots[key] = value; else delete slots[key];
      if (JSON.stringify(slots) === JSON.stringify(layer.slots ?? {})) return;
      updateGraphic(this.std, this.model.id, layer.id, { slots });
      return;
    }
    const vars = { ...(this.model.props.compositionVars ?? {}) };
    if (value) vars[key] = value;
    else delete vars[key];
    if (JSON.stringify(vars) === JSON.stringify(this.model.props.compositionVars ?? {})) return;
    this.store.captureSync();
    this.store.updateBlock(this.model, { compositionVars: vars });
  }

  private chooseBlock(name: string): void {
    this._pickingBlock = false;
    // The filter is a way of finding one block, not a state to come back to.
    this._blockQuery = '';
    if (this.targetLost()) return;
    const layer = this.targetGraphic();
    if (layer) {
      if (name === layer.block) return;
      // Same rule as the bed below: the values belonged to the OLD block's
      // slots and mean nothing in a different layout.
      updateGraphic(this.std, this.model.id, layer.id, { block: name, slots: {} });
      return;
    }
    if (name === this.model.props.composition) return;
    this.store.captureSync();
    // The values belong to the OLD block's slots — a `stat` from a stat-card
    // means nothing in a bullet list, and carrying them over would put stale
    // words in a new layout.
    this.store.updateBlock(this.model, { composition: name, compositionVars: {} });
  }

  /** The layer the sheets are pointed at, or null when they mean the bed. */
  private targetGraphic(): ShotGraphic | null {
    if (!this._target) return null;
    return (this.model.props.graphics ?? []).find(g => g.id === this._target) ?? null;
  }

  /**
   * THE LAYER THE SHEETS WERE POINTED AT HAS GONE, and the sheets are still open.
   *
   * `''` means the bed, so "no layer found" and "the bed" are the same value to
   * `targetGraphic` — which meant a picker left open while the layer was deleted
   * would quietly write to the SHOT'S OWN composition instead. Choosing a block
   * would replace the graphic filling the frame; typing would overwrite its
   * words. Silent, destructive, and one the user cannot connect to what they did.
   *
   * Reachable from the card (the ✕ clears the target itself) but not only from
   * there: the agent can remove a layer at any time, and the card is a live view
   * of a document two people are writing to.
   *
   * Closes the sheets rather than just refusing, because a panel still sitting
   * over the card claiming to edit something that no longer exists is its own
   * confusion.
   */
  private targetLost(): boolean {
    if (!this._target) return false;
    if (this.targetGraphic()) return false;
    this._target = '';
    this._pickingBlock = false;
    this._filling = false;
    return true;
  }

  /**
   * The block name the sheets are editing — the layer's, or the shot's own.
   *
   * One accessor rather than a conditional at every call site, because there are
   * six of them (the picker's is-on state, the fill panel's title, the preview,
   * the lightbox, the slot wells, the warnings) and the one that gets forgotten
   * silently edits the wrong composition.
   */
  private targetBlockName(): string {
    return this.targetGraphic()?.block ?? (this.model.props.composition ?? '');
  }

  /**
   * The WORD and COLOUR rows the fill panel draws, for whatever it is pointed
   * at.
   *
   * A layer resolves from its own flat map and the bed resolves against the
   * shot's media, so the two cannot share a resolver — but they produce the
   * same rows, which is what lets one panel serve both.
   */
  private targetValueRows() {
    const layer = this.targetGraphic();
    if (layer) return resolveLayerSlots(layer.block, layer.slots).values;
    return resolveSlots({
      composition: this.model.props.composition,
      compositionVars: this.model.props.compositionVars,
      media: this.model.props.media,
    }).values;
  }

  /** Point the sheets at a layer (or at the bed) and open exactly one of them. */
  private openSheet(target: string, which: 'block' | 'fill'): void {
    const same = this._target === target;
    this._target = target;
    this._setup = false;
    this._more = false;
    this._timing = '';
    if (which === 'block') {
      this._filling = false;
      this._pickingBlock = !(same && this._pickingBlock);
    } else {
      this._pickingBlock = false;
      this._filling = !(same && this._filling);
    }
  }

  /**
   * Planned length. Blank clears it back to "not decided".
   *
   * SNAPPED TO WHAT THE MODEL WILL ACTUALLY MAKE. A model with discrete lengths
   * does not round the number for you — it takes what it is given and returns
   * whatever it makes, so a card reading "7s" against a 5/10 model is a promise
   * nothing keeps, and the first place anyone finds out is the finished cut.
   * Snapping here means the number on the card is the number the film gets.
   *
   * A GRAPHIC IS NOT SNAPPED: it is rendered, not generated, so it holds for
   * exactly as long as it is told to and no model has an opinion.
   */
  private setDuration(raw: string): void {
    const asked = Math.max(0, Math.min(600, Math.round(Number(raw) || 0)));
    // The SAME `snapDuration` the cost estimate and the generation request use,
    // so the card cannot show a length the rest of the system disagrees with.
    // Zero is "not decided" rather than a length, and stays untouched.
    const caps = this.shotKind === 'hyperframes'
      ? null
      : effectiveModel(this.model.props.model ?? '');
    const n = caps && asked > 0 ? Math.round(snapDuration(caps, asked)) : asked;
    if (n === (this.model.props.durationSec ?? 0)) return;
    this.store.captureSync();
    this.store.updateBlock(this.model, { durationSec: n });
  }

  /**
   * Store the picked size / shape.
   *
   * `captureSync` for the same reason `setDuration` uses it: this is a discrete
   * decision the user made, and it should undo as one step rather than merge
   * into whatever edit happened to precede it.
   *
   * The value is written RAW, not resolved. Storing what the model currently
   * happens to lead with would freeze today's default into the document, so a
   * shot left alone would stop following its model the moment either changed.
   * `resolutionFor` does the resolving at read time, every time.
   */
  private setResolution(value: string) {
    if (value === (this.model.props.resolution ?? '')) return;
    this.store.captureSync();
    this.store.updateBlock(this.model, { resolution: value });
  }

  private setAspect(value: string) {
    if (value === (this.model.props.aspect ?? '')) return;
    this.store.captureSync();
    this.store.updateBlock(this.model, { aspect: value });
  }


  /**
   * Repaint when the model catalogue arrives.
   *
   * It lands after mount (see `onModelCatalogue`), and the card's footer, its
   * warnings and every reference's @-tag are all derived from it — none of which
   * are block props, so Lit has no other reason to re-render.
   */
  private disposeCatalogue: (() => void) | null = null;

  private disposeBlocks: (() => void) | null = null;

  /** Take progress is not a block prop either — same reason as the catalogues. */
  private disposeTakeProgress: (() => void) | null = null;
  private disposeClipboard: (() => void) | null = null;
  /** The board-wide far-zoom watcher, shared and counted. */
  private disposeZoom: (() => void) | null = null;

  /**
   * The sequence pill reads the SCREENPLAY block, not this one.
   *
   * So renaming a sequence, or reordering the structure, changes what this card
   * should say while nothing about this card has changed — and Lit would keep
   * painting the old label. Watching document updates is the cheap fix; the
   * handler only marks dirty, and Lit coalesces to one repaint per frame.
   */
  private disposeDoc: (() => void) | null = null;

  override connectedCallback(): void {
    super.connectedCallback();
    // BOTH catalogues arrive after first paint, and the card reads both — the
    // model line and its warnings from one, the block name and its slot count
    // from the other. Neither is a block prop, so nothing else marks the card
    // dirty when they land.
    /**
     * COPY, CUT AND PASTE BELONG TO WHICHEVER FIELD IS FOCUSED.
     *
     * The edgeless clipboard controller cancels every paste that reaches the
     * host, so without this a shot card's fields could be copied FROM and never
     * pasted INTO — silently, with no error to go looking for. Bound on the
     * card, in capture, so it is ahead of BlockSuite's dispatcher; see
     * `claimFieldClipboard`.
     */
    this.disposeClipboard = claimFieldClipboard(this);

    this.disposeZoom = watchBoardZoom(this.std);
    this.disposeCatalogue = onModelCatalogue(() => this.requestUpdate());
    this.disposeBlocks = onBlockCatalogue(() => this.requestUpdate());
    this.disposeTakeProgress = onTakeProgress(() => this.requestUpdate());
    /**
     * COALESCED TO ONE FRAME, and that matters more than it looks.
     *
     * `blockUpdated` fires on every pointermove of a drag, and a drag across a
     * sixty-shot board therefore queued sixty `requestUpdate()` calls per move
     * event — several hundred per frame. Lit batches its own renders, so the
     * repaint count was already bounded, but the CALLS were not free and the
     * pattern hid the real cost: each of those renders recomputed the script and
     * the shot list from scratch (now memoised — see `board/doc-cache.ts`).
     *
     * One request per frame is the honest rate: nothing a person can see changes
     * faster than that.
     */
    let queued = false;
    const sub = this.store.slots.blockUpdated.subscribe(({ id }) => {
      // Only for OTHER blocks: this card's own props already trigger a render,
      // and re-requesting on them would double the work on every keystroke.
      if (id === this.model.id || queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (!this.isConnected) return;
        /**
         * ── AND ONLY IF SOMETHING THIS CARD SHOWS ACTUALLY CHANGED ───────────
         *
         * Coalescing to one frame bounded the rate; it did not bound the WORK.
         * Every card still re-rendered its whole template whenever any other
         * block changed anywhere on the board, and a shot card is the heaviest
         * template in the app.
         *
         * Measured on a 189-shot board: nudging ONE card by a single pixel
         * re-rendered all 189. One `set_scene` — which moves a whole row — cost
         * 280ms, against 9ms for the identical write without a relayout. An
         * agent filing a feature's worth of shots onto their scenes took 35
         * seconds, essentially all of it redrawing cards whose own content had
         * not moved.
         *
         * There are exactly two things a card draws from OTHER blocks: its SHOT
         * number, which comes from where its neighbours sit, and its scene pill,
         * which comes from the screenplay. Both are cheap to ask for — the order
         * is memoised per revision and the parse per script text — so asking
         * first and re-rendering only on a difference turns an O(n) repaint into
         * an O(n) comparison and, in the overwhelming majority of edits, no
         * repaint at all.
         */
        const sig = this.externalSignature();
        if (sig === this.lastExternal) return;
        this.lastExternal = sig;
        this.requestUpdate();
      });
    });
    this.disposeDoc = () => sub.unsubscribe();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.disposeCatalogue?.();
    this.disposeBlocks?.();
    this.disposeDoc?.();
    this.disposeTakeProgress?.();
    this.disposeClipboard?.();
    this.disposeZoom?.();
    this.disposeZoom = null;
    this.disposeCatalogue = null;
    this.disposeBlocks = null;
    this.disposeDoc = null;
    this.disposeTakeProgress = null;
    this.disposeClipboard = null;
    for (const off of this.dragCleanups) off();
    this.dragCleanups = [];
    this.preview?.destroy();
    this.preview = null;
    this.previewHost = null;
  }

  /**
   * The live composition render, when this shot is a graphic with a block.
   *
   * Owned by `lazyBlockPreview`, which handles being on and off screen and the
   * board-wide budget. This class deliberately does NOT track whether a preview
   * is mounted: the bespoke version that did got it wrong — its observer only
   * mounted when nothing was mounted, so changing the block left the previous
   * composition on screen under the new block's name and the drag looked like a
   * no-op. One place decides now.
   */
  private preview: LazyPreview | null = null;
  /** The element the preview is bound to, so a re-render that replaces it is
   *  noticed rather than leaving the handle pointing at a detached node. */
  private previewHost: HTMLElement | null = null;

  /**
   * MAKE THE TILES DRAGGABLE — out to the canvas, or onto another shot.
   *
   * Until now media could get INTO a shot two ways and out none: the only exit
   * was the ✕ that deletes. So the canvas, which the whole design calls the
   * scratch pad, could not actually be used as one — you could not pull three
   * takes out, lay them side by side, and throw two back.
   *
   * Registered here rather than in the template because `std.dnd.draggable`
   * binds to a live element and hands back a disposer. Lit replaces those
   * elements on re-render, so the bindings are torn down and rebuilt each pass —
   * cheap (a handful of tiles) and correct, where a stale binding would point at
   * a detached node and silently stop working.
   */
  private dragCleanups: Array<() => void> = [];

  private syncTileDrags(): void {
    for (const off of this.dragCleanups) off();
    this.dragCleanups = [];

    const dragId = () => `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

    for (const el of this.querySelectorAll<HTMLElement>('[data-drag-media]')) {
      const mediaId = el.dataset.dragMedia!;
      const item = (this.model.props.media ?? []).find(m => m.id === mediaId);
      if (!item) continue;
      this.dragCleanups.push(this.std.dnd.draggable<AssetDragEntity>({
        element: el,
        setDragData: () => ({
          type: ASSET_DRAG_TYPE,
          dragId: dragId(),
          // The same description of the same asset the panel would send, so
          // whatever receives it cannot tell where the drag started — except by
          // `origin`, which is the one thing that must differ.
          media: {
            kind: item.kind, src: item.src, url: item.url, name: item.name,
            ...(item.poster ? { poster: item.poster } : {}),
            ...(item.mediaId ? { mediaId: item.mediaId } : {}),
            ...(item.scope ? { scope: item.scope } : {}),
          },
          origin: { shotId: this.model.id, mediaId: item.id },
        }),
      }));
    }

    for (const el of this.querySelectorAll<HTMLElement>('[data-drag-take]')) {
      const takeId = el.dataset.dragTake!;
      const t = (this.model.props.takes ?? []).find(x => x.id === takeId);
      // Only a finished take has anything to drag. A spinner is not a file.
      if (!t || t.status !== 'ready' || !(t.url || t.src)) continue;
      this.dragCleanups.push(this.std.dnd.draggable<AssetDragEntity>({
        element: el,
        setDragData: () => {
          // `id` and `role` belong to a shot's own list, and a drag is not in
          // one yet — `addMedia` mints both on arrival.
          const { id: _id, role: _role, ...media } = takeAsMedia(t);
          return {
            type: ASSET_DRAG_TYPE,
            dragId: dragId(),
            media,
            // `takeId` marks it a COPY — see `handleAssetDrop`. Dragging a take
            // out is auditioning it, never filing it away.
            origin: { shotId: this.model.id, takeId: t.id },
          };
        },
      }));
    }
  }

  /** Keep the card's preview matching the shot. */
  private syncPreview(): void {
    const host = this.querySelector<HTMLElement>('[data-preview]');
    if (host !== this.previewHost) {
      this.preview?.destroy();
      // A card outranks a panel tile for the frame budget — see LazyOptions.
      this.preview = host ? lazyBlockPreview(host, { priority: 'card' }) : null;
      this.previewHost = host;
    }
    const graphic = this.shotKind === 'hyperframes';
    this.preview?.set(
      graphic ? (this.model.props.composition ?? '') : '',
      (this.model.props.compositionVars ?? {}) as Record<string, string>,
      // WHAT THIS SHOT PUTS IN THE BLOCK — the dropped media and the typed
      // words, resolved against the block's own slots. Without this the 102
      // slot-driven blocks preview the designer's placeholder content no
      // matter what the user has done.
      graphic ? slotFills({
        composition: this.model.props.composition,
        compositionVars: this.model.props.compositionVars,
        media: this.model.props.media,
      }) : [],
    );
  }

  /**
   * Open this shot's composition full-size.
   *
   * The card's own preview is inert by necessity — a live document that took
   * pointer events would swallow the gestures the canvas needs — so this is how
   * you get a proper look at it, and where Replay lives.
   */
  private expandPreview(e: Event): void {
    e.stopPropagation();
    const name = (this.model.props.composition ?? '').trim();
    if (!name) return;
    openBlockLightbox(name, (this.model.props.compositionVars ?? {}) as Record<string, string>, {
      subtitle: this.model.props.title || '',
      // THIS SHOT'S CONTENT, not the block's samples — the expanded view is
      // where you check your own work.
      slots: slotFills({
        composition: this.model.props.composition,
        compositionVars: this.model.props.compositionVars,
        media: this.model.props.media,
      }),
    });
  }

  private get media(): ShotMedia[] {
    return this.model.props.media ?? [];
  }

  private setMedia(next: ShotMedia[]): void {
    this.store.updateBlock(this.model, { media: next });
  }

  /**
   * SHOT number, from position on the board. The filmstrip IS the order.
   *
   * Not a scene number, and the distinction is load-bearing: a scene is a place
   * and a moment in the screenplay, a shot is one set-up covering part of one,
   * and several shots routinely share a scene. The screenplay's number lives on
   * the scene line (`renderSceneLine`) and comes from the script; this one comes from
   * where the card sits.
   *
   * Off the SHARED shot list rather than rescanning. This used to walk every
   * shot block, JSON.parse each `xywh` and sort — per card, per render — so
   * painting an n-shot strip cost O(n²) parses. `readShots` is memoised per
   * document revision, so the whole strip now shares one scan.
   */
  private get shotNumber(): number {
    return shotNumberOf(this.std, this.model.id);
  }

  /** The last value of `externalSignature`, so a change can be told from a tick. */
  private lastExternal = '';

  /**
   * EVERYTHING THIS CARD DRAWS FROM BLOCKS THAT ARE NOT IT.
   *
   * Two things, and that is the whole list:
   *
   *   • its SHOT number, which is its place among its neighbours;
   *   • its scene pill — the screenplay's number and heading for the scene it
   *     covers, or the fact that the key no longer resolves.
   *
   * `scenes.length` is in there for the scene MENU, which lists all of them
   * while it is open. Everything else on the card comes from its own props, and
   * Lit already re-renders for those.
   *
   * Both reads are memoised — the shot order per document revision, the parse
   * per script text — so this costs a map lookup and a find, not a scan.
   */
  private externalSignature(): string {
    const key = this.model.props.sceneKey ?? '';
    const script = readParsed(this.std);
    const scene = key ? script.scenes.find(c => c.key === key) : null;
    return [
      this.shotNumber,
      key,
      scene ? `${scene.n}·${scene.heading}` : '',
      script.scenes.length,
    ].join('|');
  }

  // ── Editing ───────────────────────────────────────────────────────────────

  /**
   * True while the caret is in one of this card's own fields.
   *
   * ── AND AN <input> IS A FIELD, which this did not know ───────────────────
   * It tested `isContentEditable` only, so the four real form controls on the
   * card — the LENGTH box above all — were not covered by the no-render-under-
   * the-caret rule below. Their value is a property binding
   * (`.value=${...durationSec}`), so ANY re-render wrote the stored number back
   * over whatever was half-typed: select the field, type "1" on the way to "12",
   * and a take-progress tick or the model catalogue arriving put "5" back and
   * moved the caret. Intermittent, invisible, and indistinguishable from the box
   * refusing to be edited.
   *
   * `isContentEditable` is false on an `<input>` — it is not a myth that it is
   * true, it is simply a different mechanism — which is why the original test
   * looked complete and was not.
   */
  private get typing(): boolean {
    const active = this.ownerDocument.activeElement as HTMLElement | null;
    if (!active || !this.contains(active)) return false;
    return active.isContentEditable || FORM_FIELDS.test(active.tagName);
  }

  /**
   * Paint whatever changed while the caret was busy.
   *
   * Every field that can hold focus has to call this when it loses it, or the
   * card stays frozen at whatever it looked like when typing began — the writes
   * were not lost, they were only not drawn.
   */
  private flushDeferred(): void {
    if (!this.deferredRender) return;
    this.deferredRender = false;
    this.requestUpdate();
  }

  /** A render was skipped while the user was typing; run it when they finish. */
  private deferredRender = false;

  /**
   * NEVER RE-RENDER UNDER THE CARET.
   *
   * Lit writes the field's value straight into the contenteditable, so any
   * re-render — the agent touching another shot, a neighbour being dragged,
   * anything at all that ticks the store — replaces the text node the caret
   * lives in and dumps the caret back to the start of the field. Mid-sentence
   * that scatters what the user is typing, and it is unreproducible enough to
   * look like the keyboard is broken rather than the canvas.
   *
   * Position and z-index are NOT affected: `updateTransform` writes those to
   * `style` directly rather than through Lit, so the card still moves and pans
   * normally while a field is focused.
   */
  protected override updated(changed: Map<PropertyKey, unknown>): void {
    super.updated(changed);
    this.syncFieldText();
    this.syncPreview();
    this.syncTileDrags();
    this.noticeDrops();
  }

  /** Media ids seen at the last render, so a new arrival can be told apart. */
  private knownMedia: Set<string> | null = null;
  /** When a drag last hovered this card. A new reference soon after is a drop. */
  private lastDragAt = 0;

  /**
   * SAY WHY A DROPPED ITEM WILL NOT BE USED, the moment it lands.
   *
   * The drop itself is decided in drop.ts and always keeps the item: nothing a
   * person drags in is thrown away. What the card adds is the sentence. A
   * picture dropped on a MAGI-2 shot in Frames mode is kept as a reference and
   * would otherwise vanish into the other mode without a word.
   *
   * One convenience: in Frames mode, a picture dropped anywhere on a card that
   * has no first frame yet BECOMES the first frame, because that is the only
   * thing it can be there.
   *
   * Only for arrivals within a moment of a drag over THIS card, so the agent
   * attaching references does not set off toasts.
   */
  private noticeDrops(): void {
    const media = this.media;
    const ids = new Set(media.map(m => m.id));
    const before = this.knownMedia;
    this.knownMedia = ids;
    if (!before || Date.now() - this.lastDragAt > 4000) return;
    const fresh = media.filter(m => !before.has(m.id));
    if (!fresh.length || this.shotKind === 'hyperframes') return;
    const caps = effectiveModel(this.model.props.model ?? '');
    const shotLike = { inputMode: this.model.props.inputMode ?? '', media };
    for (const item of fresh) {
      if (resolveInputMode(shotLike, caps) === 'frames' && item.kind === 'image' && item.role === 'reference'
          && takesFirstFrame(caps) && !media.some(m => m.role === 'firstFrame')) {
        setMediaRole(this.std, this.model.id, item.id, 'firstFrame');
        continue;
      }
      const why = dropRefusal(shotLike, item, caps);
      if (why) toast(why, 'info');
    }
  }

  /**
   * THE EDITABLE TEXT IS WRITTEN BY HAND, NOT BY LIT — and it has to be.
   *
   * ── WHAT IT COST TO LET LIT OWN IT ──────────────────────────────────────────
   * The fields used to interpolate the model value as the element's CHILD. Lit
   * implements a child binding by planting two marker comment nodes and keeping
   * references to them, and a contenteditable is a box whose children the
   * BROWSER rewrites:
   * select-all-and-type replaces them, a paste replaces them, and a delete that
   * empties the box takes the markers with it. Lit's references then point at
   * nodes with no parent, and the next render throws:
   *
   *     Cannot read properties of null (reading 'insertBefore')   [lit ChildPart]
   *
   * Caught by the E2E suite's console check, three times in one step, right
   * after a paste — and a card whose render throws stops updating entirely,
   * which is what "I click and type and it loses focus" looks like from the
   * outside. No amount of guarding WHEN we render could fix it; the markers had
   * no business being inside an editable box in the first place.
   *
   * ── AND NEVER UNDER THE CARET ───────────────────────────────────────────────
   * A focused field is skipped outright. Writing `textContent` collapses the
   * selection and dumps the caret to the start, so the box the user is typing in
   * is the one box that must be left alone. `commit` on blur is what puts the
   * model and the DOM back in agreement, and `flushDeferred` renders once the
   * caret has gone.
   *
   * Compared before writing, because assigning `textContent` destroys and
   * rebuilds the text node even when the string has not changed — which would
   * throw away the browser's own undo stack on every unrelated render.
   */
  private syncFieldText(): void {
    const active = this.ownerDocument.activeElement;
    const props = this.model.props as unknown as Record<string, unknown>;
    for (const el of this.querySelectorAll<HTMLElement>('[data-textbind]')) {
      if (el === active) continue;
      const key = el.dataset.textbind;
      if (!key) continue;
      const want = String(props[key] ?? '');
      if (el.textContent !== want) el.textContent = want;
      // Longer than its folded height? Only then is there a "Show all" and a fade.
      const field = el.closest<HTMLElement>('.field');
      if (field) {
        const fold = (parseFloat(getComputedStyle(el).lineHeight) || 19.5) * FIELD_FOLD_LINES;
        field.classList.toggle('is-long', el.scrollHeight > fold + 2);
      }
    }
  }

  /**
   * ONE RENDER, LET THROUGH ON PURPOSE.
   *
   * The rule below protects a focused field from renders it did not ask for.
   * Some renders ARE asked for by the focused field: the block search filters
   * its list on every keystroke, so blocking those would leave the user typing
   * into a box while the results underneath never moved. Lit dirty-checks the
   * value binding, so a render the field itself caused cannot clobber it — the
   * committed string is the one already in the box.
   */
  private allowOneRender = false;

  protected override shouldUpdate(changed: Map<PropertyKey, unknown>): boolean {
    if (this.allowOneRender) {
      this.allowOneRender = false;
      return super.shouldUpdate(changed);
    }
    if (this.typing) {
      this.deferredRender = true;
      return false;
    }
    return super.shouldUpdate(changed);
  }

  /**
   * Commit on blur, not on every keystroke.
   *
   * A store write per character would flood undo history and re-render the block
   * under the caret. Blur is also when the user has finished a thought, which is
   * the right granularity for an undo step.
   */
  private commit(key: 'title' | 'action' | 'voiceover' | 'lines' | 'camera', el: HTMLElement): void {
    const value = (el.textContent ?? '').trim();
    if (value !== this.model.props[key]) {
      this.store.captureSync();
      this.store.updateBlock(this.model, { [key]: value });
    }
    this.flushDeferred();
  }

  /**
   * Keep the canvas out of the way while typing.
   *
   * The editor's dispatcher listens on the host for keys — Backspace deletes the
   * selected block, space starts panning. Without this, typing in a field would
   * delete the shot you are typing into.
   *
   * ESCAPE leaves the field. On a canvas that is the only unambiguous way out:
   * clicking away might be the start of a drag, and there is no OK button.
   *
   * TAB WALKS THE CARD, and is claimed rather than left to the browser. Every
   * contenteditable is focusable, so the native order runs off the card and into
   * whatever block Lit rendered next — which on a filmstrip is the shot beside
   * this one, and the user is then typing the wrong scene's voiceover. Title →
   * action → voiceover → your lines → camera → out is the order the card is read in.
   */
  private readonly stopKeys = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      (e.target as HTMLElement).blur();
      return;
    }
    if (e.key === 'Tab') {
      const fields = [...this.querySelectorAll<HTMLElement>('.shot__title, .field__text')];
      const at = fields.indexOf(e.target as HTMLElement);
      const next = fields[at + (e.shiftKey ? -1 : 1)];
      // Past either end, fall out of the card entirely rather than wrapping —
      // wrapping traps the keyboard inside one shot with no way off it.
      if (at < 0 || !next) { (e.target as HTMLElement).blur(); return; }
      e.preventDefault();
      focusField(this.std, next);
    }
  };

  /**
   * Wheel over the card BODY, now that the body scrolls.
   *
   * Same rule as the lanes and the written fields, for the same reason and by
   * the same test: claimed only when there is somewhere to scroll. A card whose
   * content fits still pans and zooms the board like the space around it, so
   * this cannot create a dead zone — and a card that overflows scrolls to its
   * own bottom instead of zooming the viewport out from under the reader.
   *
   * The lanes see the event first and stop it when THEY can scroll, so the
   * innermost thing that can move is the thing that moves. The written fields
   * no longer take part: they grow to their text rather than scrolling inside
   * themselves, so the body is where their overflow goes.
   *
   * And a ctrl+wheel is never claimed at all — that is the zoom gesture, and it
   * belongs to the canvas wherever the pointer is. See `ui/wheel.ts`.
   */
  private readonly onBodyWheel = (e: WheelEvent) => {
    claimScrollWheel(e, e.currentTarget as HTMLElement, 'y');
  };

  /** See `ui/field-caret.ts` — the reasoning lives with the code. */
  private takeCaret(el: HTMLElement, clientX: number, clientY: number): void {
    takeCaret(this.std, el, clientX, clientY);
  }

  /**
   * Put this shot on a scene of the screenplay, or take it off.
   *
   * Detaching is offered FIRST in the menu, deliberately: a shot on the WRONG
   * scene is worse than one on none, because the screenplay then claims coverage
   * it has not got — and the whole value of the margin marks is that "no shots
   * yet" can be trusted.
   */
  private setScene(sceneKey: string): void {
    this._pickingSeq = false;
    if ((this.model.props.sceneKey ?? '') === sceneKey) return;
    /**
     * THROUGH `setShotFields`, not straight to the store.
     *
     * A scene is a ROW on the board now, so changing it MOVES the card — and
     * that re-flow lives with the write, in one place, so the pill on the card
     * and the agent's `board_set_scene` cannot disagree about whether the board
     * gets re-laid out.
     */
    setShotFields(this.std, this.model.id, { sceneKey });
  }


  /**
   * A click that started on the field's own text.
   *
   * `stopPropagation` and NOT `preventDefault`: the canvas must not see this
   * gesture, but the BROWSER must — the native default for a pointerdown on a
   * contenteditable is caret placement and the start of a drag-selection, and
   * cancelling it is what makes a field look editable and behave like a picture.
   */
  private readonly claimCaret = (e: PointerEvent) => {
    e.stopPropagation();
    this.takeCaret(e.currentTarget as HTMLElement, e.clientX, e.clientY);
  };

  /**
   * The same, for a real form control — the LENGTH box, the block search, the
   * fill fields.
   *
   * `data-range-sync-exclude` alone does NOT hold these: it guards the
   * selectionchange steal, and there is a second one that fires off the
   * selection model and never checks it. A shot card is selected while you work
   * in it, so every click into an input was handed back to the editor host a
   * frame later. The full account, and the cure, are in `ui/field-caret.ts`.
   */
  /**
   * A PRESS IN THE CARD'S EMPTY SPACE BELONGS TO THE CANVAS.
   *
   * ── WHAT THIS REPLACED, AND WHY IT WAS TOO BLUNT ─────────────────────────
   * The body stopped EVERY pointerdown. The intent is right and is the rule the
   * whole file is built on — the canvas must not steal the gestures that select
   * a tile, place a caret or scroll a lane — but "the body" is not where the
   * user is working. It is where the controls are, plus a great deal of space
   * between them.
   *
   * The cost was that the card could not be selected or moved by anything except
   * its header. Click the gap under the lanes, click the padding beside a well,
   * click the empty half of the card: nothing. On a canvas where every other
   * object selects when you click it, a shot card that only responds along one
   * strip at the top reads as broken.
   *
   * ── THE RULE ─────────────────────────────────────────────────────────────
   * Claimed by the things that actually handle a press — a control, a field, a
   * tile — and by nothing else. Asked with `closest`, so a press on the SVG
   * inside a button is still the button's.
   *
   * `stopPropagation` and never `preventDefault`: the browser's own defaults
   * (focus, caret placement, drag-selection) are what make a field behave like a
   * field, and cancelling them is how a text box turns into a picture.
   */
  private readonly bodyPointerDown = (e: PointerEvent) => {
    if ((e.target as HTMLElement | null)?.closest(CLAIMS_POINTER)) e.stopPropagation();
  };

  private readonly claimField = (e: PointerEvent) => {
    e.stopPropagation();
    claimFormField(this.std, e.currentTarget as HTMLElement);
  };

  /**
   * A click anywhere else in the field's BOX — the label, the padding, the empty
   * space under a short line.
   *
   * All of that used to be dead: only the inner text node had a handler, so on a
   * card with an empty ACTION the clickable region was about eleven pixels tall
   * inside a forty-pixel box that looked exactly like a text field. That is the
   * "struggling to select the text box" report, and it is a hit-target bug
   * rather than a caret bug.
   *
   * Forwards to the text and puts the caret at the END, because a click on the
   * chrome of a field is "let me write here", not "put the caret at this exact
   * pixel" — the pixel they clicked is not in the text.
   */
  private readonly focusFieldBox = (e: PointerEvent) => {
    const box = e.currentTarget as HTMLElement;
    const text = box.querySelector<HTMLElement>('.field__text');
    if (!text || text.contains(e.target as Node)) return;   // the text handles its own
    e.stopPropagation();
    e.preventDefault();   // nothing native to preserve — the target is not text
    focusField(this.std, text);
  };

  /**
   * Rename, on a deliberate double-click.
   *
   * SELECT-ALL, not a caret. Double-clicking a card's title means "rename this"
   * everywhere else on a canvas, and the first thing you type should replace the
   * name rather than land in the middle of it. An earlier build placed a caret
   * instead, on the grounds that a select-all "does not survive the browser's own
   * double-click handling" — true then, because the focus guard collapsed the
   * selection a frame later. It no longer does (see `field-caret.ts`), so the
   * behaviour people expect is available again.
   *
   * No `preventDefault`: there is nothing to cancel here, and cancelling it was
   * suppressing the browser's word-selection for anyone who wanted it.
   */
  private readonly editTitle = (e: MouseEvent) => {
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    focusField(this.std, el);
    const sel = this.ownerDocument.defaultView?.getSelection();
    if (sel && el.textContent) {
      const all = this.ownerDocument.createRange();
      all.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(all);
    }
  };

  /**
   * The title's pointerdown, and it is deliberately conditional.
   *
   * The title is `flex: 1` and covers nearly the whole header, which is also the
   * only place to grab the card — so claiming every pointerdown here would make
   * a shot immovable. But once the title IS being edited, the canvas stealing
   * the gesture means you cannot click to move the caret inside the name you are
   * halfway through typing.
   *
   * So: while it has focus the field owns its pointer events; otherwise the
   * header does, and the card drags.
   */
  private readonly titlePointerDown = (e: PointerEvent) => {
    const el = e.currentTarget as HTMLElement;
    if (this.ownerDocument.activeElement !== el) return;   // let it drag
    e.stopPropagation();
    this.takeCaret(el, e.clientX, e.clientY);
  };

  // ── Media ─────────────────────────────────────────────────────────────────

  private removeMedia(id: string): void {
    this.store.captureSync();
    this.setMedia(this.media.filter(m => m.id !== id));
  }

  private cycleRole(item: ShotMedia): void {
    // A short cycle beats a menu here: the tile is ~100px and a popup on a
    // canvas has to track the viewport. One click, one step — through the roles
    // this media can LEGALLY hold, which is why the list is not hardcoded: a
    // still has no motion to copy and a clip is not a single frame.
    const usable = rolesFor(this.shotKind, item.kind);
    const at = usable.indexOf(item.role);
    const next = usable[(at + 1) % usable.length];
    this.store.captureSync();
    this.setMedia(this.media.map(m => (m.id === item.id ? { ...m, role: next } : m)));
  }

  private get shotKind(): ShotKind {
    return (this.model.props.kind as ShotKind) ?? 'clip';
  }

  /**
   * Ask the chrome to open its viewer. A block cannot own a full-screen layer,
   * and an event keeps the two decoupled.
   *
   * `row` says which of the shot's two lists the item came out of, so the viewer
   * knows what it can page through and what it can be asked to do with it — a
   * reference is described, a take is chosen or thrown away.
   */
  private openMedia(item: ShotMedia, row: 'media' | 'takes' = 'media'): void {
    this.dispatchEvent(new CustomEvent('voidspace-open-media', {
      detail: { media: item, row }, bubbles: true, composed: true,
    }));
  }

  /**
   * One tile.
   *
   * The caption is the TAG when the reference has one, and the filename only
   * when it does not: once a reference is named "sarah", that is what the
   * prompt, the user and the agent call it. Remove and role are quiet until the
   * pointer is on the tile. `unused` dims a reference this model will not be
   * sent (over its limit, or a kind it does not take); the note says why.
   */
  private tile(item: ShotMedia, ordered: ShotMedia[], fit = false, unused = false) {
    const poster = item.kind === 'image' ? displayReference(this.std, item.src, () => this.requestUpdate()) : item.poster;
    const caps = effectiveModel(this.model.props.model ?? '');
    const promptTag = referenceTag(caps, ordered, item.id);
    const label = item.tag || item.name;
    const title = [
      item.name,
      roleLabel(item.role),
      item.refKind ? REF_KIND_LABEL[item.refKind] : '',
      promptTag ? `write ${promptTag} in What happens to point at it` : '',
      unused ? 'not sent to this model' : '',
    ].filter(Boolean).join(' · ');
    // A TRIMMED CLIP MUST LOOK TRIMMED.
    const win = isTimed(item.kind) ? trimWindow(item) : null;
    const audio = item.kind === 'audio';

    return html`<div
      class="tile ${audio ? 'tile--audio' : ''} ${fit ? 'tile--fit' : ''} ${unused ? 'is-unused' : ''}"
      data-drag-media=${item.id}
      style=${poster && !audio ? `background-image:url("${withToken(poster)}")` : ''}
      title=${win?.trimmed
        ? `${title} · ${formatTime(win.start)} to ${formatTime(win.end)}`
        : title}
      @click=${() => this.openMedia(item)}
    >
      ${item.kind === 'image' ? nothing : html`<span class="tile__badge">${item.kind === 'video' ? '▶' : '♪'}</span>`}
      ${audio ? html`<span class="tile__wave">${[10, 18, 12, 22, 9, 16, 12, 20, 8, 14].map(h => html`<i style="height:${h}px"></i>`)}</span>` : nothing}
      ${win?.trimmed
        ? html`<span class="tile__trim">${(win.end - win.start).toFixed(1)}s</span>`
        : nothing}
      ${item.note ? html`<span class="tile__note" title=${item.note}>note</span>` : nothing}
      <button class="tile__role" @click=${(e: Event) => { e.stopPropagation(); this.cycleRole(item); }}
              title="Change what this is for">${roleLabel(item.role)}</button>
      <button class="tile__x" @click=${(e: Event) => { e.stopPropagation(); this.removeMedia(item.id); }}
              title="Remove from this shot">✕</button>
      ${promptTag || audio || fit
        ? html`<span class="tile__name">
            ${promptTag
              ? html`<span class="tile__tagno" title=${`Write ${promptTag} in What happens to point at this reference`}>${promptTag}</span>`
              : nothing}
            ${audio || (fit && !promptTag) ? html`<span class="tile__label ${item.tag ? 'is-tagged' : ''}">${audio ? label : ''}</span>` : nothing}
          </span>`
        : nothing}
    </div>`;
  }

  override renderGfxBlock() {
    const media = this.media;
    const isGraphic = this.shotKind === 'hyperframes';
    const caps = isGraphic ? null : effectiveModel(this.model.props.model ?? '');
    /**
     * What a MODEL would receive, in its order, which is the order the prompt
     * tags are numbered from. `generationMedia` is the same function the
     * Generate request uses, so a tile's @-tag is the slot the model really
     * gets (the prompt is sent exactly as written, with no legend to correct a
     * wrong tag). Media the model is not sent gets no tag. A graphic has no
     * model and no tags; its tiles keep the role order.
     */
    const ordered = isGraphic
      ? [...media].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role))
      : generationMedia({ inputMode: this.model.props.inputMode ?? '', media }, caps).sent;
    const shotForChecks = {
      kind: this.shotKind,
      model: this.model.props.model ?? '',
      durationSec: this.model.props.durationSec ?? 0,
      // Without this the estimate ignores the size the shot is set to.
      resolution: this.model.props.resolution ?? '',
      aspect: this.model.props.aspect ?? '',
      inputMode: this.model.props.inputMode ?? '',
      voiceover: this.model.props.voiceover ?? '',
      action: this.model.props.action ?? '',
      camera: this.model.props.camera ?? '',
      composition: this.model.props.composition ?? '',
      compositionVars: this.model.props.compositionVars ?? {},
      media,
    };
    const credits = estimateShotCredits(shotForChecks);
    const notes: CardNote[] = isGraphic
      ? checkShot(shotForChecks).map(w => ({ text: w.message }))
      : cardNotes(shotForChecks, caps, this.firstFrameRatio(caps));

    return html`<div class="shot">
      <div class="shot__head" data-drag-region>
        <!--
          A SHOT NUMBER, AND IT IS NOT A SCENE NUMBER. The badge is the card's
          place in the filmstrip; the line under the title says which scene of
          the screenplay it covers.
        -->
        <span class="shot__n" title="This shot's place in the film">${this.shotNumber}</span>
        <div class="shot__ttl">
          <!--
            SINGLE CLICK MOVES THE CARD, DOUBLE CLICK RENAMES IT. The header is
            the only place to grab a card, so the title must not take the press.
          -->
          <div
            class="shot__title"
            contenteditable="plaintext-only"
            data-range-sync-exclude="true"
            data-placeholder="Name this shot…"
            title="Double-click to rename · drag to move"
            @pointerdown=${this.titlePointerDown}
            @dblclick=${this.editTitle}
            @keydown=${this.stopKeys}
            @blur=${(e: FocusEvent) => this.commit('title', e.target as HTMLElement)}
            data-textbind="title"
          ></div>
          ${this.renderSceneLine()}
        </div>
        <button
          class="shot__iconbtn ${this._more ? 'is-open' : ''}"
          title="More"
          aria-label="More"
          aria-haspopup="menu"
          aria-expanded=${this._more ? 'true' : 'false'}
          @pointerdown=${(e: Event) => e.stopPropagation()}
          @click=${(e: Event) => {
            e.stopPropagation();
            this._pickingSeq = false;
            this._more = !this._more;
          }}
        >⋯</button>
      </div>

      ${this._pickingSeq ? this.renderSeqMenu() : nothing}
      ${this._more ? this.renderMoreMenu(isGraphic) : nothing}

      <div class="shot__main">
      <div
        class="shot__body"
        @pointerdown=${this.bodyPointerDown}
        @dblclick=${(e: Event) => e.stopPropagation()}
        @wheel=${this.onBodyWheel}
      >
        ${isGraphic ? this.renderGraphicTop() : this.renderFrame(caps)}
        ${isGraphic ? nothing : this.renderTakes()}

        <div class="fields">
          ${FIELD_SPECS
            .filter(spec => isFieldShown(spec.key, this.model.props, isGraphic, this._opened))
            .map(spec => html`<div
              class="field ${this._fullFields.has(spec.key) ? 'is-full' : ''}"
              data-field=${spec.key}
              @pointerdown=${this.focusFieldBox}
              @dblclick=${(e: Event) => e.stopPropagation()}
            >
            <div class="field__head">
              <span class="field__label">${spec.label}</span>
              <button
                class="field__more"
                @pointerdown=${(e: Event) => e.stopPropagation()}
                @click=${(e: Event) => {
                  e.stopPropagation();
                  const next = new Set(this._fullFields);
                  if (!next.delete(spec.key)) next.add(spec.key);
                  this._fullFields = next;
                }}
              >${this._fullFields.has(spec.key) ? 'Show less' : 'Show all'}</button>
            </div>
            <div class="field__box">
              <div
                class="field__text"
                contenteditable="plaintext-only"
                data-range-sync-exclude="true"
                data-placeholder=${spec.placeholder}
                @pointerdown=${this.claimCaret}
                @keydown=${this.stopKeys}
                @blur=${(e: FocusEvent) => {
                  this.commit(spec.key, e.target as HTMLElement);
                  // An opened box that stayed empty folds back into its chip.
                  if (this._opened.has(spec.key) && !(this.model.props[spec.key] ?? '').trim()) {
                    const next = new Set(this._opened);
                    next.delete(spec.key);
                    this._opened = next;
                  }
                }}
                data-textbind=${spec.key}
              ></div>
            </div>
          </div>`)}
        </div>
        ${this.renderAdds(isGraphic)}

        ${isGraphic ? this.renderGraphicInputs(ordered) : this.renderInputs(caps, ordered)}

        ${this.renderNotes(notes)}

        ${(this.model.props.graphics ?? []).length ? this.renderGraphics() : nothing}
      </div>

        ${this.renderFoot(isGraphic, caps, credits)}

        <!--
        THE SHEETS ARE SIBLINGS OF THE BODY, NOT CHILDREN OF IT — they pin to
        .shot__main, which is the body's visible box and does not scroll.
        -->
        ${this._pickingBlock ? this.renderBlockSheet() : nothing}
        ${this._filling ? this.renderFillSheet() : nothing}
        ${this._setup ? this.renderSetupSheet(isGraphic, caps) : nothing}
      </div>
    </div>`;
  }

  /**
   * THE SCENE, as a quiet second line under the title.
   *
   * A button, because "which scene is this?" is asked while looking at the
   * filmstrip and the answer should be one click from changing. A key that no
   * longer resolves (the slugline was renamed) says so in amber, because a
   * silent re-bind to the wrong scene is the one failure that would quietly
   * ruin a storyboard.
   */
  private renderSceneLine() {
    const script = readParsed(this.std);
    const key = this.model.props.sceneKey ?? '';
    const scene = key ? script.scenes.find(c => c.key === key) : undefined;
    const open = (e: Event) => {
      e.stopPropagation();
      this._more = false;
      this._pickingSeq = !this._pickingSeq;
    };
    const label = !key
      ? 'No scene yet'
      : !scene
        ? 'Its scene left the script · pick a new one'
        : `Scene ${scene.n} · ${sceneName(scene.heading)}`;
    return html`<button
      class="shot__scene ${key && !scene ? 'shot__scene--lost' : ''}"
      title=${scene ? `Scene ${scene.n}: ${scene.heading}. Click to change.` : 'Choose the scene this shot covers'}
      @pointerdown=${(e: Event) => e.stopPropagation()}
      @click=${open}
    >${label}</button>`;
  }

  private renderSeqMenu() {
    const script = readParsed(this.std);
    const current = this.model.props.sceneKey ?? '';
    return html`<div
      class="shot__menu shot__menu--scene"
      role="menu"
      @pointerdown=${(e: Event) => e.stopPropagation()}
      @click=${(e: Event) => e.stopPropagation()}
      @wheel=${blockScrollWheel}
    >
      ${script.scenes.length
        ? html`
          <button
            class="shot__menuitem"
            aria-current=${current === '' ? 'true' : 'false'}
            @click=${() => this.setScene('')}
          >
            <span>No scene<small>A visual idea with no scene written for it yet.</small></span>
          </button>
          ${script.scenes.map(c => html`<button
            class="shot__menuitem"
            aria-current=${c.key === current ? 'true' : 'false'}
            @click=${() => this.setScene(c.key)}
          >
            <span>Scene ${c.n} · ${sceneName(c.heading)}${c.synopsis.length
              ? html`<small>${c.synopsis[0]}</small>`
              : nothing}</span>
          </button>`)}`
        : html`<div class="shot__menuempty">
            No screenplay yet. Write one first: tell the agent what you want to
            make, or type it into the screenplay page.
          </div>`}
    </div>`;
  }

  /**
   * THE ⋯ MENU: everything a shot can do that is not needed every time.
   * Nothing was removed from the card, only moved here until it is used.
   */
  private renderMoreMenu(isGraphic: boolean) {
    const close = () => { this._more = false; };
    const item = (label: string, run: () => void, opts: { on?: boolean; hint?: string } = {}) => html`<button
      class="shot__menuitem"
      role="menuitem"
      @click=${(e: Event) => { e.stopPropagation(); close(); run(); }}
    ><span class="shot__tick">${opts.on ? '✓' : ''}</span><span>${label}${opts.hint ? html`<small>${opts.hint}</small>` : nothing}</span></button>`;
    const hiddenFields = (['voiceover', 'lines'] as const)
      .filter(k => !isFieldShown(k, this.model.props, isGraphic, this._opened));
    return html`<div
      class="shot__menu"
      role="menu"
      @pointerdown=${(e: Event) => e.stopPropagation()}
      @click=${(e: Event) => e.stopPropagation()}
      @wheel=${blockScrollWheel}
    >
      ${SHOT_KINDS.map(k => item(SHOT_KIND_LABEL[k], () => this.setKind(k), {
        on: this.shotKind === k, hint: SHOT_KIND_HINT[k],
      }))}
      <div class="shot__menusep"></div>
      ${isGraphic ? nothing : item('Record yourself', () => this.requestRecord(), {
        hint: 'The recording is added beside the other takes',
      })}
      ${hiddenFields.map(k => item(k === 'voiceover' ? 'Add narration' : 'Add spoken lines', () => this.openField(k)))}
      ${item('Add a graphic over the shot', () => {
        const id = addGraphic(this.std, this.model.id);
        if (id) this.openSheet(id, 'block');
      }, { hint: 'A lower third, a stat, a ticker. The picture keeps playing.' })}
      ${isGraphic ? item('Choose a block', () => this.openSheet('', 'block')) : nothing}
      ${isGraphic && this.model.props.composition
        ? item('See it full size', () => this.expandPreview(new Event('click')))
        : nothing}
      ${item('Change scene', () => { this._pickingSeq = true; })}
      ${isGraphic ? nothing : item('Setup', () => { this._setup = true; }, {
        hint: 'Model, length, shape and quality',
      })}
    </div>`;
  }

  /** Open a hidden written box and put the caret in it. */
  private openField(key: 'voiceover' | 'lines'): void {
    const next = new Set(this._opened);
    next.add(key);
    this._opened = next;
    void this.updateComplete.then(() => {
      const el = this.querySelector<HTMLElement>(`.field[data-field="${key}"] .field__text`);
      if (el) focusField(this.std, el);
    });
  }

  /** "+ Narration", "+ Spoken lines" — the boxes a shot does not need until it does. */
  private renderAdds(isGraphic: boolean) {
    const hidden = (['voiceover', 'lines'] as const)
      .filter(k => !isFieldShown(k, this.model.props, isGraphic, this._opened));
    if (!hidden.length) return nothing;
    return html`<div class="shot__adds">
      ${hidden.map(k => html`<button
        class="shot__add"
        title=${k === 'voiceover'
          ? 'A voice over the picture, added as its own track'
          : 'What you say on camera when you record this shot'}
        @click=${(e: Event) => { e.stopPropagation(); this.openField(k); }}
      >+ ${k === 'voiceover' ? 'Narration' : 'Spoken lines'}</button>`)}
    </div>`;
  }

  /**
   * THE PICTURE FIRST: the chosen take, big, or what to do when there is none.
   *
   * A running take shows here as well, with its progress and (when this page
   * can stop it) a Stop button, because that is where the eye goes.
   */
  private renderFrame(caps: ModelCaps | null) {
    const takes = this.model.props.takes ?? [];
    const chosen = chosenTake(takes, this.model.props.chosenTakeId ?? '');
    const newest = takes.length
      ? takes.reduce((a, t) => (t.createdAt > a.createdAt ? t : a), takes[0]!)
      : null;
    const running = newest && newest.status === 'running' ? newest : null;
    const failed = !chosen && newest && newest.status === 'failed' ? newest : null;

    // Over an earlier take the progress is a strip along the top, so that take
    // can still be seen and played while the next one is made.
    const stateLayer = running
      ? html`<div class="shot__framestate ${chosen ? 'shot__framestate--strip' : ''}">
          <div>${takeProgress(running.id)?.label || `Making take ${takes.indexOf(running) + 1}…`}</div>
          <div class="shot__bar"><i></i></div>
          ${takeProgress(running.id)?.cancellable
            ? html`<button
                title="Stop this render. It frees the computer straight away."
                @pointerdown=${(e: Event) => e.stopPropagation()}
                @click=${(e: Event) => { e.stopPropagation(); this.stopTake(running.id); }}
              >Stop</button>`
            : nothing}
        </div>`
      : failed
        ? html`<div class="shot__framestate shot__framestate--failed">
            <div>Take ${takes.indexOf(failed) + 1} failed. ${failed.error || ''}</div>
          </div>`
        : nothing;

    if (chosen) {
      const thumb = takeThumb(chosen);
      return html`<div
        class="shot__frame"
        title="Click to watch it full size"
        @click=${(e: Event) => { e.stopPropagation(); this.openTake(chosen); }}
      >
        ${thumb
          ? html`<img src=${withToken(thumb)} alt="" draggable="false" decoding="async" />`
          : nothing}
        ${chosen.durationSec
          ? html`<span class="shot__framepill">▶ ${clock(chosen.durationSec)}</span>`
          : html`<span class="shot__framepill">▶ Take ${takes.indexOf(chosen) + 1}</span>`}
        ${stateLayer}
      </div>`;
    }

    const mode = resolveInputMode({ inputMode: this.model.props.inputMode, media: this.media }, caps);
    const canFirst = takesFirstFrame(caps) && mode !== 'refs';
    const hasFirst = this.media.some(m => m.role === 'firstFrame');
    // An empty frame is also a drop target for the first frame, when that is
    // something this model takes and the shot has none yet.
    const dropFirst = canFirst && !hasFirst;
    const name = caps?.label ?? 'The model';
    const hint = mode === 'refs'
      ? `${name} will keep the people and places from your references.`
      : isTextOnly(caps)
        ? `${name} can make this clip from your words alone. Write what happens and press Generate${
          canFirst ? ', or drop a picture to start from it' : ''}.`
        : canFirst
          ? 'Drop a picture to start from it, or write what happens and press Generate.'
          : 'Write what happens and press Generate.';
    return html`<div
      class="shot__frame shot__frame--empty ${dropFirst && this._over === 'firstFrame' ? 'is-over' : ''}"
      data-slot=${dropFirst ? 'firstFrame' : ''}
    >
      ${running || failed ? stateLayer : html`<div><b>Nothing made yet</b>${hint}</div>`}
    </div>`;
  }

  /** A graphic: its live composition, and the block it is built from. */
  private renderGraphicTop() {
    const block = findBlock(this.model.props.composition ?? '');
    const slotView = resolveSlots({
      composition: this.model.props.composition,
      compositionVars: this.model.props.compositionVars,
      media: this.model.props.media,
    });
    return html`<div class="shot__previewwrap">
        <div
          class="shot__preview"
          data-preview
          title="Double-click to see it full size"
          @dblclick=${(e: Event) => this.expandPreview(e)}
          @pointerenter=${() => this.preview?.setLoop(true)}
          @pointerleave=${() => this.preview?.setLoop(false)}
        >
          ${this.model.props.composition
            ? nothing
            : html`<span class="shot__preview__empty">
                Drag a block here from Blocks in the media panel, or choose one below.
              </span>`}
        </div>
        ${this.model.props.composition
          ? html`<button
              class="shot__expand"
              title="See it full size"
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => this.expandPreview(e)}
            >⤢</button>`
          : nothing}
      </div>
      <div class="shot__blockrow">
        <button
          class="shot__comp ${this.model.props.composition ? 'is-set' : ''}"
          title=${block
            ? `${block.name}${block.description ? `: ${block.description}` : ''}`
            : 'Choose a block for this graphic'}
          @click=${(e: Event) => { e.stopPropagation(); this.openSheet('', 'block'); }}
        >${this.model.props.composition || 'Choose a block'} ▾</button>
        ${slotView.values.length
          ? html`<button
              class="shot__fillbtn ${slotView.values.every(v => !v.empty) ? 'is-done' : ''}"
              title="Fill in this block's words and colours"
              @click=${(e: Event) => { e.stopPropagation(); this.openSheet('', 'fill'); }}
            >${slotView.values.filter(v => !v.empty).length} of ${slotView.values.length} filled</button>`
          : nothing}
      </div>`;
  }

  /**
   * WHAT THE CLIP STARTS FROM — and only what this model can take.
   *
   * A model that takes frames OR references (MAGI-2) gets a switch, stored on
   * the shot. A model that mixes them gets its frame slots and one tray. An
   * input the model cannot take is never drawn; media already attached for the
   * other mode is kept and counted in one quiet line, never deleted.
   */
  private renderInputs(caps: ModelCaps | null, ordered: ShotMedia[]) {
    const media = this.media;
    const shotLike = { inputMode: this.model.props.inputMode ?? '', media };
    const modes = inputModesOf(caps);
    const mode = resolveInputMode(shotLike, caps);
    const showFrames = mode !== 'refs';
    const showFirst = showFrames && takesFirstFrame(caps);
    const showLast = showFrames && takesLastFrame(caps);
    const kinds = refKindsTaken(caps);
    const sent = new Set(sentMedia(shotLike, caps).map(m => m.id));

    const inSlot = (m: ShotMedia) =>
      (m.role === 'firstFrame' && showFirst) || (m.role === 'lastFrame' && showLast);
    // What the tray holds: everything not in a visible slot, minus what is
    // parked for the other mode.
    const trayItems = media.filter(m => {
      if (inSlot(m)) return false;
      if (mode === 'frames' && !isFrameRole(m.role) && !isEditOnlyAudio(m)) return false;
      if (mode === 'refs' && isFrameRole(m.role)) return false;
      return true;
    });
    const showTray = mode === 'refs' || (mode === null && kinds.length > 0) || trayItems.length > 0;

    const parked = mode === 'frames'
      ? media.filter(m => !isFrameRole(m.role) && !isEditOnlyAudio(m)).length
      : mode === 'refs'
        ? media.filter(m => isFrameRole(m.role)).length
        : 0;

    if (!showFirst && !showLast && !showTray && modes !== 'framesOrRefs') return nothing;

    const counts = kinds.map(k => {
      const n = media.filter(m => m.kind === k && sent.has(m.id) && !isFrameRole(m.role)).length;
      const max = refLimit(caps, k);
      const [one, many] = KIND_WORDS[k];
      return max === undefined ? `${n} ${n === 1 ? one : many}` : `${n} of ${max} ${max === 1 ? one : many}`;
    });

    const slot = (role: 'firstFrame' | 'lastFrame', label: string, hint: string) => {
      const item = media.find(m => m.role === role);
      return html`<div
        class="shot__slot ${item ? 'is-filled' : ''} ${this._over === role ? 'is-over' : ''}"
        data-slot=${role}
      >
        ${item
          ? html`${this.tile(item, ordered, true)}<span class="shot__slotcap">${label}</span>`
          : html`<span class="shot__slotlabel">${label}<small>${hint}</small></span>`}
      </div>`;
    };

    return html`<div class="shot__inputs">
      <div class="shot__inputshead">
        <span>Starts from</span>
        ${modes === 'framesOrRefs'
          ? html`<div class="shot__seg" role="radiogroup" aria-label="Starts from">
              ${(['frames', 'refs'] as const).map(m => html`<button
                role="radio"
                aria-checked=${mode === m ? 'true' : 'false'}
                class=${mode === m ? 'is-on' : ''}
                title=${m === 'frames'
                  ? `${caps?.label ?? 'This model'} starts from the frame you give it`
                  : `${caps?.label ?? 'This model'} keeps the people and places from your references`}
                @click=${(e: Event) => { e.stopPropagation(); this.setInputMode(m); }}
              >${m === 'frames' ? 'Frames' : 'References'}</button>`)}
            </div>`
          : nothing}
      </div>
      ${showFirst || showLast
        ? html`<div class="shot__slots">
            ${showFirst ? slot('firstFrame', 'First frame', 'Drop or paste') : nothing}
            ${showLast ? slot('lastFrame', 'Last frame', 'Optional') : nothing}
          </div>`
        : nothing}
      ${showTray
        ? html`<div
            class="shot__tray ${trayItems.length ? '' : 'is-empty'} ${this._over === 'tray' ? 'is-over' : ''}"
            data-lane="tray"
            data-strip="tray"
            @wheel=${this.onLaneWheel}
          >
            ${trayItems.length
              ? repeat(trayItems, m => m.id, m => this.tile(m, ordered, false, !sent.has(m.id) && !isEditOnlyAudio(m)))
              : html`<span class="shot__trayempty">Drop ${trayWords(kinds)} here</span>`}
          </div>`
        : nothing}
      ${showTray && counts.length ? html`<div class="shot__counts">${counts.join(' · ')}</div>` : nothing}
      ${parked
        ? html`<div class="shot__aside">${mode === 'frames'
            ? `${parked} ${parked === 1 ? 'reference is' : 'references are'} kept for References and not sent.`
            : `${parked === 1 ? 'A frame is' : `${parked} frames are`} kept for Frames and not sent.`}</div>`
        : nothing}
    </div>`;
  }

  /**
   * A graphic's inputs: the wells its BLOCK declares (or the generic three),
   * and one tray for anything else parked on the scene.
   */
  private renderGraphicInputs(ordered: ShotMedia[]) {
    const media = this.media;
    const slotView = resolveSlots({
      composition: this.model.props.composition,
      compositionVars: this.model.props.compositionVars,
      media: this.model.props.media,
    });
    const slots = slotView.media.length
      ? slotView.media.map(r => ({ role: r.slot.key, label: roleLabel(r.slot.key) }))
      : GRAPHIC_SLOTS.map(s => ({ role: s.role as string, label: s.label }));
    const slotted = new Set(slots.map(s => s.role));
    const others = media.filter(m => !slotted.has(String(m.role)));
    return html`<div class="shot__inputs">
      <div class="shot__inputshead"><span>What it shows</span></div>
      <div class="shot__gwells">
        ${slots.map(s => {
          const item = media.find(m => m.role === s.role);
          return html`<div
            class="shot__slot ${item ? 'is-filled' : ''} ${this._over === s.role ? 'is-over' : ''}"
            data-slot=${s.role}
          >${item
            ? html`${this.tile(item, ordered, true)}<span class="shot__slotcap">${s.label}</span>`
            : html`<span class="shot__slotlabel">${s.label}<small>Drop a picture</small></span>`}</div>`;
        })}
      </div>
      ${others.length
        ? html`<div
            class="shot__tray ${this._over === 'tray' ? 'is-over' : ''}"
            data-lane="tray"
            data-strip="tray"
            @wheel=${this.onLaneWheel}
          >${repeat(others, m => m.id, m => this.tile(m, ordered))}</div>`
        : nothing}
    </div>`;
  }

  /** One problem, in one sentence, with the action that fixes it. */
  private renderNotes(notes: CardNote[]) {
    if (!notes.length) return nothing;
    const first = notes[0]!;
    const more = notes.length - 1;
    return html`<div class="shot__note" role="status">
      <span aria-hidden="true">⚠</span>
      <span>${first.text}${first.fix
        ? html`<button
            class="shot__notefix"
            @click=${(e: Event) => { e.stopPropagation(); this.applyFix(first.fix!); }}
          >${first.fix.label}</button>`
        : nothing}${more
        ? html` <span class="shot__notemore" title=${notes.slice(1).map(n => n.text).join('\n')}>· ${more} more</span>`
        : nothing}</span>
    </div>`;
  }

  private applyFix(fix: NoteFix): void {
    if (fix.kind === 'aspect') this.setAspect(fix.value);
    else if (fix.kind === 'duration') this.setDuration(String(fix.value));
    else if (fix.kind === 'remove') this.removeMedia(fix.mediaId);
  }

  private setInputMode(mode: CardInputMode): void {
    if ((this.model.props.inputMode ?? '') === mode) return;
    this.store.captureSync();
    this.store.updateBlock(this.model, { inputMode: mode });
  }

  /**
   * The shape of the first frame that will be sent, measured once per picture.
   * Needed to warn when it does not match the shot's shape (MAGI-2 refuses the
   * mismatch after charging).
   */
  private firstFrameRatio(caps: ModelCaps | null): number | null {
    const first = sentMedia({ inputMode: this.model.props.inputMode ?? '', media: this.media }, caps)
      .find(m => m.role === 'firstFrame' && m.kind === 'image');
    if (!first) return null;
    const src = displayReference(this.std, first.src, () => this.requestUpdate());
    if (!src) return null;
    const url = withToken(src);
    const known = RATIO_CACHE.get(url);
    if (known !== undefined) return known || null;
    RATIO_CACHE.set(url, 0);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      if (img.naturalWidth && img.naturalHeight) {
        RATIO_CACHE.set(url, img.naturalWidth / img.naturalHeight);
        this.requestUpdate();
      }
    };
    img.src = url;
    return null;
  }

  /**
   * THE FOOTER: one setup line and one button.
   *
   * The line replaces the model button, the length box, the shape and quality
   * menus, the price and the warning tooltip; it opens one sheet. The price
   * moves into the button, because the button is where it is spent. A graphic
   * has no model and no button: it renders from its block, exactly and free.
   */
  private renderFoot(isGraphic: boolean, caps: ModelCaps | null, credits: number | null) {
    const props = this.model.props;
    const seconds = plannedSeconds({ kind: this.shotKind, model: props.model ?? '', durationSec: props.durationSec ?? 0 });
    const parts: string[] = [];
    if (isGraphic) {
      parts.push(`${seconds || 5} s`);
    } else if (caps) {
      if (seconds) parts.push(`${seconds} s`);
      const shape = aspectFor(props as { aspect?: string; model: string }, caps);
      if (shape) parts.push(shape);
      if ((caps.resolutions?.length ?? 0) > 1) parts.push(resolutionFor(props as { resolution?: string; model: string }, caps));
      parts.push(caps.nativeAudio || caps.nativeDialogue ? 'Sound on' : 'No sound');
    }
    const hasText = !!(props.action ?? '').trim();
    const ready = readyTakes(props.takes ?? []).length > 0;
    const price = buttonPrice(credits);
    return html`<div class="shot__foot" @dblclick=${(e: Event) => e.stopPropagation()}>
      <button
        class="shot__setup ${this._setup ? 'is-open' : ''}"
        title=${isGraphic
          ? 'How long this graphic holds on screen'
          : props.model
            ? 'Model, length, shape and quality. Click to change.'
            : 'This shot uses the board’s first model. Click to choose one.'}
        @click=${(e: Event) => {
          e.stopPropagation();
          this._pickingBlock = false;
          this._filling = false;
          this._setup = !this._setup;
        }}
      >
        <b>${isGraphic ? 'Graphic' : caps ? caps.label : 'Choose a model'}</b>
        ${parts.map(p => html`<span class="shot__dot">·</span><span>${p}</span>`)}
        <span class="shot__caretsm">▾</span>
      </button>
      ${isGraphic ? nothing : html`<button
        class="shot__go"
        ?disabled=${!hasText}
        title=${hasText
          ? `Make a ${ready ? 'new ' : ''}take of this shot. It is added beside the others, never over them.${
            price && price !== 'Free' ? ` About ${price}; the exact charge is made when it runs.` : ''}`
          : 'Write what happens first. A model has to be told what to film.'}
        @click=${(e: Event) => { e.stopPropagation(); this.requestGenerate(); }}
      >${ready ? 'Again' : 'Generate'}${price ? html`<small>${price}</small>` : nothing}</button>`}
    </div>`;
  }

  /**
   * THE SETUP SHEET: only real choices, all from the model's own data.
   *
   * Lengths and shapes are chips from the model's lists. Quality shows only
   * when there is more than one. The model list says, per row, one plain line
   * and the price per second.
   */
  private renderSetupSheet(isGraphic: boolean, caps: ModelCaps | null) {
    const props = this.model.props;
    const close = (e: Event) => { e.stopPropagation(); this._setup = false; };
    const seconds = plannedSeconds({ kind: this.shotKind, model: props.model ?? '', durationSec: props.durationSec ?? 0 });
    const lengths = isGraphic ? [...GRAPHIC_LENGTHS] : lengthChoices(caps);
    const shapes = caps?.aspectRatios ?? [];
    const sizes = caps?.resolutions ?? [];
    const shape = caps ? aspectFor(props as { aspect?: string; model: string }, caps) : '';
    const size = caps ? resolutionFor(props as { resolution?: string; model: string }, caps) : '';
    const models = allModels();
    const chip = (label: string, on: boolean, run: () => void) => html`<button
      class="shot__chip ${on ? 'is-on' : ''}"
      aria-pressed=${on ? 'true' : 'false'}
      @click=${(e: Event) => { e.stopPropagation(); run(); }}
    >${label}</button>`;

    return html`<div
      class="shot__pick shot__pick--down"
      @pointerdown=${(e: PointerEvent) => e.stopPropagation()}
      @dblclick=${(e: Event) => e.stopPropagation()}
      @wheel=${(e: WheelEvent) => claimScrollWheel(e, (e.currentTarget as HTMLElement).querySelector('.shot__pickbody') as HTMLElement, 'y')}
    >
      <div class="shot__pickhead">
        <span class="shot__picktitle">${isGraphic ? 'Graphic' : 'Setup'}</span>
        <span class="shot__pickhint">${isGraphic ? 'Rendered from its block, with no model cost' : 'What makes this shot'}</span>
        <button class="shot__pickx" title="Close" @click=${close}>✕</button>
      </div>
      <div class="shot__pickbody">
        ${isGraphic ? nothing : html`<div>
          <h4 class="shot__sheeth">Model</h4>
          <div class="shot__sheetmodels">
            ${models.length
              ? models.map(m => html`<button
                  class="shot__sheetmodel ${caps && m.id === caps.id ? 'is-on' : ''}"
                  title=${m.locked ? `${m.label} needs a Plus plan` : m.label}
                  @click=${(e: Event) => { e.stopPropagation(); this.chooseModel(m.id); }}
                >
                  <span><b>${m.label}</b><small>${modelLine(m)}</small></span>
                  ${(() => {
                    // Each row is priced at the size THIS shot would make with that
                    // model (the same rule a switch applies), and says which size.
                    const res = resolutionFor({ resolution: (props as { resolution?: string }).resolution, model: m.id }, m);
                    const at = priceSize(m, res);
                    return html`<em>${priceLine(m, res)}${at ? html`<i>${at}</i>` : nothing}</em>`;
                  })()}
                </button>`)
              : html`<span class="shot__pickempty">Still loading the model list…</span>`}
          </div>
        </div>`}
        <div>
          <h4 class="shot__sheeth">Length</h4>
          <div class="shot__chips">
            ${lengths.map(n => chip(`${n} s`, n === (seconds || (isGraphic ? 5 : 0)), () => this.setDuration(String(n))))}
          </div>
        </div>
        ${shapes.length > 1 ? html`<div>
          <h4 class="shot__sheeth">Shape</h4>
          <div class="shot__chips">${shapes.map(a => chip(a, a === shape, () => this.setAspect(a)))}</div>
        </div>` : nothing}
        ${sizes.length > 1 ? html`<div>
          <h4 class="shot__sheeth">Quality</h4>
          <div class="shot__chips">${sizes.map(r => chip(r, r === size, () => this.setResolution(r)))}</div>
        </div>` : nothing}
        ${!isGraphic && caps && sizes.length === 1 ? html`<div class="shot__sheetrow">
          <span>Quality</span><span>${sizes[0]}, the only option on ${caps.label}</span>
        </div>` : nothing}
        ${!isGraphic && caps ? html`<div class="shot__sheetrow">
          <span>Sound</span><span>${caps.nativeAudio || caps.nativeDialogue
            ? `${caps.label} makes its own sound`
            : `${caps.label} makes no sound`}</span>
        </div>` : nothing}
      </div>
    </div>`;
  }

  /** The block library, as a sheet over the card. */
  private renderBlockSheet() {
    const blocksShown = this.visibleBlocks();
    return html`<div
      class="shot__pick"
      @pointerdown=${(e: PointerEvent) => e.stopPropagation()}
      @dblclick=${(e: Event) => e.stopPropagation()}
    >
      <div class="shot__pickhead">
        <span class="shot__picktitle">Block</span>
        <input
          class="shot__pickq"
          type="text"
          data-range-sync-exclude="true"
          placeholder="Stat, lower third, quote…"
          .value=${this._blockQuery}
          @pointerdown=${this.claimField}
          @blur=${() => this.flushDeferred()}
          @keydown=${this.stopKeys}
          @input=${(e: Event) => {
            // The list under this box filters from it, so this render is one
            // the focused field is asking for — see allowOneRender.
            this.allowOneRender = true;
            this._blockQuery = (e.target as HTMLInputElement).value;
          }}
        />
        <button class="shot__pickx" title="Close"
          @click=${(e: Event) => {
            e.stopPropagation();
            this._pickingBlock = false;
            this._blockQuery = '';
          }}>✕</button>
      </div>
      <div class="shot__pickbody">
        <div class="shot__blocklist">
          ${blocksShown.length
            ? blocksShown.map(b => html`<button
                class="shot__sheetmodel ${b.name === this.targetBlockName() ? 'is-on' : ''}"
                title=${b.description ?? b.name}
                @click=${(e: Event) => { e.stopPropagation(); this.chooseBlock(b.name); }}
              >
                <span><b>${b.name}${b.tier === 'user' ? ' · yours' : ''}</b><small>${[
                  b.category,
                  b.slots.length ? `${b.slots.length} slot${b.slots.length === 1 ? '' : 's'}` : '',
                  b.fill === 'adapt' ? 'needs adapting' : '',
                  b.overlay ? 'overlay' : '',
                ].filter(Boolean).join(' · ')}</small></span>
              </button>`)
            : html`<span class="shot__pickempty">${allBlocks().length
                ? 'Nothing matches that.'
                : 'No blocks yet. They live on your computer: open the desktop app and they appear here.'}
              </span>`}
        </div>
      </div>
    </div>`;
  }

  /** The block's own words and colours, committed on change. */
  private renderFillSheet() {
    return html`<div
      class="shot__pick"
      @pointerdown=${(e: PointerEvent) => e.stopPropagation()}
      @dblclick=${(e: Event) => e.stopPropagation()}
    >
      <div class="shot__pickhead">
        <span class="shot__picktitle">Fill</span>
        <span class="shot__pickhint">${this.targetBlockName()}${
          this.targetGraphic() ? ' · graphic layer' : ''}</span>
        <button class="shot__pickx" title="Close"
          @click=${(e: Event) => { e.stopPropagation(); this._filling = false; }}>✕</button>
      </div>
      <div class="shot__pickbody">
        <div class="shot__fills">
          ${this.targetValueRows().map(r => html`<label class="shot__fill">
            <span class="shot__fillkey">${r.slot.key}</span>
            ${r.slot.kind === 'color'
              ? html`<input
                  class="shot__fillcolor"
                  type="color"
                  data-range-sync-exclude="true"
                  .value=${r.value || r.slot.sample || '#000000'}
                  @keydown=${this.stopKeys}
                  @change=${(e: Event) => this.setSlotValue(r.slot.key, (e.target as HTMLInputElement).value)}
                />`
              : html`<input
                  class="shot__fillinput"
                  type="text"
                  data-range-sync-exclude="true"
                  placeholder=${r.slot.sample ?? ''}
                  .value=${r.value ?? ''}
                  @pointerdown=${this.claimField}
                  @blur=${() => this.flushDeferred()}
                  @keydown=${this.stopKeys}
                  @change=${(e: Event) => this.setSlotValue(r.slot.key, (e.target as HTMLInputElement).value)}
                />`}
          </label>`)}
        </div>
      </div>
    </div>`;
  }

  /**
   * WHAT IS DRAWN OVER THIS SHOT — only once it has something.
   *
   * A layer is the last decision anybody makes about a shot, so the section is
   * absent until there is one (added from the ⋯ menu). The timing is relative
   * to the shot, never to a take, so a layer survives a different take being
   * chosen.
   */
  private renderGraphics() {
    const layers = this.model.props.graphics ?? [];
    const over = this._over === 'graphics';

    return html`<div
      class="graphics ${over ? 'is-over' : ''}"
      data-graphics-drop
    >
      <div class="graphics__head">
        <span title="Rendered see-through and laid over this shot on their own tracks, so the picture keeps playing.">Graphics over this shot</span>
        <button
          class="graphics__add"
          title="Add another graphic over this shot"
          @pointerdown=${(e: Event) => e.stopPropagation()}
          @click=${(e: Event) => {
            e.stopPropagation();
            const id = addGraphic(this.std, this.model.id);
            if (id) this.openSheet(id, 'block');
          }}
        >+ Graphic</button>
      </div>
      ${repeat(layers, g => g.id, (g, i) => this.renderLayer(g, i, layers.length))}
    </div>`;
  }


  /** One layer row. */
  private renderLayer(g: ShotGraphic, i: number, count: number) {
    const view = resolveLayerSlots(g.block, g.slots);
    const words = view.values;
    const filled = words.filter(v => !v.empty).length;
    const baked = g.mode === 'bake';
    /**
     * WHAT IS WRONG WITH THIS LAYER, said HERE — which is the difference
     * between a feature and a mystery.
     *
     * The render refuses an impossible bake too, but that happens minutes later
     * inside a compile. The card is where the person who flipped the toggle is
     * looking, and it can answer immediately.
     */
    const hasPicture = !!chosenTake(
      this.model.props.takes ?? [], this.model.props.chosenTakeId ?? '',
    );
    const layerWarnings = checkGraphic(g, view.block, hasPicture);

    return html`<div class="glayer">
      <div class="glayer__top">
        <button
          class="glayer__block ${g.block ? 'is-set' : ''}"
          title=${view.block
            ? `${view.block.name}${view.block.description ? ` — ${view.block.description}` : ''}`
            : 'Choose a HyperFrames block for this layer'}
          @pointerdown=${(e: Event) => e.stopPropagation()}
          @click=${(e: Event) => { e.stopPropagation(); this.openSheet(g.id, 'block'); }}
        >${g.block || 'choose a block'} <span class="shot__caret">▾</span></button>

        <!--
          OVER THE PICTURE, OR BURNED INTO IT.

          Two words rather than a settings row, because it is a genuine fork and
          the user has to be able to see which one is on without opening
          anything. The tooltip carries the cost, which is the part that decides
          it: an overlay can be moved and retimed for free, a bake cannot.
        -->
        <button
          class="glayer__mode ${baked ? 'is-bake' : ''}"
          title=${baked
            ? 'BAKED INTO the shot — the picture is composited into the render and '
              + 'you get one flat clip. The only way a block can HOLD the footage '
              + '(a browser frame, a phone mockup). Bound to the take that plays, '
              + 'and re-rendered whenever anything changes. Click for Over.'
            : 'OVER the shot — rendered transparent on its own track, so the picture '
              + 'underneath stays a separate clip you can retime, swap or trim '
              + 'without re-rendering this. Click to bake it in instead.'}
          @pointerdown=${(e: Event) => e.stopPropagation()}
          @click=${(e: Event) => {
            e.stopPropagation();
            updateGraphic(this.std, this.model.id, g.id, {
              mode: baked ? 'overlay' : 'bake',
            });
          }}
        >${baked ? 'Into' : 'Over'}</button>

        <!--
          A BAKE HAS NO TIMING TO SHOW. It IS the shot's picture once rendered,
          so it runs exactly as long as the footage does — offering an offset
          would be offering a control that changes nothing.
        -->
        ${baked
          ? nothing
          : html`<button
              class="glayer__time"
              title="When it appears, relative to this shot. Anchoring to the end keeps it on the last beat even if you pick a longer take."
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => {
                e.stopPropagation();
                this._timing = this._timing === g.id ? '' : g.id;
              }}
            >${timingLabel(g)}</button>`}

        ${words.length
          ? html`<button
              class="glayer__fill ${filled === words.length ? 'is-done' : ''}"
              title="Fill in this block’s words and colours"
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => { e.stopPropagation(); this.openSheet(g.id, 'fill'); }}
            >${filled}/${words.length}</button>`
          : nothing}

        ${count > 1
          ? html`<button
              class="glayer__btn"
              title="Move down a layer — the one below is drawn first, so this ends up behind it"
              ?disabled=${i === 0}
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => {
                e.stopPropagation();
                reorderGraphic(this.std, this.model.id, g.id, i - 1);
              }}
            >⌃</button>
            <button
              class="glayer__btn"
              title="Move up a layer — drawn later, so it ends up in front"
              ?disabled=${i === count - 1}
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => {
                e.stopPropagation();
                reorderGraphic(this.std, this.model.id, g.id, i + 1);
              }}
            >⌄</button>`
          : nothing}

        <button
          class="glayer__btn glayer__btn--x"
          title="Remove this layer. Anything already rendered from it stays in your Library."
          @pointerdown=${(e: Event) => e.stopPropagation()}
          @click=${(e: Event) => {
            e.stopPropagation();
            if (this._target === g.id) {
              this._pickingBlock = false;
              this._filling = false;
              this._target = '';
            }
            removeGraphic(this.std, this.model.id, g.id);
          }}
        >✕</button>
      </div>

      <!--
        THE BLOCK'S OWN MEDIA HOLES, as wells you drop onto.

        Drawn only when the block declares some — most blocks are pure type and
        would otherwise show an empty row that never does anything.

        A VIDEO SLOT NEVER GETS AN <img>. Handing an .mp4 to an image element
        downloads the whole file to draw nothing, which is the bug the take
        strip was fixed for; a filled video well says so in words instead.
      -->
      ${view.media.length
        ? html`<div class="glayer__slots">
            ${view.media.map(r => {
              const zone = `graphic:${g.id}:${r.slot.key}`;
              const isImage = r.slot.kind === 'image';
              return html`<div
                class="gslot ${this._over === zone ? 'is-over' : ''} ${r.value ? 'is-filled' : ''}"
                data-gslot="${g.id}:${r.slot.key}"
                title=${r.value
                  ? `${r.slot.key} — drop another to replace it`
                  : `Drop ${r.slot.kind === 'video' ? 'a clip' : 'a picture'} here for ${r.slot.key}`}
              >
                ${r.value && isImage
                  ? html`<img
                      class="gslot__thumb"
                      src=${withToken(r.value)}
                      alt=""
                      draggable="false"
                      loading="lazy"
                      decoding="async"
                    />`
                  : nothing}
                <span class="gslot__label">${
                  r.value && !isImage ? `${r.slot.key} · clip` : r.slot.key
                }</span>
                ${r.value
                  ? html`<button
                      class="gslot__x"
                      title="Clear this slot"
                      @pointerdown=${(e: Event) => e.stopPropagation()}
                      @click=${(e: Event) => {
                        e.stopPropagation();
                        const slots = { ...(g.slots ?? {}) };
                        delete slots[r.slot.key];
                        updateGraphic(this.std, this.model.id, g.id, { slots });
                      }}
                    >✕</button>`
                  : nothing}
              </div>`;
            })}
          </div>`
        : nothing}

      ${layerWarnings.length
        ? html`<div class="glayer__warn">${layerWarnings.join(' ')}</div>`
        : nothing}

      ${this._timing === g.id && !baked
        ? html`<div class="glayer__timing" @pointerdown=${(e: Event) => e.stopPropagation()}>
            <span class="glayer__timelabel">FROM</span>
            <button
              class="glayer__btn"
              title=${g.anchor === 'end'
                ? 'Measured back from the END of the shot — it stays on the last beat however long the take is'
                : 'Measured from the START of the shot'}
              @click=${(e: Event) => {
                e.stopPropagation();
                updateGraphic(this.std, this.model.id, g.id, {
                  anchor: g.anchor === 'end' ? 'start' : 'end',
                });
              }}
            >${g.anchor === 'end' ? 'end' : 'start'}</button>
            <input
              class="glayer__num"
              type="number"
              min="0"
              step="0.1"
              data-range-sync-exclude="true"
              .value=${String(g.offsetSec ?? 0)}
              @pointerdown=${this.claimField}
              @blur=${() => this.flushDeferred()}
              @keydown=${this.stopKeys}
              @change=${(e: Event) => updateGraphic(this.std, this.model.id, g.id, {
                offsetSec: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
              })}
            />
            <span class="glayer__timelabel">FOR</span>
            <input
              class="glayer__num"
              type="number"
              min="0"
              step="0.1"
              data-range-sync-exclude="true"
              placeholder="all"
              .value=${g.durationSec ? String(g.durationSec) : ''}
              title="Blank runs it to the end of the shot"
              @pointerdown=${this.claimField}
              @blur=${() => this.flushDeferred()}
              @keydown=${this.stopKeys}
              @change=${(e: Event) => updateGraphic(this.std, this.model.id, g.id, {
                durationSec: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
              })}
            />
            <span class="glayer__timelabel">SEC</span>
          </div>`
        : nothing}
    </div>`;
  }

  /**
   * THE TAKES, as small thumbnails under the frame — only when there are some.
   *
   * A click CHOOSES the take: the frame above shows it, and it is the one that
   * plays on the timeline. Click the frame to watch it full size. Every ready
   * take still goes to the editor, stacked above the chosen one; ✕ discards.
   * A running take can be stopped from here when this page started it.
   */
  private renderTakes() {
    const takes = this.model.props.takes ?? [];
    if (!takes.length) return nothing;
    const chosen = chosenTake(takes, this.model.props.chosenTakeId ?? '');
    const at = chosen ? takes.indexOf(chosen) + 1 : 0;

    return html`<div class="takes">
      <div class="takes__strip" @wheel=${this.onLaneWheel}>
        ${repeat(takes, t => t.id, (t, i) => {
          const on = chosen?.id === t.id;
          // The poster, and only the poster: a video take's src is the clip,
          // and handing that to an img downloads the whole file to draw nothing.
          const thumb = takeThumb(t);
          const progress = t.status === 'running' ? takeProgress(t.id) : undefined;
          return html`<button
            class="take ${on ? 'is-on' : ''} ${t.status === 'failed' ? 'take--failed' : ''} ${
              t.status === 'running' ? 'take--running' : ''}"
            data-drag-take=${t.id}
            title=${t.status === 'failed'
              ? `Take ${i + 1} failed: ${t.error || 'no reason given'}`
              : t.status === 'running'
                ? progress?.cancellable
                  ? `Take ${i + 1} is being made on your computer. ■ stops it.`
                  : t.runtime === 'local'
                    ? `Take ${i + 1} was being made on your computer and this board lost track of it. Discard it with ✕ and try again; if it finished, the clip is in your Library.`
                    : `Take ${i + 1} is being made in the cloud. It finishes on its own and lands in your Library.`
                : on
                  ? `Take ${i + 1}: the one that plays. Click the picture above to watch it.`
                  : `Take ${i + 1}: click to make it the one that plays. All takes still go to the editor.`}
            @pointerdown=${(e: Event) => e.stopPropagation()}
            @click=${(e: Event) => { e.stopPropagation(); this.pickTake(t.id); }}
          >
            ${thumb
              ? html`<img
                  class="take__thumb"
                  src=${withToken(thumb)}
                  alt=""
                  draggable="false"
                  loading="lazy"
                  decoding="async"
                />`
              : nothing}
            ${t.status === 'ready'
              ? (thumb ? nothing : html`<span class="take__state">${i + 1}</span>`)
              : html`<span class="take__state">${t.status === 'running' ? '…' : '!'}</span>`}
            ${t.status === 'running' && progress?.cancellable
              ? html`<span
                  class="take__stop"
                  role="button"
                  title="Stop this render"
                  @pointerdown=${(e: Event) => e.stopPropagation()}
                  @click=${(e: Event) => { e.stopPropagation(); this.stopTake(t.id); }}
                >■</span>`
              : nothing}
            <span
              class="take__x"
              role="button"
              title="Discard this take. The file stays in your Library."
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => { e.stopPropagation(); this.dropTake(t.id); }}
            >✕</span>
          </button>`;
        })}
      </div>
      <span class="takes__count">${at ? `Take ${at} of ${takes.length}` : `${takes.length} take${takes.length === 1 ? '' : 's'}`}${
        chosen && takeLengthNote(chosen) ? ` · ${takeLengthNote(chosen)}` : ''}</span>
    </div>`;
  }


  /**
   * Ask the HOST PAGE to generate this shot.
   *
   * The card raises intent; the page owns the network — the same split as
   * `draft-save`, and for the same reason: an iframe has no credentials, no
   * credit balance, and no `useStudioMediaGenerator`. The page reads the inputs
   * back through `board-shot-gen-input` and records the result as a take
   * through `board-add-take` / `board-update-take`.
   *
   * Nothing is written here, deliberately. A card that optimistically created
   * its own placeholder take would leave one stranded whenever the page refused
   * — no credits, no model, the tab closed mid-flight — and a take that never
   * resolves is indistinguishable from a broken generator.
   */
  private requestGenerate(): void {
    window.parent?.postMessage(
      { type: 'voidspace:shot-generate', shotId: this.model.id },
      '*',
    );
  }

  /**
   * Ask the host page to open the recorder for this shot. Same split as
   * `requestGenerate`: the camera, the upload and the take write all happen on
   * the page, which adds the recording through `board-add-take`.
   */
  private requestRecord(): void {
    window.parent?.postMessage(
      { type: 'voidspace:shot-record', shotId: this.model.id },
      '*',
    );
  }

  /**
   * Ask the host page to stop a running take.
   *
   * Same split as `requestGenerate`, and it has to be: the job lives on the
   * user's node, reached through a session this iframe does not have. Nothing is
   * written here either — the page's poll loop sees the node report `cancelled`
   * and marks the take through the ordinary `board-update-take` path, so there
   * stays exactly ONE writer for a take's status.
   *
   * The optimistic part is only the label, and only until the next poll.
   */
  private stopTake(takeId: string): void {
    setTakeProgress(takeId, { label: 'stopping…' });
    window.parent?.postMessage(
      { type: 'voidspace:take-cancel', shotId: this.model.id, takeId },
      '*',
    );
  }

  private pickTake(takeId: string): void {
    chooseTake(this.std, this.model.id, takeId);
  }

  /**
   * Watch a take, full size.
   *
   * Only a FINISHED one has anything to show — a running take is a poster that
   * does not exist yet and a failed one is a sentence. Both fall through to
   * `pickTake`, which refuses them, so the click is a no-op rather than an empty
   * dialog. Same rule `syncTileDrags` uses for what may be dragged.
   */
  private openTake(t: ShotTake): void {
    if (t.status !== 'ready' || !(t.src || t.url)) {
      this.pickTake(t.id);
      return;
    }
    this.openMedia(takeAsMedia(t), 'takes');
  }

  private dropTake(takeId: string): void {
    removeTake(this.std, this.model.id, takeId);
  }

  /**
   * Pick a model for this shot. The setup sheet stays open, because the next
   * thing anyone does after choosing a model is check its length and shape.
   */
  private chooseModel(id: string): void {
    if (id === this.model.props.model) return;
    this.store.captureSync();
    // A model that mixes frames and references shows both, so a choice made
    // for a frames-OR-references model must not keep filtering what is sent.
    const mixes = inputModesOf(findModel(id)) === 'mixed';
    this.store.updateBlock(this.model, mixes ? { model: id, inputMode: '' } : { model: id });
  }

  /**
   * Wheel scrolls the LANE, not the canvas.
   *
   * BlockSuite's root handler zooms and pans on wheel, so without this a scroll
   * gesture over a reference row would zoom the whole board — the single most
   * jarring thing a canvas can do while you are reading a list. Only claimed
   * when the lane actually has somewhere to scroll, so an empty row still pans
   * the board like the space around it — and never for a ctrl+wheel, which is
   * the zoom gesture and belongs to the canvas. See `ui/wheel.ts`.
   */
  private readonly onLaneWheel = (e: WheelEvent) => {
    const strip = e.currentTarget as HTMLElement;
    if (!claimScrollWheel(e, strip, 'x')) return;
    e.preventDefault();
    strip.scrollBy({ left: e.deltaY + e.deltaX, behavior: 'auto' });
  };

  /** Highlight a drop zone. Called by the board's drop controller. */
  setDropTarget(id: string | null): void {
    if (id !== null || this._over !== null) this.lastDragAt = Date.now();
    this._over = id;
  }

  /** Where a point lands: a slot role, a lane id, or null. Used by the drop
   *  controller so one implementation decides both the highlight and the drop. */
  zoneAt(clientX: number, clientY: number): string | null {
    const el = this.ownerDocument
      .elementFromPoint(clientX, clientY) as HTMLElement | null;
    /**
     * A GRAPHIC LAYER'S WELL, and it is checked FIRST.
     *
     * A layer's wells sit inside the graphics section, which is itself a drop
     * zone for adding a layer. Innermost wins, or dropping a picture on the
     * `screenshot` well would add an empty second layer instead of filling the
     * one under the pointer.
     *
     * The zone carries the layer AND the slot because a shot can hold several
     * layers built from the same block — "the `logo` well" is not an address.
     */
    const gslot = el?.closest<HTMLElement>('[data-gslot]')?.dataset.gslot;
    if (gslot) return `graphic:${gslot}`;
    const slot = el?.closest<HTMLElement>('[data-slot]')?.dataset.slot;
    if (slot) return slot;
    if (el?.closest<HTMLElement>('[data-graphics-drop]')) return 'graphics';
    return el?.closest<HTMLElement>('[data-lane]')?.dataset.lane ?? null;
  }
}
