/**
 * THE BOARD AS A FILE: written and read with no page open.
 *
 * Founder, 26 Dec 2026: "allow agent to use board without opening it". A board is
 * a Yjs document, and everything an agent puts on one (the script, a document, a
 * shot card) is a few fields in it. This file is the one writer of that layout
 * outside a mounted board, and it is pure: it imports nothing but `yjs`.
 * `scripts/build-board.mjs` copies it to
 * `Voidspace-Website/main/server/utils/board-file.generated.ts`.
 *
 * `board-file.test.ts` opens what it writes in a REAL board (the same store and
 * schemas the app mounts), so a field added to a shot or a note fails there
 * instead of on somebody's screen.
 *
 * Nothing here deletes a person's work: a change touches only the fields and
 * blocks that differ, and the caller saves it through the board's own merge.
 */
import * as Y from 'yjs';

type YBlock = Y.Map<unknown>;
const SCREENPLAY = 'voidspace:screenplay';
const SHOT = 'voidspace:shot';
const NOTE = 'affine:note';

// The board's own geometry (shot/layout.ts, shot/model.ts, shot/screenplay-doc.ts); pinned by the test.
export const SCRIPT_BOX = [-1612, 0, 640, 860] as const;
export const FIRST_SHOT_X = 360;
export const SHOT_BOX = { w: 640, h: 1020, gap: 56 } as const;
const NOTE_W = 1000;
const NOTE_GAP = 160;

export const blocksOf = (doc: Y.Doc) => doc.getMap<YBlock>('blocks');
const flavour = (b: YBlock | undefined) => String(b?.get('sys:flavour') ?? '');
const kids = (b: YBlock | undefined): string[] => ((b?.get('sys:children') as Y.Array<string> | undefined)?.toArray() ?? []);
const find = (doc: Y.Doc, f: string): string[] => [...blocksOf(doc)].filter(([, b]) => flavour(b) === f).map(([id]) => id).sort();
const box = (b: YBlock | undefined): number[] => {
  try { const v = JSON.parse(String(b?.get('prop:xywh') ?? '')); return Array.isArray(v) && v.length === 4 ? v.map(Number) : [0, 0, 0, 0]; }
  catch { return [0, 0, 0, 0]; }
};
const text = (v: unknown): string => (v instanceof Y.Text ? v.toString() : typeof v === 'string' ? v : '');

let seq = 0;
/** An id no other block has: time, a counter and chance. */
export function blockId(): string {
  return `f${Date.now().toString(36)}${(seq++ % 1296).toString(36).padStart(2, '0')}${Math.random().toString(36).slice(2, 8)}`;
}

/** Plain JSON as the Yjs types BlockSuite stores it in. */
function shared(v: unknown): unknown {
  if (v instanceof Y.AbstractType) return v;
  if (Array.isArray(v)) return Y.Array.from(v.map(shared) as any[]);
  if (v && typeof v === 'object') {
    const m = new Y.Map<unknown>();
    for (const [k, x] of Object.entries(v)) if (x !== undefined) m.set(k, shared(x));
    return m;
  }
  return v;
}
/** ...and back. */
export function plain(v: unknown): any {
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Map) return Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]));
  if (v instanceof Y.Array) return v.toArray().map(plain);
  return v;
}

