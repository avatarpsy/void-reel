/**
 * A DOCUMENT'S PAGE SETUP, KEPT WITH THE DOCUMENT.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * THE BUG THIS CLOSES (25 Oct 2026)
 * ══════════════════════════════════════════════════════════════════════════
 * The typeface, page size, margins, header and footer were arguments to ONE
 * export. `create_document` used them for the file it made and then put the
 * document on the board without them, so the next export — the user's own
 * Download button, or `document_save` — knew nothing and fell back to the
 * defaults. The founder's ebook was written in sans and came back off the
 * board in Noto Serif. A document opened from Word lost its margins the same
 * way, although `document_save`'s guidance promised it kept them.
 *
 * So the setup is stored beside the note, in the board's own meta map (see
 * `board/board-meta.ts`): inside the Y.Doc, so it syncs, undoes and survives a
 * reload with the document, and out of BlockSuite's schema, which owns the
 * note's props and would drop a field it does not know.
 *
 * Every export of a board document reads it. An explicit argument still wins
 * for that export, and — unless it is a copy under a new name — is remembered,
 * because "make it sans" is a change to the document, not to one file.
 */
import { readBlockMeta, writeBlockMeta } from '../board/board-meta';
import type { DocSpec } from './blocks';

import type { MountedBoard } from '../blocksuite/editor';

export type DocSetup = Pick<
  DocSpec, 'typeface' | 'pageSize' | 'margin' | 'orientation' | 'header' | 'footer' | 'lineSpacing'
>;

/**
 * Only the fields and values the renderers understand. This runs on what a
 * model passed and on what a synced board holds, and neither is trusted to be
 * well formed.
 */
export function cleanSetup(raw: unknown): DocSetup {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: DocSetup = {};
  if (r.typeface === 'sans' || r.typeface === 'serif') out.typeface = r.typeface;
  if (r.pageSize === 'a4' || r.pageSize === 'letter') out.pageSize = r.pageSize;
  if (r.margin === 'normal' || r.margin === 'narrow' || r.margin === 'wide') out.margin = r.margin;
  else if (Number.isFinite(Number(r.margin)) && Number(r.margin) > 0) {
    out.margin = Math.min(216, Math.max(12, Number(r.margin)));
  }
  if (r.orientation === 'landscape' || r.orientation === 'portrait') out.orientation = r.orientation;
  const header = String(r.header ?? '').trim();
  const footer = String(r.footer ?? '').trim();
  if (header) out.header = header.slice(0, 200);
  if (footer) out.footer = footer.slice(0, 200);
  const spacing = Number(r.lineSpacing);
  if (Number.isFinite(spacing) && spacing > 0) out.lineSpacing = Math.min(3, Math.max(0.8, spacing));
  return out;
}

/** What this document was set up as. Empty for one made before 25 Oct 2026. */
export function readDocSetup(board: MountedBoard, noteId: string): DocSetup {
  try {
    return cleanSetup(readBlockMeta(board.workspace.doc, noteId)?.docSetup);
  } catch {
    return {};
  }
}

/** Remember setup for this document, merged over what it already had. */
export function writeDocSetup(board: MountedBoard, noteId: string, patch: DocSetup): void {
  const clean = cleanSetup(patch);
  if (!Object.keys(clean).length) return;
  try {
    const doc = board.workspace.doc;
    writeBlockMeta(doc, noteId, {
      docSetup: { ...cleanSetup(readBlockMeta(doc, noteId)?.docSetup), ...clean },
    });
  } catch {
    // A setup that could not be remembered costs the next export its face,
    // never this one, which has the setup in hand.
  }
}
