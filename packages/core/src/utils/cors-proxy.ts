/**
 * Cross-origin asset URLs from third-party hosts (Kie tempfile, Grok
 * tempfile, R2 buckets without configured CORS, etc.) hit the
 * browser's CORS wall and produce noisy `net::ERR_FAILED` console
 * floods every time the editor tries to hydrate a blob. This helper
 * rewrites such URLs to the same-origin
 * `/api/studio/media-proxy?url=...` endpoint that the Voidspace
 * website serves with `Access-Control-Allow-Origin: *`.
 *
 * Same-origin URLs, blob:, and data: URLs pass through unchanged so
 * standalone openreel deployments (no proxy mounted) keep working.
 */
export function rewriteToProxy(rawUrl: string | null | undefined): string {
  if (!rawUrl) return rawUrl as string;
  if (typeof rawUrl !== "string") return rawUrl as string;
  if (rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) return rawUrl;
  if (typeof window === "undefined") return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, window.location.origin);
  } catch {
    return rawUrl;
  }
  if (parsed.origin === window.location.origin) return rawUrl;
  return `${window.location.origin}/api/studio/media-proxy?url=${encodeURIComponent(parsed.toString())}`;
}

/**
 * The host app's single media downloader (the web editor registers its
 * nearest-the-playhead scheduler here). Core code that needs a remote media
 * file's bytes asks this first, so every download shares one queue and one
 * copy instead of racing its own fetch.
 */
export type HostMediaFetcher = (
  item: { id: string; originalUrl?: string | null },
  hint: { audible?: boolean },
) => Promise<Blob | null>;
let hostMediaFetcher: HostMediaFetcher | null = null;
export function setHostMediaFetcher(f: HostMediaFetcher | null): void {
  hostMediaFetcher = f;
}
export function getHostMediaFetcher(): HostMediaFetcher | null {
  return hostMediaFetcher;
}

/**
 * The host app's streaming reader: a mediabunny `Source` that reads a remote
 * media file by byte ranges, in playhead order, cached on the device. Core
 * decoders use it for media that has no local blob, so a frame or a second of
 * sound needs only the bytes that hold it — never the whole file first.
 */
export type HostMediaSource = (
  item: { id: string; originalUrl?: string | null; blob?: Blob | null },
  hint: { at?: number; audible?: boolean },
) => Promise<unknown | null> | null;
let hostMediaSource: HostMediaSource | null = null;
export function setHostMediaSource(f: HostMediaSource | null): void {
  hostMediaSource = f;
}
export function getHostMediaSource(): HostMediaSource | null {
  return hostMediaSource;
}