function put(doc: Y.Doc, id: string, name: string, version: number, props: Record<string, unknown>, children: string[] = []): string {
  const b = new Y.Map<unknown>();
  b.set('sys:id', id); b.set('sys:flavour', name); b.set('sys:version', version);
  b.set('sys:children', Y.Array.from(children));
  for (const [k, v] of Object.entries(props)) b.set(`prop:${k}`, shared(v));
  blocksOf(doc).set(id, b);
  return id;
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** The next z-index after every one on the board (the integer step of `fractional-indexing`). */
export function nextIndex(doc: Y.Doc): string {
  const at = [...blocksOf(doc).values()].map((b) => b.get('prop:index'))
    .filter((k): k is string => typeof k === 'string' && /^[a-y]/.test(k)).sort().pop();
  if (!at) return 'a0';
  const len = at.charCodeAt(0) - 97 + 2;
  const d = at.slice(1, len).padEnd(len - 1, '0').split('');
  for (let i = d.length - 1; i >= 0; i--) {
    const n = DIGITS.indexOf(d[i]!) + 1;
    if (n < DIGITS.length) { d[i] = DIGITS[n]!; return at[0] + d.join(''); }
    d[i] = '0';
  }
  return String.fromCharCode(at.charCodeAt(0) + 1) + d.join('') + '0';
}

/** The page and canvas every board has, made when this one has none. */
export function ensureRoots(doc: Y.Doc): { pageId: string; surfaceId: string } {
  const id = doc.getMap<string>('boardIdentity');
  const blocks = blocksOf(doc);
  const pick = (f: string, key: string) => {
    const all = find(doc, f); const named = id.get(key);
    return named && blocks.has(named) ? named : all[0];
  };
  let surfaceId = pick('affine:surface', 'surfaceId');
  let pageId = pick('affine:page', 'pageId');
  if (!surfaceId) {
    surfaceId = put(doc, blockId(), 'affine:surface', 5, { elements: { type: '$blocksuite:internal:native$', value: {} } });
    if (pageId) (blocks.get(pageId)!.get('sys:children') as Y.Array<string>).insert(0, [surfaceId]);
  }
  if (!pageId) pageId = put(doc, blockId(), 'affine:page', 2, { title: new Y.Text() }, [surfaceId]);
  return { pageId, surfaceId };
}

const addChild = (doc: Y.Doc, parent: string, id: string) => (blocksOf(doc).get(parent)!.get('sys:children') as Y.Array<string>).push([id]);

// ── the script ───────────────────────────────────────────────────────────────

export function readScriptFile(doc: Y.Doc): { id: string; text: string } | null {
  const id = find(doc, SCREENPLAY)[0];
  return id ? { id, text: text(blocksOf(doc).get(id)!.get('prop:text')) } : null;
}

/** The board's one script, as Fountain. Whole: a script is a shape. */
export function writeScriptFile(doc: Y.Doc, fountain: string, id?: string): string {
  const had = readScriptFile(doc);
  if (had) {
    if (had.text !== fountain) blocksOf(doc).get(had.id)!.set('prop:text', fountain);
    return had.id;
  }
  const { surfaceId } = ensureRoots(doc);
  const made = put(doc, id || blockId(), SCREENPLAY, 1, {
    text: fountain, xywh: JSON.stringify(SCRIPT_BOX), index: nextIndex(doc), lockedBySelf: false, scale: 1, rotate: 0,
  });
  addChild(doc, surfaceId, made);
  return made;
}

// ── shots ────────────────────────────────────────────────────────────────────

export interface FileShot {
  id: string; title: string; action: string; voiceover: string; camera: string; durationSec: number;
  sceneKey: string; media: Array<Record<string, any>>; takes: Array<Record<string, any>>; chosenTakeId: string;
}
type ShotPatch = Partial<Omit<FileShot, 'id'>> & { model?: string; aspect?: string; resolution?: string; voiceMode?: string };

const SHOT_EMPTY = {
  title: '', action: '', voiceover: '', lines: '', camera: '', media: [], takes: [], chosenTakeId: '', voiceMode: '', model: '',
  durationSec: 0, resolution: '', aspect: '', kind: 'clip', composition: '', compositionVars: {}, graphics: [], sceneKey: '', inputMode: '',
} as const;

/** The shots in the order the board shows them: rows top to bottom, then left to right. */
export function readShotsFile(doc: Y.Doc): FileShot[] {
  return find(doc, SHOT).map((id) => {
    const b = blocksOf(doc).get(id)!;
    const p = (k: string) => plain(b.get(`prop:${k}`));
    return { at: box(b), shot: { id, title: String(p('title') ?? ''), action: String(p('action') ?? ''), voiceover: String(p('voiceover') ?? ''),
      camera: String(p('camera') ?? ''), durationSec: Number(p('durationSec')) || 0, sceneKey: String(p('sceneKey') ?? ''),
      media: p('media') ?? [], takes: p('takes') ?? [], chosenTakeId: String(p('chosenTakeId') ?? '') } as FileShot };
  }).sort((a, b) => a.at[1]! - b.at[1]! || a.at[0]! - b.at[0]!).map((x) => x.shot);
}

/** Change the named fields of a shot; only what differs is written. False when it is not on the board. */
export function patchShotFile(doc: Y.Doc, id: string, patch: ShotPatch): boolean {
  const b = blocksOf(doc).get(id);
  if (!b || flavour(b) !== SHOT) return false;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || !(k in SHOT_EMPTY)) continue;
    if (JSON.stringify(plain(b.get(`prop:${k}`)) ?? null) !== JSON.stringify(v)) b.set(`prop:${k}`, shared(v));
  }
  return true;
}

