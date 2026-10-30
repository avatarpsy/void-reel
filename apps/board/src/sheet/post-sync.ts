/**
 * A POSTED ROW SAYS SO — a calendar row's Status and Post link follow its post.
 *
 * ── THE BUG THIS CLOSES (QA 29 Oct, the founder's posting plan) ──────────────
 * Row 8 read Status "Draft" beside a Post column saying "Posted · Feed", with
 * the Post link empty; row 9 read "Draft" beside "cancelled". The Post column is
 * drawn live from Activity (`activity.ts`) and never stored, and NOTHING wrote
 * the outcome back: the review card, the scheduler and the cancel route all
 * update the draft only, and a closed board cannot be written by the server.
 * So the plan columns stayed at whatever the person or agent typed last, and
 * the agent reading the sheet saw "Draft" for a post that had gone out.
 *
 * ── THE RULE ─────────────────────────────────────────────────────────────────
 * Every Activity read (the open sheet's poll, and one pass over every calendar
 * tab when the owner opens the board) reconciles the rows it covers:
 *
 *   approved / publishing  -> Status "Scheduled"
 *   posted / partly posted -> Status "Posted", Post link = where it went live
 *   cancelled              -> Status "Cancelled"
 *
 * ON A CHANGE ONLY. Each row keeps a mark of the last outcome applied, so the
 * Status is written when the post MOVES (pending -> scheduled -> posted), never
 * on every poll. A person who sets a posted row back to Ready to post it again
 * keeps their Ready; the next outcome of that new send is what writes next.
 * Only a status the post moved past is overwritten (`planRowSync`). The link
 * is filled once into an empty cell and kept current while it still holds the
 * link this wrote; one someone typed or cleared is theirs.
 *
 * Not an undo step (`SYNC_ORIGIN`), and the owner's only: `ownBoardId` is null
 * for collaborators and viewers, so nothing here runs for them.
 */
import type { BlockStdScope } from '@blocksuite/std';

import { type PostStatus, type SheetActivity, fetchActivity, ownBoardId, setActivityListener, tabKind } from './activity';
import { type CellWrite, listSheetIds, rowSyncMark, sheetYBlock, syncCells } from './ops';
import { type CellValue, type SheetColumn, type SheetTab, type StatusChoice, cellText, readCell, readColumns, readRows, readTabs } from './sheet-data';

export type PostOutcome = 'posted' | 'scheduled' | 'cancelled' | 'open';

/** What a draft's status means for the plan. Anything else (waiting, failed, rejected) leaves the row alone. */
export function postOutcome(draftStatus: string): PostOutcome {
  switch (String(draftStatus ?? '').trim().toLowerCase()) {
    case 'posted': case 'partial': case 'published': return 'posted';
    case 'approved_scheduled': case 'publishing': case 'processing': return 'scheduled';
    case 'cancelled': case 'canceled': return 'cancelled';
    default: return 'open';
  }
}

/** The plan word for each outcome, in preference order: the content-calendar template's own first. */
const LABELS: Record<Exclude<PostOutcome, 'open'>, readonly string[]> = {
  posted: ['Posted', 'Published', 'Live', 'Done'],
  scheduled: ['Scheduled', 'Approved'],
  cancelled: ['Cancelled', 'Canceled', 'Cut', 'Skip', 'Dropped'],
};

/** The column's own choice for an outcome, or the template's word (which the column then learns). */
export function statusLabel(outcome: PostOutcome, options: readonly StatusChoice[] = []): string | null {
  if (outcome === 'open') return null;
  const names = LABELS[outcome];
  for (const name of names) {
    const hit = options.find(o => o.label.trim().toLowerCase() === name.toLowerCase());
    if (hit) return hit.label;
  }
  return names[0]!;
}

