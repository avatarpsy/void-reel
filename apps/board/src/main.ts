/**
 * Browser entry for the board SPA.
 *
 * Mirrors how apps/web and apps/image boot: read configuration from the query
 * string the parent Nuxt page put there, mount, then talk to the parent only
 * over postMessage. The board never reaches into the parent DOM and the parent
 * never reaches into ours — the iframe boundary is the contract.
 *
 * Query params (set by pages/ai/board.vue):
 *   board  — board id; also the Y.Doc guid and the IndexedDB database name
 *   theme  — 'light' | 'dark'; thereafter the parent sends voidspace:board-theme
 */
import './theme/voidspace.css';
// The screenplay's PAGE — one stylesheet for the canvas sheet, focus mode and
// the editor both of them are. Global rather than in the block's Lit styles,
// which BlockSuite removes whenever the canvas culls the block.
import './theme/screenplay-page.css';
// Its own file, not an appendix to the theme: it carries a `@media print` block
// that has to be read as one piece to be maintainable, and it is the only place
// in the app that reasons in inches.
import './theme/screenplay-focus.css';
import './theme/shots-page.css';
// AFTER the screenplay's, and dependent on it: the overlay shell and the whole
// print unwrapping are shared, and only the typography differs.
import './theme/document-view.css';
// Sheets: the grid, the phone cards and the canvas card. Global for the same
// reason as the screenplay page — culled blocks lose their Lit styles.
import './theme/sheet.css';

import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { defaultApiBase, installStorageFullWatch, setBlockTokenProvider, installSharePreparation } from '@openreel/asset-browser';

import { mountBoard, type MountedBoard } from './blocksuite/editor';
import { repairBoardRoots } from './blocksuite/repair-roots';
import { installFrameTitleScale } from './ui/frame-title-scale';
import * as shots from './shot/shots';
import * as boardMeta from './board/board-meta';
import { installCloudSync } from './board/cloud-sync';
import { installSharedSync } from './board/shared-sync';
import { installParentAuth, getParentToken } from './board/parent-auth';
import { installBoardRpc, getBoardRev } from './agent/rpc';
import { installScreenplayFocus } from './ui/screenplay-focus';
import { installShotsPage, shotsPageFits, type ShotsPage } from './ui/shots-page';
import { installMediaPage, type MediaPage } from './ui/media-page';
import { installDocumentView } from './ui/document-view';
import { installDocumentFocus } from './ui/document-focus';
import { installDocumentDrop } from './document/import-drop';
import { installDocumentTags } from './document/tags';
import { installDocumentIndex } from './document/index-panel';
import { installBoardUi } from './ui/board-ui';
import { installMediaStorage } from './ui/media-storage';
import { installAssetPanel } from './ui/asset-panel';
import { installMediaInspector } from './ui/media-inspector';
import { drawn, installBesideChat } from './ui/beside-chat';
import { installCanvasMenu } from './ui/canvas-menu';
import { installPendingMedia } from './ui/pending-media';
import { migrateOldHomes } from './board/homes';
import { installSpacePan } from './ui/space-pan';
import { installTouchGestures } from './ui/touch-gestures';
import { installSpaceMouse } from './ui/space-mouse';
import { installCanvasFocus } from './ui/canvas-focus';
import { installHistoryKeys } from './ui/history-keys';
import { installPen } from './ui/pen';
import { installSpine } from './ui/spine';
import { installAgentTouch } from './ui/agent-touch';
import { installToasts, toast } from './ui/toast';
import { installSaveStatus } from './ui/save-status';
import { installViewportAnchor, installPaneShift, fitBoard, focusOnBounds } from './ui/viewport';
import { installSheetFocus, type SheetFocus } from './sheet/focus';
import { setSheetPacer, SheetError } from './sheet/ops';
import { installSheetDrop } from './sheet/drop';
import { setSharedOwnerBoard } from './sheet/activity';
import { installPostSync } from './sheet/post-sync';
import { installGrowGuard } from './board/grow-guard';
import { setShareContext } from './ui/copy-link';
import { installMovedBanner, openSharedBoard, MOVED_REFUSAL } from './ui/shared-moved';
import { checkSharedBlocks } from './ui/board-capacity';

/** Replace the boot overlay with a message the user can act on. Reachable before
 *  any chrome exists, so it writes into the overlay rather than a toast. */
function showBootError(message: string): void {
  const el = document.getElementById('board-boot');
  if (el) {
    el.removeAttribute('hidden');
    el.textContent = message;
  }
  drawn();
}