/** Shot cards at the end of the filmstrip. An id already on the board is changed instead of added twice. */
export function addShotsFile(doc: Y.Doc, shots: Array<ShotPatch & { id?: string }>): string[] {
  const { surfaceId } = ensureRoots(doc);
  const boxes = find(doc, SHOT).map((id) => box(blocksOf(doc).get(id)));
  const y = boxes.length ? Math.max(...boxes.map((b) => b[1]!)) : 0;
  const row = boxes.filter((b) => b[1] === y);
  let x = row.length ? Math.max(...row.map((b) => b[0]! + b[2]!)) + SHOT_BOX.gap : FIRST_SHOT_X;
  return shots.map(({ id, ...props }) => {
    if (id && patchShotFile(doc, id, props)) return id;
    const known = Object.fromEntries(Object.entries(props).filter(([k, v]) => k in SHOT_EMPTY && v !== undefined));
    const made = put(doc, id || blockId(), SHOT, 1, { ...SHOT_EMPTY, ...known,
      xywh: JSON.stringify([x, y, SHOT_BOX.w, SHOT_BOX.h]), index: nextIndex(doc), lockedBySelf: false, scale: 1, rotate: 0 });
    addChild(doc, surfaceId, made);
    x += SHOT_BOX.w + SHOT_BOX.gap;
    return made;
  });
}

/** Take cards off the board (a shot list replaced before anything was made). */
export function removeShotsFile(doc: Y.Doc, ids: readonly string[]): void {
  for (const id of ids) {
    if (flavour(blocksOf(doc).get(id)) !== SHOT) continue;
    for (const b of blocksOf(doc).values()) {
      const list = b.get('sys:children') as Y.Array<string> | undefined;
      const at = list?.toArray().indexOf(id) ?? -1;
      if (at >= 0) list!.delete(at, 1);
    }
    blocksOf(doc).delete(id);
  }
}

// ── documents ────────────────────────────────────────────────────────────────

export interface Span { insert: string; attributes?: { bold?: true; italic?: true; strike?: true; code?: true; link?: string } }
export type DocBlock =
  | { kind: 'paragraph'; type: 'text' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'quote'; text: Span[] }
  | { kind: 'list'; type: 'bulleted' | 'numbered' | 'todo'; text: Span[]; checked?: boolean; order?: number; children?: DocBlock[] }
  | { kind: 'table'; rows: Span[][][] }
  | { kind: 'divider' };

const rich = (spans: Span[]) => { const t = new Y.Text(); t.applyDelta(spans.filter((s) => s.insert)); return t; };

function putDocBlock(doc: Y.Doc, b: DocBlock): string {
  const id = blockId();
  if (b.kind === 'divider') return put(doc, id, 'affine:divider', 1, {});
  if (b.kind === 'paragraph') return put(doc, id, 'affine:paragraph', 1, { type: b.type, text: rich(b.text), collapsed: false });
  if (b.kind === 'list') {
    return put(doc, id, 'affine:list', 1, { type: b.type, text: rich(b.text), checked: b.checked === true, collapsed: false,
      order: b.type === 'numbered' ? b.order ?? 1 : null }, (b.children ?? []).map((c) => putDocBlock(doc, c)));
  }
  const props: Record<string, unknown> = {};
  const pad = (n: number) => `a${DIGITS[Math.floor(n / 62) % 62]}${DIGITS[n % 62]}V`;
  const cols = Array.from({ length: Math.max(1, ...b.rows.map((r) => r.length)) }, () => blockId());
  cols.forEach((c, i) => { props[`columns.${c}.columnId`] = c; props[`columns.${c}.order`] = pad(i); });
  b.rows.forEach((r, i) => {
    const row = blockId();
    props[`rows.${row}.rowId`] = row; props[`rows.${row}.order`] = pad(i);
    cols.forEach((c, j) => { props[`cells.${row}:${c}.text`] = rich(r[j] ?? []); });
  });
  return put(doc, id, 'affine:table', 1, props);
}

