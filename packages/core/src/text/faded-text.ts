type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const STYLE = ["font", "textAlign", "textBaseline", "letterSpacing", "lineWidth", "lineJoin", "miterLimit", "fillStyle", "strokeStyle",
  "shadowColor", "shadowBlur", "shadowOffsetX", "shadowOffsetY", "filter"] as const;

const sheets: OffscreenCanvas[] = [];
let depth = 0;

/**
 * Text seen only in part. Safari paints text that has a shadow at full strength whatever `globalAlpha` says, so on an
 * iPhone a fading title stood there from its first frame (1 Jan 2027). Such text is painted whole on a sheet of its own
 * and the sheet is what fades. `paint` uses the context it is given, which stands where `ctx` stands.
 */
export function drawFaded(ctx: Ctx, alpha: number, shadow: string | undefined, paint: (to: Ctx) => void): void {
  if (alpha >= 1 || !shadow || shadow === "transparent") {
    ctx.globalAlpha = alpha;
    paint(ctx);
    return;
  }
  const { width, height } = ctx.canvas;
  const sheet = (sheets[depth] ??= new OffscreenCanvas(width, height));
  // Setting its size also wipes it and its state.
  sheet.width = width;
  sheet.height = height;
  const to = sheet.getContext("2d")!;
  for (const k of STYLE) if (k in ctx) (to as unknown as Record<string, unknown>)[k] = (ctx as unknown as Record<string, unknown>)[k];
  to.setTransform(ctx.getTransform());
  depth++;
  try {
    paint(to);
  } finally {
    depth--;
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.shadowColor = "transparent";
  ctx.filter = "none";
  ctx.globalAlpha = alpha;
  ctx.drawImage(sheet, 0, 0);
  ctx.restore();
}
