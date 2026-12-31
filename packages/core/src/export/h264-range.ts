/**
 * ── THE FILE SAYS THE RANGE ITS PICTURE HAS (iPhone run, 31 Dec 2026) ───────
 * An iPhone writes H.264 in the usual 16 to 235 range, and its browser labels it with the canvas it came from: full
 * range. The mp4 kept that label, so every player showed black as dark grey and white as light grey. The stream's own
 * header is what decides: H.264 that does not say "full range" there is not.
 */

/** Whether an avcC's first sequence header says full range; null when it cannot be read. */
export function streamIsFullRange(avcC: Uint8Array): boolean | null {
  const size = (avcC[6] << 8) | avcC[7];
  if (avcC[0] !== 1 || !(size > 4) || avcC.length < 8 + size) return null;
  // Without the bytes put in to keep start codes out (00 00 03).
  const sps: number[] = [];
  for (let i = 8; i < 8 + size; i++) {
    if (i >= 10 && avcC[i] === 3 && !avcC[i - 1] && !avcC[i - 2]) continue;
    sps.push(avcC[i]);
  }
  let at = 32;
  const bits = (n: number) => {
    let v = 0;
    for (; n > 0; n--, at++) {
      if (at >= sps.length * 8) throw new Error("short header");
      v = v * 2 + ((sps[at >> 3] >> (7 - (at & 7))) & 1);
    }
    return v;
  };
  const golomb = () => {
    let zeros = 0;
    while (!bits(1)) zeros++;
    return 2 ** zeros - 1 + bits(zeros);
  };
  try {
    golomb(); // id
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128].includes(sps[1])) {
      if (golomb() === 3) bits(1); // chroma
      golomb(); golomb(); bits(1); // depths, lossless
      if (bits(1)) return null; // its own scaling lists: not read
    }
    golomb(); // frame numbers
    const order = golomb();
    if (order === 0) golomb();
    else if (order === 1) {
      bits(1); golomb(); golomb();
      for (let n = golomb(); n > 0; n--) golomb();
    }
    golomb(); bits(1); golomb(); golomb(); // references, gaps, width, height
    if (!bits(1)) bits(1); // interlaced
    bits(1);
    if (bits(1)) { golomb(); golomb(); golomb(); golomb(); } // crop
    if (!bits(1)) return false; // nothing said about the picture: not full range
    if (bits(1) && bits(8) === 255) bits(32); // pixel shape
    if (bits(1)) bits(1); // overscan
    if (!bits(1)) return false;
    bits(3);
    return bits(1) === 1;
  } catch { return null; }
}

/** Corrects the label the browser gave its own H.264, before the file is written. */
export function labelRange(config: VideoDecoderConfig | undefined): void {
  const setup = config?.description;
  if (!config?.colorSpace?.fullRange || !setup || !config.codec?.startsWith("avc")) return;
  const bytes = ArrayBuffer.isView(setup) ? new Uint8Array(setup.buffer, setup.byteOffset, setup.byteLength) : new Uint8Array(setup);
  if (streamIsFullRange(bytes) !== false) return;
  const { primaries, transfer, matrix } = config.colorSpace;
  config.colorSpace = { primaries, transfer, matrix, fullRange: false };
}
