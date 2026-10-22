/**
 * Receipts, ordering and the save wait — what a large `document_edit` needs so
 * the page never reports "the board did not respond" for work that is
 * happening (22 Oct: the edit landed, the agent was told to retry, and the
 * retry duplicated the section).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestBoard, type TestBoard } from '../blocksuite/test-board';
import { noteToMarkdown, placeMarkdownDocument } from '../document/note-io';
import { outline } from '../document/sections';
import { WORKING_PING_MS, installBoardRpc, settleBudget } from './rpc';

let board: TestBoard;
let dispose: (() => void) | undefined;

function install(settle?: (ms: number) => Promise<boolean>) {
  dispose?.();
  dispose = installBoardRpc({
    workspace: board.workspace,
    store: board.store,
    std: board.std,
    doc: board.doc,
    host: board.std.host as unknown as HTMLElement,
    surfaceId: board.surfaceId,
    pageId: board.pageId,
    destroy: () => {},
  } as any, settle ? { settleCloud: settle } : {});
}

/** One call the way the new page bridge makes it: `ack: true`, every message recorded. */
function call(type: string, args: Record<string, unknown> = {}, timeoutMs = 30_000) {
  return new Promise<{ reply: any; events: string[] }>((resolve, reject) => {
    const requestId = `t${Math.random()}`;
    const events: string[] = [];
    const timer = setTimeout(() => reject(new Error(`${type} never replied`)), timeoutMs);
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { requestId?: string; type?: string };
      if (d?.requestId !== requestId || d.type === type) return;
      events.push(String(d.type));
      if (d.type === 'voidspace:board-ack' || d.type === 'voidspace:board-working') return;
      window.removeEventListener('message', onMsg);
      clearTimeout(timer);
      resolve({ reply: e.data, events });
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ type, requestId, ack: true, ...args }, '*');
  });
}

function paragraphs(tag: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${tag} paragraph ${i + 1} with enough words to be a real one.`).join('\n\n');
}

beforeEach(() => { board = makeTestBoard(); });
afterEach(() => { dispose?.(); dispose = undefined; });

describe('receipts', () => {
  it('acks at once, says it is working while the save lands, then answers saved: true', async () => {
    // A save that takes longer than one ping interval, like a large board's.
    const settle = vi.fn(async () => { await new Promise((r) => setTimeout(r, WORKING_PING_MS + 300)); return true; });
    install(settle);
    const { noteId } = await placeMarkdownDocument(board as any, '# Doc\n\n## A\n\nOld.', { x: 0, y: 0 });

    const { reply, events } = await call('voidspace:board-document-edit', {
      noteId, where: 'append', markdown: `## B\n\n${paragraphs('New', 40)}`,
    });
    expect(events[0]).toBe('voidspace:board-ack');
    expect(events).toContain('voidspace:board-working');
    expect(events.at(-1)).toBe('voidspace:board-document-edit-result');
    expect(reply).toMatchObject({ ok: true, saved: true });
    // A receipt-taking bridge waits as long as the board works, so the save
    // gets a real budget — not the 1.5–6 s that made large edits say "unsaved".
    const budget = (settle.mock.calls[0] as unknown as [number])[0];
    expect(budget).toBeGreaterThanOrEqual(3_000);
    expect(budget).toBeLessThanOrEqual(20_000);
  }, 30_000);

  it('a bridge that did not ask for receipts gets none, and the old short save wait', () => {
    expect(settleBudget(0)).toBeLessThanOrEqual(6_000);
    expect(settleBudget(0, true)).toBe(20_000);
    expect(settleBudget(24_000, true)).toBe(3_000);
  });
});

describe('sliced document writes', () => {
  it('two edits sent together apply one after the other, never interleaved', async () => {
    install(async () => true);
    const { noteId } = await placeMarkdownDocument(board as any, '# Doc\n\n## A\n\nFirst.', { x: 0, y: 0 });

    const [one, two] = await Promise.all([
      call('voidspace:board-document-edit', { noteId, where: 'append', markdown: `## One\n\n${paragraphs('Alpha', 120)}` }),
      call('voidspace:board-document-edit', { noteId, where: 'append', markdown: `## Two\n\n${paragraphs('Beta', 120)}` }),
    ]);
    expect(one.reply.ok).toBe(true);
    expect(two.reply.ok).toBe(true);

    const md = await noteToMarkdown(board as any, noteId);
    const lastAlpha = md.lastIndexOf('Alpha paragraph');
    const firstBeta = md.indexOf('Beta paragraph');
    expect(lastAlpha).toBeGreaterThan(0);
    expect(firstBeta).toBeGreaterThan(lastAlpha);
    expect(outline(board as any, noteId).map((s) => s.heading)).toEqual(['Doc', 'A', 'One', 'Two']);
  }, 60_000);

  it('each agent edit is still its own Ctrl+Z', async () => {
    install(async () => true);
    const { noteId } = await placeMarkdownDocument(board as any, '# Doc\n\n## A\n\nFirst.', { x: 0, y: 0 });
    board.store.captureSync();
    const before = await noteToMarkdown(board as any, noteId);
    await call('voidspace:board-document-edit', { noteId, where: 'append', markdown: `## One\n\n${paragraphs('Alpha', 120)}` });
    const middle = await noteToMarkdown(board as any, noteId);
    await call('voidspace:board-document-edit', { noteId, where: 'append', markdown: `## Two\n\n${paragraphs('Beta', 120)}` });

    board.store.undo();
    expect(await noteToMarkdown(board as any, noteId)).toBe(middle);
    board.store.undo();
    expect(await noteToMarkdown(board as any, noteId)).toBe(before);
  }, 60_000);
});
