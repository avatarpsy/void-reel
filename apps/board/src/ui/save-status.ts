/**
 * "Is my board saved?" — answered on screen whenever the answer is no.
 *
 * Quiet while saving works: nothing shows for the normal 2–30 s autosave. It
 * appears when a save is more than ~10 s late or the board cannot reach the
 * cloud, stays until that is fixed, and says "Saved" briefly once it is. A
 * board that silently stopped saving is how a person loses an afternoon.
 *
 * Styled from the same `--vs-*` tokens as the toasts (theme/voidspace.css).
 */
import type { SaveStatus } from '../board/cloud-sync';

/** A save this late (past when it was due) is worth telling the person about. */
export const OVERDUE_SHOW_MS = 10_000;
const SAVED_HOLD_MS = 2_500;
const TICK_MS = 1_000;

function time(at: number): string {
  try {
    return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return new Date(at).toISOString().slice(11, 16);
  }
}

/** The banner's words for a status, or null when nothing should show. */
export function saveStatusMessage(s: SaveStatus): string | null {
  const last = s.lastSavedAt ? ` Last saved ${time(s.lastSavedAt)}.` : '';
  if (s.state === 'error') {
    switch (s.problem) {
      case 'signedOut':
        // A signed-out visitor who has changed nothing has nothing to lose.
        return s.pending ? 'Not saved to your account. Sign in to keep these changes — they are on this device for now.' : null;
      case 'full':
        return 'This board is full, so new changes are kept on this device only.';
      case 'moved':
        // The board's own banner (ui/shared-moved.ts) says this, with the link.
        return null;
      default:
        return `Not saved yet — retrying… Your changes are kept on this device.${last}`;
    }
  }
  if (s.pending && s.overdueMs > OVERDUE_SHOW_MS) return `Not saved yet — saving…${last}`;
  return null;
}

export interface SaveStatusSource {
  status?(): SaveStatus;
  onStatus?(fn: (status: SaveStatus) => void): () => void;
}

export function installSaveStatus(container: HTMLElement, source: SaveStatusSource): () => void {
  if (!source.status) return () => {};
  const el = document.createElement('div');
  el.className = 'vs-save-status';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.hidden = true;
  container.append(el);

  let shown = false;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const render = () => {
    const s = source.status!();
    const message = saveStatusMessage(s);
    if (message) {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      el.textContent = message;
      el.dataset.kind = 'warn';
      el.hidden = false;
      shown = true;
      return;
    }
    // Close the loop: someone who saw "not saved" must see that it now is.
    if (shown && s.state === 'saved') {
      shown = false;
      el.textContent = 'Saved';
      el.dataset.kind = 'ok';
      el.hidden = false;
      hideTimer = setTimeout(() => { hideTimer = null; el.hidden = true; }, SAVED_HOLD_MS);
    }
  };

  const off = source.onStatus?.(render) ?? (() => {});
  // "Late" is a matter of time passing, not of an event — so tick.
  const tick = setInterval(render, TICK_MS);
  render();
  return () => {
    off();
    clearInterval(tick);
    if (hideTimer) clearTimeout(hideTimer);
    el.remove();
  };
}
