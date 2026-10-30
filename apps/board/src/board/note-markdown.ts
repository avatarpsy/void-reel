/**
 * The markdown a NOTE understands, as a list of blocks to create.
 *
 * Notes written by `board_draw` and `board_edit_canvas` go through `fillNote`
 * (canvas.ts), which used to know headings, bullets and numbered lines only.
 * A long test on 30 Oct showed what that cost: a reel script's timing table came
 * out as raw "| Time | Spoken |" and "| :--- |" rows, and every "---" between
 * sections stayed on the page as three hyphens. Tables become real table blocks
 * and rules become dividers.
 *
 * Pure, so the tests read it without a canvas.
 */

export type NoteLine =
  | { kind: 'paragraph'; type: 'text' | 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'list'; type: 'bulleted' | 'numbered'; text: string }
  | { kind: 'divider' }
  | { kind: 'table'; rows: string[][] };

/** "---", "***", "___" (three or more, spaces allowed between them). */
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
/** A table's separator row: "| --- | :---: |", "---|---", "|:--|". */
const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** The cells of one table row. "\|" is a literal pipe inside a cell. */
export function tableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out: string[] = [];
  let cell = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cell += '|'; i++; continue; }
    if (ch === '|') { out.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  out.push(cell.trim());
  return out;
}

function isPipeRow(line: string): boolean {
  const t = line.trim();
  return t.length > 1 && t.includes('|');
}

/** A row that starts and ends with a pipe reads as a table row even without a separator. */
function isFencedRow(line: string): boolean {
  const t = line.trim();
  return t.length > 2 && t.startsWith('|') && t.endsWith('|');
}

/** Only with a pipe in it: a bare "---" is a rule, not a separator. */
function isSeparator(line: string): boolean {
  return line.includes('|') && line.includes('-') && SEPARATOR.test(line);
}

/**
 * One table, or null, starting at `lines[at]`.
 *
 * GFM: a header row, a separator row, then body rows. Agents also write tables
 * without the separator, so two or more consecutive "| a | b |" rows count too.
 */
function tableAt(lines: readonly string[], at: number): { rows: string[][]; next: number } | null {
  const head = lines[at];
  if (!isPipeRow(head)) return null;
  const rows: string[][] = [];
  let i = at;

  if (at + 1 < lines.length && isSeparator(lines[at + 1])) {
    rows.push(tableCells(head));
    i = at + 2;
    while (i < lines.length && isPipeRow(lines[i]) && lines[i].trim()) {
      if (!isSeparator(lines[i])) rows.push(tableCells(lines[i]));
      i++;
    }
  } else {
    while (i < lines.length && isFencedRow(lines[i])) {
      if (!isSeparator(lines[i])) rows.push(tableCells(lines[i]));
      i++;
    }
    if (i - at < 2) return null;
  }

  if (!rows.length) return null;
  // Every row as wide as the widest, so the table block gets a full grid.
  const width = Math.max(...rows.map(r => r.length));
  return { rows: rows.map(r => [...r, ...Array(width - r.length).fill('')]), next: i };
}

export function parseNoteMarkdown(text: string): NoteLine[] {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: NoteLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();

    const table = tableAt(lines, i);
    if (table) {
      out.push({ kind: 'table', rows: table.rows });
      i = table.next - 1;
      continue;
    }
    // Before bullets: "- - -" and "* * *" are rules, not list items.
    if (RULE.test(line)) { out.push({ kind: 'divider' }); continue; }

    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);

    if (bullet) out.push({ kind: 'list', type: 'bulleted', text: bullet[1] });
    else if (numbered) out.push({ kind: 'list', type: 'numbered', text: numbered[1] });
    else if (heading) {
      const level = Math.min(heading[1].length, 3) as 1 | 2 | 3;
      out.push({ kind: 'paragraph', type: `h${level}`, text: heading[2] });
    } else out.push({ kind: 'paragraph', type: 'text', text: line });
  }
  return out;
}
