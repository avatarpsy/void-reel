/** Media file in, sound out: the one decoder behind preview, export and tools. */

type Sink = Pick<InstanceType<typeof import("mediabunny").AudioBufferSink>, "buffers">;

/**
 * The sound of a stretch of media as one buffer that starts exactly at `from`.
 * Playing the decoder's packets one after another instead put a click at every
 * packet when the file's rate was not the project's.
 */
export async function assembleAudio(sink: Sink, from: number, to: number): Promise<AudioBuffer | null> {
  let out: AudioBuffer | null = null;
  for await (const { buffer, timestamp } of sink.buffers(Math.max(0, from), to)) {
    const rate = buffer.sampleRate;
    out ??= new AudioBuffer({
      numberOfChannels: buffer.numberOfChannels, length: Math.max(1, Math.round((to - from) * rate)), sampleRate: rate,
    });
    const at = Math.round((timestamp - from) * rate);
    const skip = Math.max(0, -at);
    const end = Math.min(buffer.length, out.length - at);
    if (end <= skip) continue;
    for (let ch = 0; ch < out.numberOfChannels; ch++) {
      const data = buffer.getChannelData(Math.min(ch, buffer.numberOfChannels - 1));
      out.copyToChannel(data.subarray(skip, end), ch, at + skip);
    }
  }
  return out;
}

/** Band-limited change of sample rate. The browser's own is a straight line
 *  between samples, which dulls and roughens the top end. */
export function resampleAudio(buffer: AudioBuffer, rate: number): AudioBuffer {
  if (buffer.sampleRate === rate) return buffer;
  const step = buffer.sampleRate / rate;
  const cutoff = Math.min(1, 1 / step) * 0.97;
  const half = Math.ceil(24 / cutoff);
  const PHASES = 512;
  const width = half * 2;
  const table = new Float32Array((PHASES + 1) * width);
  for (let p = 0; p <= PHASES; p++) {
    for (let i = 0; i < width; i++) {
      const x = i - half + 1 - p / PHASES;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
      table[p * width + i] = Math.abs(x) >= half ? 0 : cutoff * sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
    }
  }
  const length = Math.max(1, Math.round(buffer.duration * rate));
  const out = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate: rate });
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = out.getChannelData(ch);
    for (let n = 0; n < length; n++) {
      const pos = n * step;
      const k = Math.floor(pos);
      const row = Math.round((pos - k) * PHASES) * width;
      let v = 0;
      for (let i = Math.max(0, half - 1 - k); i < width; i++) {
        const s = src[k - half + 1 + i];
        if (s === undefined) break;
        v += s * table[row + i];
      }
      dst[n] = v;
    }
  }
  return out;
}

/** Open one audio track of a file for decoding. Null when it has no sound. */
export async function openAudioTrack(blob: Blob, trackIndex = 0) {
  const { Input, ALL_FORMATS, BlobSource, AudioBufferSink } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  const close = () => (input as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
  try {
    const tracks = await input.getAudioTracks();
    const track = tracks[trackIndex] ?? (await input.getPrimaryAudioTrack()) ?? tracks[0] ?? null;
    if (track && (await track.canDecode())) return { sink: new AudioBufferSink(track), duration: await track.computeDuration(), close };
  } catch { /* not a file with sound */ }
  // Left open, a silent video leaked a whole demuxer per export chunk.
  close();
  return null;
}

/** All the sound of a media file at the context's rate, null when it has none. */
export async function decodeAudio(blob: Blob, context: BaseAudioContext, trackIndex = 0): Promise<AudioBuffer | null> {
  if (trackIndex === 0) {
    try {
      return await context.decodeAudioData(await blob.arrayBuffer());
    } catch { /* a container the browser cannot read by itself */ }
  }
  const opened = await openAudioTrack(blob, trackIndex);
  if (!opened) return null;
  try {
    const whole = opened.duration > 0 ? await assembleAudio(opened.sink, 0, opened.duration) : null;
    return whole && resampleAudio(whole, context.sampleRate);
  } catch {
    return null;
  } finally {
    opened.close();
  }
}
