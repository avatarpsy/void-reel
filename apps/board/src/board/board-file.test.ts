import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { boardStoreExtensions } from '../blocksuite/extensions.store';
import { boardViewExtensions } from '../blocksuite/extensions.view';
import { makeTestBoard } from '../blocksuite/test-board';
import { BoardWorkspace } from '../blocksuite/workspace';
import { BlockStdScope } from '@blocksuite/std';
import { noteToMarkdown, placeMarkdownDocument } from '../document/note-io';
import { ensureScript, readScript, writeScript } from '../shot/screenplay-doc';
import { SHOT_GAP, SHOT_H, SHOT_W } from '../shot/model';
import { createShots, readShots, setShotFields, shotNumberOf } from '../shot/shots';
import * as file from './board-file';
import type { DocBlock } from './board-file';

const say = (insert: string): file.Span[] => [{ insert }];
const p = (s: string, type: any = 'text'): DocBlock => ({ kind: 'paragraph', type, text: say(s) });
const BLOCKS: DocBlock[] = [
  p('My plan', 'h1'),
  { kind: 'paragraph', type: 'text', text: [{ insert: 'Hello ' }, { insert: 'bold', attributes: { bold: true } }, { insert: ' and ' }, { insert: 'link', attributes: { link: 'https://x.y/z' } }] },
  p('Part two', 'h2'),
  { kind: 'list', type: 'bulleted', text: say('one'), children: [{ kind: 'list', type: 'bulleted', text: say('nested') }] },
  { kind: 'list', type: 'numbered', text: say('first'), order: 1 },
  { kind: 'list', type: 'todo', text: say('done'), checked: true },
  p('a quote', 'quote'), { kind: 'divider' },
  { kind: 'table', rows: [[say('A'), say('B')], [say('1'), say('2')]] },
];

/** Mount a file the way the app does. */
let n = 0;
function open(bytes: Uint8Array) {
  const id = `file-${++n}`; const ydoc = new Y.Doc({ guid: id });
  Y.applyUpdate(ydoc, bytes);
  const workspace = new BoardWorkspace({ id, ydoc });
  const doc = (workspace as any).getDoc?.(id) ?? workspace.createDoc(id);
  const store = doc.getStore({ extensions: boardStoreExtensions() });
  store.load?.();
  const std = new BlockStdScope({ store, extensions: boardViewExtensions() });
  std.render(); std.mount();
  return { std, store, workspace, doc: ydoc, surfaceId: file.ensureRoots(ydoc).surfaceId, pageId: file.ensureRoots(ydoc).pageId };
}
const made = (fn: (d: Y.Doc) => void) => { const d = new Y.Doc(); d.transact(() => fn(d)); return d; };
const shape = (d: Y.Doc, flavour: string) => {
  const b = [...file.blocksOf(d).values()].find((x) => x.get('sys:flavour') === flavour)!; // (a real board also names some fields it leaves undefined)
  const type = (v: unknown) => (v instanceof Y.Text ? 'text' : v instanceof Y.Map ? 'map' : v instanceof Y.Array ? 'array' : v === null ? 'null' : typeof v);
  return { version: b.get('sys:version'), props: Object.fromEntries([...b].filter(([k, v]) => v !== undefined && k.startsWith('prop:') && !/^prop:(rows|columns|cells)\./.test(k)).map(([k, v]) => [k, type(v)]).sort()) };
};

