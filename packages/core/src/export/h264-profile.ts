/**
 * ── H.264 IN THE VARIETY THIS MACHINE CAN WRITE (26 Dec 2026) ───────────────
 * MediaBunny asks for H.264 High only. Some phones' encoders write Main or Baseline and not High; for them "can this
 * machine write H.264?" came back no, and an mp4 was quietly made in VP9, which Instagram refuses and an iPhone's
 * Photos cannot play. High stays the first choice; the others are tried before any other format is.
 *
 * Never ask for the software encoder: it leaves specks behind anything that moves over a plain colour. With no
 * preference the browser uses the machine's own chip, and goes to software only where there is none.
 */
export interface H264Choice {
  /** The variety to name; undefined where High works. */
  fullCodecString?: string;
}

/** Null: this machine writes no H.264 at all. */
export async function h264Choice(
  size: { width: number; height: number; frameRate?: number },
  supported: (codec: string) => Promise<boolean>,
): Promise<H264Choice | null> {
  const blocks = Math.ceil(size.width / 16) * Math.ceil(size.height / 16);
  // Level 3.1 to 1280x720, 4.0 to 1920x1080 at 30 frames a second, 4.2 at 60, 5.1 above that.
  const level = blocks > 8704 ? "33" : (size.frameRate ?? 30) > 30 ? "2a" : blocks > 3600 ? "28" : "1f";
  for (const profile of ["6400", "4d00", "42e0", "4200"]) {
    const codec = `avc1.${profile}${level}`;
    if (await supported(codec)) return profile === "6400" ? {} : { fullCodecString: codec };
  }
  return null;
}

/** `h264Choice` for the browser this runs in. */
export async function machineH264(size: { width: number; height: number; frameRate?: number; bitrate?: number }): Promise<H264Choice | null> {
  if (typeof VideoEncoder === "undefined" || size.width % 2 || size.height % 2) return null;
  return h264Choice(size, async (codec) => {
    try {
      return (await VideoEncoder.isConfigSupported({ codec, width: size.width, height: size.height,
        bitrate: size.bitrate ?? 8_000_000, framerate: size.frameRate ?? 30 })).supported === true;
    } catch { return false; }
  });
}
