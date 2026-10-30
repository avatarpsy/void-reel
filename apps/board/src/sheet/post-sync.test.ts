import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import type { PostStatus, SheetActivity } from './activity';
import { createSheet, readTab, setCells, sheetYBlock } from './ops';
import { linkColumn, liveLink, planRowSync, postOutcome, readMark, statusColumn, statusLabel, syncTabPosts } from './post-sync';
import { readCell, type SheetColumn } from './sheet-data';
import { templateTab } from './templates';

const col = (name: string, extra: Partial<SheetColumn> = {}): SheetColumn =>
  ({ id: `c_${name}`, tabId: 't', name, type: 'text', order: 'a0', width: 160, ...extra });
const STATUS = col('Status', {
  type: 'status',
  options: ['Idea', 'Draft', 'Ready', 'Scheduled', 'Posted'].map((label, i) => ({ id: `o${i}`, label, color: 'grey' })),
});
const LINK = col('Post link', { type: 'url' });
const post = (draftStatus: string, links: PostStatus['links'] = []): PostStatus =>
  ({ draftId: 'd1', status: '', draftStatus, scheduledTime: null, platforms: [], updatedAt: null, links });

describe('post sync', () => {
  it('maps a draft to the plan outcome, and leaves waiting, failed and rejected alone', () => {
    expect(postOutcome('posted')).toBe('posted');
    expect(postOutcome('partial')).toBe('posted');
    expect(postOutcome('approved_scheduled')).toBe('scheduled');
    expect(postOutcome('publishing')).toBe('scheduled');
    expect(postOutcome('cancelled')).toBe('cancelled');
    for (const s of ['pending_approval', 'failed', 'failed_permanent', 'rejected', '']) expect(postOutcome(s)).toBe('open');
  });

  it("uses the column's own choice, else the template's word", () => {
    expect(statusLabel('posted', STATUS.options)).toBe('Posted');
    expect(statusLabel('posted', [{ id: 'a', label: 'published', color: 'green' }])).toBe('published');
    expect(statusLabel('cancelled', STATUS.options)).toBe('Cancelled');
    expect(statusLabel('open', STATUS.options)).toBeNull();
  });

  it('links to the platform, and to the feed only when it went nowhere else', () => {
    expect(liveLink([{ platform: 'voidspace', url: 'https://voidspace.ai/p/1' }, { platform: 'x', url: 'https://x.com/a/status/2' }])).toBe('https://x.com/a/status/2');
    expect(liveLink([{ platform: 'voidspace', url: 'https://voidspace.ai/p/1' }])).toBe('https://voidspace.ai/p/1');
    expect(liveLink([{ platform: 'x', url: 'not a url' }])).toBe('');
  });

  it('finds Status and Post link by name, never a plain Link', () => {
    const cols = [col('Date', { type: 'date' }), col('Link', { type: 'url' }), STATUS, LINK];
    expect(statusColumn(cols)?.id).toBe(STATUS.id);
    expect(linkColumn(cols)?.id).toBe(LINK.id);
    expect(linkColumn([col('Link', { type: 'url' })])).toBeUndefined();
  });

  it('a posted row on "Draft" becomes Posted with its link (the founder\'s row 8)', () => {
    const r = planRowSync({
      post: post('posted', [{ platform: 'voidspace', url: 'https://voidspace.ai/p/1' }]),
      mark: null,
      status: { col: STATUS, value: 'Draft' },
      link: { col: LINK, value: null },
    });
    expect(r.writes).toEqual([{ col: STATUS.id, value: 'Posted' }, { col: LINK.id, value: 'https://voidspace.ai/p/1' }]);
    expect(r.mark).toEqual({ s: 'posted', d: 'd1', l: 'https://voidspace.ai/p/1' });
  });

  it('a cancelled row on "Draft" becomes Cancelled (row 9)', () => {
    const r = planRowSync({ post: post('cancelled'), mark: null, status: { col: STATUS, value: 'Draft' }, link: { col: LINK, value: null } });
    expect(r.writes).toEqual([{ col: STATUS.id, value: 'Cancelled' }]);
    expect(r.mark).toEqual({ s: 'cancelled', d: 'd1' });
  });

  it('writes on a change only: a person who sets Ready again keeps it', () => {
    const r = planRowSync({
      post: post('posted', [{ platform: 'x', url: 'https://x.com/a/status/2' }]),
      mark: { s: 'posted', d: 'd1', l: 'https://x.com/a/status/2' },
      status: { col: STATUS, value: 'Ready' },
      link: { col: LINK, value: 'https://x.com/a/status/2' },
    });
    expect(r).toEqual({ writes: [], mark: null });
  });

  // Review 30 Oct: rows from before this shipped have no mark, and the first
  // sync used to overwrite whatever Status they had.
  it('first sync, no mark: a Ready row is left Ready whether its post went out or was cancelled', () => {
    for (const s of ['posted', 'cancelled', 'approved_scheduled']) {
      const r = planRowSync({ post: post(s), mark: null, status: { col: STATUS, value: 'Ready' } });
      expect(r.writes).toEqual([]);
    }
  });

  it('never overwrites a status the post did not move past (a word of their own, or Posted)', () => {
    const own = col('Status', { type: 'status', options: [{ id: 'x', label: 'On hold', color: 'grey' }] });
    expect(planRowSync({ post: post('posted'), mark: null, status: { col: own, value: 'On hold' } }).writes).toEqual([]);
    expect(planRowSync({ post: post('cancelled'), mark: null, status: { col: STATUS, value: 'Posted' } }).writes).toEqual([]);
    expect(planRowSync({ post: post('posted'), mark: null, status: { col: STATUS, value: 'Scheduled' } }).writes)
      .toEqual([{ col: STATUS.id, value: 'Posted' }]);
  });

  it('a Ready row becomes Posted when the send this board saw goes out', () => {
    const waiting = planRowSync({ post: post('pending_approval'), mark: null, status: { col: STATUS, value: 'Ready' } });
    expect(waiting).toEqual({ writes: [], mark: { s: 'open', d: 'd1' } });
    const approved = planRowSync({ post: post('approved_scheduled'), mark: waiting.mark, status: { col: STATUS, value: 'Ready' } });
    expect(approved.writes).toEqual([]);
    const posted = planRowSync({ post: post('posted'), mark: approved.mark, status: { col: STATUS, value: 'Ready' } });
    expect(posted.writes).toEqual([{ col: STATUS.id, value: 'Posted' }]);
    // …but a Ready row whose own send was cancelled stays Ready.
    const cancelled = planRowSync({ post: post('cancelled'), mark: approved.mark, status: { col: STATUS, value: 'Ready' } });
    expect(cancelled.writes).toEqual([]);
  });

  it('a Ready row resent as a NEW draft is not Posted by the old one', () => {
    const r = planRowSync({
      post: { ...post('posted'), draftId: 'd2' },
      mark: { s: 'open', d: 'd1' },
      status: { col: STATUS, value: 'Ready' },
    });
    expect(r.writes).toEqual([]);
  });

  it("never replaces a link someone typed, but updates its own", () => {
    const typed = planRowSync({
      post: post('posted', [{ platform: 'x', url: 'https://x.com/new' }]),
      mark: { s: 'posted', d: 'd1' },
      link: { col: LINK, value: 'https://example.com/mine' },
    });
    expect(typed).toEqual({ writes: [], mark: null });
    const own = planRowSync({
      post: post('posted', [{ platform: 'x', url: 'https://x.com/new' }]),
      mark: { s: 'posted', d: 'd1', l: 'https://x.com/old' },
      link: { col: LINK, value: 'https://x.com/old' },
    });
    expect(own.writes).toEqual([{ col: LINK.id, value: 'https://x.com/new' }]);
  });

  it('a link the person cleared is not filled again on the next poll', () => {
    const r = planRowSync({
      post: post('posted', [{ platform: 'x', url: 'https://x.com/1' }]),
      mark: { s: 'posted', d: 'd1', l: 'https://x.com/1' },
      link: { col: LINK, value: '' },
    });
    expect(r).toEqual({ writes: [], mark: null });
  });

  it('reads only marks it wrote', () => {
    expect(readMark({ s: 'posted', d: 'd1', l: 'https://x.com/1' })).toEqual({ s: 'posted', d: 'd1', l: 'https://x.com/1' });
    expect(readMark({ s: 'posted', l: 'https://x.com/1' })).toEqual({ s: 'posted', l: 'https://x.com/1' });
    expect(readMark({ s: 'weird' })).toBeNull();
    expect(readMark(null)).toBeNull();
  });
});

