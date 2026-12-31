/**
 * A phone or a tablet. The same signs as the website's `lib/deviceClass.ts`: an iPad calls itself a Mac, and only its
 * touch points tell.
 */
export function isPhoneOrTablet(nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator): boolean {
  const ua = nav.userAgent || "";
  return /iPhone|iPod|iPad|Android/i.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
}
