import type { Clip } from "../types/timeline";
import type { CutoutParams } from "./cutout-paint";

type PaintTrack = { readonly id?: string; readonly type: string; readonly hidden?: boolean; readonly overGraphics?: boolean; readonly clips: ReadonlyArray<Pick<Clip, "startTime" | "duration"> & Partial<Pick<Clip, "effects">>> };

/** What the clip's subject stands in front of, when it is cut out to do so. */
const frontOf = (clip: Partial<Pick<Clip, "effects">>): Partial<CutoutParams> | null => {
  const params = clip.effects?.find((e) => e.type === "cutout" && e.enabled !== false)?.params as Partial<CutoutParams> | undefined;
  return params?.inFront ? params : null;
};

/** A subject in front of titles whose own background stays behind them: the clip is painted twice. */
export const paintsTwice = (clip: Partial<Pick<Clip, "effects">>): boolean => {
  const front = frontOf(clip);
  return !!front && !!front.mode && front.mode !== "transparent";
};

export interface PaintStep<T> {
  track: T;
  /** Only the cut out subjects of the clips that are painted twice. */
  subject?: true;
}

/**
 * What to paint at a moment, bottom first; the export and the preview both ask
 * here. The first track of the list is on top. Titles and graphics lie over the
 * footage wherever their track is in the list, because captions tracks get
 * appended at its end. Two things come after them: a picture track somebody
 * moved above a graphics track (a logo on a coloured card) covers the graphics
 * under it, and a subject cut out to stand in front of them comes after them
 * all, or after the one track it names.
 */
export function paintOrder<T extends PaintTrack>(tracks: readonly T[], time: number): Array<PaintStep<T>> {
  const over = (t: T) => (t.type === "text" || t.type === "graphics" ? 1 : 0);
  const picture = (t: T) => t.type === "video" || t.type === "image";
  const order: Array<PaintStep<T>> = [], front: Array<{ step: PaintStep<T>; after: CutoutParams["inFront"] }> = [];
  const seen = tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => track.type !== "audio" && !track.hidden)
    .sort((a, b) => over(a.track) - over(b.track) || b.index - a.index);
  for (const row of seen.filter(({ track }) => picture(track) && track.overGraphics)) {
    const under = seen.map((s) => s.track.type === "graphics" && s.index > row.index).lastIndexOf(true);
    const from = seen.indexOf(row);
    if (under < from) continue;
    let to = under;
    while (seen[to + 1] && picture(seen[to + 1].track)) to++; // rows already put there, from lower in the list
    seen.splice(from, 1);
    seen.splice(to, 0, row);
  }
  for (const { track } of seen) {
    const clip = track.clips.find((c) => time >= c.startTime && time < c.startTime + c.duration && frontOf(c));
    const twice = !!clip && paintsTwice(clip);
    if (!clip || twice) order.push({ track });
    if (clip) front.push({ step: twice ? { track, subject: true } : { track }, after: frontOf(clip)!.inFront });
  }
  for (const { step, after } of front) {
    let at = order.findIndex((s) => s.track.id !== undefined && s.track.id === after) + 1;
    while (at && order[at] && !over(order[at].track)) at++; // subjects already put there
    order.splice(at || order.length, 0, step);
  }
  return order;
}
