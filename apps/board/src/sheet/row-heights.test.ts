import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { addRows, coerce, createSheet, readRowHeights, readTab, setRowHeights, sheetYBlock, updateTab } from './ops';

function sheetWithRows(n: number) {
  const b = makeTestBoard();
  const { blockId, tabIds } = createSheet(b.std, b.surfaceId, { tabs: [{ name: 'Plan', columns: [{ name: 'Idea' }] }] });
  const tabId = tabIds[0]!;
  addRows(b.store, blockId, tabId, n);
  const keys = readTab(b.std, blockId, tabId)!.rows.map(r => r.key);
  return { ...b, blockId, tabId, keys };
}

describe('row heights', () => {
  // QA 29 Oct 2026: dragging row 1 to 114 px made every row 114 px.
  it('gives one row its own height and leaves the others alone', () => {
    const s = sheetWithRows(3);
    setRowHeights(s.store, s.blockId, s.tabId, { [s.keys[0]!]: 114 });
    expect(readRowHeights(sheetYBlock(s.store, s.blockId), s.tabId)).toEqual({ [s.keys[0]!]: 114 });
    expect(readTab(s.std, s.blockId, s.tabId)!.tab.rowHeight).toBeUndefined();
  });

  it('keeps a tab-wide height from before as the default, and can reset everything', () => {
    const s = sheetWithRows(2);
    updateTab(s.store, s.blockId, s.tabId, { rowHeight: 239 });
    setRowHeights(s.store, s.blockId, s.tabId, { [s.keys[1]!]: 34 });
    expect(readTab(s.std, s.blockId, s.tabId)!.tab.rowHeight).toBe(239);
    expect(readRowHeights(sheetYBlock(s.store, s.blockId), s.tabId)).toEqual({ [s.keys[1]!]: 34 });

    setRowHeights(s.store, s.blockId, s.tabId, {}, { all: true });
    expect(readTab(s.std, s.blockId, s.tabId)!.tab.rowHeight).toBeUndefined();
    expect(readRowHeights(sheetYBlock(s.store, s.blockId), s.tabId)).toEqual({});
  });

  it('forgets a row height with null, and clamps to the limits', () => {
    const s = sheetWithRows(2);
    setRowHeights(s.store, s.blockId, s.tabId, { [s.keys[0]!]: 9999, [s.keys[1]!]: 2 });
    expect(readRowHeights(sheetYBlock(s.store, s.blockId), s.tabId)).toEqual({ [s.keys[0]!]: 480, [s.keys[1]!]: 34 });
    setRowHeights(s.store, s.blockId, s.tabId, { [s.keys[0]!]: null, [s.keys[1]!]: null });
    expect(readRowHeights(sheetYBlock(s.store, s.blockId), s.tabId)).toEqual({});
  });
});

describe('a date typed into a date column', () => {
  it('is stored as a date even without a year', () => {
    expect(coerce('2026-11-07', 'date')).toBe('2026-11-07');
    expect(coerce('7 Nov', 'date')).toMatch(/^\d{4}-11-07$/);
    expect(coerce('soon', 'date')).toBe('soon');
  });
});
