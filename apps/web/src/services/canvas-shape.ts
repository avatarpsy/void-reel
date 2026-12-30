/**
 * The canvas size of every shape a video can have. The website keeps the same list in main/utils/canvas-shape.ts.
 */
const CANVAS_SIZES: Record<string, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "21:9": { width: 2560, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
  "5:4": { width: 1350, height: 1080 },
  "2:3": { width: 1080, height: 1620 },
  "3:2": { width: 1620, height: 1080 },
};

/** The canvas size of a shape by its name ("9:16", "9x16"), or null for a name nobody knows. */
export function canvasSizeOf(shape: unknown): { width: number; height: number } | null {
  return CANVAS_SIZES[String(shape ?? "").trim().replace(/[x/]/g, ":")] ?? null;
}

/** The canvas size of the shape nearest to a picture's or a clip's own size. */
export function canvasSizeNear(size: { width: number; height: number } | null): { width: number; height: number } | null {
  if (!size || !(size.width > 0 && size.height > 0)) return null;
  const off = (c: { width: number; height: number }) => Math.abs(size.width / size.height - c.width / c.height);
  return Object.values(CANVAS_SIZES).reduce((best, next) => (off(next) < off(best) ? next : best));
}

/** The size a project was made at, from its own record: its shape by name, else the size kept with it. Null when it does not say. */
export function projectCanvasSize(record: Record<string, unknown>): { width: number; height: number } | null {
  const width = Number(record.canvas_width ?? record.width), height = Number(record.canvas_height ?? record.height);
  return canvasSizeOf(record.aspect_ratio) ?? canvasSizeOf(record.aspect) ?? (width > 0 && height > 0 ? { width, height } : null);
}
