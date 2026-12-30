/**
 * Which colour coding a clip uses when the file does not say.
 *
 * The preview plays clips in a <video>, which reads an unlabelled clip under 720
 * lines as BT.601. The decoder the export uses reads every unlabelled clip as
 * BT.709, so greens went dark and reds went orange in the file only (32,192,64
 * on screen, 19,168,59 in the file). The export now follows the screen.
 */
type DecoderConfig = { codec: string; codedHeight?: number; colorSpace?: unknown; description?: BufferSource };
type Track = { getDecoderConfig(): Promise<unknown> };

const BT601 = { matrix: "smpte170m", primaries: "smpte170m", transfer: "smpte170m", fullRange: false };

export async function followScreenColours(track: Track): Promise<void> {
  const config = (await track.getDecoderConfig().catch(() => null)) as DecoderConfig | null;
  if (!config || config.colorSpace || !(config.codedHeight && config.codedHeight < 720)) return;
  if (!config.codec.startsWith("avc") || !config.description || h264NamesItsColours(config.description)) return;
  track.getDecoderConfig = async () => ({ ...config, colorSpace: BT601 });
}

/** True when the H.264 header itself gives primaries, transfer and matrix. Unreadable counts as true: change nothing. */
export function h264NamesItsColours(avcC: BufferSource): boolean {
  try {
    const box = ArrayBuffer.isView(avcC)
      ? new Uint8Array(avcC.buffer, avcC.byteOffset, avcC.byteLength) : new Uint8Array(avcC);
    const sps = box.subarray(8, 8 + ((box[6] << 8) | box[7]));
    const bytes: number[] = [];
    // Every 0 0 3 hides a 3 that is not data.
    sps.forEach((b, i) => { if (!(b === 3 && i > 1 && sps[i - 1] === 0 && sps[i - 2] === 0)) bytes.push(b); });
    let at = 8;
    const u = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++, at++) {
        if (at >= bytes.length * 8) throw new Error("short");
        v = v * 2 + ((bytes[at >> 3] >> (7 - (at & 7))) & 1);
      }
      return v;
    };
    const ue = (): number => { let zeros = 0; while (!u(1)) zeros++; return 2 ** zeros - 1 + u(zeros); };
    const se = (): number => { const k = ue(); return k & 1 ? (k + 1) / 2 : -k / 2; };
    const profile = u(8);
    u(16); ue();
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      const chroma = ue();
      if (chroma === 3) u(1);
      ue(); ue(); u(1);
      if (u(1)) for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!u(1)) continue;
        for (let j = 0, last = 8, next = 8; j < (i < 6 ? 16 : 64); j++) {
          if (next) next = (last + se() + 256) % 256;
          if (next) last = next;
        }
      }
    }
    ue();
    const order = ue();
    if (order === 0) ue();
    else if (order === 1) { u(1); se(); se(); for (let n = ue(); n > 0; n--) se(); }
    ue(); u(1); ue(); ue();
    if (!u(1)) u(1);
    u(1);
    if (u(1)) { ue(); ue(); ue(); ue(); }
    if (!u(1)) return false;
    if (u(1) && u(8) === 255) u(32);
    if (u(1)) u(1);
    if (!u(1)) return false;
    u(4);
    if (!u(1)) return false;
    // 2 means "not specified".
    return [u(8), u(8), u(8)].every((v) => v !== 2 && v !== 0);
  } catch {
    return true;
  }
}
