/**
 * A document, full size — where it is actually written.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * THE SAME MODE AS THE SCREENPLAY, AND DELIBERATELY SO
 * ══════════════════════════════════════════════════════════════════════════
 * Same shell (`vs-focus`), same bar, same Escape, same promise: the LEFT pane
 * becomes one thing and the agent chat on the right does not move. That
 * consistency is the whole point — "tighten this section, then give me the
 * Word file" is one sentence, and a mode that rearranges the window makes
 * people lose their place.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * BUT THE CANVAS STAYS LIVE UNDERNEATH, WHICH THE OTHERS DO NOT
 * ══════════════════════════════════════════════════════════════════════════
 * The screenplay's focus mode renders its own DOM, because a screenplay is a
 * string of Fountain and editing it means a textarea. A document is not a
 * string: it is real blocks — headings, lists, tables, images — and BlockSuite
 * already edits those beautifully, with the slash menu, inline marks and drag
 * handles the board registers anyway.
 *
 * Rebuilding that in an overlay would be writing a worse editor and then
 * keeping two copies of the document in step. So this mode does not replace
 * the canvas; it FRAMES it. The viewport is flown to the document, the board's
 * own chrome is hidden, and a bar is floated on top. What you type into is the
 * real note, so there is nothing to save, nothing to sync, and no second
 * source of truth to drift.
 *
 * The cost is honest and small: other things on the canvas can show at the
 * margins. On an infinite canvas that reads as context, not as a bug.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { ToolbarRegistryIdentifier } from '@blocksuite/affine/shared/services';

import { toast } from './toast';
import { NARROW_PANE, frameCanvasOn } from './focus-lock';
import { focusOnPage, handleFocusZoomKey, keepCaretInView } from './viewport';
import { noteToMarkdown, documentTitle } from '../document/note-io';
import { OPEN_DOCUMENT_EVENT } from '../document/toolbar';
import { saveDocument, uploadDocument } from '../board/document-export';

import type { MountedBoard } from '../blocksuite/editor';
import type { RenderedDocument } from '../document';
import { copyBlockLink } from './copy-link';

export interface DocumentFocus {
  /** Fly to this note and put the document chrome up. */
  open(noteId: string): void;
  close(): void;
  isOpen(): boolean;
  /** The note being written, or null. */
  current(): string | null;
  /**
   * Make a real file from the focused document. `upload` only from an agent,
   * which needs a URL; a person pressing a button gets the download and no
   * request at all.
   */
  exportAs(
    format: 'pdf' | 'docx' | 'md',
    opts?: { upload?: boolean },
  ): Promise<RenderedDocument & { url?: string }>;
  destroy(): void;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c
  ));
}

/** Put the caret at the text nearest (x, y) inside one note: the line under
 *  the pointer, else the closest one above or below it. */
function placeCaretNear(noteEl: Element, x: number, y: number): void {
  const lines = [...noteEl.querySelectorAll<HTMLElement>('[data-v-root]')];
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const line of lines) {
    const r = line.getBoundingClientRect();
    if (!r.height) continue;
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (d < bestDist) { bestDist = d; best = line; }
    if (d === 0) break;
  }
  if (!best) return;
  const r = best.getBoundingClientRect();
  const cx = Math.min(Math.max(x, r.left + 1), r.right - 1);
  const cy = Math.min(Math.max(y, r.top + 2), r.bottom - 2);
  let range = (document as any).caretRangeFromPoint?.(cx, cy) as Range | null;
  /**
   * The caret has to sit IN TEXT. A point past the end of a short line (a
   * click in the right margin) resolves to the line's container element, and
   * the inline editor drops a range it cannot map to a character — the caret
   * appeared for a frame and vanished. So: the text under the point, else the
   * end (or start) of the visual line nearest the click.
   */
  if (!range || range.startContainer.nodeType !== Node.TEXT_NODE || !best.contains(range.startContainer)) {
    // DOM text nodes (`Text` in this file is BlockSuite's model class).
    const texts: CharacterData[] = [];
    const walk = document.createTreeWalker(best, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) texts.push(n as CharacterData);
    if (texts.length) {
      // The text nodes on the visual row nearest the click.
      const rowOf = (t: CharacterData) => {
        const rr = document.createRange(); rr.selectNodeContents(t);
        const b = rr.getBoundingClientRect();
        return y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
      };
      const nearest = Math.min(...texts.map(rowOf));
      const row = texts.filter(t => rowOf(t) === nearest);
      const toEnd = x > r.left + 8;
      const t = toEnd ? row[row.length - 1]! : row[0]!;
      range = document.createRange();
      range.setStart(t, toEnd ? t.length : 0);
      range.collapse(true);
    } else {
      range = document.createRange();
      range.selectNodeContents(best);
      range.collapse(true);
    }
  }
  best.focus({ preventScroll: true });
  const sel = document.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function boundsOf(board: MountedBoard, noteId: string): { x: number; y: number; w: number; h: number } | null {
  const model: any = board.store.getBlock(noteId)?.model;
  if (!model?.xywh) return null;
  try {
    const [x, y, w, h] = JSON.parse(String(model.xywh));
    return { x, y, w, h };
  } catch {
    return null;
  }
}