installBesideChat();
const params = new URLSearchParams(location.search);
const sharedId = params.get('shared');
const boardId = sharedId || params.get('board') || 'scratch';
const initialTheme = params.get('theme') === 'light' ? 'light' : 'dark';

document.documentElement.dataset.theme = initialTheme;

/**
 * Force theme-derived colours to recompute after a live theme switch.
 *
 * BlockSuite's `ThemeService.theme` getter is `theme$.peek()` — an explicitly
 * NON-reactive read. So components that colour themselves from it (the frame
 * title chip is the one that matters to us: it derives its background and text
 * colour from the frame's `background` prop resolved against the current theme)
 * never re-render when the theme changes. They are correct on a fresh mount and
 * stale on a toggle, which is exactly the kind of glitch that makes a canvas
 * feel broken.
 *
 * Nudging the elements is enough — their `colors` getter re-reads the service on
 * the next render. `requestUpdate()` on the WIDGET does not work: the widget's
 * template is unchanged, so Lit re-renders nothing; the title element inside its
 * shadow root is what has to update.
 */
function repaintThemedElements(): void {
  document.querySelectorAll('affine-frame-title-widget').forEach(widget => {
    widget.shadowRoot
      ?.querySelectorAll('affine-frame-title')
      .forEach(title => (title as unknown as { requestUpdate?: () => void }).requestUpdate?.());
  });
}

/**
 * Hydrate from IndexedDB BEFORE mounting.
 *
 * Mounting first and letting persistence catch up makes the user watch their
 * board pop in a frame later — and worse, `doc.load()` would see an empty tree
 * and seed a SECOND page/surface on top of the restored one. `whenSynced` is
 * what makes the seed idempotent in practice.
 */
