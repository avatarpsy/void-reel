/**
 * The board's own chrome: an empty state and the storyboard actions.
 *
 * DELIBERATELY SMALL. An earlier draft of this file hand-built a whole toolbar
 * and turned AFFiNE's off, on the theory that a general whiteboard toolbar would
 * teach the wrong model of a storyboard surface. That was wrong in practice: it
 * left an artist with a canvas they could not draw, type, sketch or drop an
 * image onto — a viewer, not a board.
 *
 * AFFiNE's native toolbar is now registered (`extensions.view.ts`) and owns the
 * creative tools; its zoom control owns zoom. What survives here is only what is
 * specific to a BOARD and has no native equivalent — framing the work, reading
 * it as a document, and sending a storyboard on to the editor.
 *
 * THE EMPTY STATE IS THE MOST IMPORTANT PART. A blank infinite canvas tells a
 * first-time user nothing — not what it is for, not that the agent can fill it,
 * not that a storyboard is one of the things it can become. It is the difference
 * between "this is broken" and "oh, I talk to it". It also holds the only
 * hand-operated way to a first shot, now that the toolbar has none.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';

import { chosenTake } from '../shot/model';
import { estimateShotCredits, onModelCatalogue, plannedSeconds } from '../shot/models';
import { createShots, readShots } from '../shot/shots';
import { readyTakes } from '../shot/model';
import { installBoardFullscreen, installChromeAutohide } from './chrome-autohide';
import { fitBoard, zoomBoardBy } from './viewport';
import { connectSpaceMouse, SPACE_MOUSE_CREDIT, SPACE_MOUSE_EVENT } from './space-mouse';
import { installToolbarLabels } from './toolbar-labels';
import { requestOpenDocument } from '../document/toolbar';
import { copyBlockLink } from './copy-link';
import type { MountedBoard } from '../blocksuite/editor';

const ICONS = {
  share: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 10.5 6.8-4M8.6 13.5l6.8 4"/></svg>',
  history: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11a9 9 0 1 1 2.8 7M3 4v7h7m2-4v5l3 2"/></svg>',
  plus: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  minus: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 8h9"/></svg>',
  fit: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/></svg>',
  // A 3D mouse from the side: the cap you push, on its base.
  spaceMouse: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="5.2" rx="3.6" ry="1.8"/><path d="M4.4 5.2v2.4c0 1 1.6 1.8 3.6 1.8s3.6-.8 3.6-1.8V5.2"/><path d="M2 10.6v1.2c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4v-1.2c0 1.3-2.7 2.4-6 2.4s-6-1.1-6-2.4z"/></svg>',
  expand: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2H14v4.5M6.5 14H2V9.5M14 2l-5 5M2 14l5-5"/></svg>',
  collapse: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 6.5H9V2M2.5 9.5H7V14M9 6.5l5-5M7 9.5l-5 5"/></svg>',
  undo: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h7a3 3 0 0 1 0 6H7"/><path d="M6 5 3 8l3 3"/></svg>',
  redo: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8H6a3 3 0 0 0 0 6h3"/><path d="M10 5l3 3-3 3"/></svg>',
  // An arrow INTO a frame: the storyboard going somewhere, not a file being
  // exported. Deliberately not a download glyph — nothing leaves the machine.
  // Stacked lines: a list of documents, not a single page.
  list: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4h11M2.5 8h11M2.5 12h7"/></svg>',
  send: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8h8"/><path d="M7 5l3 3-3 3"/><path d="M11.5 2.5H14v11h-2.5"/></svg>',
  // A page with lines on it. This is the export for everything that is not a
  // film, so it must not look like the storyboard's arrow.
  doc: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 1.5h5L12.5 5v9.5h-8.5z"/><path d="M9 1.5V5h3.5"/><path d="M6 8.5h4M6 11h3"/></svg>',
};

function el<T extends HTMLElement>(tag: string, cls?: string, html?: string): T {
  const node = document.createElement(tag) as T;
  if (cls) node.className = cls;
  if (html !== undefined) node.innerHTML = html;
  return node;
}


/**
 * Mount the chrome. Returns a disposer.
 *
 * Plain DOM rather than Lit: this is chrome that sits OVER the editor, owns no
 * document state, and must not participate in BlockSuite's render cycle — the
 * simplest thing that cannot interfere with the canvas is the right thing.
 */
