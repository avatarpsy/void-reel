import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { readBlockMeta, writeBlockMeta } from './board-meta';

describe('writeBlockMeta', () => {
  it('never stores an undefined field (a shared board refused them)', () => {
    const doc = new Y.Doc();
    writeBlockMeta(doc, 'b', { mediaId: undefined, kind: 'image', createdBy: 'agent' });
    const stored = doc.getMap('boardMeta').get('b') as Record<string, unknown>;
    expect(Object.keys(stored)).toEqual(['kind', 'createdBy']);
    // and an older record that already had one is cleaned on the next write
    doc.getMap('boardMeta').set('c', { mediaId: undefined, name: 'x' });
    writeBlockMeta(doc, 'c', { kind: 'image' });
    expect(Object.keys(doc.getMap('boardMeta').get('c') as object)).toEqual(['name', 'kind']);
    expect(readBlockMeta(doc, 'b')?.kind).toBe('image');
  });
});