async function boot(): Promise<void> {
  // BEFORE anything asks for a blob. Media on the canvas are Library references,
  // so the very first thing a restored board does is fetch them — and that needs
  // a token. Starting the listener here also catches the token the parent PUSHES
  // on iframe load, which is what closes the startup race for good.
  installParentAuth();
  /**
   * Tell the shared block preview how THIS app gets a token.
   *
   * The renderer moved into `@openreel/asset-browser` so the video editor could
   * use it too, and the one thing it cannot know is where the credentials live.
   * The board has none of its own — it asks the parent page. See the package's
   * `auth.ts`.
   */
  setBlockTokenProvider(() => getParentToken());
  // Storage full on a generation → the host's "Your storage is full" sheet.
  installStorageFullWatch();

  const ydoc = new Y.Doc({ guid: boardId });
  const persistence = sharedId ? null : new IndexeddbPersistence(`voidspace-board-${boardId}`, ydoc);
  // IndexedDB can remain locked briefly after a crashed/reloaded editor tab.
  // Do not leave the user on an indefinite “Opening board…” screen: the cloud
  // pull below still protects an empty document from being seeded or saved over
  // a real board, and a delayed local restore will merge through Yjs normally.
  const hydrated = await Promise.race([
    (persistence?.whenSynced || Promise.resolve()).then(() => true),
    new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 10_000)),
  ]);
  if (!hydrated) {
    showBootError('Local storage is still busy. Close other copies of this board and reload. Your saved board has not been replaced.');
    return;
  }

  const root = document.getElementById('board-root');
  if (!root) throw new Error('#board-root missing from index.html');

  const cloud = sharedId ? installSharedSync(sharedId, ydoc) : installCloudSync({
    boardId,
    doc: ydoc,
    apiBase: defaultApiBase(),
    shotCount: () => shots.readShots(board.std).length,
    // Shared from somewhere else: this copy can no longer save (ui/shared-moved.ts).
    onMoved: (projectUrl, leftBehind) => onBoardMoved(projectUrl, leftBehind),
  });
  let movedHost: HTMLElement | null = null;
  let movedLeftBehind = false;
  function onBoardMoved(projectUrl: string, leftBehind: boolean): void {
    movedLeftBehind = leftBehind;
    if (!leftBehind) openSharedBoard(projectUrl);
    if (movedHost) installMovedBanner(movedHost, projectUrl, leftBehind, downloadLocalCopy);
  }
  function downloadLocalCopy(): void {
    const url = URL.createObjectURL(new Blob([Y.encodeStateAsUpdate(ydoc) as BlobPart], { type: 'application/octet-stream' }));
    const link = document.createElement('a'); link.href = url; link.download = 'board-local-copy.ydoc'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * A BOARD THIS DEVICE HAS NEVER SEEN MUST WAIT FOR THE CLOUD.
   *
   * Two things go wrong otherwise, and both are silent:
   *
   *  • Seeding first and merging second gives the document TWO page/surface
   *    roots — the local seed and the remote one — because a CRDT merge keeps
   *    both. The canvas then renders one of them and the user's work is in the
   *    other.
   *  • If the pull FAILS on a device with nothing local, seeding anyway produces
   *    a blank board that looks legitimate, and the next autosave overwrites the
   *    real one in Storage. That is data loss caused by a dropped request.
   *
   * So: an empty local doc waits, and a pull that FAILED refuses to open rather
   * than inventing an empty canvas. A doc we already have opens instantly and
   * merges in the background, which is the common case.
   *
   * A FAILED PULL WITH LOCAL CONTENT OPENS, AND KEEPS TRYING. `cloud-sync`
   * retries the read in the background (1 s … 30 s), keeps every edit in
   * IndexedDB meanwhile, shows "Not saved yet" (ui/save-status.ts), and once the
   * read succeeds merges the cloud INTO the local doc and saves the union. Local
   * work the cloud lacks is never discarded: a successful pull also saves it
   * straight away instead of waiting for the next edit.
   *
   * SIGNED OUT IS NOT A FAILURE. There is no cloud board for an anonymous user,
   * so there is nothing to lose and nothing to wait for — the canvas opens and
   * runs from IndexedDB. (`cloud-sync` separately refuses to SAVE a board it
   * never managed to read, so signing in later cannot push this blank document
   * over a real one.) Treating that case as an error is what made the board
   * unopenable outside the signed-in Nuxt page.
   */
  const emptyLocally = ydoc.getMap('blocks').size === 0;
  {
    const result = await cloud.pull();
    if (emptyLocally && result === 'signedOut' && boardId !== 'scratch') {
      cloud.stop();
      showBootError('Sign in to open this saved board, then reload. No empty replacement has been created.');
      return;
    }
    if (emptyLocally && result === 'failed') {
      cloud.stop();
      showBootError(
        'Couldn’t load this board. Check your connection and reload — nothing has been lost.',
      );
      return;
    }
  }

  repairBoardRoots(ydoc);

  const board: MountedBoard = mountBoard({ boardId, container: root, ydoc });
  if (!sharedId) installSharePreparation(async () => {
    const native = board.workspace.blobSource.native;
    // Files the person kept in this browser (or never answered for) are not
    // uploaded behind their back to make the share work: they stay out, and
    // the person is told which and how to include them.
    if (native) {
      const { skipped } = await native.prepareForSharing();
      if (skipped.length) {
        toast(`${skipped.length > 1 ? `${skipped.length} files are` : '1 file is'} kept in this browser only, so people you share with will not see ${skipped.length > 1 ? 'them' : 'it'}. To include ${skipped.length > 1 ? 'them' : 'it'}: Files, then "Upload to Voidspace".`, 'info');
      }
    }
    await cloud.flush(); return { kind: 'board', sourceId: boardId };
  });

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.origin !== location.origin || e.source !== window.parent) return;
    const data = e.data as { type?: string; mode?: string; theme?: string } | null;
    if (data?.type !== 'voidspace:theme' && data?.type !== 'voidspace:board-theme') return;
    const next = data.mode ?? data.theme;
    document.documentElement.dataset.theme = next === 'light' ? 'light' : 'dark';
    repaintThemedElements();
  });
  if (sharedId) {
    document.documentElement.dataset.collaborationRole = (cloud as ReturnType<typeof installSharedSync>).metadata?.role;
    const readOnly = (cloud as ReturnType<typeof installSharedSync>).metadata?.role === 'viewer';

    board.store.readonly = readOnly;
    // The owner of a shared board still owns its season plan and calendar:
    // the sheet's Activity columns and actions talk about their own board.
    {
      const meta = (cloud as ReturnType<typeof installSharedSync>).metadata;
      if (meta?.role === 'owner' && meta.sourceId) setSharedOwnerBoard(meta.sourceId);
      // "Copy link" on a shared board copies the project link, which everyone it is shared with can open.
      setShareContext({ projectId: sharedId, metadata: meta as never });
    }
    // A shared board holds at most 20,000 blocks; say so before it gets there.
    {
      const blocks = ydoc.getMap('blocks');
      let timer: ReturnType<typeof setTimeout> | null = null;
      const check = () => { timer = null; checkSharedBlocks(blocks.size); };
      check();
      blocks.observe(() => { if (!timer) timer = setTimeout(check, 2000); });
    }
    window.addEventListener('collaboration-role', event => {
      const nextReadOnly = (event as CustomEvent).detail === 'viewer';
      // A viewer has no editing chrome or draft persistence. Mount those only
      // after reopening under the newly granted permission.
      if (readOnly && !nextReadOnly) { location.reload(); return; }
      board.store.readonly = nextReadOnly;
      root.inert = nextReadOnly && !readOnly;
    });
    if (readOnly) {
      document.getElementById('board-boot')?.setAttribute('hidden', '');
      installSpacePan(board, root); installTouchGestures(board, root); installSpaceMouse(board); installViewportAnchor(root); installFrameTitleScale(board.std);
      // A viewer can still open a sheet full size — read only.
      installToasts(root);
      const viewerSheets = installSheetFocus(board, root, { makeCards: () => {} });
      // And READ a document full size: a client reviewing on a phone saw 3px
      // text and nothing a tap could open (18 Dec 2026). The same reader the
      // owner has, view only: Back, Copy link, Download.
      installDocumentFocus(board, root);
      const viewerShots = installShotsPage(board, root);
      const viewerMedia = installMediaPage(board, root);
      installViewerTapToRead(board);
      installLinkHandling(board, { sheets: viewerSheets, documents: true, shots: viewerShots, media: viewerMedia });
      // The work, framed, before anything else: not a corner of empty canvas.
      requestAnimationFrame(() => requestAnimationFrame(() => fitBoard({ smooth: false, tight: true })));
      openDeepLink(board, { sheets: viewerSheets, documents: true, shots: viewerShots, media: viewerMedia });
      return;
    }
  }

  document.getElementById('board-boot')?.setAttribute('hidden', '');

  /**
   * Old boards said "SCENE 1 — untitled" on a card whose badge says SHOT 1.
   * Rewritten once, here, because the title is carried into compile — see
   * `normaliseShotTitles` for why touching stored text is justified in this one
   * case. Runs before the cloud pull so a merge cannot resurrect the old string
   * unnoticed; anything the pull brings in is normalised on the next open.
   */
  /**
   * FRAME TITLES SCALE WITH THE VIEWPORT.
   *
   * BlockSuite pins them at a constant screen size, so at fit-zoom a title is
   * proportionally three times too big and sits on whatever is above it. See
   * ui/frame-title-scale.ts — spacing cannot fix it, because the overlap is a
   * function of zoom and the spacing is fixed in model space.
   */
  installFrameTitleScale(board.std);

  if (!sharedId) shots.normaliseShotTitles(board.std);

  /**
   * AND LAY THE BOARD OUT AS THE FILM IT IS.
   *
   * Every board made before the grid existed is one long horizontal strip; this
   * is what turns it into acts, sequences and scenes the first time it opens.
   * On a board already in the grid it writes nothing — `relayoutShots` compares
   * each card's box and skips the ones that are already right — so it is free on
   * every open after the first.
   *
   * After `normaliseShotTitles` and before the chrome, so the spine draws once,
   * against the final geometry, rather than drawing the old strip and jumping.
   */
  // Old boards: the screenplay moves left to make room for the scene shelves,
  // once, only when it is still where the board first put it (`board/homes.ts`).
  if (!sharedId) { try { migrateOldHomes(board.std); } catch { /* layout is never fatal */ } }
  if (!sharedId) shots.relayoutShots(board.std, shots.readShots(board.std).map(s => s.id));

  // A note that grows (a document being written) pushes what sits under it
  // down rather than ending up beneath it. See board/grow-guard.ts.
  installGrowGuard(board.std);

  // Already-known board: merge whatever another device did, without making the
  // user wait for it.
  // Cloud state is merged before mounting. A late root merge leaves gfx bound
  // to a different surface from the visible page and breaks drop/paste.

  /** Assigned by the chrome install below; read lazily by the RPC — see the
   *  note on `BoardRpcOptions.screenplay`. */
  let screenplay: ReturnType<typeof installScreenplayFocus> | null = null;
  /** Same lazy-getter arrangement, and for the same reason. */
  let documentView: ReturnType<typeof installDocumentView> | null = null;
  let documentFocus: ReturnType<typeof installDocumentFocus> | null = null;

  /**
   * A shared board saves through /changes, which refuses anything over 700 KB
   * (and a 413 stops syncing for good) — so big sheet writes go in chunks with a
   * save after each. See `setSheetPacer` in sheet/ops.ts.
   */
  setSheetPacer({ shared: !!sharedId, flush: () => cloud.flush() });
  // A calendar row's Status and Post link follow its post (scheduled, posted,
  // cancelled). Owner only — see sheet/post-sync.ts.
  installPostSync(board.std);
  let sheets: SheetFocus | null = null;

  // Changes from the server light up on a person's own board. On a shared one they are other people's.
  const touch = installAgentTouch(board, root, { remote: !sharedId });

  installBoardRpc(board, {
    touch: () => touch,
    sheets: () => sheets,
    flushCloud: () => cloud.flush(),
    // Every agent edit waits (bounded) for its save and reports `saved`.
    settleCloud: (ms: number) => cloud.settle ? cloud.settle(ms) : cloud.flush().then(() => true, () => false),
    // A board that moved to its shared project answers every agent call with
    // an error: an edit here could never save, a read here may be stale.
    refusal: () => (cloud.movedTo?.() ? MOVED_REFUSAL : null),
    screenplay: () => screenplay,
    document: () => documentView,
    documentFocus: () => documentFocus,
    pending: () => pending,
  });

  /**
   * Stop the BROWSER zooming the page on ctrl/⌘+wheel — nothing else.
   *
   * BlockSuite owns canvas zoom (`edgeless-root-block._initWheelEvent`: zoom on
   * `isTouchPadPinchEvent`, pan otherwise, shift+wheel = horizontal on Windows)
   * and calls preventDefault itself for events that REACH it. Events over our
   * own chrome — the asset panel, the toolbars — never reach it, and the browser
   * then zooms the whole app.
   *
   * BUBBLE phase, not capture. An earlier build used `capture: true`, which ran
   * before BlockSuite's dispatcher and stopped canvas zoom working at all. On
   * the bubble phase their handler goes first and this only catches what escaped.
   */
  window.addEventListener(
    'wheel',
    e => { if (e.ctrlKey || e.metaKey) e.preventDefault(); },
    { passive: false },
  );

  // Canvas zoom/pan itself is BlockSuite's — see above.
  //
  // `edgeless-root-block._initWheelEvent` already calls `preventDefault()`,
  // zooms on `isTouchPadPinchEvent` (which is ctrl/⌘+wheel) and pans otherwise,
  // with `IS_WINDOWS && shiftKey` giving horizontal scroll. An earlier build
  // added a capture-phase `preventDefault` here to stop the browser zooming the
  // page; it was redundant AND harmful — running before their dispatcher, it
  // made ctrl+scroll stop zooming the canvas at all.
  //
  // Same lesson as the inline specs and `addImages`: check for the native
  // handler before writing one.
  /**
   * Chrome is a SIBLING of the editor, never a descendant of it.
   *
   * It used to be appended INSIDE `.affine-edgeless-viewport`, which is the
   * element `ViewportElementExtension` registers as THE viewport. Putting our
   * panel and toolbars in there made them part of the editor's own event and
   * layout region, and that single mistake produced a family of glitches:
   *
   *   • Space-pan "randomly" stopped. `UIEventDispatcher` deactivates when the
   *     active element is outside its host (`_isActiveElementOutsideHost`), so
   *     focusing our search box or a tile button silently switched keyboard
   *     handling off — space stopped panning until you clicked the canvas again.
   *   • Clicks on canvas items felt dead or needed a second try: pointer events
   *     that began in our chrome were still inside the viewport the dispatcher
   *     hit-tests against.
   *
   * `#board-root` has the same bounds as the viewport it contains, so absolutely
   * positioned chrome lands in exactly the same place — with none of the above.
   */
  const chromeHost = root;
  // The film's structure, drawn UNDER the cards — see ui/spine.ts. Installed
  // before the rest of the chrome so it prepends beneath it.
  installSpine(board, chromeHost);
  installToasts(chromeHost);
  // Moved before the board finished mounting: cover it now.
  movedHost = chromeHost;
  { const moved = cloud.movedTo?.(); if (moved) installMovedBanner(chromeHost, moved, movedLeftBehind, downloadLocalCopy); }
  // "Not saved yet — retrying…" whenever the board is not saving. A shared
  // board reports through the host page's own notice instead.
  if (!sharedId) installSaveStatus(chromeHost, cloud);
  installBoardUi(board, chromeHost);
  installMediaStorage(board, root, chromeHost);
  installAssetPanel(board, chromeHost);
  installMediaInspector(board, chromeHost);
  // Hold space and drag to pan — a gesture every other canvas tool has and
  // BlockSuite does not implement at all. See space-pan.ts.
  installSpacePan(board, chromeHost);
  // A finger pans, two fingers pan and pinch. BlockSuite's own touch handling
  // marquees on one finger and jumps on two. See touch-gestures.ts.
  installTouchGestures(board, chromeHost);
  // Pan and zoom with a 3Dconnexion SpaceMouse, through its own driver.
  installSpaceMouse(board);

  // The keyboard half of pen work. Lifting the pen off the tablet fires
  // `pointerleave` on the editor host, which is how BlockSuite decides its
  // dispatcher is no longer active — and with it every shortcut it binds. These
  // two put the keys back: one keeps the host focused so the whole keymap stays
  // live, the other owns undo/redo outright so they never depend on it.
  installCanvasFocus(board);
  installHistoryKeys(board);

  // Pen behaviour the tablet expects: every sample the pen took (not one per
  // frame), and a tap that erases as well as a swipe. See ui/pen.ts.
  installPen(board);
  // Select references, right-click, make something from them. The generation
  // itself is the parent's — this only turns the gesture into a request.
  installCanvasMenu(board, chromeHost);
  // A card in the spot a generation will land, for as long as it takes. Handed
  // to the RPC so the parent — which owns the generation — can raise and clear
  // it without knowing anything about the canvas.
  const pending = installPendingMedia(board, chromeHost);
  // Hold the board still when the WINDOW around it changes size — which on this
  // surface means the studio shell collapsing the agent chat and handing this
  // iframe the extra width. See `installViewportAnchor` for the why and the
  // arithmetic. Installed after the editor is mounted, so it baselines against
  // the size the board actually opened at.
  installViewportAnchor(chromeHost);
  // …and the half of it that cannot be measured from in here: the studio shell
  // collapsing the agent chat moves this iframe's LEFT edge, which from inside
  // looks like the opposite of what it is. The parent posts the delta; this
  // cancels it. See `installPaneShift`.
  installPaneShift();
  // The screenplay at page size. Installed after the panel so its overlay sits
  // above it in paint order without needing a higher z-index than the toasts.
  screenplay = installScreenplayFocus(board, chromeHost);
  // The board as a page. Same host and the same shell class, so the two focus
  // modes cannot drift apart in look or in Esc behaviour.
  documentView = installDocumentView(board, chromeHost);
  // A single document ON the canvas, at page size. Unlike the two above it
  // does not replace the canvas — the note being written IS the document, so
  // this frames the real editor rather than rebuilding one.
  documentFocus = installDocumentFocus(board, chromeHost);
  // A sheet at full size: the grid (or row cards on a phone), its tabs, Download.
  sheets = installSheetFocus(board, chromeHost, {
    makeCards: (blockId, tabId, rowKeys) => {
      void import('./sheet/to-cards').then(({ makeCardsFromRows }) => {
        try {
          const r = makeCardsFromRows(board.std, board.surfaceId, blockId, tabId, rowKeys);
          toast(r.note, 'info');
        } catch (e) {
          toast(e instanceof SheetError ? e.message : 'Those cards could not be made.', 'error');
        }
      });
    },
  });
  // Dropping a .md or .txt makes a DOCUMENT rather than a file card. Only
  // the formats that need no parser — see import-drop.ts.
  // Not stored: this module has no teardown path — the board lives for the
  // life of the page, which is why nothing else installed here is disposed
  // either. A disposer kept in a variable nobody calls is worse than none.
  // Before the document drop: a dropped .xlsx/.csv/.tsv becomes a SHEET.
  installSheetDrop(board, root, id => sheets?.open(id));
  installDocumentDrop(board, root);
  // Which box is what: a PDF/DOCX/TEXT/SCREENPLAY tag on each document's
  // corner. See document/tags.ts for why it is an attribute and not an overlay.
  installDocumentTags(board, root);
  /**
   * Pictures in documents that were already here take the size their document
   * asked for. Without this the fix only reaches documents made from now on,
   * and a board opened tomorrow shows the same full-width logo as today.
   *
   * Not awaited: it measures each picture, and a slow one must not hold up a
   * board that is already on screen and usable.
   */
  void import('./document/doc-images')
    .then((m) => m.sizeAllDocumentImages(board))
    .catch(() => { /* natural size, exactly as before */ });

  /**
   * THE DOCUMENT INDEX — what is on this board, and what is in the Library.
   *
   * Importing a library document reuses the drop path's conversion: the bytes
   * go up to the parent, which owns the only parser, and markdown comes back.
   * One route in for every document, wherever it came from.
   */
  const docIndex = installDocumentIndex(board, chromeHost, async (doc) => {
    try {
      const [{ importDocumentFromUrl }] = await Promise.all([
        import('./document/import-drop'),
      ]);
      await importDocumentFromUrl(board, doc.url, doc.label);
    } catch (err) {
      console.error('[board] library import failed:', err);
    }
  });
  chromeHost.addEventListener('voidspace-open-doc-index', () => docIndex.open());

  // Theme is pushed, never re-navigated — an iframe reload would throw away the
  // in-memory editor state and the user's viewport. Same rule apps/web follows.
  //
  // We accept the SAME `voidspace:theme` message the video and image editors
  // already receive, so the parent page reuses its existing `postThemeToEditor()`
  // verbatim instead of learning a board-specific message.


  /**
   * FORWARD Ctrl/⌘+M TO THE PARENT.
   *
   * The mic lives in the chat column, which is in the PARENT document — and a
   * keyboard event fired inside an iframe never leaves it. So the shortcut the
   * parent registers works everywhere except over the canvas, which is exactly
   * where someone describing a shot out loud is looking. Forwarding it closes
   * that gap; the parent owns what the shortcut MEANS, this only relays the key.
   *
   * Not while typing in a shot's own fields — a hotkey that fires mid-sentence
   * in ACTION is one people learn to fear. Capture phase so BlockSuite's
   * dispatcher does not swallow it first.
   */
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key?.toLowerCase() !== 'm' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.isContentEditable || /INPUT|TEXTAREA/.test(active?.tagName ?? '')) return;
    e.preventDefault();
    window.parent?.postMessage({ type: 'voidspace:board-hotkey', key: 'toggle-voice' }, '*');
  }, true);

  // `&open=<blockId>` — a shared link that lands in a sheet, document or script.
  const shotsPage = installShotsPage(board, chromeHost);
  const mediaPage = installMediaPage(board, chromeHost);
  installLinkHandling(board, { sheets, screenplay, documents: true, shots: shotsPage, media: mediaPage });
  openDeepLink(board, { sheets, screenplay, documents: true, shots: shotsPage, media: mediaPage });

  // How long a board took to open, readable by anyone measuring it.
  try { performance.mark('voidspace:board-ready'); } catch { /* fine */ }
  // Handshake: the parent's bridge waits for this before dispatching any RPC,
  // so a tool call can never land on a half-mounted editor.
  window.parent?.postMessage(
    {
      type: 'voidspace:board-ready',
      boardId,
      surfaceId: board.surfaceId,
      pageId: board.pageId,
      rev: getBoardRev(),
      /**
       * This board answers `ack: true` calls with a receipt and "still working"
       * pings (agent/rpc.ts). Said here so the page can tell, when a call gets
       * no receipt, that it was never delivered — rather than guessing.
       */
      receipts: true,
    },
    '*',
  );

  // Dev/E2E affordance, mirroring openreel's `__test` hook: lets Playwright
  // drive the REAL store and the REAL shot helpers, so a test exercises the
  // same code path the agent tools will — not a reimplementation of it.
  (window as unknown as {
    __board: MountedBoard & {
      shots: typeof shots;
      meta: typeof boardMeta;
      /** Bytes this board would write to IndexedDB and to Storage.
       *
       *  THE number for "does this handle large projects": media on a board are
       *  references, so it must stay in the kilobytes no matter how much footage
       *  is on the canvas. A probe that cannot measure it cannot catch the day
       *  someone reintroduces bytes-in-document. */
      docBytes(): number;
      /** The whole board as one base64 Yjs update, the shape a shared project's document travels in (test fixtures). */
      exportUpdate(): string;
      cloud: typeof cloud;
      /** A document from markdown, placed the way the agent and the right-click menu place one. */
      placeMarkdown(markdown: string): Promise<{ noteId: string }>;
    };
  }).__board = Object.assign(board, {
    shots,
    meta: boardMeta,
    docBytes: () => Y.encodeStateAsUpdate(ydoc).byteLength,
    exportUpdate: () => {
      const u = Y.encodeStateAsUpdate(ydoc); let s = '';
      for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192));
      return btoa(s);
    },
    cloud,
    placeMarkdown: (markdown: string) => import('./document/note-io')
      .then(m => m.placeMarkdownDocument(board, markdown, { width: 800 })),
  });
}

