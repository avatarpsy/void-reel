import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import type { MountedBoard } from '../blocksuite/editor';
import { makeTestBoard, type TestBoard } from '../blocksuite/test-board';
import { installAgentTouch, type AgentTouch } from './agent-touch';

let board: TestBoard, touch: AgentTouch, root: HTMLElement;

const note = (x: number) => {
  const id = board.store.addBlock('affine:note', { xywh: `[${x},0,300,100]`, index: 'a0' } as never, board.pageId);
  const p = board.store.addBlock('affine:paragraph', { text: new Text('one') } as never, id);
  return { id, p };
};
const lit = () => [...root.querySelectorAll<HTMLElement>('.vs-touch')].map(e => e.dataset.item);
const set = (id: string, props: object) => board.store.updateBlock(board.store.getBlock(id)!.model, props as never);

beforeEach(() => {
  board = makeTestBoard();
  root = document.createElement('div');
  document.body.append(root);
  const mounted = { ...board, host: board.std.host as unknown as HTMLElement } as unknown as MountedBoard;
  touch = installAgentTouch(mounted, root, { remote: true });
});
afterEach(() => { touch.destroy(); root.remove(); });

describe('what the agent changed lights up', () => {
  it('a new note, and nothing for the person\'s own edits', () => {
    note(0);
    expect(lit()).toEqual([]);
    const done = touch.watch();
    const b = note(400);
    done();
    expect(lit()).toEqual([b.id]);
    note(800);
    expect(lit()).toEqual([b.id]);
  });

  it('a changed line lights the note it is in; so does a removed one', () => {
    const a = note(0), b = note(400);
    let done = touch.watch();
    set(a.p, { type: 'h1' });
    done();
    expect(lit()).toEqual([a.id]);
    done = touch.watch();
    board.store.deleteBlock(board.store.getBlock(b.p)!.model);
    done();
    expect(lit()).toEqual([a.id, b.id]);
  });

  it('notes that only slid along stay dark, unless named or the only one', () => {
    const a = note(0), b = note(400), c = note(800);
    let done = touch.watch();
    set(b.id, { xywh: '[500,0,300,100]' });
    set(c.id, { xywh: '[900,0,300,100]' });
    done({ type: 'voidspace:board-arrange' });
    expect(lit()).toEqual([]);
    done = touch.watch();
    set(b.id, { xywh: '[510,0,300,100]' });
    set(c.id, { xywh: '[910,0,300,100]' });
    done({ ops: [{ op: 'move', id: b.id }] });
    expect(lit()).toEqual([b.id]);
    done = touch.watch();
    set(a.id, { xywh: '[10,0,300,100]' });
    done();
    expect(lit()).toEqual([b.id, a.id]);
  });

  it('a shape drawn on the canvas, which has no element of its own', () => {
    const surface = board.std.get(GfxControllerIdentifier).surface!;
    const done = touch.watch();
    const id = surface.addElement({ type: 'shape', xywh: '[0,0,100,100]' } as never);
    done();
    expect(lit()).toEqual([id]);
  });

  it('a removed item lights nothing', () => {
    const a = note(0);
    const done = touch.watch();
    board.store.deleteBlock(board.store.getBlock(a.id)!.model);
    done();
    expect(lit()).toEqual([]);
  });

  it('a change from the server lights up, but a board catching up does not', async () => {
    const a = note(0);
    const many = Array.from({ length: 14 }, (_, i) => note(400 * (i + 1)));
    // The same board, somewhere else.
    const other = new Y.Doc();
    const pages = [board.doc, ...board.doc.getSubdocs()];
    const source = pages.find(d => d.getMap('blocks').size > 0)!;
    Y.applyUpdate(other, Y.encodeStateAsUpdate(source));
    const write = async (ids: string[]) => {
      const before = Y.encodeStateVector(other);
      other.transact(() => { for (const id of ids) (other.getMap('blocks').get(id) as Y.Map<unknown>).set('prop:type', 'h2'); });
      Y.applyUpdate(source, Y.encodeStateAsUpdate(other, before), 'remote');
      await new Promise(r => setTimeout(r, 120));
    };
    await write(many.map(n => n.p));
    expect(lit()).toEqual([]);
    await write([a.p]);
    expect(lit()).toEqual([a.id]);
  });
});
