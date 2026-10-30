import { describe, expect, it } from 'vitest';

import { parseNoteMarkdown, tableCells } from './note-markdown';

describe('note markdown', () => {
  it('reads a GFM table, dropping the separator row', () => {
    const out = parseNoteMarkdown('| Time | Spoken |\n| :--- | ---: |\n| 0-3s | Hook |\n| 3-8s | Turn |');
    expect(out).toEqual([{ kind: 'table', rows: [['Time', 'Spoken'], ['0-3s', 'Hook'], ['3-8s', 'Turn']] }]);
  });

  it('reads a table with no outer pipes', () => {
    const out = parseNoteMarkdown('Time | Spoken\n--- | ---\n0-3s | Hook');
    expect(out).toEqual([{ kind: 'table', rows: [['Time', 'Spoken'], ['0-3s', 'Hook']] }]);
  });

  it('reads piped rows written without a separator as a table', () => {
    const out = parseNoteMarkdown('| A | B |\n| 1 | 2 |');
    expect(out).toEqual([{ kind: 'table', rows: [['A', 'B'], ['1', '2']] }]);
  });

  it('pads short rows so the grid is full', () => {
    const out = parseNoteMarkdown('| A | B | C |\n|---|---|---|\n| 1 |');
    expect(out[0]).toEqual({ kind: 'table', rows: [['A', 'B', 'C'], ['1', '', '']] });
  });

  it('turns ---, *** and ___ into dividers, not text or bullets', () => {
    const out = parseNoteMarkdown('Intro\n---\n* * *\n___\n- item');
    expect(out.map(l => l.kind)).toEqual(['paragraph', 'divider', 'divider', 'divider', 'list']);
  });

  it('keeps a sentence with a pipe in it as text', () => {
    expect(parseNoteMarkdown('Hook | then the turn')).toEqual([
      { kind: 'paragraph', type: 'text', text: 'Hook | then the turn' },
    ]);
  });

  it('keeps headings, bullets and numbered lines as before', () => {
    expect(parseNoteMarkdown('# Plan\n#### Small\n- a\n2. b')).toEqual([
      { kind: 'paragraph', type: 'h1', text: 'Plan' },
      { kind: 'paragraph', type: 'h3', text: 'Small' },
      { kind: 'list', type: 'bulleted', text: 'a' },
      { kind: 'list', type: 'numbered', text: 'b' },
    ]);
  });

  it('keeps an escaped pipe inside a cell', () => {
    expect(tableCells('| a \\| b | c |')).toEqual(['a | b', 'c']);
  });
});