/**
 * A view-only board: ONE tap on a document opens it to read. There is nothing
 * to select or move, so the tap a phone user tries first is the one that works.
 * A finger that travelled was a pan (touch-gestures), not a tap.
 */
function installViewerTapToRead(board: MountedBoard): void {
  let down: { x: number; y: number } | null = null;
  document.addEventListener('pointerdown', (e) => { down = e.isPrimary ? { x: e.clientX, y: e.clientY } : null; }, true);
  document.addEventListener('click', (e) => {
    if (document.documentElement.dataset.focusMode || !board.store.readonly) return;
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) return;
    const t = e.target as Element | null;
    if (t?.closest('a[href], button, input, video, audio')) return;
    const id = t?.closest<HTMLElement>('affine-edgeless-note[data-block-id]')?.dataset.blockId;
    if (!id || !board.store.getBlock(id)) return;
    e.preventDefault(); e.stopPropagation();
    void import('./document/toolbar').then(m => m.requestOpenDocument(id, { at: { x: e.clientX, y: e.clientY } }));
  }, true);
}

type OpenModes = { sheets: SheetFocus | null; screenplay?: { open(): void } | null; documents?: boolean; shots?: ShotsPage; media?: MediaPage };

/**
 * Open one block full size: a sheet's focus mode, the screenplay's, or a
 * document's. A sheet that is open is closed first, so a link clicked inside
 * one lands on the thing it names. A viewer (no document focus mode) is taken
 * to the document on the canvas instead.
 *
 * Returns false when the block is not on this board.
 */
