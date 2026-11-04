/**
 * Captions for a take that has been cut into pieces.
 *
 * After cutting by words a take is several clips of ONE file. Captioning only
 * the selected clip left the rest bare, and captioning each piece on its own
 * pays the transcription floor (one minute) per piece. So: transcribe the
 * file once over the stretch the pieces come from, then place each word on the
 * piece that plays it.
 */
import type { Subtitle } from "@openreel/core";

export interface TakePiece {
  startTime: number;
  inPoint: number;
  duration: number;
  speed?: number;
}

/** Pieces closer than this in the source are transcribed in one call. */
const MERGE_GAP_SEC = 30;

const speedOf = (p: TakePiece) => (p.speed && p.speed > 0 ? p.speed : 1);
const sourceEnd = (p: TakePiece) => p.inPoint + p.duration * speedOf(p);

/** The source stretches to transcribe: one per run of nearby pieces. */
export function sourceSpans(pieces: readonly TakePiece[]): Array<{ from: number; to: number }> {
  const sorted = [...pieces].sort((a, b) => a.inPoint - b.inPoint);
  const spans: Array<{ from: number; to: number }> = [];
  for (const p of sorted) {
    const last = spans[spans.length - 1];
    if (last && p.inPoint - last.to <= MERGE_GAP_SEC) last.to = Math.max(last.to, sourceEnd(p));
    else spans.push({ from: p.inPoint, to: sourceEnd(p) });
  }
  return spans;
}

/**
 * Map captions in SOURCE time onto every piece. A caption whose words fall in
 * two pieces is split; words that were cut out are dropped.
 */
export function captionsForPieces(
  source: readonly Subtitle[],
  pieces: readonly TakePiece[],
  newId: () => string,
): Subtitle[] {
  const out: Subtitle[] = [];
  for (const p of pieces) {
    const from = p.inPoint;
    const to = sourceEnd(p);
    const speed = speedOf(p);
    const end = p.startTime + p.duration;
    const at = (t: number) => Math.min(end, Math.max(p.startTime, p.startTime + (t - from) / speed));
    for (const s of source) {
      if (s.words && s.words.length) {
        const kept = s.words.filter((w) => {
          const mid = (w.startTime + w.endTime) / 2;
          return mid >= from && mid < to;
        });
        if (!kept.length) continue;
        const words = kept.map((w) => ({ ...w, startTime: at(w.startTime), endTime: at(w.endTime) }));
        out.push({
          ...s,
          id: newId(),
          text: kept.map((w) => w.text).join(" ").trim(),
          startTime: words[0].startTime,
          endTime: words[words.length - 1].endTime,
          words,
        });
      } else if (s.startTime < to && s.endTime > from) {
        out.push({ ...s, id: newId(), startTime: at(Math.max(s.startTime, from)), endTime: at(Math.min(s.endTime, to)) });
      }
    }
  }
  return out.filter((s) => s.endTime > s.startTime).sort((a, b) => a.startTime - b.startTime);
}