describe('a board written as a file', () => {
  it('has exactly the fields a real board writes', async () => {
    const real = makeTestBoard();
    writeScript(real.std, real.surfaceId, 'x'); createShots(real.std, real.surfaceId, ['Shot 1']);
    await placeMarkdownDocument(real as any, '# A\n\ntext\n\n- one\n\n---\n\n| A |\n|---|\n| 1 |\n');
    const mine = made((d) => { file.writeScriptFile(d, 'x'); file.addShotsFile(d, [{ title: 'Shot 1' }]); file.addNoteFile(d, BLOCKS); });
    for (const f of ['affine:page', 'affine:surface', 'voidspace:screenplay', 'voidspace:shot', 'affine:note', 'affine:paragraph', 'affine:list', 'affine:divider', 'affine:table']) {
      expect(shape(mine, f), f).toEqual(shape(real.doc, f));
    }
  });

  it('opens as a real script, shot cards and document', async () => {
    const d = made((x) => {
      file.writeScriptFile(x, 'Title: X\n\n.ROOM\n\nA cup.\n', 'script1');
      file.addShotsFile(x, [{ id: 's1', title: 'Shot 1', action: 'a cup', voiceover: 'hi', durationSec: 4 }, { id: 's2', title: 'Shot 2' }]);
      file.addNoteFile(x, BLOCKS, 'note1');
    });
    const b = open(Y.encodeStateAsUpdate(d));
    expect(readScript(b.std)).toContain('A cup.');
    expect(readShots(b.std).map((s) => [s.id, s.action, s.voiceover, s.durationSec])).toEqual([['s1', 'a cup', 'hi', 4], ['s2', '', '', 0]]);
    expect(shotNumberOf(b.std, 's2')).toBe(2);
    const md = await noteToMarkdown(b as any, 'note1');
    for (const s of ['# My plan', '**bold**', '[link](https://x.y/z)', 'nested', '1. first', '[x] done', '> a quote', '| A']) expect(md).toContain(s);
  });

  it('puts things where the board does, and never on top of each other', () => {
    const real = makeTestBoard();
    const script = ensureScript(real.std, real.surfaceId);
    const [a, b] = createShots(real.std, real.surfaceId, ['1', '2']);
    const xywh = (id: string) => JSON.parse((real.store.getBlock(id)!.model.props as any).xywh);
    expect(xywh(script.id)).toEqual([...file.SCRIPT_BOX]);
    expect(xywh(a!)).toEqual([file.FIRST_SHOT_X, 0, file.SHOT_BOX.w, file.SHOT_BOX.h]);
    expect(xywh(b!)[0]).toBe(file.FIRST_SHOT_X + file.SHOT_BOX.w + file.SHOT_BOX.gap);
    expect([SHOT_W, SHOT_H, SHOT_GAP]).toEqual([file.SHOT_BOX.w, file.SHOT_BOX.h, file.SHOT_BOX.gap]);
    const d = made((x) => { file.addNoteFile(x, BLOCKS); file.addNoteFile(x, BLOCKS); });
    const lefts = [...file.blocksOf(d).values()].filter((x) => x.get('sys:flavour') === 'affine:note').map((x) => JSON.parse(String(x.get('prop:xywh')))[0]).sort((p1, p2) => p1 - p2);
    expect(lefts[1] - lefts[0]).toBeGreaterThan(1000);
  });

  it('reads what a person changed on a real board', () => {
    const real = makeTestBoard();
    writeScript(real.std, real.surfaceId, 'hello');
    const [id] = createShots(real.std, real.surfaceId, ['Shot 1']);
    setShotFields(real.std, id!, { action: 'a new picture', voiceover: 'new words' } as any);
    expect(file.readScriptFile(real.doc)?.text).toBe('hello');
    expect(file.readShotsFile(real.doc)[0]).toMatchObject({ id, action: 'a new picture', voiceover: 'new words' });
  });

  it('keeps what a person types while an agent writes', () => {
    const base = made((d) => { file.addNoteFile(d, [p('Plan', 'h1'), p('one'), p('Next', 'h2'), p('two')], 'n1'); });
    const person = new Y.Doc(); Y.applyUpdate(person, Y.encodeStateAsUpdate(base));
    const line = file.readNoteFile(person, 'n1')!.blocks[1]!.id;
    (file.blocksOf(person).get(line)!.get('prop:text') as Y.Text).insert(3, ' more');
    base.transact(() => { expect(file.writeSectionFile(base, 'n1', 'next', [p('Next', 'h2'), p('three')])).toBe('replaced'); });
    Y.applyUpdate(person, Y.encodeStateAsUpdate(base));
    expect(file.readNoteFile(person, 'n1')!.blocks.map((x) => file.plainText(x.block!))).toEqual(['Plan', 'one more', 'Next', 'three']);
  });

  it('writes only what changed, once', () => {
    const d = made((x) => { file.writeScriptFile(x, 'a'); file.addShotsFile(x, [{ id: 's1', action: 'x' }]); file.addNoteFile(x, BLOCKS, 'n1'); });
    const before = Y.encodeStateVector(d);
    d.transact(() => { file.writeScriptFile(d, 'a'); file.addShotsFile(d, [{ id: 's1', action: 'x' }]); file.replaceNoteFile(d, 'n1', BLOCKS); });
    expect(Y.encodeStateAsUpdate(d, before).length).toBeLessThan(80);
    expect(file.readShotsFile(d)).toHaveLength(1);
  });

  it('counts z-indexes on, past a roll-over', () => {
    const d = made((x) => { file.addShotsFile(x, Array.from({ length: 70 }, (_, i) => ({ title: `${i}` }))); });
    const keys = [...file.blocksOf(d).values()].map((b) => b.get('prop:index')).filter(Boolean) as string[];
    expect(new Set(keys).size).toBe(70);
    expect(keys).toEqual([...keys].sort());
  });
});