function openBlock(board: MountedBoard, modes: OpenModes, id: string, tab?: string): boolean {
  const block = board.store.getBlock(id);
  if (!block) return false;
  if (block.flavour === 'voidspace:sheet') { modes.sheets?.open(id, tab); return true; }
  if (modes.sheets?.isOpen()) modes.sheets.close();
  if (block.flavour === 'voidspace:screenplay' && modes.screenplay) { modes.screenplay.open(); return true; }
  if (block.flavour === 'affine:note' && modes.documents) {
    void import('./document/toolbar').then(m => m.requestOpenDocument(id));
    return true;
  }
  // For shots `tab` is a number: which shot, counted from 1 (a chat's picture of shot 2 opens shot 2).
  if (block.flavour === 'voidspace:shot' && modes.shots && shotsPageFits()) { modes.shots.open(id, Number(tab) || undefined); return true; }
  // A picture, a recording or a clip on a phone: the thing itself, not a spot on a canvas too small to read.
  if ((block.flavour === 'affine:image' || block.flavour === 'affine:attachment') && shotsPageFits() && modes.media?.open(id)) return true;
  // No focus mode for it here (a viewer, or a block that has none): show it on the canvas, clear of the top bar.
  try {
    const box = JSON.parse(String((block.model as unknown as { xywh?: string }).xywh ?? '')) as number[];
    if (box.length === 4) focusOnBounds({ x: box[0]!, y: box[1]!, w: box[2]!, h: box[3]! }, { smooth: false });
  } catch { /* the board still opened */ }
  return true;
}