const spansOf = (v: unknown): Span[] => (v instanceof Y.Text ? (v.toDelta() as Span[]) : typeof v === 'string' && v ? [{ insert: v }] : []);

/** One block as this file writes it; null for a kind it does not write (a picture, a bookmark): that block is left alone. */
function readDocBlock(doc: Y.Doc, id: string): DocBlock | null {
  const b = blocksOf(doc).get(id);
  const p = (k: string) => b!.get(`prop:${k}`);
  switch (flavour(b)) {
    case 'affine:divider': return { kind: 'divider' };
    case 'affine:paragraph': return { kind: 'paragraph', type: (p('type') as any) ?? 'text', text: spansOf(p('text')) };
    case 'affine:list': {
      const children = kids(b).map((c) => readDocBlock(doc, c)).filter((c): c is DocBlock => !!c);
      return { kind: 'list', type: (p('type') as any) ?? 'bulleted', text: spansOf(p('text')),
        ...(p('type') === 'todo' ? { checked: p('checked') === true } : {}), ...(p('type') === 'numbered' ? { order: Number(p('order')) || 1 } : {}),
        ...(children.length ? { children } : {}) };
    }
    case 'affine:table': {
      const line = (what: 'rows' | 'columns', key: string) => [...b!.keys()]
        .map((k) => new RegExp(`^prop:${what}\\.(.+)\\.${key}$`).exec(k)?.[1]).filter((x): x is string => !!x)
        .sort((x, y) => (String(b!.get(`prop:${what}.${x}.order`)) < String(b!.get(`prop:${what}.${y}.order`)) ? -1 : 1));
      const cols = line('columns', 'columnId');
      return { kind: 'table', rows: line('rows', 'rowId').map((r) => cols.map((c) => spansOf(b!.get(`prop:cells.${r}:${c}.text`)))) };
    }
    default: return null;
  }
}

export interface FileNote { id: string; title: string; blocks: Array<{ id: string; block: DocBlock | null }> }

export function readNotesFile(doc: Y.Doc): FileNote[] {
  return find(doc, NOTE).map((id) => readNoteFile(doc, id)!).filter((n) => n.blocks.some((b) => b.block === null || plainText(b.block)));
}

export function readNoteFile(doc: Y.Doc, id: string): FileNote | null {
  const b = blocksOf(doc).get(id);
  if (!b || flavour(b) !== NOTE) return null;
  const blocks = kids(b).map((c) => ({ id: c, block: readDocBlock(doc, c) }));
  const said = blocks.map((x) => x.block).filter((x): x is DocBlock => !!x);
  const head = said.find((x) => x.kind === 'paragraph' && /^h\d$/.test(x.type)) ?? said.find((x) => plainText(x));
  return { id, title: head ? plainText(head).slice(0, 160) : '', blocks };
}

export function plainText(b: DocBlock): string {
  if (b.kind === 'divider') return '';
  if (b.kind === 'table') return b.rows.map((r) => r.map((c) => c.map((s) => s.insert).join('')).join(' ')).join(' ').trim();
  return [b.text.map((s) => s.insert).join('').trim(), ...(b.kind === 'list' ? (b.children ?? []).map(plainText) : [])].filter(Boolean).join(' ');
}

const same = (a: DocBlock | null, b: DocBlock) => !!a && JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v: any): any {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => [k, canon(v[k])]));
  return v;
}

function drop(doc: Y.Doc, id: string): void {
  for (const c of kids(blocksOf(doc).get(id))) drop(doc, c);
  blocksOf(doc).delete(id);
}

