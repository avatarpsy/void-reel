import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { addRows, createSheet, readTab, setCells } from './ops';
import { SheetGrid } from './grid';

// QA 29 Oct 2026: opening a sheet selected row 1's Date cell and the first key
// pressed ("Z") started editing it.
describe('a sheet that has just opened', () => {
  it('types into no cell until one is chosen', async () => {
    const b = makeTestBoard();
    const { blockId, tabIds } = createSheet(b.std, b.surfaceId, { tabs: [{ name: 'Plan', columns: [{ name: 'Idea' }] }] });
    const tabId = tabIds[0]!;
    addRows(b.store, blockId, tabId, 2);
    const key = readTab(b.std, blockId, tabId)!.rows[0]!.key;
    const colId = readTab(b.std, blockId, tabId)!.columns[0]!.id;
    setCells(b.std, blockId, [{ row: key, col: colId, value: 'keep me' }]);

    const host = document.createElement('div');
    document.body.append(host);
    const grid = new SheetGrid(host, { std: b.std, blockId, tabId, readonly: false });
    const sink = host.querySelector<HTMLTextAreaElement>('[data-sink]')!;

    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', bubbles: true, cancelable: true }));
    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await new Promise(r => requestAnimationFrame(() => r(null)));
    expect(host.querySelector('[data-editor]')).toBeNull();
    expect(host.querySelector('.vsg-cell.is-active')).toBeNull();

    // An arrow key is a deliberate way in: it picks the first cell, and then Enter edits it.
    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    sink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(host.querySelector('[data-editor]')).not.toBeNull();
    grid.destroy();
    host.remove();
  });
});
