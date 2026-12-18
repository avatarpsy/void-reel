// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { renderedNoteHeight } from './note-height';

function drawNote(id: string, width: number, height: number): void {
  const el = document.createElement('affine-edgeless-note');
  el.dataset.blockId = id;
  el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height, toJSON() {} }) as DOMRect;
  document.body.append(el);
}

afterEach(() => { document.body.innerHTML = ''; delete document.body.dataset.docReflow; });

describe('renderedNoteHeight', () => {
  it('scales the drawn height back to board units by the drawn width', () => {
    drawNote('a', 400, 500); // drawn at half size
    expect(renderedNoteHeight('a', 800)).toBe(1000);
  });

  it('says nothing about a note drawn at a phone\'s width in document focus', () => {
    // Reflowed to 358px, its drawn height says nothing about the board: read as
    // the model width it would be 2.2x too tall and push the board around.
    drawNote('a', 358, 1834);
    document.body.dataset.docReflow = 'a';
    expect(renderedNoteHeight('a', 800)).toBeNull();
    expect(renderedNoteHeight('b', 800)).toBeNull(); // not drawn at all
  });
});
