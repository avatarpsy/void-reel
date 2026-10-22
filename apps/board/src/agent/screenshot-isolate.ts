/**
 * ── A SCREENSHOT CLONES ONLY WHAT IT IS PHOTOGRAPHING ──────────────────────
 *
 * 22 Oct: `board_screenshot` stalled past 30 s on boards with no pictures at
 * all (five long notes; a screenplay with 79 empty shot cards and a sheet), and
 * afterwards every RPC on that tab timed out too.
 *
 * Why: BlockSuite's `toCanvas` calls html2canvas ONCE PER TOP-LEVEL BLOCK, and
 * html2canvas clones the WHOLE DOCUMENT into an iframe every time — every other
 * block, every panel, every toolbar — copies it, waits for that iframe to load
 * and for every <img> in it (no timeout: the wait is skipped only on non-WebKit
 * engines, and Chrome says AppleWebKit), then rasterises one block. So the cost
 * is (blocks photographed) x (size of the whole board), all of it synchronous
 * DOM work on the main thread. 80 blocks x a board of 80 rich cards is minutes
 * of a frozen tab, and a frozen tab cannot run the timers that bound it, answer
 * RPCs, or save.
 *
 * html2canvas skips any element BlockSuite's `ignoreElements` rejects, and that
 * rejects the class `dg`. So for the length of a capture every element that is
 * neither a subject, inside one, nor an ancestor of one is given that class:
 * each clone is the subjects and the path to them, nothing else. The classes
 * are removed afterwards, whatever happened.
 */

/** The class BlockSuite's canvas export ignores (`_edgelessToCanvas` → `ignoreElements`). */
export const EXPORT_IGNORE_CLASS = 'dg';

/** Never hidden: the page's styles live in these, and the clone needs them. */
const KEEP_TAGS = new Set(['STYLE', 'LINK', 'SCRIPT', 'TEMPLATE', 'META', 'TITLE', 'HEAD']);

/** The parent of a node, crossing out of a shadow root to its host. */
function parentOf(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.parentNode as (ShadowRoot | null);
  return root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
}

/**
 * Hide everything but `subjects` (and the path to them) from canvas export.
 * Returns the undo. Nothing visible changes: the class is inert outside export.
 */
export function isolateForExport(subjects: Element[]): () => void {
  const marked: Element[] = [];
  if (!subjects.length || typeof document === 'undefined') return () => {};

  const keep = new Set<Element>(subjects);
  const ancestors = new Set<Element>();
  for (const s of subjects) {
    for (let p = parentOf(s); p; p = parentOf(p)) {
      if (ancestors.has(p)) break;
      ancestors.add(p);
      keep.add(p);
    }
  }

  for (const a of ancestors) {
    if (a === document.documentElement || a.tagName === 'HEAD') continue;
    const children = [
      ...Array.from(a.children),
      ...(a.shadowRoot ? Array.from(a.shadowRoot.children) : []),
    ];
    for (const child of children) {
      if (keep.has(child) || KEEP_TAGS.has(child.tagName)) continue;
      if (child.classList.contains(EXPORT_IGNORE_CLASS)) continue;
      child.classList.add(EXPORT_IGNORE_CLASS);
      marked.push(child);
    }
  }

  return () => {
    for (const el of marked) el.classList.remove(EXPORT_IGNORE_CLASS);
    marked.length = 0;
  };
}

