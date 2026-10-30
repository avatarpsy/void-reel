/**
 * Dates as people type them into a date column. Pure, so the tests drive it.
 *
 * QA 29 Oct 2026: "7 Nov" stayed as orange text and was left out of the
 * footer's range. People write a date the way they say it, usually without a
 * year, so this reads the common forms and picks the year itself.
 */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];
const WEEKDAYS = /^(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day|nesday|rsday|urday)?\.?,?\s+/i;

const pad = (n: number) => String(n).padStart(2, '0');

/** "nov", "Nov.", "November", "sept" -> 11 / 9; anything else -> 0. */
export function monthNumber(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return 0;
  if (w === 'sept') return 9;
  const i = MONTHS.findIndex(m => m.startsWith(w));
  return i + 1;
}

export interface DateParseOptions {
  /** The day a year-less date is read against. Default: now. */
  today?: Date;
  /**
   * Read "7/11" as July 11. Default false: 7 November — the meaning these
   * sheets have always had. Never derived from the browser's language (many
   * Chrome installs in India report en-US); only a sheet's own setting may set it.
   */
  monthFirst?: boolean;
  /** Refuse forms with no year (a file import guessing a column's type). */
  needYear?: boolean;
}

/**
 * Text as YYYY-MM-DD, or null when it is not a date.
 *
 * Takes 2026-11-07, 7/11/2026, 7/11, 7 Nov, 7th November 2026, Nov 7,
 * November 7, 2026, Sat 7 Nov, today and tomorrow. With no year, the year is
 * the one that puts the date closest to today, so in late October "7 Nov" is
 * this November, "3 Jan" is next January and "27 Oct" stays this October.
 */
export function parseDateText(raw: string, opts: DateParseOptions = {}): string | null {
  let s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return null;
  const today = opts.today ?? new Date();
  const ty = today.getFullYear(); const tm = today.getMonth() + 1; const td = today.getDate();

  const word = s.toLowerCase();
  if (!opts.needYear && (word === 'today' || word === 'tomorrow' || word === 'yesterday')) {
    const d = new Date(Date.UTC(ty, tm - 1, td + (word === 'tomorrow' ? 1 : word === 'yesterday' ? -1 : 0)));
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return valid(+m[1]!, +m[2]!, +m[3]!);

  // Numbers: day first, unless the sheet is read month first or that cannot be.
  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/.exec(s);
  if (m) {
    const a = +m[1]!; const b = +m[2]!;
    let day = opts.monthFirst ? b : a; let month = opts.monthFirst ? a : b;
    if (month > 12 && day <= 12) [day, month] = [month, day];
    if (m[3] === undefined) return opts.needYear ? null : guessYear(month, day);
    let y = +m[3];
    if (y < 100) y += 2000;
    return valid(y, month, day);
  }

  // Words: "Sat 7 Nov", "7th November, 2026", "November 7th 2026".
  s = s.replace(WEEKDAYS, '');
  m = /^(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([A-Za-z]{3,9}\.?),?(?: (\d{4}))?$/i.exec(s);
  if (m && monthNumber(m[2]!)) {
    if (m[3] === undefined) return opts.needYear ? null : guessYear(monthNumber(m[2]!), +m[1]!);
    return valid(+m[3], monthNumber(m[2]!), +m[1]!);
  }
  m = /^([A-Za-z]{3,9}\.?) (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?$/i.exec(s);
  if (m && monthNumber(m[1]!)) {
    if (m[3] === undefined) return opts.needYear ? null : guessYear(monthNumber(m[1]!), +m[2]!);
    return valid(+m[3], monthNumber(m[1]!), +m[2]!);
  }
  return null;

  function guessYear(month: number, day: number): string | null {
    const now = Date.UTC(ty, tm - 1, td);
    let best: string | null = null; let bestGap = Infinity;
    for (const y of [ty - 1, ty, ty + 1]) {
      const v = valid(y, month, day);
      if (!v) continue;
      const gap = Math.abs(Date.UTC(y, month - 1, day) - now);
      // Ties go to the later year: a plan looks forward.
      if (gap < bestGap || (gap === bestGap && best !== null && v > best)) { best = v; bestGap = gap; }
    }
    return best;
  }
}

function iso(y: number, mo: number, d: number): string { return `${y}-${pad(mo)}-${pad(d)}`; }

function valid(y: number, mo: number, d: number): string | null {
  if (!(y >= 1900 && y <= 2200 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1) return null;
  return iso(y, mo, d);
}

/** What a date cell that could not be read says on hover. */
export const DATE_HINT = 'Not a date yet. Type it like 7 Nov, 7 Nov 2026 or 2026-11-07.';