/** Where it went live: the first platform link, the Voidspace feed only when it went nowhere else. */
export function liveLink(links: ReadonlyArray<{ platform: string; url: string }> = []): string {
  const ok = links.filter(l => /^https?:\/\//i.test(l.url));
  const away = ok.find(l => !/^(voidspace|feed)$/i.test(l.platform.trim()));
  return (away ?? ok[0])?.url ?? '';
}

/** "Post link", "Post URL", "Live link": the column a posted row's link goes in. Never a plain "Link". */
const LINK_NAME = /^(post(ed)? ?(link|url)s?|(live|published) (link|url))$/i;

export function statusColumn(cols: readonly SheetColumn[]): SheetColumn | undefined {
  return cols.find(c => /^status$/i.test(c.name.trim()) && !c.bind && !c.multi && !c.hidden);
}
export function linkColumn(cols: readonly SheetColumn[]): SheetColumn | undefined {
  return cols.find(c => LINK_NAME.test(c.name.trim()) && !c.bind && !c.hidden);
}

/**
 * The mark a row keeps: the last outcome applied (`s`) for which draft (`d`),
 * and the link this filled in (`l`) — kept once written, so a link the person
 * clears is never filled again.
 */
export interface PostMark { s: PostOutcome; d?: string; l?: string }

const OUTCOMES: ReadonlySet<string> = new Set(['posted', 'scheduled', 'cancelled', 'open']);

export function readMark(raw: unknown): PostMark | null {
  const m = raw as { s?: unknown; d?: unknown; l?: unknown } | null;
  if (!m || typeof m !== 'object' || typeof m.s !== 'string' || !OUTCOMES.has(m.s)) return null;
  return {
    s: m.s as PostOutcome,
    ...(typeof m.d === 'string' && m.d ? { d: m.d } : {}),
    ...(typeof m.l === 'string' && m.l ? { l: m.l } : {}),
  };
}

/**
 * Statuses a post MOVES PAST: written over only by its outcome. Anything else
 * the person chose (Ready, Posted, a word of their own) is theirs. "Ready" is
 * the one exception, below: a Ready row whose own send went out is Posted.
 */
const PASSED = new Set(['', 'idea', 'draft', 'scheduled', 'approved']);

/**
 * One row: the cells to write and the row's next mark (null = nothing changed).
 * Pure, so the tests drive it directly.
 *
 * Rows from before this existed have no mark, so the first sync must not
 * guess: it writes only over a status the post moved past, and it leaves a
 * Ready row alone unless this board saw that same draft before it went out
 * (a row set back to Ready to send again must stay in "send what's ready").
 */
export function planRowSync(input: {
  post: PostStatus;
  mark: PostMark | null;
  status?: { col: SheetColumn; value: CellValue };
  link?: { col: SheetColumn; value: CellValue };
}): { writes: Array<{ col: string; value: string }>; mark: PostMark | null } {
  const outcome = postOutcome(input.post.draftStatus);
  const draft = String(input.post.draftId ?? '');
  const before = input.mark;
  // A mark from the first version of this (no `d`) is taken as this draft's.
  const sameDraft = !!before && (!before.d || before.d === draft);
  const prev: PostOutcome = sameDraft ? before!.s : 'open';
  const writes: Array<{ col: string; value: string }> = [];
  const next: PostMark = { s: outcome, ...(draft ? { d: draft } : {}), ...(before?.l ? { l: before.l } : {}) };

  if (outcome !== prev && outcome !== 'open' && input.status) {
    const label = statusLabel(outcome, input.status.col.options);
    const now = cellText(input.status.value).trim().toLowerCase();
    const readyWentOut = now === 'ready' && outcome === 'posted' && sameDraft;
    if (label && now !== label.toLowerCase() && (PASSED.has(now) || readyWentOut)) {
      writes.push({ col: input.status.col.id, value: label });
    }
  }

  if (outcome === 'posted' && input.link) {
    const url = liveLink(input.post.links);
    const now = cellText(input.link.value).trim();
    // Empty and never filled: fill it. Still ours: keep it current. Cleared by
    // the person after it was filled, or typed by them: theirs.
    const fill = url && ((!now && !before?.l) || (!!now && now === before?.l));
    if (fill && now !== url) writes.push({ col: input.link.col.id, value: url });
    if (fill) next.l = url;
  }

  const changed = !before || next.s !== before.s || (next.d ?? '') !== (before.d ?? '')
    || (next.l ?? '') !== (before.l ?? '');
  return { writes, mark: changed ? next : null };
}

/** Reconcile one calendar tab against an Activity read. Returns the cells written. */
export function syncTabPosts(std: BlockStdScope, sheetId: string, tab: SheetTab, data: SheetActivity | null): number {
  if (!data || std.store.readonly) return 0;
  const y = sheetYBlock(std.store, sheetId);
  if (!y) return 0;
  const cols = readColumns(y, tab.id);
  if (tabKind(tab, cols) !== 'calendar') return 0;
  const statusCol = statusColumn(cols);
  const linkCol = linkColumn(cols);
  if (!statusCol && !linkCol) return 0;

  const writes: CellWrite[] = [];
  const marks: Record<string, PostMark> = {};
  for (const row of readRows(y, tab.id)) {
    const post = data.rows[row.id]?.post;
    if (!post) continue;
    const plan = planRowSync({
      post,
      mark: readMark(rowSyncMark(y, row.id)),
      ...(statusCol ? { status: { col: statusCol, value: readCell(y, row.id, statusCol.id) } } : {}),
      ...(linkCol ? { link: { col: linkCol, value: readCell(y, row.id, linkCol.id) } } : {}),
    });
    for (const w of plan.writes) writes.push({ row: row.id, col: w.col, value: w.value });
    if (plan.mark) marks[row.id] = plan.mark;
  }
  if (!writes.length && !Object.keys(marks).length) return 0;
  return syncCells(std, sheetId, writes, marks);
}

/**
 * Keep every calendar tab in step: on each Activity read while a sheet is open,
 * and once shortly after the board opens — so the canvas card, and the server's
 * copy the agent reads, are right before anyone opens the sheet.
 */
export function installPostSync(std: BlockStdScope, opts: { delayMs?: number } = {}): void {
  setActivityListener((sheetId, tab, data) => { syncTabPosts(std, sheetId, tab, data); });
  setTimeout(() => { void syncAllOnce(std); }, opts.delayMs ?? 3000);
}

async function syncAllOnce(std: BlockStdScope): Promise<void> {
  const board = ownBoardId();
  if (!board || std.store.readonly) return;
  for (const sheetId of listSheetIds(std).slice(0, 12)) {
    const y = sheetYBlock(std.store, sheetId);
    if (!y) continue;
    for (const tab of readTabs(y)) {
      if (tabKind(tab, readColumns(y, tab.id)) !== 'calendar') continue;
      // The listener does the writing; a failed read (signed out, offline) ends the pass.
      if (!(await fetchActivity(board, sheetId, tab))) return;
    }
  }
}
