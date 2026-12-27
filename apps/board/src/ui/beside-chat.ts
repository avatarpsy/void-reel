/**
 * This page opened from a chat to show one thing: in the phone app, or in the panel beside the chat on the website. The
 * website marks its own page (nuxt.config, `data-in-app`). The chat is what it goes back to: no "← Board"
 * (screenplay-focus.css), and Escape goes there too, not to a canvas they never opened.
 */
export function installBesideChat(): void {
  try { if (!window.parent.document.documentElement.hasAttribute('data-in-app')) return; } catch { return; }
  document.documentElement.setAttribute('data-beside-chat', '');
  // A document closes on the key's way up (document-focus), a script and a sheet on its way down: both are taken.
  let taken = false;
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Escape' && taken) { taken = false; e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') taken = false;
    if (e.key !== 'Escape' || !document.documentElement.dataset.focusMode) return;
    const at = e.target as HTMLElement | null;
    // An open menu closes first, and a name being changed is put back.
    if (at?.matches?.('input') || document.querySelector('[role="menu"]:not([hidden])')) return;
    taken = true;
    e.preventDefault(); e.stopImmediatePropagation();
    if (at?.isContentEditable || at?.matches?.('textarea')) at.blur();
    else window.top?.postMessage({ type: 'voidspace:beside-close' }, location.origin);
  }, true);
}

/** What was asked for is drawn (or could not be, and says so): whoever opened the page takes its spinner away. */
export function drawn(): void {
  document.documentElement.setAttribute('data-drawn', '');
}
