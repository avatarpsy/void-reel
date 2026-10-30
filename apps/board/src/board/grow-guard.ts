/**
 * A NOTE THAT GROWS PUSHES WHAT IS BELOW IT DOWN.
 *
 * Documents grow as text is written into them. QA, 30 Oct ("QA launch plan"):
 * a sheet card was placed under a positioning document while the document was
 * short, the document then filled in, and the sheet covered its bottom third —
 * for good, because nothing re-checks a layout after it is made.
 *
 * So when a note's drawn height grows, anything that now sits under its lower
 * part, and did not before, is pushed down by just enough, and whatever that
 * lands on is pushed in turn. Only DOWN, never sideways (`space.ts` rule 1);
 * frames move with their contents; the storyboard is never moved; nothing moves
 * that already overlapped the note before it grew (that was somebody's choice).
 */
import { GfxControllerIdentifier, type GfxModel } from '@blocksuite/std/gfx';
import type { BlockStdScope } from '@blocksuite/std';

import { type Box, PUSH_GAP, drawnBounds, layoutUnits, overlaps, translateUnit } from './space';

/** An item counts as UNDER a note when its top is at least this far below the note's top. */
const BELOW_TOP = 48;

/**
 * Pure: how far each item moves (by id) when `grown` replaces `before`.
 * `before` null means unknown: then every item under the note's lower part that
 * overlaps it moves.
 */
export function planPushBelow(
  before: Box | null,
  grown: Box,
  items: ReadonlyArray<{ id: string; box: Box }>,
): Map<string, number> {
  const moves = new Map<string, number>();
  const queue: Array<{ now: Box; was: Box | null }> = [{ now: grown, was: before }];
  let guard = 0;
  while (queue.length && guard++ < 500) {
    const { now, was } = queue.shift()!;
    for (const item of items) {
      if (moves.has(item.id)) continue;
      const box = item.box;
      if (box.y < now.y + BELOW_TOP) continue;           // not under it
      if (!overlaps(now, box)) continue;                // not in the way
      if (was && overlaps(was, box)) continue;          // was already there: a choice
      const dy = Math.round(now.y + now.h + PUSH_GAP - box.y);
      if (dy <= 0) continue;
      moves.set(item.id, dy);
      queue.push({ now: { ...box, y: box.y + dy }, was: box });
    }
  }
  return moves;
}

/** Apply `planPushBelow` for one note. Returns how many items moved. */
export function pushBelowNote(std: BlockStdScope, noteId: string, before: Box | null): number {
  if (std.store.readonly) return 0;
  const model = std.store.getBlock(noteId)?.model as unknown as GfxModel | undefined;
  const grown = model ? drawnBounds(model) : null;
  if (!grown) return 0;
  const units = layoutUnits(std).filter(u => !u.models.some(m => (m as unknown as { id: string }).id === noteId));
  const moves = planPushBelow(before, grown, units);
  if (!moves.size) return 0;
  const gfx = std.get(GfxControllerIdentifier);
  std.store.transact(() => {
    for (const u of units) {
      const dy = moves.get(u.id);
      if (dy) translateUnit(gfx as never, u, 0, dy);
    }
  });
  return moves.size;
}

/**
 * Re-check a note after its text was written, over the first second (a note
 * grows when it renders, and that is later than the write). Used by the paths
 * that replace a note's text: board_edit_canvas and the document tools.
 */
export function settleNoteGrowth(std: BlockStdScope, noteId: string, beforeEdit?: Box | null): void {
  const model = std.store.getBlock(noteId)?.model as unknown as GfxModel | undefined;
  let before: Box | null = beforeEdit !== undefined ? beforeEdit : model ? drawnBounds(model) : null;
  const check = () => {
    try {
      const m = std.store.getBlock(noteId)?.model as unknown as GfxModel | undefined;
      const now = m ? drawnBounds(m) : null;
      if (!now) return;
      // Only when it actually grew since the last look. A move alone (the same
      // edit also moved it, or the person dragged it) is a new place, not growth.
      if (before && now.h <= before.h + 1) { before = now; return; }
      pushBelowNote(std, noteId, before);
      before = now;
    } catch { /* layout is never fatal */ }
  };
  for (const ms of [0, 250, 900, 2000]) setTimeout(check, ms);
}

/** Growth counts only this long after the note's text was edited in this tab. */
const EDITED_WITHIN_MS = 5000;
/**
 * A note's first sizes after it is created are its first render, not growth:
 * the path that drew it (board_draw's settle pass) places it, and pushing the
 * person's cards down for it moved THEIR work instead of the new note (review,
 * 30 Oct 2026).
 */
const NEW_NOTE_SETTLE_MS = 3000;

/**
 * Watch every note's stored height (BlockSuite updates it when a note renders
 * taller) and push down what its growth lands on. Local changes only: a
 * collaborator's growth is handled in their own tab, once.
 *
 * Only growth from TYPING in that note: a stored height is often shorter than
 * the note draws, and BlockSuite corrects it the first time the note renders
 * (on open, or when scrolled into view). Treating that as growth rearranged
 * boards nobody had touched, once per open tab.
 */
export function installGrowGuard(std: BlockStdScope): () => void {
  const known = new Map<string, Box>();
  const editedAt = new Map<string, number>();
  const addedAt = new Map<string, number>();
  const remember = (id: string) => {
    const m = std.store.getBlock(id)?.model as unknown as GfxModel | undefined;
    const b = m ? drawnBounds(m) : null;
    if (b) known.set(id, b);
  };
  for (const b of std.store.getBlocksByFlavour('affine:note')) remember(b.id);
  const noteOf = (id: string): string | null => {
    let block = std.store.getBlock(id)?.model ?? null;
    for (let i = 0; block && i < 20; i++) {
      if (block.flavour === 'affine:note') return block.id;
      block = std.store.getParent(block) ?? null;
    }
    return null;
  };

  const sub = std.store.slots.blockUpdated.subscribe((e) => {
    if (e.flavour !== 'affine:note') {
      if (e.isLocal && e.type !== 'delete') {
        const note = noteOf(e.id);
        if (note) editedAt.set(note, Date.now());
      }
      return;
    }
    if (e.type === 'add') { addedAt.set(e.id, Date.now()); return; }
    if (e.type === 'delete') { known.delete(e.id); addedAt.delete(e.id); editedAt.delete(e.id); return; }
    if (e.props?.key !== 'xywh') return;
    const before = known.get(e.id) ?? null;
    const m = std.store.getBlock(e.id)?.model as unknown as GfxModel | undefined;
    const now = m ? drawnBounds(m) : null;
    if (!now) return;
    known.set(e.id, now);
    if (Date.now() - (addedAt.get(e.id) ?? 0) < NEW_NOTE_SETTLE_MS) return;
    // A drag moves the note: that is the person placing it, not growth. A note
    // sized by hand (collapsed) was made that tall on purpose.
    if (!e.isLocal || !before || now.x !== before.x || now.y !== before.y || now.h <= before.h + 1) return;
    if (Date.now() - (editedAt.get(e.id) ?? 0) > EDITED_WITHIN_MS) return;
    if ((m as unknown as { props?: { edgeless?: { collapse?: boolean } } }).props?.edgeless?.collapse) return;
    try { pushBelowNote(std, e.id, before); } catch { /* layout is never fatal */ }
  });
  return () => sub.unsubscribe();
}