export function installDocumentFocus(
  board: MountedBoard,
  container: HTMLElement,
): DocumentFocus {
  /**
   * `--live` is what makes this transparent to pointer events in the middle.
   * The bar must take clicks and the canvas under it must keep taking clicks
   * everywhere else — an overlay that swallows them is a document you can look
   * at and not type into, which is the most frustrating way for this to fail.
   */
  const el = document.createElement('div');
  el.className = 'vs-focus vs-focus--doc vs-focus--live';
  el.hidden = true;
  container.append(el);

  let noteId: string | null = null;
  let onKey: ((e: KeyboardEvent) => void) | null = null;
  let titleSub: { unsubscribe?: () => void } | null = null;
  /**
   * The caret follows like Word's: moving it past the window's edge with the
   * keyboard (or typing on the last visible line) scrolls the page with it.
   * One check per frame, and only for a caret inside the open document.
   */
  /**
   * ── A PAGE, NOT AN OBJECT (22 Oct 2026) ─────────────────────────────────
   * Clicking into the text selects the NOTE as a canvas element, and AFFiNE
   * then floats its element toolbar — "Display in Page", style, scale,
   * connector, lock — over the paragraph being written. That is chrome for
   * arranging an object on a board; over a document it reads as a cheap
   * editor. The element toolbar is the `Surface` flag; text formatting is the
   * `Text` flag and stays. While a document is open, `Surface` is turned off
   * the moment it comes on.
   */
  let surfaceGate: (() => void) | null = null;
  const holdSurfaceToolbarOff = () => {
    surfaceGate?.();
    try {
      const flags: any = board.std.get(ToolbarRegistryIdentifier).flags;
      const SURFACE = 1;
      const off = flags.value$.subscribe((v: number) => {
        if (noteId && (v & SURFACE)) queueMicrotask(() => flags.toggle(SURFACE, false));
      });
      surfaceGate = () => { off?.(); surfaceGate = null; };
    } catch { /* a missing toolbar service only means the toolbar shows */ }
  };
  /**
   * Ctrl/⌘ + = / − / 0 zoom the page — the same keys the screenplay answers to
   * (screenplay-focus.ts), so both kinds of page behave alike. 0 is the size the
   * page opened at: 100%, or the page's width when the pane is narrower.
   */
  const onZoomKey = (ev: KeyboardEvent) => {
    if (noteId) handleFocusZoomKey(ev, () => (noteId ? boundsOf(board, noteId) : null));
  };
  let caretRaf = 0;
  /**
   * ── ONE CLICK, ONE CARET (founder, 22 Oct 2026) ─────────────────────────
   * "It's taking 3 clicks to get it right." Measured: a click on the glyphs of
   * a line placed the caret, but a click in the spacing — between lines, in a
   * paragraph's margin, beside a heading — landed on the note's background (or
   * cleared the selection) and placed nothing. A word processor puts the caret
   * at the nearest text wherever you click on the page; so does this. Single
   * clicks only, and never over a drag-selection the person just made.
   */
  const onPageClick = (e: MouseEvent) => {
    if (!noteId || e.button !== 0 || e.detail > 1) return;
    const noteEl = document.querySelector(`affine-edgeless-note[data-block-id="${noteId}"]`);
    if (!noteEl) return;
    const box = noteEl.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) return;
    const x = e.clientX, y = e.clientY;
    /**
     * AFTER the board is done with the click, not on the next frame: a margin
     * click moves the selection to the note's background and then clears it
     * over the next frame or two. Checked on the very next frame, the OLD caret
     * (on whatever line was last edited) was still there, read as "already in a
     * line", and the click did nothing — measured, every right-margin click
     * after the first. So wait it out, and keep the caret only if it is on the
     * line that was clicked.
     */
    setTimeout(() => {
      if (!noteId) return;
      const sel = document.getSelection();
      if (!sel) return;
      if (sel.rangeCount && !sel.isCollapsed) return; // they selected something
      const end = sel.rangeCount ? sel.getRangeAt(0).endContainer : null;
      const endEl = end && (end.nodeType === 1 ? end as Element : end.parentElement);
      const line = endEl?.closest('[data-v-root]');
      // Only a caret IN TEXT counts: a range on the line's container element
      // is the one the inline editor drops a moment later.
      if (line && end?.nodeType === Node.TEXT_NODE && noteEl.contains(line)) {
        const r = line.getBoundingClientRect();
        if (y >= r.top - 4 && y <= r.bottom + 4) return; // on the clicked line already
      }
      placeCaretNear(noteEl, x, y);
      /**
       * And HOLD it for a moment. On a margin click the board settles the
       * click on its own schedule (~90ms later: selection to the note's
       * background, then cleared), which undid the caret just placed —
       * measured 69ms caret → 94ms background → 154ms none. Put it back if
       * that happens before the person does anything else, at most twice.
       */
      const placedAt = performance.now();
      let tries = 0;
      const guard = () => {
        if (!noteId || performance.now() - placedAt > 400 || tries >= 2) return stop();
        const s = document.getSelection();
        const e = s?.rangeCount ? s.getRangeAt(0).endContainer : null;
        const inLine = (e && (e.nodeType === 1 ? e as Element : e.parentElement))?.closest('[data-v-root]');
        if (!inLine && (!s?.rangeCount || s.isCollapsed)) { tries += 1; placeCaretNear(noteEl, x, y); }
      };
      const stop = () => {
        document.removeEventListener('selectionchange', guard);
        document.removeEventListener('pointerdown', stop, true);
        document.removeEventListener('keydown', stop, true);
      };
      document.addEventListener('selectionchange', guard);
      document.addEventListener('pointerdown', stop, true);
      document.addEventListener('keydown', stop, true);
      setTimeout(stop, 450);
    }, 60);
  };
  const onCaretMove = () => {
    if (caretRaf || !noteId) return;
    caretRaf = requestAnimationFrame(() => {
      caretRaf = 0;
      const sel = document.getSelection();
      const node = sel?.rangeCount ? sel.getRangeAt(0).endContainer : null;
      const el = node && (node.nodeType === 1 ? node as Element : node.parentElement);
      if (!el?.closest(`affine-edgeless-note[data-block-id="${noteId}"]`)) return;
      keepCaretInView(document);
    });
  };
  /**
   * ── BACKSPACE EDITS THE TEXT, IT NEVER DELETES THE DOCUMENT (founder, 4 Nov 2026) ──
   * "When I'm editing and press Backspace, the document gets deleted." The
   * board has two ideas of what is selected: the caret in the text, and the
   * NOTE as an object on the canvas. A click that lands on the page selects the
   * note as an object (`editing: false`) while the caret still blinks in a
   * line, and on a canvas Backspace means "delete the selected object". So the
   * first Backspace removed the whole document. While a document is open it
   * is being written in, never arranged: the note is marked as being edited
   * before the key reaches the canvas (this listens in the capture phase,
   * ahead of BlockSuite's dispatcher), and the canvas's delete stands down.
   * The text editor still gets the key, so the character, the empty line or
   * the selected image inside the document goes, the way it should.
   */
  const onDeleteKey = (e: KeyboardEvent) => {
    if (!noteId || (e.key !== 'Backspace' && e.key !== 'Delete')) return;
    // Our own bar's name field is not on the canvas.
    if (el.contains(e.target as Node)) return;
    markEditing(noteId);
  };

  /**
   * Tell the canvas the open note is being EDITED, keeping the caret where it is.
   *
   * The canvas's own Backspace (edgeless-keyboard `_delete`) runs before the
   * text sees the key, and does one of two things when the canvas does not
   * think the note is being edited: deletes the whole note if it is selected
   * as an object, or calls `selection.clear()`, which takes the caret out of
   * the text so the key deletes nothing at all (18 Dec 2026, "I double tap and
   * press backspace to remove a word, it deletes the document"). With
   * `editing: true` it returns at once and the text gets the key.
   */
  const markEditing = (id: string) => {
    if (board.store.readonly) return;
    try {
      const sel: any = board.std.get(GfxControllerIdentifier).selection;
      if (sel.editing && sel.has?.(id)) return;
      const s = document.getSelection();
      const range = s?.rangeCount ? s.getRangeAt(0).cloneRange() : null;
      sel.set({ elements: [id], editing: true });
      if (range && s && !s.rangeCount) s.addRange(range);
    } catch { /* no selection manager: nothing on the canvas can delete either */ }
  };

  /**
   * The caret at a point of the page, given in BOARD units so it survives the
   * view moving. Placed once the note has been drawn at its new size, and put
   * back if the board's own handling of the double-click clears it.
   */
  const caretAtBoardPoint = (id: string, [mx, my]: [number, number]) => {
    const place = (): boolean => {
      if (noteId !== id) return true;
      const noteEl = document.querySelector(`affine-edgeless-note[data-block-id="${id}"]`);
      const vp: any = board.std.get(GfxControllerIdentifier).viewport;
      if (!noteEl || typeof vp?.toViewCoord !== 'function') return false;
      const [vx, vy] = vp.toViewCoord(mx, my);
      placeCaretNear(noteEl, vx + (vp.left ?? 0), vy + (vp.top ?? 0));
      return inLine();
    };
    const inLine = () => {
      const s = document.getSelection();
      const end = s?.rangeCount ? s.getRangeAt(0).endContainer : null;
      return !!(end && (end.nodeType === 1 ? end as Element : end.parentElement)?.closest('[data-v-root]'));
    };
    let tries = 0;
    const again = () => {
      if (place()) {
        // Once more after the board has settled the double-click, if it took the caret away.
        setTimeout(() => { if (noteId === id && !inLine()) place(); }, 250);
        return;
      }
      if (++tries < 4) setTimeout(again, 80);
    };
    requestAnimationFrame(() => requestAnimationFrame(again));
  };
  let exporting = false;

  const title =(): string => (noteId ? documentTitle(board, noteId) : '');

  const menuEl = (): HTMLElement | null => el.querySelector('[data-menu]');
  const nameEl = (): HTMLInputElement | null => el.querySelector('[data-name]');

  function setMenu(open: boolean): void {
    const menu = menuEl();
    if (!menu) return;
    menu.hidden = !open;
    el.querySelector('[data-act="menu"]')?.setAttribute('aria-expanded', String(open));
  }

  /**
   * Rename the document by rewriting its first heading.
   *
   * The title is not stored anywhere separate — it IS the first line, the way
   * it is in Notion and Google Docs — so renaming has to edit the document
   * rather than a field beside it. That is also what keeps the name, the page
   * and the exported file from ever disagreeing: there is only one of them.
   *
   * A document with nothing in it gets a heading made for it, because a user
   * who types a name into an empty page has plainly just titled it.
   */
  function rename(next: string): void {
    const value = next.trim();
    if (!noteId || !value || value === title()) return;
    const note: any = board.store.getBlock(noteId)?.model;
    if (!note) return;

    const first = note.children?.[0];
    try {
      if (first?.text) {
        board.store.transact(() => first.text.replace(0, first.text.length, value));
      } else {
        board.store.addBlock(
          'affine:paragraph',
          { type: 'h1', text: new Text(value) },
          noteId,
          0,
        );
      }
    } catch (e: any) {
      console.warn('[document-focus] rename failed:', e?.message ?? e);
    }
  }

  function paint(): void {
    el.innerHTML = `
      <header class="vs-focus__bar">
        <button type="button" class="vs-focus__back" data-act="close" title="Back to the board (Esc)">
          ← Board
        </button>
        <!--
          THE NAME IS AN INPUT, because it is the one thing a person always
          wants to change and could not. It was rendered as text taken from the
          document's first heading, which meant "rename this" had no answer
          except "go and retype your own heading" — and the file inherited
          whatever that said. Word, Pages and Docs all put the name in the bar
          and let you click it; so does this, and it writes straight back to the
          heading so the page and the file can never disagree.
        -->
        <div class="vs-focus__title">
          <input class="vs-focus__name" data-name value="${esc(title())}"
                 size="${Math.max(10, Math.min(40, title().length + 1))}"
                 spellcheck="false" aria-label="Document name"
                 placeholder="Untitled document" ${board.store.readonly ? 'readonly tabindex="-1"' : ''} />
          <span data-hint>${board.store.readonly ? 'View only' : 'Type anywhere. Press / for headings, lists and tables.'}</span>
        </div>
        <!--
          ONE button, not three. Three labelled .md / Word / PDF named FORMATS
          and left the verb to a caption; every office suite instead puts one
          Download where the eye goes and the formats one click inside it, each
          with the reason you would pick it.
        -->
        <div class="vs-focus__actions">
          <button type="button" class="vs-focus__btn" data-act="copy-link" title="Copy a link to this document. People who can open this board can open it.">Copy link</button>
          <div class="vs-focus__menu-wrap">
            <button type="button" class="vs-focus__btn vs-focus__btn--primary"
                    data-act="menu" aria-haspopup="menu" aria-expanded="false">
              Download <span class="vs-focus__caret">▾</span>
            </button>
            <div class="vs-focus__menu" data-menu hidden role="menu">
              <button type="button" role="menuitem" data-act="pdf">
                <strong>PDF document</strong>
                <em>Looks the same everywhere. Best for sending or printing.</em>
              </button>
              <button type="button" role="menuitem" data-act="docx">
                <strong>Microsoft Word</strong>
                <em>They can edit it and comment on it. Best for a colleague.</em>
              </button>
              <button type="button" role="menuitem" data-act="md">
                <strong>Markdown</strong>
                <em>The plain-text source, for Notion, Obsidian or a repo.</em>
              </button>
            </div>
          </div>
        </div>
      </header>`;
  }

  /** Releases the viewport hold — see `focus-lock.ts`. */
  let unframe: (() => void) | null = null;
  /** Back to the board view the page was opened from (`focusOnPage`). */
  let backToBoard: (() => void) | null = null;

  /**
   * ── ON A PHONE THE PAGE IS READ AT THE PHONE'S WIDTH (18 Dec 2026) ─────
   * A document is an 800-unit page on the canvas. Fitted to a 390px screen
   * that is 7px text: unreadable, and every tap a guess. Below `NARROW_PANE`
   * the open page is DRAWN at the screen's width (a stylesheet rule on this
   * one note, never its stored size, so nothing about the board changes and
   * a view-only link writes nothing) and shown at 100%, so it reads and types
   * like a notes app. `note-height` ignores its drawn height meanwhile.
   */
  const reflowStyle = document.createElement('style');
  reflowStyle.dataset.vsDocReflow = '';
  const reflowWidth = (): number | null => {
    const host = document.querySelector('editor-host');
    const w = host?.getBoundingClientRect().width || window.innerWidth;
    return w < NARROW_PANE ? Math.max(240, Math.round(w - 32)) : null;
  };
  const setReflow = (id: string, w: number | null): void => {
    if (w === null) { clearReflow(); return; }
    document.body.dataset.docReflow = id;
    const note = `affine-edgeless-note[data-block-id="${CSS.escape(id)}"]`;
    // The page's 64px side margins are an 800px page's: on a phone they
    // left a 180px column. Only the page's own (nested lists keep their indent).
    reflowStyle.textContent =
      `${note}{width:${w}px !important}`
      + `${note} .affine-note-block-container>.affine-block-children-container{padding-left:0 !important;padding-right:0 !important}`;
    if (!reflowStyle.isConnected) document.head.appendChild(reflowStyle);
  };
  const clearReflow = (): void => {
    delete document.body.dataset.docReflow;
    reflowStyle.remove();
  };
  /** A phone turned sideways: the page follows the new width. */
  const onReflowResize = (): void => {
    if (noteId && document.body.dataset.docReflow === noteId) setReflow(noteId, reflowWidth());
  };

  /**
   * The text position under a point of a note, as a Range, read BEFORE the page
   * reflows: after it the same point is a different word, but the same text
   * node and offset are still the same letter.
   */
  const rangeAtPoint = (id: string, x: number, y: number): Range | null => {
    const noteEl = document.querySelector(`affine-edgeless-note[data-block-id="${id}"]`);
    if (!noteEl) return null;
    // The letter nearest the point, measured: `caretRangeFromPoint` misses on a
    // view-only board (a layer sits over the text) and its fallback is a line's
    // END, which after a reflow is lines away from the word that was tapped.
    let best: Range | null = null;
    let bestD = Infinity;
    for (const line of noteEl.querySelectorAll<HTMLElement>('[data-v-root]')) {
      const lr = line.getBoundingClientRect();
      if (!lr.height || y < lr.top - 40 || y > lr.bottom + 40) continue;
      const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode() as CharacterData | null; n; n = walk.nextNode() as CharacterData | null) {
        const r = document.createRange();
        for (let i = 0; i < n.length; i++) {
          r.setStart(n, i); r.setEnd(n, i + 1);
          const b = r.getBoundingClientRect();
          if (!b.height) continue;
          const dy = y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
          const dx = x < b.left ? b.left - x : x > b.right ? x - b.right : 0;
          const d = dy * 1000 + dx;
          if (d < bestD) { bestD = d; best = document.createRange(); best.setStart(n, i); best.collapse(true); }
          if (d === 0) return best;
        }
      }
    }
    return best;
  };

  /** Put `range` back as the caret and bring its line to `clientY` on screen. */
  const caretAtRange = (id: string, range: Range, clientY: number): void => {
    let tries = 0;
    const place = (): void => {
      if (noteId !== id || !range.startContainer.isConnected) return;
      if (!board.store.readonly) {
        const s = document.getSelection();
        s?.removeAllRanges(); s?.addRange(range);
      }
      const rects = range.getClientRects();
      const rect = rects.length ? rects[0]! : (range.startContainer.parentElement?.getBoundingClientRect() ?? null);
      const vp: any = board.std.get(GfxControllerIdentifier).viewport;
      if (rect && vp?.zoom && typeof vp.setCenter === 'function') {
        const dy = rect.top + rect.height / 2 - clientY;
        if (Math.abs(dy) > 1) vp.setCenter(vp.centerX, vp.centerY + dy / vp.zoom);
      }
      if (++tries < 3) setTimeout(place, tries === 1 ? 120 : 300);
    };
    requestAnimationFrame(() => requestAnimationFrame(place));
  };

  function open(id: string, opts: { focusName?: boolean; at?: { x: number; y: number } } = {}): void {
    const bounds = boundsOf(board, id);
    if (!bounds) {
      toast('That document is not on the board any more.', 'error');
      return;
    }
    // The double-clicked spot, on the board, read BEFORE the view moves.
    const vp: any = board.std.get(GfxControllerIdentifier).viewport;
    let at: { model: [number, number]; viewY: number } | null = null;
    if (opts.at && !noteId && typeof vp?.toModelCoordFromClientCoord === 'function') {
      const [mx, my] = vp.toModelCoordFromClientCoord([opts.at.x, opts.at.y]);
      at = { model: [mx, my], viewY: opts.at.y - (vp.top ?? 0) };
    }
    // On a phone: the letter under the finger, before the page reflows.
    const reflowW = reflowWidth();
    const spot = reflowW !== null && opts.at && !noteId ? rangeAtPoint(id, opts.at.x, opts.at.y) : null;
    noteId = id;
    paint();
    el.hidden = false;
    setReflow(id, reflowW);
    // The attribute that hides the board's own chrome is set by
    // `frameCanvasOn` below, in the one place all three modes set it.
    // It used to be written here on the CHROME HOST and on
    // `documentElement` by the other two, which is how `document-view.css`
    // came to carry a `body[data-focus-mode]` rule that matched nothing.
    /**
     * ── AND ON THE BODY, WHICH IS NOT REDUNDANT ───────────────────────────
     *
     * The attribute above is on the CHROME host, so it can only reach our own
     * bar and panels. The thing that has to change is inside the EDITOR host, a
     * sibling: AFFiNE covers every note on a canvas with an
     * `edgeless-note-mask`, so a single click SELECTS the note and only a
     * double click gets you a caret. Correct for a sticky note on a canvas and
     * wrong for a document — this mode's own header says "type anywhere", and
     * a user who clicks and gets a selection box concludes it is read-only.
     */
    document.body.setAttribute('data-doc-focus', '');

    /**
     * ── DROP THE SELECTION ────────────────────────────────────────────────
     *
     * You almost always arrive here from selecting the document, and the
     * selection brings its canvas furniture with it: resize handles at the
     * corners and AFFiNE's element toolbar floating over the first paragraph.
     * That is the right chrome for an OBJECT you are arranging and the wrong
     * chrome for a PAGE you are reading — it sits on top of the words, and it
     * invites dragging the thing you are about to type into.
     */
    // Not cleared but set to EDITING (see `markEditing`): its handles and
    // toolbar are hidden in focus mode, and only `editing` keeps the canvas's
    // Backspace away from the text.
    try {
      board.std.get(GfxControllerIdentifier).selection.clear();
    } catch { /* selection is a nicety here; never block opening over it */ }
    markEditing(id);

    // Going from one document straight to another keeps the FIRST way back:
    // the board, not the page that was open a moment ago.
    const back = reflowW !== null
      // Reflowed, the board point under the finger is no longer the same
      // word: the page opens at its top and `caretAtRange` scrolls to it.
      ? focusOnPage({ ...bounds, w: reflowW }, { smooth: false }) ?? null
      : focusOnPage(bounds, at
        ? { smooth: false, anchor: { modelY: at.model[1], viewY: at.viewY } }
        : {}) ?? null;
    if (!backToBoard) backToBoard = back;
    if (spot && opts.at) caretAtRange(id, spot, opts.at.y);
    else if (at && reflowW === null) caretAtBoardPoint(id, at.model);
    window.addEventListener('resize', onReflowResize);
    document.addEventListener('selectionchange', onCaretMove);
    document.addEventListener('keydown', onZoomKey, true);
    document.addEventListener('keydown', onDeleteKey, true);
    // CAPTURE: on the note's background the board stops the click before it
    // bubbles — exactly the clicks (margins, gaps) this exists for.
    document.addEventListener('click', onPageClick, true);
    holdSurfaceToolbarOff();

    /**
     * ── AND IT STAYS THERE ───────────────────────────────────────────────
     *
     * This mode frames the live canvas rather than replacing it, which is
     * what lets the real editor do the editing — and, until this, also let
     * every board gesture carry the page away. The canvas becomes a page
     * viewer for as long as the document is open: scrolling within it works
     * as it always did, leaving it stops at the edge. See `focus-lock.ts`.
     */
    unframe?.();
    unframe = frameCanvasOn(
      // Looked up each time, not captured: the element is replaced when the
      // note re-renders, and a stale one would hold the board on a rectangle
      // that is no longer the page.
      () => container.ownerDocument.querySelector(
        `affine-edgeless-note[data-block-id="${id}"]`,
      ),
      {
        /**
         * BlockSuite stops rendering a note that is far from the viewport,
         * so the further the board strays the more certain it is that there
         * is nothing to measure. The note's own box is the fallback, and it
         * is enough to bring the page back on screen.
         */
        bounds: () => boundsOf(board, id),
        onZoomOutPastFloor: () => close(),
        atSpot: !!at,
      },
    );

    /**
     * Repaint the header as the document is typed into. The title IS the first
     * heading, so a header that does not follow it shows the wrong name on the
     * file the user is about to export.
     */
    titleSub = board.store.slots.blockUpdated.subscribe(() => {
      /**
       * A document can go away while it is open — deleted from the index
       * panel, or undone. The mode used to stay up over an empty canvas,
       * with a name in its bar and nothing to type into, and the only way
       * out was Escape. Seen on a real board.
       *
       * Checked on the next microtask, not here: the slot fires DURING the
       * deletion, once per block, and the note is still in the store while
       * its own event is being delivered. Asking immediately therefore
       * never saw it gone, and no event followed to ask again.
       */
      queueMicrotask(checkStillThere);
      const input = nameEl();
      // NOT while they are typing in it — writing the document's value back
      // into the field mid-edit fights the user for their own cursor.
      if (input && document.activeElement !== input && input.value !== title()) {
        input.value = title();
      }
    });

    /**
     * Name first, for a document that has just been created. After the paint
     * above, and selected rather than merely focused, so typing replaces the
     * placeholder instead of appending to it.
     */
    if (opts.focusName) {
      requestAnimationFrame(() => {
        const input = nameEl();
        input?.focus();
        input?.select();
      });
    }

    if (!onKey) {
      onKey = (e: KeyboardEvent) => {
        // Escape belongs to the EDITOR first: it closes the slash menu, clears
        // a selection, leaves a table cell. Only an Escape nobody else wanted
        // should close the mode, so this listens on the way up, not down.
        if (e.key !== 'Escape' || e.defaultPrevented || el.hidden) return;
        // The menu is the innermost thing open, so it goes first — Escape
        // closing the document out from under an open menu is a surprise.
        if (menuEl()?.hidden === false) { setMenu(false); return; }
        close();
      };
      document.addEventListener('keyup', onKey);
    }
  }

  /** Shut the mode if the document it is framing has been deleted. */
  function checkStillThere(): void {
    if (!noteId || board.store.getBlock(noteId)) return;
    close();
    toast('That document is not on the board any more.');
  }

  function close(): void {
    setMenu(false);
    el.hidden = true;
    noteId = null;
    // The board is a board again.
    unframe?.();
    unframe = null;
    backToBoard?.();
    backToBoard = null;
    document.body.removeAttribute('data-doc-focus');
    clearReflow();
    window.removeEventListener('resize', onReflowResize);
    titleSub?.unsubscribe?.();
    titleSub = null;
    document.removeEventListener('selectionchange', onCaretMove);
    document.removeEventListener('keydown', onZoomKey, true);
    document.removeEventListener('keydown', onDeleteKey, true);
    document.removeEventListener('click', onPageClick, true);
    surfaceGate?.();
  }

  async function exportAs(
    format: 'pdf' | 'docx' | 'md',
    opts: { upload?: boolean } = {},
  ): Promise<RenderedDocument & { url?: string }> {
    const label = format === 'docx' ? 'Word document' : format === 'pdf' ? 'PDF' : 'markdown file';
    /**
     * EVERY failure answers the person (22 Oct 2026). These checks used to sit
     * before the `try`, and the button's `.catch(() => {})` swallowed them:
     * pressing "Microsoft Word" on a live board did nothing at all — no file,
     * no message — which reads as a broken product.
     */
    const refuse = (message: string): never => {
      toast(message, 'error');
      throw new Error(message);
    };
    if (!noteId) refuse('No document is open — open one first.');
    // One at a time: a second press while the first is still typesetting is two
    // full passes over the same document.
    if (exporting) refuse(`Your ${label} is still being made — one moment.`);

    exporting = true;
    const buttons = el.querySelectorAll<HTMLButtonElement>('.vs-focus__btn');
    buttons.forEach(b => { b.disabled = true; });
    if (format !== 'md') toast(`Making your ${label}…`, 'info');
    try {
      const markdown = await noteToMarkdown(board, noteId!);
      if (!markdown.trim()) throw new Error('This document is empty — write something first.');
      // The document's own typeface, page size and margins — the ones it was
      // made with — not the defaults. See document/setup.ts.
      const { readDocSetup } = await import('../document/setup');
      const made = await saveDocument(markdown, title(), format, readDocSetup(board, noteId!));
      const out = opts.upload ? await uploadDocument(made) : made;
      toast(
        made.droppedGlyphs
          ? `${made.fileName} — ${made.droppedGlyphs} character`
            + `${made.droppedGlyphs === 1 ? '' : 's'} (emoji or non-Latin) could not be set in a `
            + 'PDF. Try Word for those.'
          : `Downloaded ${made.fileName}`,
        made.droppedGlyphs ? 'error' : 'info',
      );
      return out;
    } catch (e: any) {
      console.warn('[document-focus] export failed', format, e);
      toast(e?.message || `That ${label} could not be made.`, 'error');
      // Rethrown: the button already showed the message, and an AGENT caller
      // must not be told a file exists when none does.
      throw e;
    } finally {
      exporting = false;
      buttons.forEach(b => { b.disabled = false; });
    }
  }

  /**
   * The bar raises the intent; this overlay owns itself — the same arrangement
   * `document-view` uses for `voidspace-open-document`, so the two focus modes
   * are opened the same way and neither reaches into the other.
   */
  const onOpenRequest = (e: Event) => {
    const detail = (e as CustomEvent<{ noteId?: string; focusName?: boolean; at?: { x: number; y: number } }>).detail;
    if (detail?.noteId) open(detail.noteId, { focusName: detail.focusName, at: detail.at });
  };
  // On `document`, not the container: the request now comes from AFFiNE's
  // contextual toolbar, which is inside the EDITOR host and so never bubbles
  // through the chrome host this overlay lives in.
  document.addEventListener(OPEN_DOCUMENT_EVENT, onOpenRequest);

  el.addEventListener('click', e => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'close') { close(); return; }
    if (act === 'copy-link') { if (noteId) void copyBlockLink(noteId); return; }
    if (act === 'menu') { setMenu(menuEl()?.hidden !== false); return; }
    // `.catch` and not `void`: exportAs rethrows for its agent caller, and an
    // unhandled rejection here would log an error for a failure the user has
    // already seen as a toast.
    if (act === 'md' || act === 'docx' || act === 'pdf') {
      setMenu(false);
      exportAs(act as 'md' | 'docx' | 'pdf').catch(() => {});
    }
  });

  /** A menu that does not close when you look away is a menu in the way. */
  const onDocClick = (e: Event) => {
    if (menuEl()?.hidden !== false) return;
    if (!(e.target as HTMLElement).closest?.('.vs-focus__menu-wrap')) setMenu(false);
  };
  document.addEventListener('pointerdown', onDocClick, true);

  /**
   * Renaming commits on Enter and on blur — the two moments a person means
   * "that is the name". Escape puts the old one back, and must NOT reach the
   * mode's own Escape handler, or cancelling a rename would also throw you out
   * of the document.
   */
  el.addEventListener('keydown', e => {
    const input = nameEl();
    if (e.target !== input) return;
    if (e.key === 'Enter') { e.preventDefault(); rename(input!.value); input!.blur(); }
    if (e.key === 'Escape') { e.stopPropagation(); input!.value = title(); input!.blur(); }
  });
  /** The field hugs its content, so the width has to follow the typing. */
  el.addEventListener('input', e => {
    const input = nameEl();
    if (e.target === input) input!.size = Math.max(10, Math.min(40, input!.value.length + 1));
  });

  el.addEventListener('focusout', e => {
    if (e.target === nameEl()) rename(nameEl()!.value);
  });

  return {
    open,
    close,
    isOpen: () => !el.hidden,
    current: () => noteId,
    exportAs,
    destroy() {
      document.removeEventListener(OPEN_DOCUMENT_EVENT, onOpenRequest);
      document.removeEventListener('pointerdown', onDocClick, true);
      if (onKey) document.removeEventListener('keyup', onKey);
      onKey = null;
      titleSub?.unsubscribe?.();
      document.removeEventListener('selectionchange', onCaretMove);
    document.removeEventListener('keydown', onZoomKey, true);
    document.removeEventListener('keydown', onDeleteKey, true);
    document.removeEventListener('click', onPageClick, true);
      surfaceGate?.();
      // Torn down mid-focus, the hold would outlive the mode that owns it
      // and the board would stay pinned to a document nobody is reading.
      unframe?.();
      unframe = null;
        document.body.removeAttribute('data-doc-focus');
      el.remove();
    },
  };
}