/** A sheet's link cell asks for a block on this board (see sheet/doc-link-board.ts). */
function installLinkHandling(board: MountedBoard, modes: OpenModes): void {
  document.addEventListener('voidspace-open-block', (e) => {
    const d = (e as CustomEvent<{ blockId?: string; tab?: string }>).detail;
    if (!d?.blockId) return;
    if (!openBlock(board, modes, d.blockId, d.tab)) toast('That document was removed from this board.', 'info');
  });
  // Typed titles and pasted board links in link cells become links (sheet/ops.ts `coerce`).
  void Promise.all([import('./sheet/ops'), import('./sheet/doc-link-board')])
    .then(([ops, links]) => ops.setLinkResolver(v => links.resolveLinkInput(board.std, v)));
}

/**
 * `&open=<blockId>` (and `&tab=<tabId>` for a sheet) opens that block full size
 * once the board is on screen: a sheet's focus mode, the screenplay's, or a
 * document's. An id that is not on the board still opens the board, and says
 * the document was removed.
 */
function openDeepLink(board: MountedBoard, modes: OpenModes): void {
  const id = params.get('open');
  if (!id) { drawn(); return; }
  requestAnimationFrame(() => {
    if (!openBlock(board, modes, id, params.get('tab') ?? undefined)) {
      toast('That document is no longer on this board. It may have been deleted.', 'info');
    }
    // Two frames on: a document opens in the next one.
    requestAnimationFrame(() => requestAnimationFrame(drawn));
  });
}

boot().catch((err: unknown) => {
  console.error('[board] boot failed', err);
  showBootError(`Board failed to open: ${(err as Error)?.message ?? err}`);
});