describe('post sync on a real sheet', () => {
  it("writes Status and Post link once, learns Cancelled, and is not the person's Ctrl+Z", () => {
    const board = makeTestBoard();
    const { blockId, tabIds } = createSheet(board.std, board.surfaceId, { title: 'Plan', tabs: [templateTab('content-calendar', { rows: 3 }).tab] });
    const snap = readTab(board.std, blockId, tabIds[0]!)!;
    const status = snap.columns.find(c => c.name === 'Status')!;
    const link = snap.columns.find(c => c.name === 'Post link')!;
    const [r1, r2, r3] = snap.rows.map(r => r.rowId!);
    setCells(board.std, blockId, [r1, r2, r3].map(row => ({ row: row!, col: status.id, value: 'Draft' })));
    board.store.captureSync();

    const data: SheetActivity = {
      series: [], authors: {}, fetchedAt: '',
      rows: {
        [r1!]: { post: post('posted', [{ platform: 'voidspace', url: 'https://voidspace.ai/p/1' }]) },
        [r2!]: { post: post('cancelled') },
        [r3!]: { post: post('pending_approval') },
      },
    };
    expect(syncTabPosts(board.std, blockId, snap.tab, data)).toBe(3);
    const y = sheetYBlock(board.store, blockId)!;
    expect(readCell(y, r1!, status.id)).toBe('Posted');
    expect(readCell(y, r1!, link.id)).toBe('https://voidspace.ai/p/1');
    expect(readCell(y, r2!, status.id)).toBe('Cancelled');
    expect(readCell(y, r3!, status.id)).toBe('Draft');
    expect(readTab(board.std, blockId, tabIds[0]!)!.columns.find(c => c.id === status.id)!.options!.map(o => o.label)).toContain('Cancelled');

    // A second read of the same outcomes writes nothing.
    expect(syncTabPosts(board.std, blockId, snap.tab, data)).toBe(0);

    // Ctrl+Z undoes the person's own last edit (Draft), not the reported status.
    board.store.undo();
    expect(readCell(y, r1!, status.id)).toBe('Posted');
    expect(readCell(y, r3!, status.id)).toBe('Idea');
  });
});
