/**
 * ── THIS BOARD WAS SHARED: THIS TAB STOPS, AND SAYS WHERE IT WENT ────────────
 *
 * Sharing moves a board's live copy into a shared project (`/project/<id>`).
 * A tab opened on the board before that kept accepting edits that the server
 * refused to save, and the agent tools driving it reported success. Now, the
 * moment the sync learns the board moved (cloud-sync.ts `onMoved`):
 *
 *   • Inside the studio's board page the page swaps this frame for the shared
 *     copy in place (EditorPane, `voidspace:board-shared`), chat and agent kept.
 *     Automatic only when nothing was left behind; otherwise the person chooses.
 *   • Everywhere, the canvas is covered: no edit can be made that cannot save,
 *     and the banner links to the shared board.
 *   • Agent calls are refused (agent/rpc.ts `refusal`), so a tool never answers
 *     ok for an edit that cannot land.
 */

export const MOVED_REFUSAL =
  'This board is shared now, so this tab can no longer save. Its live copy is the shared project; '
  + 'the board page is switching to it. Retry in a few seconds; if this repeats, ask the user to reopen the board.';

/** Unsaved edits that could not join the shared copy: the banner says so instead of switching on its own. */
export function movedMessage(leftBehind: boolean): string {
  return leftBehind
    ? 'This board is shared now. Some changes made in this tab could not be added to the shared board; they are kept in this browser.'
    : 'This board is shared now. Opening the shared board…';
}

/** Ask the studio page to swap to the shared copy. Standalone: go there. */
export function openSharedBoard(projectUrl: string): void {
  if (window.parent !== window) {
    window.parent.postMessage({ type: 'voidspace:board-shared', projectUrl }, location.origin);
    return;
  }
  location.assign(projectUrl);
}

/**
 * Cover the board and stop its input. Idempotent; returns the banner element.
 * `download` saves this tab's own copy (the edits that could not join).
 */
export function installMovedBanner(
  host: HTMLElement,
  projectUrl: string,
  leftBehind: boolean,
  download: () => void,
): HTMLElement {
  const existing = host.querySelector<HTMLElement>('.vs-board-moved');
  if (existing) return existing;
  const cover = document.createElement('div');
  cover.className = 'vs-board-moved';
  cover.setAttribute('role', 'alert');
  cover.style.cssText = 'position:absolute;inset:0;z-index:2147483000;display:flex;align-items:flex-start;justify-content:center;'
    + 'padding-top:72px;background:rgba(0,0,0,.35);backdrop-filter:blur(1px);font:13px/1.5 Inter,system-ui,sans-serif';
  const card = document.createElement('div');
  card.style.cssText = 'max-width:420px;margin:0 16px;padding:16px 18px;border-radius:12px;background:var(--vs-app-card-bg,#16181d);'
    + 'color:var(--vs-app-text-primary,#fff);border:1px solid var(--vs-app-divider,#ffffff22);box-shadow:0 12px 40px #0006';
  const text = document.createElement('p');
  text.style.margin = '0 0 12px';
  text.textContent = movedMessage(leftBehind);
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
  const button = (label: string, primary: boolean, onClick: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = 'cursor:pointer;border-radius:8px;padding:7px 12px;font:500 12px Inter,system-ui,sans-serif;'
      + (primary ? 'border:0;background:var(--vs-app-primary-bg,#00d4ff);color:var(--vs-app-primary-text,#000)'
        : 'border:1px solid var(--vs-app-ghost-border,#ffffff33);background:transparent;color:inherit');
    b.addEventListener('click', onClick);
    return b;
  };
  row.append(button('Open the shared board', true, () => openSharedBoard(projectUrl)));
  if (leftBehind) row.append(button('Download this tab\'s copy', false, download));
  card.append(text, row);
  cover.append(card);
  // Nothing typed or clicked reaches the canvas underneath.
  for (const type of ['keydown', 'keypress', 'paste', 'drop', 'pointerdown', 'wheel'] as const) {
    window.addEventListener(type, (event) => {
      if (event.target instanceof Node && card.contains(event.target)) return;
      event.stopImmediatePropagation();
      if (type !== 'wheel') event.preventDefault();
    }, { capture: true });
  }
  host.append(cover);
  return cover;
}