export function installBoardUi(board: MountedBoard, container: HTMLElement): () => void {
  const shotCount = () => readShots(board.std).length;

  // ── Empty state ───────────────────────────────────────────────────────────
  const empty = el<HTMLDivElement>('div', 'vs-board-empty');
  // Keep the empty state to one decision: start thinking here, or start a film.
  // The toolbar and contextual controls teach themselves once there is work on
  // the canvas; duplicating their entire manual here buried the invitation.
  empty.innerHTML = `
    <div class="vs-board-empty__card">
      <h2>Start thinking out loud</h2>
      <p>
        Tell the agent what is on your mind. It will turn the conversation into notes,
        diagrams and references you can move around and make sense of.
      </p>

      <div class="vs-board-guide">
        <p class="vs-board-guide__lead">
          Use the toolbar to add your own. Writing something? Start a document.
          Making a video? Start a storyboard.
        </p>
        <!--
          A DOCUMENT IS A THING YOU CAN START, and until now it was not: the only
          ways to one were asking the agent or knowing that a note plus "Open
          document" made one. A user who came here to write had nothing to press.
        -->
        <p class="vs-board-guide__lead">
          <button type="button" class="vs-board-btn" data-act="new-doc">
            ${ICONS.doc}<span>Write a document</span>
          </button>
          <button type="button" class="vs-board-btn" data-act="first-shot">
            ${ICONS.plus}<span>Start a storyboard</span>
          </button>
          <button type="button" class="vs-board-btn" data-act="first-sheet">
            ${ICONS.list}<span>Plan in a sheet</span>
          </button>
        </p>
        <p class="vs-board-guide__lead" data-sheet-choices hidden>
          <button type="button" class="vs-board-btn" data-sheet-template="content-calendar"><span>Content calendar</span></button>
          <button type="button" class="vs-board-btn" data-sheet-template="brand-deals"><span>Brand deals</span></button>
          <button type="button" class="vs-board-btn" data-sheet-template="season-plan"><span>Season plan</span></button>
          <button type="button" class="vs-board-btn" data-sheet-template="blank"><span>Blank sheet</span></button>
        </p>
      </div>
    </div>`;

  // ── Toolbar ───────────────────────────────────────────────────────────────
  // TOP-CENTRE, and deliberately small. AFFiNE's native toolbar owns the drawing
  // tools (bottom-centre) and its zoom control owns zoom (bottom-left); this bar
  // carries only what is specific to a STORYBOARD and has no native equivalent.
  const bar = el<HTMLDivElement>('div', 'vs-board-bar');
  bar.innerHTML = `
    <!--
      NO "ADD SHOT" HERE.

      A shot is not the board's default act. Most boards are thinking — notes,
      diagrams, research — and a primary button minting scene cards put the one
      thing SOME boards want at the front of every board, before the user has
      said they are making a film.

      There are still two ways to a first shot, and both are in context: the
      empty state's "Start a storyboard" (data-act="first-shot", the same
      handler), and asking the agent. Once a filmstrip exists the row itself is
      where a shot gets added, which is where the hand already is.
    -->
    <button type="button" class="vs-board-btn vs-board-icon" data-act="undo" title="Undo (Ctrl+Z)" aria-label="Undo">${ICONS.undo}</button>
    <button type="button" class="vs-board-btn vs-board-icon" data-act="redo" title="Redo (Ctrl+Shift+Z)" aria-label="Redo">${ICONS.redo}</button>
    <span class="vs-board-sep"></span>
    <button type="button" class="vs-board-btn" data-act="fit" title="Show everything on the board" aria-label="Fit the board to the screen">
      ${ICONS.fit}<span>Fit</span>
    </button>
    <!-- Zoom lives here too: AFFiNE's own zoom bar folds into one small toggle
         below 1200px wide, which is most iframes beside the chat (QA 29 Oct). -->
    <button type="button" class="vs-board-btn vs-board-icon vs-board-zoomstep" data-act="zoom-out" title="Zoom out" aria-label="Zoom out">${ICONS.minus}</button>
    <button type="button" class="vs-board-btn vs-board-zoom vs-board-zoomstep" data-act="zoom-reset" title="Zoom to 100%" aria-label="Zoom to 100%" data-zoom>100%</button>
    <button type="button" class="vs-board-btn vs-board-icon vs-board-zoomstep" data-act="zoom-in" title="Zoom in" aria-label="Zoom in">${ICONS.plus}</button>
    <button type="button" class="vs-board-btn vs-board-icon" data-act="focus" title="Focus mode — fill the screen (Esc to leave)" aria-label="Focus mode — fill the screen">${ICONS.expand}</button>
    <!-- A 3Dconnexion SpaceMouse: desktop only. Lit while connected; see ui/space-mouse.ts. -->
    <button type="button" class="vs-board-btn vs-board-icon" data-act="space-mouse" aria-pressed="false"${window.matchMedia?.('(pointer: fine)').matches ? '' : ' hidden'}>${ICONS.spaceMouse}</button>
    <span class="vs-board-sep"></span>
    <!--
      NO "NEW DOCUMENT" BUTTON HERE.

      It moved to the canvas right-click, next to the other things you make on a
      board. It was a standing button for an action almost nobody takes twice in
      a session, sitting beside "Open document" — two buttons a word apart, one
      creating and one opening, which is a decision to make before you have any
      reason to care about either. The empty board still offers it directly,
      because a blank canvas has nothing to right-click ON.
    -->
    <!--
      THE INDEX. Documents live as notes on an infinite canvas, which is right
      for editing and hopeless for finding — with three of them you pan around
      looking for a page you cannot see. Every document tool has a list.
    -->
    <button type="button" class="vs-board-btn vs-board-icon" data-act="doc-index" title="All documents — on this board and in your library" aria-label="All documents">${ICONS.list}</button>
    ${new URLSearchParams(location.search).has('shared') ? `<button type="button" class="vs-board-btn" data-act="history" title="Version history" aria-label="Version history">${ICONS.history}<span>History</span></button><span data-collaboration-status role="status" style="font-size:11px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">All changes saved</span>` : ''}
    ${window.parent !== window && (!new URLSearchParams(location.search).has('shared') || document.documentElement.dataset.collaborationRole === 'owner') ? `<button type="button" class="vs-board-btn" data-act="share" title="Share project" aria-label="Share project">${ICONS.share}<span>Share</span></button>` : ''}
    <!--
      NO "EXPORT BOARD" HERE ANY MORE.

      It was the board's way out before documents existed on it: a canvas of
      notes collected into one page. Sound feature, wrong place — as a standing
      button beside "Open document" it asked every user to tell two similar
      things apart before they had any reason to care about either, and almost
      nobody wants to export a whole canvas. What people want is the document
      they are looking at.

      The capability is untouched: the board_document agent action still does
      it, so "turn this board into a report" is one sentence to the agent,
      which is where that job was always going to start.
      (No backticks in here: this sits inside a template literal.)
    -->
    <span class="vs-board-sep"></span>
    <div class="vs-board-total" data-total hidden></div>
    <!--
      THE WAY OUT OF THE BOARD, and until now there was not one.

      Compile has been reachable ONLY by asking the agent for it — a feature with
      no control, on the surface whose entire purpose is to become a video. The
      cost line to the left of this is introduced in code as answering "the
      question people actually ask before they hit compile", and there was
      nothing to hit.

      CALLED "SEND TO EDITOR", NOT "COMPILE". Compile is what it does; sending is
      what it means. The distinction matters because the operation is ADDITIVE —
      it creates the project the first time and afterwards adds new shots, new
      takes and changed text without reordering or removing anything. A button
      labelled "Compile" reads like a one-way, final act, which is exactly the
      belief that stops people pressing it early and often.
    -->
    <button type="button" class="vs-board-btn vs-board-btn--send" data-act="send" hidden aria-label="Send to editor">
      ${ICONS.send}<span data-send-label>Send to editor</span>
    </button>
    <!--
      WHAT THE SELECTION IS FOR.

      Selecting a few references and asking the agent to generate from them is
      the board's central loop — and it was completely invisible. A selection
      looks the same whether or not anything can be done with it, so the feature
      existed and nobody would ever have found it.

      A line in the bar that is already there, rather than a floating toolbar
      over the canvas: it appears in one place the eye already goes, it cannot
      cover the thing being selected, and it costs no new layer. Shown only when
      the selection actually CONTAINS media, because that is the only case where
      the sentence is true.
    -->
    <!--
      OPEN THE SELECTED DOCUMENT OR SCREENPLAY, FULL SIZE.

      Hidden until exactly one note is selected, and the bar is REVEALED at that
      moment (see the selection handler below) — the chrome autohides, and
      selecting something is precisely when it has faded, so a button here was
      present and invisible at the one moment it was wanted. A browser showed
      that; nothing in a test could.

      It reads "Open document" and the button above reads "Board as document".
      Both said "Document" at first, side by side — one meaning "assemble this
      whole canvas", the other "open this one thing".
    -->
    <!--
      IT OPENS FOCUS MODE, so it says so. "Open document" over a document you
      are already looking at reads as a no-op, and the one thing it does that
      the canvas cannot — a full-screen page with its name, its Download menu
      and real typography — was the part the label left out.
    -->
    <button type="button" class="vs-board-btn" data-act="open-note-doc"
      title="Open it full screen — rename, write and export it there" aria-label="Open in focus" hidden>
      ${ICONS.expand}<span data-open-label>Open in focus</span>
    </button>
    <!-- Its link: the board's link, landing on this block. Access follows the board. -->
    <button type="button" class="vs-board-btn" data-act="copy-block-link"
      title="Copy a link that opens this full size. People who can open this board can open it." aria-label="Copy link" hidden>
      <span>Copy link</span>
    </button>
    <!--
      A TABLE IN A DOCUMENT CAN BECOME A SHEET: sorting, filters, types,
      totals, Excel export. Shown only when the selected document has one.
    -->
    <button type="button" class="vs-board-btn" data-act="table-to-sheet"
      title="Make a sheet from the table in this document. The document is not changed." aria-label="Make a sheet from its table" hidden>
      ${ICONS.list}<span>Make a sheet from its table</span>
    </button>
    <div class="vs-board-sel" data-sel hidden></div>`;

  container.append(empty, bar);

  /**
   * WHAT THIS BOARD WILL COST, before a single credit is spent.
   *
   * Per-shot estimates live on the cards, which answers "is this shot
   * expensive". This answers the question people actually ask before they hit
   * compile — "what am I about to spend on the whole thing" — and it is the one
   * number that is awkward to work out by hand once there are nine shots.
   *
   * APPROXIMATE, and it says so. Real cost depends on the length each model
   * snaps to and on retries, and a figure presented as exact would be a promise
   * we cannot keep. Shots whose model is not chosen yet are counted as unknown
   * and reported separately rather than as zero — "12 shots, ~180 cr" when four
   * of them have no model is a number that will move, and hiding that is worse
   * than admitting it.
   */
  const totalEl = bar.querySelector<HTMLElement>('[data-total]')!;
  function syncTotal() {
    const shots = readShots(board.std);
    if (!shots.length) { totalEl.hidden = true; return; }
    let credits = 0;
    let unknown = 0;
    let seconds = 0;
    for (const s of shots) {
      // A shot that already PLAYS a take — recorded footage, a library clip, a
      // finished generation — costs nothing at compile and runs as long as
      // that take. Pricing it as a fresh generation put "~6 cr" on a board
      // made entirely of the person's own recordings.
      const playing = chosenTake(s.takes, s.chosenTakeId);
      if (playing) {
        seconds += playing.durationSec > 0 ? playing.durationSec : plannedSeconds(s);
        continue;
      }
      // The SAME rule the cost uses — see `plannedSeconds`.
      seconds += plannedSeconds(s);
      const c = estimateShotCredits(s);
      if (c === null) unknown++;
      else credits += c;
    }
    const runtime = seconds > 0
      ? (seconds >= 60
        ? `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
        : `${Math.round(seconds)}s`)
      : '';
    const bits = [`${shots.length} shot${shots.length === 1 ? '' : 's'}`];
    if (runtime) bits.push(runtime);
    bits.push(credits > 0 ? `~${Math.round(credits)} cr` : 'no gen cost');
    totalEl.textContent = bits.join(' · ');
    totalEl.title = unknown
      ? `${unknown} shot${unknown === 1 ? ' has' : 's have'} no model chosen yet, so ${unknown === 1 ? 'it is' : 'they are'} not in this figure. Approximate — the final cost depends on the length each model snaps to.`
      : 'Approximate — the final cost depends on the length each model snaps to.';
    totalEl.classList.toggle('is-partial', unknown > 0);
    totalEl.hidden = false;
  }

  /**
   * THE SEND BUTTON'S STATE, and each of the four says something the user needs.
   *
   * Hidden with no shots — a board being thought on has nothing to send, and a
   * disabled button on an empty canvas is a question with no answer.
   *
   * Once a project exists the label carries its NAME, because a board can be
   * sent more than once and "where did my shots go" is otherwise a real
   * question the banner alone does not answer at the moment of pressing.
   *
   * Busy is set by the PAGE, not here: the render-and-compile happens over
   * there, and a button that reset itself on a timer would go back to "Send to
   * editor" halfway through a render and invite a second press.
   */
  const sendBtn = bar.querySelector<HTMLButtonElement>('[data-act="send"]')!;
  const sendLabel = sendBtn.querySelector<HTMLElement>('[data-send-label]')!;
  let sentProject = '';

  /**
   * ── ONLY WHEN THERE IS A CUT TO MAKE (founder, 22 Oct 2026) ───────────────
   * It used to appear with the first shot, labelled "Make video": pressed on a
   * script with no clips it built an EMPTY timeline, and the name promised a
   * generated film it never makes (nothing is generated or charged here — the
   * guided video makes clips only after the shot board is approved). Now it
   * shows once a shot has a finished clip, says what it does — puts the clips
   * on a timeline in the video editor — and after that just opens that video.
   * Asking the agent does the same hand-over; this is the one-click way for a
   * person working by hand.
   */
  const shotsWithClips = () => readShots(board.std).filter(s => readyTakes(s.takes).length > 0).length;

  function syncSend() {
    sendBtn.hidden = !sentProject && shotsWithClips() === 0;
    if (sendBtn.hasAttribute('data-busy')) return;
    // Before a video exists: put the clips in the editor. After: open it —
    // board edits already flow there.
    sendLabel.textContent = sentProject ? 'Open video' : 'Edit in video editor';
    sendBtn.setAttribute('aria-label', sendLabel.textContent);
    sendBtn.title = sentProject
      ? 'Open the video this board made. Changes on the board reach it by themselves, '
        + 'in place — nothing you have cut is moved.'
      : 'Put the finished clips on a timeline in the video editor, in shot order, and open it. '
        + 'Nothing is generated or charged. The board stays yours to keep editing.';
  }

  /**
   * The page tells the board what it is doing, and the board draws it.
   *
   * One-way on purpose. The board cannot know whether a render is running, how
   * many graphics are left, or which project it landed in — all of that lives
   * where the network is.
   */
  const onParentMessage = (e: MessageEvent) => {
    const data = e.data as { type?: string; busy?: boolean; label?: string; projectId?: string };
    if (data?.type !== 'voidspace:board-send-state') return;
    if (data.busy) {
      sendBtn.setAttribute('data-busy', '1');
      sendLabel.textContent = data.label || 'Sending…';
      sendBtn.setAttribute('aria-label', sendLabel.textContent);
      sendBtn.title = 'Working — this renders your graphics on this computer first.';
    } else {
      sendBtn.removeAttribute('data-busy');
      if (typeof data.projectId === 'string' && data.projectId) sentProject = data.projectId;
      syncSend();
    }
  };
  window.addEventListener('message', onParentMessage);

  function addShot() {
    /**
     * NAMED FOR WHAT IT IS — a shot, not a scene.
     *
     * It read `SCENE 4 — untitled`, which was wrong twice. A scene belongs to
     * the SCREENPLAY and several shots share one, so minting a scene per card
     * asserted a structure nobody had written; and the card's own badge said
     * "SCENE 4" beside a pill saying which scene it actually covered, giving two
     * different numbers the same name.
     *
     * `— untitled` is gone with it. It was there to signal "rename me" and does
     * the opposite: it fills the field, so the placeholder ("Name this shot…")
     * never shows and the words have to be deleted before they can be replaced.
     * The number alone is a name a person is happy to keep or happy to type
     * over.
     */
    createShots(board.std, board.surfaceId, [`Shot ${shotCount() + 1}`]);
    requestAnimationFrame(() => fitBoard());
  }

  // ── Chrome that gets out of the way ───────────────────────────────────────
  // Both bars fade until the pointer reaches for them; see `chrome-autohide.ts`
  // for why proximity is measured rather than done with a CSS hover strip.
  const chrome = installChromeAutohide(container);

  /**
   * ── TWO REASONS TO KEEP THE CHROME UP, AND THEY MUST NOT FIGHT ────────────
   *
   * `reveal()` was the obvious call and it is the wrong one: it shows the bar
   * and immediately restarts the fade, so the button appeared and was gone
   * before it could be read — measured at opacity 0 nine hundred milliseconds
   * after selecting a document.
   *
   * Pinning is the honest state, and there are now two things that want it:
   * an EMPTY board (nothing for the chrome to be in the way of) and a SELECTED
   * DOCUMENT (there is an action for it, so the action must be visible). They
   * are set from different places, so the rule lives here once rather than
   * each caller overwriting the other's answer.
   */
  let docSelected = false;
  const applyPin = (): void => chrome.setPinned(!hasAnyContent() || docSelected);
  const fullscreen = installBoardFullscreen();

  const focusBtn = bar.querySelector<HTMLElement>('[data-act="focus"]')!;
  const stopFullscreenWatch = fullscreen.onChange((on) => {
    focusBtn.innerHTML = on ? ICONS.collapse : ICONS.expand;
    focusBtn.title = on
      ? 'Leave focus mode (Esc)'
      : 'Focus mode — fill the screen (Esc to leave)';
    focusBtn.setAttribute('aria-label', on ? 'Leave focus mode' : 'Focus mode — fill the screen');
    // Entering fullscreen is a deliberate "show me the work" gesture, so the
    // chrome should not be the first thing on screen. Leaving it is a return to
    // the page, where the bar is where the user last saw it.
    chrome.reveal();
  });

  /**
   * THE SPACEMOUSE BUTTON. The first click is where Chrome may ask to reach the
   * 3Dconnexion driver on this computer; after that the board connects by itself
   * and the button only shows that it has. The tooltip carries the credit the
   * SDK licence requires.
   */
  const mouseBtn = bar.querySelector<HTMLElement>('[data-act="space-mouse"]')!;
  const paintMouse = (on: boolean): void => {
    mouseBtn.toggleAttribute('data-on', on);
    mouseBtn.setAttribute('aria-pressed', String(on));
    mouseBtn.setAttribute('aria-label', on ? 'SpaceMouse connected' : 'Connect a SpaceMouse');
    mouseBtn.title = (on
      ? 'SpaceMouse connected — move the cap to pan, push or pull it to zoom.'
      : 'Connect a 3Dconnexion SpaceMouse. Chrome asks once to let the board reach its driver.')
      + `\n\n${SPACE_MOUSE_CREDIT}`;
  };
  paintMouse(false);
  const onMouseState = (e: Event) => paintMouse((e as CustomEvent<boolean>).detail);
  document.addEventListener(SPACE_MOUSE_EVENT, onMouseState);
  async function connectMouse(): Promise<void> {
    if (mouseBtn.hasAttribute('data-on')) return;
    const ok = await connectSpaceMouse();
    const { toast } = await import('./toast');
    if (ok) toast('SpaceMouse connected.', 'info');
    else toast('No SpaceMouse answered. It needs 3Dconnexion’s driver (3DxWare 10) running, and Chrome’s permission to reach it allowed.', 'error');
  }

  const onClick = (e: MouseEvent) => {
    const tpl = (e.target as HTMLElement).closest<HTMLElement>('[data-sheet-template]')?.dataset.sheetTemplate;
    if (tpl) {
      void (async () => {
        try {
          const [{ templateTab }, { createSheetPaced }, { requestOpenSheet }] = await Promise.all([
            import('../sheet/templates'), import('../sheet/ops'), import('../sheet/block'),
          ]);
          const t = templateTab(tpl as never);
          const { blockId } = await createSheetPaced(board.std, board.surfaceId, { title: t.title, tabs: [t.tab], at: { x: 0, y: 0 } });
          requestOpenSheet(container, blockId);
        } catch (err) {
          console.error('[board-ui] new sheet failed:', err);
        }
      })();
      return;
    }
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    switch (act) {
      // Only the empty state raises this now — the toolbar button is gone.
      case 'first-shot': addShot(); break;
      // A sheet: which kind is one more click, right here.
      case 'first-sheet': {
        const choices = empty.querySelector<HTMLElement>('[data-sheet-choices]');
        if (choices) choices.hidden = !choices.hidden;
        break;
      }
      case 'undo': board.store.undo(); break;
      case 'share': window.parent.postMessage({ type: 'voidspace:share-project' }, location.origin); break;
      case 'history': window.parent.postMessage({ type: 'voidspace:collaboration-history-open' }, location.origin); break;
      case 'redo': board.store.redo(); break;
      case 'fit': fitBoard(); break;
      case 'space-mouse': void connectMouse(); break;
      case 'zoom-out': zoomBoardBy(1 / 1.25); break;
      case 'zoom-in': zoomBoardBy(1.25); break;
      case 'zoom-reset': zoomBoardBy(1 / (gfx.viewport.zoom || 1)); break;
      // The index owns itself; the bar only raises the intent, as everywhere.
      case 'doc-index':
        container.dispatchEvent(new CustomEvent('voidspace-open-doc-index', { bubbles: true }));
        break;
      /**
       * A NEW, EMPTY DOCUMENT — the manual way in.
       *
       * It opens straight away with the name selected, because the first thing
       * anybody does with a new document is call it something, and a page that
       * opens with the caret in the body makes them go looking for where the
       * name lives.
       */
      case 'new-doc':
        void (async () => {
          try {
            const { placeMarkdownDocument } = await import('../document/note-io');
            // No coordinates: a new page joins the SHELF, beside the documents
            // already here. Handing it a reserved spot is what used to put it
            // wherever there happened to be room — see document/layout.ts.
            const { noteId } = await placeMarkdownDocument(
              board,
              '# Untitled document\n\n',
              { width: 800 },
            );
            // The overlay focuses its own name field — see requestOpenDocument.
            requestOpenDocument(noteId, { focusName: true });
          } catch (err) {
            console.error('[board-ui] new document failed:', err);
          }
        })();
        break;
      case 'focus': void fullscreen.toggle(); break;
      // The overlay owns itself; the bar only raises the intent.
      case 'document':
        container.dispatchEvent(new CustomEvent('voidspace-open-document', { bubbles: true }));
        break;
      // Same arrangement: the bar raises the intent, the overlay owns itself.
      // A screenplay and a document open the same way from the same button;
      // only the overlay that answers differs.
      case 'table-to-sheet': {
        const noteId = tableBtn.dataset.noteId ?? '';
        void (async () => {
          try {
            const [{ documentTables, readDocumentTable }, { tableToTab }, { createSheetPaced }, { requestOpenSheet }, { listDocuments }] = await Promise.all([
              import('../sheet/rpc'), import('../sheet/import'), import('../sheet/ops'), import('../sheet/block'), import('../document/sections'),
            ]);
            const tables = documentTables(board, noteId);
            if (!tables.length) return;
            const docTitle = listDocuments(board).find(d => d.noteId === noteId)?.title || 'Table';
            const tabs = tables.map((t, i) => tableToTab(tables.length > 1 ? `Table ${i + 1}` : 'Table', readDocumentTable(board, t.tableId) ?? []));
            const { blockId } = await createSheetPaced(board.std, board.surfaceId, { title: docTitle, tabs });
            requestOpenSheet(container, blockId);
          } catch (err) {
            const { toast } = await import('./toast');
            toast((err as Error)?.message ?? 'That table could not be made into a sheet.', 'error');
          }
        })();
        break;
      }
      case 'copy-block-link': {
        const id = openDocBtn.dataset.noteId || (openDocBtn.dataset.kind === 'screenplay'
          ? board.store.getBlocksByFlavour('voidspace:screenplay')[0]?.id ?? '' : '');
        if (id) void copyBlockLink(id);
        break;
      }
      case 'open-note-doc':
        if (openDocBtn.dataset.kind === 'sheet') {
          container.dispatchEvent(new CustomEvent('voidspace-open-sheet', { bubbles: true, detail: { blockId: openDocBtn.dataset.noteId } }));
        } else if (openDocBtn.dataset.kind === 'screenplay') {
          container.dispatchEvent(new CustomEvent('voidspace-open-screenplay', { bubbles: true }));
        } else {
          requestOpenDocument(openDocBtn.dataset.noteId ?? '');
        }
        break;
      /**
       * The card raises intent; the PAGE owns the network.
       *
       * Same split as Generate on a shot card, and it has to be: an iframe has
       * no credentials and no credit balance, and compiling renders the
       * graphics and writes a project. The board's only job is to say that the
       * user asked.
       */
      case 'send':
        if (sendBtn.hasAttribute('data-busy')) return;
        window.parent?.postMessage({ type: 'voidspace:board-send' }, '*');
        break;
    }
  };
  empty.addEventListener('click', onClick);
  bar.addEventListener('click', onClick);

  /**
   * Keep the chrome honest.
   *
   * Driven by `blockUpdated` rather than a timer so it reacts to the AGENT's
   * edits too — the empty state must disappear the moment the agent drafts a
   * storyboard, not a second later.
   */
  /**
   * Hide the empty state as soon as there is ANY content, not just shots.
   *
   * It was gated on `shotCount > 0`, so a user who dropped reference images
   * before creating a shot — which is step 2 of the real flow (§24) — kept a
   * card sitting in the middle of the canvas. Its inner card takes pointer
   * events, so it silently swallowed clicks on anything beneath it: the
   * "selection doesn't work / no feedback" report.
   */
  function hasAnyContent(): boolean {
    if (shotCount() > 0) return true;
    const surface = board.store.getBlock(board.surfaceId)?.model;
    if ((surface?.children.length ?? 0) > 0) return true;
    /**
     * DRAWING IS CONTENT TOO — and it is not a child.
     *
     * `children` holds BLOCKS parented to the surface. Everything drawn on the
     * canvas — brush strokes, shapes, connectors, canvas text, mind maps — is a
     * canvas ELEMENT, kept in the surface's `elements` map instead, so a board
     * someone had been drawing on for ten minutes still read as empty. The card
     * takes pointer events, so it sat in the middle of the canvas swallowing
     * every click and stroke that landed on it: the same failure the note above
     * describes for dropped images, in the one place a pen user starts.
     */
    if (((surface as { elementModels?: unknown[] } | undefined)?.elementModels?.length ?? 0) > 0) return true;
    // Root-level blocks are notes/images/text placed on the canvas.
    return (board.store.root?.children.length ?? 0) > 1;
  }

  /**
   * Once there is content the empty state is gone for good, so stop looking.
   *
   * `blockUpdated` fires on every pointermove of a drag; `hasAnyContent` walks
   * the surface's children each time. Cheap individually, wasteful thousands of
   * times a gesture, and it can only ever return true again after a delete —
   * which re-arms it below.
   */
  let hidden = false;
  function sync() {
    const has = hasAnyContent();
    if (has && hidden) return;
    hidden = has;
    empty.classList.toggle('is-hidden', has);
    // An empty board has nothing to look at, so there is nothing for the
    // chrome to be in the way OF — and hiding the toolbar behind a hover is
    // how a first-time user concludes the board cannot do anything.
    applyPin();
  }
  /**
   * The total is derived from every shot, so recomputing it on every
   * `blockUpdated` would walk the whole board on each pointermove of a drag.
   * Coalesced to one frame — the number is glanced at, not watched.
   */
  let totalQueued = false;
  function queueTotal() {
    if (totalQueued) return;
    totalQueued = true;
    requestAnimationFrame(() => { totalQueued = false; syncTotal(); syncSend(); });
  }

  /**
   * Tell the user what a selection of references is good for.
   *
   * Counts only MEDIA, because "3 selected" is not the point — "you can ask for
   * a new one made from these" is, and that is only true of pictures and clips.
   * A note and a shape selected together get no hint, correctly.
   */
  const selEl = bar.querySelector<HTMLElement>('[data-sel]')!;
  const openDocBtn = bar.querySelector<HTMLElement>('[data-act="open-note-doc"]')!;
  const openLabel = openDocBtn.querySelector<HTMLElement>('[data-open-label]')!;
  const tableBtn = bar.querySelector<HTMLElement>('[data-act="table-to-sheet"]')!;
  const linkBtn = bar.querySelector<HTMLElement>('[data-act="copy-block-link"]')!;
  /**
   * Which notes are documents, recomputed per selection change.
   *
   * Cheap — `listDocuments` walks the page's children and counts words — and a
   * selection change is a human gesture, not a render loop. Imported lazily so
   * a board nobody writes on does not pay for the document code.
   */
  let docIds = new Set<string>();
  let listDocs: ((b: MountedBoard) => { noteId: string }[]) | null = null;
  void import('../document/sections').then((m) => { listDocs = m.listDocuments; });
  const documentIds = (): Set<string> => {
    if (listDocs) docIds = new Set(listDocs(board).map((d) => d.noteId));
    return docIds;
  };
  const gfx = board.std.get(GfxControllerIdentifier);
  const selectionSub = gfx.selection.slots.updated.subscribe(() => {
    const ids = gfx.selection.selectedIds;

    /**
     * A single DOCUMENT is the one selection this offers to open: two have no
     * single document to be, and a shape is not prose.
     *
     * ── A NOTE IS NOT AUTOMATICALLY A DOCUMENT ────────────────────────────────
     * It used to be: any single `affine:note` lit this button up, including an
     * empty sticky someone had just dropped. Pressing it then opened a
     * full-screen document view over nothing — a blank page, no title, no
     * content — which reads exactly like the feature being broken. Asking
     * `listDocuments` instead means the button appears only where there is
     * something to open, which is also the honest answer to "is this note a
     * document": it is, once it has words in it.
     *
     * Selecting a document is a deliberate act, and showing what you can do
     * with it is the answer to it — see `applyPin`.
     */
    const soleFlavour = ids.length === 1 ? board.store.getBlock(ids[0]!)?.flavour : undefined;
    const soleNote = soleFlavour === 'affine:note' && documentIds().has(ids[0]!)
      ? ids[0]!
      : null;
    /**
     * THE SCREENPLAY OPENS THE SAME WAY. It had its own Focus button in a
     * header strip on the card, and a document had this one — two ways to do
     * one thing, depending on which kind of page you had clicked. The strip
     * is gone; selecting either offers the same action in the same place.
     */
    const soleScript = soleFlavour === 'voidspace:screenplay';
    const soleSheet = soleFlavour === 'voidspace:sheet' ? ids[0]! : null;
    openDocBtn.hidden = !soleNote && !soleScript && !soleSheet;
    openDocBtn.dataset.noteId = soleNote ?? soleSheet ?? '';
    openDocBtn.dataset.kind = soleSheet ? 'sheet' : soleScript ? 'screenplay' : 'note';
    openLabel.textContent = soleSheet ? 'Open sheet' : 'Open in focus';
    openDocBtn.setAttribute('aria-label', openLabel.textContent);
    linkBtn.hidden = openDocBtn.hidden;
    // A document holding a table can become a sheet.
    const hasTable = !!soleNote && board.store.getBlocksByFlavour('affine:table').some(t => {
      let p = board.store.getParent(t.id);
      while (p && p.flavour !== 'affine:note') p = board.store.getParent(p.id);
      return p?.id === soleNote;
    });
    tableBtn.hidden = !hasTable;
    tableBtn.dataset.noteId = soleNote ?? '';
    docSelected = !!soleNote || soleScript || !!soleSheet;
    applyPin();

    const media = ids.filter(id => {
      const flavour = board.store.getBlock(id)?.flavour;
      return flavour === 'affine:image' || flavour === 'affine:attachment';
    });
    if (media.length < 1) { selEl.hidden = true; return; }
    selEl.textContent = media.length === 1
      ? '1 reference selected — ask the agent to generate from it'
      : `${media.length} references selected — ask the agent to generate from them`;
    selEl.hidden = false;
  });

  // The zoom readout in the bar follows the viewport, whoever moved it.
  const zoomEl = bar.querySelector<HTMLElement>('[data-zoom]')!;
  const showZoom = () => {
    const z = gfx.viewport?.zoom;
    if (typeof z === 'number' && z > 0) zoomEl.textContent = `${Math.round(z * 100)}%`;
  };
  showZoom();
  const zoomSub = (gfx.viewport as unknown as {
    viewportUpdated?: { subscribe(fn: () => void): { unsubscribe(): void } };
  })?.viewportUpdated?.subscribe(showZoom);
  // AFFiNE's toolbar buttons carry a tooltip but no accessible name.
  const stopLabels = installToolbarLabels(container);

  const sub = board.store.slots.blockUpdated.subscribe(e => {
    // Re-arm on a delete: the board can become empty again.
    if ((e as { type?: string })?.type === 'delete') hidden = false;
    sync();
    queueTotal();
  });
  sync();
  syncTotal();
  // AND THE SEND BUTTON, at mount, not only when something changes.
  //
  // It ships `hidden` in the markup — a board being thought on has nothing to
  // send — and `syncSend` is what reveals it once there are shots. Reached only
  // through `queueTotal` it would stay invisible on a board that OPENS with
  // shots and is then left alone, which is every board somebody comes back to:
  // the way out of the surface would appear only after an unrelated edit.
  /**
   * ── DOUBLE-CLICK OPENS IT, LIKE A SHEET (founder, 22 Oct 2026) ───────────
   * A sheet opened full size on a double-click; a document or the screenplay
   * needed select → "Open in focus". One gesture now opens every page-like
   * widget: a document (Word, PDF, markdown — a note with words in it) or the
   * screenplay. Capture phase, so it wins over in-place editing; never while a
   * focus mode is already open, where a double-click selects a word as usual.
   * An empty sticky note keeps its double-click-to-type.
   */
  const onWidgetDblClick = (e: MouseEvent, target: EventTarget | null = e.target) => {
    if (e.button !== 0 || document.documentElement.dataset.focusMode) return;
    const t = target as HTMLElement | null;
    if (t?.closest('input, textarea, button, [data-act]')) return;
    const script = t?.closest<HTMLElement>('voidspace-screenplay');
    if (script) {
      e.preventDefault(); e.stopPropagation();
      container.dispatchEvent(new CustomEvent('voidspace-open-screenplay', { bubbles: true }));
      return;
    }
    const note = t?.closest<HTMLElement>('affine-edgeless-note[data-block-id]');
    const id = note?.dataset.blockId ?? '';
    if (!id || !documentIds().has(id)) return;
    e.preventDefault(); e.stopPropagation();
    // Drop the word the first click may have selected inside the note.
    document.getSelection()?.removeAllRanges();
    // Opened where it was clicked: reading, you double-click the word you
    // want to change, and the page must not jump to its top (founder, 4 Nov 2026).
    requestOpenDocument(id, { at: { x: e.clientX, y: e.clientY } });
  };
  document.addEventListener('dblclick', onWidgetDblClick, true);

  /**
   * A DOUBLE TAP, measured here. iOS Safari does not reliably turn two taps
   * into a `dblclick`, so on an iPhone a double-tap on a document could do
   * nothing at all. Two touch-ups within 350 ms and 30 px of each other open
   * it the same way; the `focusMode` check stops the dblclick that may follow
   * from opening it twice.
   */
  let lastTap: { t: number; x: number; y: number } | null = null;
  const onTouchUp = (e: PointerEvent) => {
    if (e.pointerType !== 'touch' || !e.isPrimary) return;
    const now = performance.now();
    const prev = lastTap;
    lastTap = { t: now, x: e.clientX, y: e.clientY };
    if (!prev || now - prev.t > 350 || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 30) return;
    lastTap = null;
    onWidgetDblClick(new MouseEvent('dblclick', { clientX: e.clientX, clientY: e.clientY, button: 0 }), e.target);
  };
  document.addEventListener('pointerup', onTouchUp, true);

  syncSend();
  // The catalogue arrives after paint, and no model means no price — so the
  // first total would read "no gen cost" for a board full of clips until
  // something else happened to change.
  const stopModels = onModelCatalogue(() => queueTotal());

  return () => {
    sub.unsubscribe?.();
    selectionSub.unsubscribe?.();
    zoomSub?.unsubscribe?.();
    stopLabels();
    document.removeEventListener('dblclick', onWidgetDblClick, true);
    document.removeEventListener('pointerup', onTouchUp, true);
    stopModels();
    stopFullscreenWatch();
    document.removeEventListener(SPACE_MOUSE_EVENT, onMouseState);
    window.removeEventListener('message', onParentMessage);
    fullscreen.destroy();
    chrome.destroy();
    empty.remove();
    bar.remove();
  };
}
