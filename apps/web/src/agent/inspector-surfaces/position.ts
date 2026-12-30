/** Footage is placed in output pixels from the centre, titles and graphics in shares of the frame. */
export const POSITION_WORDS =
  "Footage and stills: output pixels from the centre, x right, y down, 0,0 = centred. Titles and graphics: shares of the frame, 0.5,0.5 = centred, 0.5,0.85 = low.";

/** Pixels given for a title would put it dozens of frames away. */
export function positionProblem(kind: string, points: Array<{ x?: number; y?: number }>): string | null {
  if (kind === "video" || kind === "image") return null;
  for (const p of points) for (const axis of ["x", "y"] as const) {
    const v = p[axis];
    if (v !== undefined && Math.abs(v - 0.5) > 2.5) {
      return `position.${axis} is ${v}. This clip is a ${kind}: its position is a share of the frame, 0 to 1, and 0.5 is the middle. Allowed: -2 to 3.`;
    }
  }
  return null;
}
