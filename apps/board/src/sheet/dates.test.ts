import { describe, expect, it } from 'vitest';

import { parseDateText } from './dates';
import { coerce, parseDate } from './ops';

// Thursday 29 October 2026, the day of the QA run.
const today = new Date(2026, 9, 29);
const read = (s: string, monthFirst = false) => parseDateText(s, { today, monthFirst });

describe('typed dates', () => {
  it('reads a day and a month with no year, as people write them', () => {
    expect(read('7 Nov')).toBe('2026-11-07');
    expect(read('Nov 7')).toBe('2026-11-07');
    expect(read('7 November')).toBe('2026-11-07');
    expect(read('November 7th')).toBe('2026-11-07');
    expect(read('7th of Nov')).toBe('2026-11-07');
    expect(read('Sat 7 Nov')).toBe('2026-11-07');
  });

  it('picks the year closest to today', () => {
    expect(read('3 Jan')).toBe('2027-01-03');
    expect(read('27 Oct')).toBe('2026-10-27');
    expect(read('1 Mar')).toBe('2027-03-01');
  });

  it('reads 7/11 day first, and month first only in the US', () => {
    expect(read('7/11')).toBe('2026-11-07');
    expect(read('7/11', true)).toBe('2026-07-11');
    expect(read('07/11/2026')).toBe('2026-11-07');
    expect(read('07/11/2026', true)).toBe('2026-07-11');
    // One order cannot be a date, so the other is meant.
    expect(read('11/25/2026')).toBe('2026-11-25');
    expect(read('25/11/2026', true)).toBe('2026-11-25');
  });

  it('keeps the forms it always read', () => {
    expect(read('2026-11-07')).toBe('2026-11-07');
    expect(read('2026-11-07T10:00:00Z')).toBe('2026-11-07');
    expect(read('7 Nov 2026')).toBe('2026-11-07');
    expect(read('Nov 7, 2026')).toBe('2026-11-07');
    expect(read('Sat 7 Nov 2026')).toBe('2026-11-07');
    expect(read('Saturday, 7 November 2026')).toBe('2026-11-07');
    expect(read('7.11.26')).toBe('2026-11-07');
  });

  it('reads today and tomorrow', () => {
    expect(read('today')).toBe('2026-10-29');
    expect(read('Tomorrow')).toBe('2026-10-30');
  });

  it('refuses what is not a date', () => {
    expect(read('')).toBeNull();
    expect(read('soon')).toBeNull();
    expect(read('31 Feb 2026')).toBeNull();
    expect(read('13/13')).toBeNull();
    expect(read('Nov')).toBeNull();
    expect(read('7 Novx')).toBeNull();
  });

  it('can insist on a year (a file import guessing column types)', () => {
    expect(parseDateText('7/11', { today, needYear: true })).toBeNull();
    expect(parseDateText('7 Nov', { today, needYear: true })).toBeNull();
    expect(parseDateText('7 Nov 2026', { today, needYear: true })).toBe('2026-11-07');
  });

  // Review 30 Oct: "7/11/2026" must keep meaning 7 Nov in an en-US browser.
  it('a date column reads numbers day first whatever the browser language is', () => {
    const was = Object.getOwnPropertyDescriptor(navigator, 'language');
    Object.defineProperty(navigator, 'language', { value: 'en-US', configurable: true });
    try {
      expect(coerce('7/11/2026', 'date')).toBe('2026-11-07');
      expect(coerce('13/05/2026', 'date')).toBe('2026-05-13');
      expect(coerce('05/13/2026', 'date')).toBe('2026-05-13');
      expect(coerce('2026-11-07', 'date')).toBe('2026-11-07');
      expect(String(coerce('7/11', 'date'))).toMatch(/^\d{4}-11-07$/);
      expect(String(coerce('7 Nov', 'date'))).toMatch(/^\d{4}-11-07$/);
    } finally {
      if (was) Object.defineProperty(navigator, 'language', was);
      else delete (navigator as unknown as Record<string, unknown>).language;
    }
  });

  it('parses everything the old parser did exactly as it did', () => {
    for (const s of ['7/11/2026', '07.11.26', '13-05-2026', '05/13/2026', '2026-11-07', '7 Nov 2026', 'Nov 7, 2026', 'garbage']) {
      expect(coerce(s, 'date')).toBe(parseDate(s) ?? s);
    }
  });
});
