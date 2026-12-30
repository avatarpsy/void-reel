/** Every easing curve the renderer draws the same in the preview and the file. */
import type { EasingType } from "@openreel/core";

const FAMILIES = ["Quad", "Cubic", "Quart", "Quint", "Sine", "Expo", "Circ", "Back", "Elastic", "Bounce"];

export const EASINGS = [
  "linear", "ease-in", "ease-out", "ease-in-out",
  ...FAMILIES.flatMap((f) => [`easeIn${f}`, `easeOut${f}`, `easeInOut${f}`]),
] as EasingType[];

/** Say so when a clip that just got longer now runs over the one after it. */
export function overlapNote(
  tracks: ReadonlyArray<{ clips?: ReadonlyArray<{ id: string; startTime: number; duration: number }> }>,
  clipId: string,
): string {
  const clips = tracks.find((t) => t.clips?.some((c) => c.id === clipId))?.clips ?? [];
  const me = clips.find((c) => c.id === clipId);
  if (!me) return "";
  const end = me.startTime + me.duration;
  const hit = clips.find((c) => c.id !== clipId && c.startTime >= me.startTime && c.startTime < end - 0.02);
  return hit ? `now runs ${(end - hit.startTime).toFixed(2)}s over ${hit.id}: move that clip or trim this one` : "";
}