/** Make `from..to` of a note's blocks these: what is the same at either end stays as it is, untouched. */
function splice(doc: Y.Doc, noteId: string, from: number, to: number, next: readonly DocBlock[]): void {
  const list = blocksOf(doc).get(noteId)!.get('sys:children') as Y.Array<string>;
  const have = list.toArray().slice(from, to).map((id) => ({ id, block: readDocBlock(doc, id) }));
  let a = 0;
  while (a < have.length && a < next.length && same(have[a]!.block, next[a]!)) a++;
  let z = 0;
  while (z < have.length - a && z < next.length - a && same(have[have.length - 1 - z]!.block, next[next.length - 1 - z]!)) z++;
  const gone = have.slice(a, have.length - z);
  if (gone.length) { list.delete(from + a, gone.length); for (const g of gone) drop(doc, g.id); }
  const add = next.slice(a, next.length - z);
  if (add.length) list.insert(from + a, add.map((b) => putDocBlock(doc, b)));
}

/** A new document, clear of every other: left of what is already in the thinking room beside the script. */
export function addNoteFile(doc: Y.Doc, blocks: readonly DocBlock[], id?: string): string {
  const { pageId } = ensureRoots(doc);
  const left = Math.min(SCRIPT_BOX[0], ...find(doc, NOTE).map((n) => box(blocksOf(doc).get(n))[0]!));
  const made = put(doc, id || blockId(), NOTE, 1, {
    xywh: JSON.stringify([left - NOTE_GAP - NOTE_W, 0, NOTE_W, 1120]), background: { dark: '#252525', light: '#ffffff' }, index: nextIndex(doc),
    lockedBySelf: false, hidden: false, displayMode: 'both',
    edgeless: { style: { borderRadius: 8, borderSize: 4, borderStyle: 'none', shadowType: '--affine-note-shadow-box' } },
  }, blocks.map((b) => putDocBlock(doc, b)));
  addChild(doc, pageId, made);
  doc.getMap('boardMeta').set(made, shared({ docKind: 'text' }));
  return made;
}

/** The whole document, as these blocks. False when it is not on the board. */
export function replaceNoteFile(doc: Y.Doc, id: string, blocks: readonly DocBlock[]): boolean {
  if (flavour(blocksOf(doc).get(id)) !== NOTE) return false;
  splice(doc, id, 0, kids(blocksOf(doc).get(id)).length, blocks);
  return true;
}

export function appendNoteFile(doc: Y.Doc, id: string, blocks: readonly DocBlock[]): boolean {
  if (flavour(blocksOf(doc).get(id)) !== NOTE) return false;
  const n = kids(blocksOf(doc).get(id)).length;
  splice(doc, id, n, n, blocks);
  return true;
}

const level = (b: DocBlock | null) => (b?.kind === 'paragraph' ? Number(/^h(\d)$/.exec(b.type)?.[1]) || 0 : 0);
export const headingKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The blocks under one heading (the heading included), as positions in the note; null when no heading says that. */
export function sectionFile(note: FileNote, heading: string): { from: number; to: number } | null {
  const want = headingKey(heading);
  const from = note.blocks.findIndex((b) => level(b.block) > 0 && headingKey(plainText(b.block!)) === want);
  if (from < 0) return null;
  const deep = level(note.blocks[from]!.block);
  let to = from + 1;
  while (to < note.blocks.length && !(level(note.blocks[to]!.block) && level(note.blocks[to]!.block) <= deep)) to++;
  return { from, to };
}

/** Put one section (its heading first in `blocks`) in place of the one with that heading, or at `before`'s place, or at the end. */
export function writeSectionFile(doc: Y.Doc, id: string, heading: string, blocks: readonly DocBlock[], before?: string): 'replaced' | 'added' | null {
  const note = readNoteFile(doc, id);
  if (!note) return null;
  const at = sectionFile(note, heading);
  if (at) { splice(doc, id, at.from, at.to, blocks); return 'replaced'; }
  const n = (before && sectionFile(note, before)?.from) || note.blocks.length;
  splice(doc, id, n, n, blocks);
  return 'added';
}
