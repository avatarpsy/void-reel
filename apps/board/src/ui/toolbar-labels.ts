/**
 * Accessible names for AFFiNE's toolbar buttons.
 *
 * Its drawing and zoom toolbars use `edgeless-tool-icon-button` and friends:
 * role="button", an icon, and a tooltip that only exists while hovered. A
 * screen reader hears "button" with no name (QA 29 Oct). Each of them carries
 * the tooltip text as a property, so we copy it into `aria-label` on the host.
 * Lit never manages those host attributes, so this does not fight its render.
 */

const WIDGETS = ['edgeless-toolbar-widget', 'affine-edgeless-zoom-toolbar-widget'];

/** The words of a tooltip: a string, or the first string in a lit template. */
export function tooltipText(tip: unknown): string {
  if (typeof tip === 'string') return tip.trim();
  const values = (tip as { values?: unknown[] } | null | undefined)?.values;
  if (Array.isArray(values)) {
    for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * Label every unnamed button under `root`, descending into shadow roots.
 * Returns the shadow roots it walked, so the caller can watch them.
 */
export function labelButtons(root: ParentNode, walked: ShadowRoot[] = []): ShadowRoot[] {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
    if (el.shadowRoot) {
      walked.push(el.shadowRoot);
      labelButtons(el.shadowRoot, walked);
    }
    if (el.hasAttribute('aria-label')) continue;
    const tag = el.localName;
    if (tag === 'button' && el.classList.contains('zoom-percent')) {
      el.setAttribute('aria-label', 'Zoom to 100%');
      continue;
    }
    if (!tag.endsWith('-button') && el.getAttribute('role') !== 'button') continue;
    const text = tooltipText((el as { tooltip?: unknown }).tooltip);
    if (text) el.setAttribute('aria-label', text);
  }
  return walked;
}

/** Keep the labels on as the toolbars re-render. Returns a disposer. */
export function installToolbarLabels(container: HTMLElement): () => void {
  let observers: MutationObserver[] = [];
  let queued = false;
  let tries = 0;
  let poll: ReturnType<typeof setInterval> | null = null;

  const run = () => {
    queued = false;
    for (const o of observers) o.disconnect();
    observers = [];
    const widgets = WIDGETS
      .map(tag => container.querySelector<HTMLElement>(tag))
      .filter((w): w is HTMLElement => !!w);
    for (const w of widgets) {
      const roots: Array<ShadowRoot | HTMLElement> = [w];
      if (w.shadowRoot) roots.push(w.shadowRoot);
      labelButtons(w, []).forEach(r => roots.push(r));
      if (w.shadowRoot) labelButtons(w.shadowRoot, []).forEach(r => roots.push(r));
      for (const r of new Set(roots)) {
        const o = new MutationObserver(queue);
        o.observe(r, { childList: true, subtree: true });
        observers.push(o);
      }
    }
    return widgets.length;
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(run);
  };

  // The widgets mount with the editor, sometimes after this runs.
  if (run() < WIDGETS.length) {
    poll = setInterval(() => {
      if (run() >= WIDGETS.length || ++tries > 40) { clearInterval(poll!); poll = null; }
    }, 500);
  }

  return () => {
    if (poll) clearInterval(poll);
    for (const o of observers) o.disconnect();
    observers = [];
  };
}
