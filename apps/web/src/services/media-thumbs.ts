/**
 * WHICH THUMBNAIL URL IS AN IMAGE.
 *
 * Remote scene videos carry `thumbnailUrl === originalUrl` — the .mp4 itself
 * (written by the dead-blob scrubs on recovery and by the mirror). Every place
 * that handed that to an <img> made the browser start downloading a video it
 * then refused to draw: opening the workshop master fired ~200 such requests
 * (25 Oct 2026) while the first frame was waiting for the line.
 */
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|m3u8)(?:[?#]|$)/i;

export function isVideoFileUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("data:video/")) return true;
  if (url.startsWith("data:") || url.startsWith("blob:")) return false;
  try {
    return VIDEO_EXT.test(new URL(url, "https://x.invalid").pathname);
  } catch {
    return VIDEO_EXT.test(url);
  }
}

/** The item's thumbnail if it can be drawn by an <img>, else null. */
export function imageThumbnailOf(item: {
  type?: string;
  thumbnailUrl?: string | null;
  originalUrl?: string | null;
} | null | undefined): string | null {
  const t = item?.thumbnailUrl;
  if (!t) return null;
  if (isVideoFileUrl(t)) return null;
  // A video whose "thumbnail" is its own source file, whatever the extension.
  if (item?.type === "video" && item.originalUrl && t === item.originalUrl) return null;
  return t;
}
