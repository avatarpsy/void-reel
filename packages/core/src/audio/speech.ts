/** Where a recording has a voice and where it pauses. Ducking and the silence
 *  cutter both ask here. */

export interface SoundRange { start: number; end: number }

/** Sort, then join what is no further apart than `gapSec`. */
export function mergeRanges(ranges: SoundRange[], gapSec: number): SoundRange[] {
  const merged: SoundRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && r.start - last.end <= gapSec) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/**
 * Where somebody speaks, in seconds.
 *
 * Without `thresholdDb` it is set from the sound itself, `share` of the way
 * from the quiet level of this recording to its speech, so a noisy phone clip
 * and a clean voiceover both work. A recording with no pauses to speak of is
 * one long passage.
 */
export function speechIn(channels: Float32Array[], sampleRate: number, { thresholdDb, share = 0.4 }: { thresholdDb?: number; share?: number } = {}): SoundRange[] {
  const length = channels[0]?.length ?? 0;
  const hop = Math.round(sampleRate * 0.02);
  const levels: number[] = [];
  for (let at = 0; at < length; at += hop) {
    const end = Math.min(length, at + hop);
    let sum = 0;
    for (const data of channels) for (let i = at; i < end; i++) sum += data[i] * data[i];
    levels.push(10 * Math.log10(sum / (end - at) / channels.length + 1e-12));
  }
  // Digital silence, between clips or before them, says nothing about the room.
  const heard = levels.filter((l) => l > -80).sort((a, b) => a - b);
  if (!heard.length) return [];
  const quiet = heard[Math.floor(heard.length * 0.1)];
  const loud = heard[Math.floor(heard.length * 0.95)];
  const limit = thresholdDb ?? (loud - quiet < 6 ? -60 : Math.max(-60, quiet + share * (loud - quiet)));
  const runs: SoundRange[] = [];
  let start = -1;
  for (let i = 0; i <= levels.length; i++) {
    const speaks = i < levels.length && levels[i] > limit;
    if (speaks && start < 0) start = i;
    if (!speaks && start >= 0) {
      runs.push({ start: (start * hop) / sampleRate, end: Math.min(length, i * hop) / sampleRate });
      start = -1;
    }
  }
  // The dips inside a word are not pauses, and a click is not a word.
  return mergeRanges(runs, 0.15).filter((r) => r.end - r.start >= 0.12);
}

/** The rest: the pauses, from the start of the recording to its end. */
export function pausesIn(channels: Float32Array[], sampleRate: number): SoundRange[] {
  // Nearer the room's own level than for ducking: a cut must not take the soft
  // end of a word with it.
  const speech = speechIn(channels, sampleRate, { share: 0.25 });
  const pauses: SoundRange[] = [];
  let at = 0;
  for (const r of [...speech, { start: (channels[0]?.length ?? 0) / sampleRate, end: 0 }]) {
    if (r.start > at) pauses.push({ start: at, end: r.start });
    at = r.end;
  }
  return pauses;
}
