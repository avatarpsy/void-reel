/**
 * A canvas as a picture file.
 *
 * `convertToBlob` and `toBlob` wait for the page to be idle. In a phone's web
 * view that moment may never come, and every import and every look at a frame
 * hung there (31 Dec 2026). `toDataURL` encodes at once, everywhere.
 */
export async function canvasBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  type = "image/png",
  quality?: number,
): Promise<Blob> {
  // A worker has no page to wait for, and no element to draw on.
  if (typeof document === "undefined") {
    return (canvas as OffscreenCanvas).convertToBlob({ type, quality });
  }
  let page = canvas as HTMLCanvasElement;
  if (!(canvas instanceof HTMLCanvasElement)) {
    page = document.createElement("canvas");
    page.width = canvas.width;
    page.height = canvas.height;
    const ctx = page.getContext("2d");
    if (!ctx) throw new Error("Could not draw the picture");
    ctx.drawImage(canvas, 0, 0);
  }
  const url = page.toDataURL(type, quality);
  const comma = url.indexOf(",");
  if (comma < 0 || comma === url.length - 1) throw new Error("Could not save the picture");
  const mime = url.slice(5, url.indexOf(";"));
  const bytes = Uint8Array.from(atob(url.slice(comma + 1)), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: mime });
}
