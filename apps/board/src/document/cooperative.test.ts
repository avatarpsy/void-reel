/**
 * Large document writes run in time slices (cooperative.ts).
 *
 * 22 Oct: a ~2,700-word `document_edit` built every block in one macrotask and
 * froze the tab — the bridge timed out on an edit that had happened, and the
 * agent's retry duplicated it. These run against a REAL board: the properties
 * that matter (order, one Ctrl+Z, the event loop getting a turn) belong to
 * BlockSuite and Yjs, not to anything a mock would show.
 */
import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { adapterFor, placeMarkdownDocument, noteToMarkdown } from './note-io';
import { editSection, outline } from './sections';
import { insertBlocksCooperatively, oneUndoStep, slicer } from './cooperative';

/** ~`words` words of realistic markdown under one `##`: paragraphs, lists, `###`s. */
function bigSection(words: number, heading = 'Big section'): string {
  const parts = [`## ${heading}`, ''];
  let n = 0;
  let p = 0;
  while (n < words) {
    p += 1;
    if (p % 6 === 0) parts.push(`### Sub ${p}`, '');
    if (p % 4 === 0) {
      parts.push(`- item ${p} one **bold**`, `- item ${p} two *it*`, `- item ${p} three`, '');
      n += 12;
      continue;
    }
    const s = `Paragraph ${p} has some **bold** words and plain text that goes on for a while to be realistic.`;
    parts.push(`${s} ${s}`, '');
    n += 34;
  }
  return parts.join('\n');
}

const BASE = '# Title\n\nIntro.\n\n## Big section\n\nOld text.\n\n## End\n\nBye.';

async function docBoard(md = BASE) {
  const board: any = makeTestBoard();
  const { noteId } = await placeMarkdownDocument(board, md, { x: 0, y: 0 });
  return { board, noteId };
}

describe('a large section edit', () => {
  it('keeps the new blocks in order, removes the old, and gives the event loop turns', async () => {
    const { board, noteId } = await docBoard();
    const md = bigSection(3_000);
    const sec = outline(board, noteId).find((s) => s.heading === 'Big section')!;

    // A timer queued before the edit. A synchronous build would not let it run
    // until the whole edit had finished.
    let timerRanDuringEdit = false;
    let done = false;
    setTimeout(() => { if (!done) timerRanDuringEdit = true; }, 0);

    await editSection(board, noteId, 'replace', { sectionId: sec.id, markdown: md });
    done = true;
    expect(timerRanDuringEdit).toBe(true);

    const after = await noteToMarkdown(board, noteId);
    expect(after).not.toContain('Old text.');
    // Order: every paragraph number appears, ascending.
    const nums = [...after.matchAll(/Paragraph (\d+) has/g)].map((m) => Number(m[1]));
    expect(nums.length).toBeGreaterThan(50);
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
    // The neighbours are where they were.
    expect(after.indexOf('# Title')).toBeLessThan(after.indexOf('## Big section'));
    expect(after.indexOf('## Big section')).toBeLessThan(after.indexOf('## End'));
  }, 120_000);

  it('is ONE undo step: one Ctrl+Z puts the old section back exactly', async () => {
    const { board, noteId } = await docBoard();
    const before = await noteToMarkdown(board, noteId);
    const sec = outline(board, noteId).find((s) => s.heading === 'Big section')!;

    board.store.captureSync(); // what the RPC dispatcher does before every write
    await editSection(board, noteId, 'replace', { sectionId: sec.id, markdown: bigSection(3_000) });
    expect(await noteToMarkdown(board, noteId)).not.toBe(before);

    board.store.undo();
    expect(await noteToMarkdown(board, noteId)).toBe(before);
    // And the user's next action is not merged into the agent's unit.
    expect((board.store as any).history.undoManager.captureTimeout).toBe(500);
  }, 120_000);
});

describe('insertBlocksCooperatively', () => {
  it('yields between slices and keeps order even when the note changes in between', async () => {
    const { board, noteId } = await docBoard('First.\n\nLast.');
    const { transformer, adapter }: any = await adapterFor(board);

    const snap: any = await adapter.toBlockSnapshot({ file: 'A.\n\nB.\n\nC.\n\nD.', assets: transformer.assetsManager });
    const slice = slicer(0); // yield after every block
    // Someone types a block at the TOP of the note mid-insert: our run must stay together.
    const typing = (async () => {
      await new Promise((r) => setTimeout(r, 0));
      board.store.addBlock('affine:paragraph', {}, noteId, 0);
    })();
    const ids = await oneUndoStep(board.store, () =>
      insertBlocksCooperatively(transformer, board.store, noteId, snap.children, 1, slice));
    await typing;

    expect(slice.yields()).toBeGreaterThanOrEqual(snap.children.length - 1);
    const kids: string[] = board.store.getBlock(noteId).model.children.map((k: any) => k.id);
    const at = kids.indexOf(ids[0]);
    expect(kids.slice(at, at + ids.length)).toEqual(ids);
    expect(await noteToMarkdown(board, noteId)).toMatch(/First\.[\s\S]*A\.[\s\S]*B\.[\s\S]*C\.[\s\S]*D\.[\s\S]*Last\./);
  }, 60_000);
});
