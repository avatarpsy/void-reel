/** Limiter and gate, as plain sample processing. */

/**
 * A look-ahead peak limiter that keeps its state between calls, so a mix can
 * be fed to it in pieces. Sound that never reaches the ceiling passes
 * unchanged. Peaks between the samples count too, as a phone or an encoder
 * will reproduce them.
 *
 * SELF-CONTAINED ON PURPOSE: the preview runs this very function in an
 * AudioWorklet, from its source text. It may not use anything outside itself.
 */
export function createLimiter(sampleRate: number, channelCount: number, ceilingDb: number) {
  const ceiling = Math.pow(10, ceilingDb / 20);
  const ahead = Math.max(8, Math.round(sampleRate * 0.005));
  const recover = 1 - Math.exp(-1 / (sampleRate * 0.12));
  const TAPS = 12;
  const HALF = TAPS / 2;
  // Windowed sinc for the three points between two samples.
  const between: number[][] = [];
  for (let p = 1; p < 4; p++) {
    const row: number[] = [];
    for (let i = 0; i < TAPS; i++) {
      const x = i - HALF + 1 - p / 4;
      row.push((Math.sin(Math.PI * x) / (Math.PI * x)) * Math.pow(Math.cos((Math.PI * x) / (TAPS + 1)), 2));
    }
    between.push(row);
  }
  const latency = ahead + HALF;
  const ring = latency + TAPS + 1;
  const held: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) held.push(new Float32Array(ring));
  // Lowest gain inside the look-ahead: values rising from head to tail.
  const minAt = new Float64Array(ahead + 1);
  const minValue = new Float64Array(ahead + 1);
  let head = 0;
  let count = 0;
  let released = 1;
  const steps = new Float64Array(ahead).fill(1);
  let sum = ahead;
  let n = 0;

  return {
    /** Samples the output lags behind the input. */
    latency,
    process(input: Float32Array[], output: Float32Array[]): void {
      const length = input[0].length;
      for (let i = 0; i < length; i++, n++) {
        let peak = 0;
        for (let c = 0; c < channelCount; c++) {
          const data = held[c];
          data[n % ring] = input[c][i];
          // The sample HALF back now has all its neighbours.
          const here = Math.abs(data[(n - HALF + ring) % ring]);
          if (here > peak) peak = here;
          if (here > ceiling * 0.5) {
            for (let p = 0; p < 3; p++) {
              let v = 0;
              for (let t = 0; t < TAPS; t++) v += data[(n - TAPS + 1 + t + ring) % ring] * between[p][t];
              if (v < 0) v = -v;
              if (v > peak) peak = v;
            }
          }
        }
        const wanted = peak > ceiling ? ceiling / peak : 1;
        if (count > 0 && minAt[head] < n - ahead) { head = (head + 1) % (ahead + 1); count--; }
        while (count > 0 && minValue[(head + count - 1) % (ahead + 1)] >= wanted) count--;
        minValue[(head + count) % (ahead + 1)] = wanted;
        minAt[(head + count) % (ahead + 1)] = n;
        count++;
        const lowest = minValue[head];
        released = lowest < released ? lowest : released + (lowest - released) * recover;
        if (released > 0.999999) released = 1;
        const slot = n % ahead;
        sum += released - steps[slot];
        steps[slot] = released;
        // Averaged over the look-ahead, the gain glides and is there in time.
        const gain = released === 1 && sum > ahead - 1e-6 ? 1 : sum / ahead;
        for (let c = 0; c < channelCount; c++) output[c][i] = held[c][(n - latency + ring * 2) % ring] * gain;
      }
    },
  };
}

/** A whole recording through the limiter, in time with the input. */
export function limit(channels: Float32Array[], sampleRate: number, ceilingDb: number): Float32Array[] {
  const limiter = createLimiter(sampleRate, channels.length, ceilingDb);
  const length = channels[0].length;
  const padded = channels.map((c) => { const p = new Float32Array(length + limiter.latency); p.set(c); return p; });
  limiter.process(padded, padded);
  return padded.map((p) => p.subarray(limiter.latency));
}

export interface GateOptions {
  /** Sound under this level is turned down, dB. */
  threshold: number;
  /** By how much, dB. */
  reduction: number;
  /** Seconds. */
  attack: number;
  release: number;
}

/** A word often starts with a consonant far softer than what opens the gate. */
const BEFORE_WORD_SEC = 0.1;

/** Turns the sound down between words. It is open before a word begins, so no
 *  first letter is lost. */
export function gate(channels: Float32Array[], sampleRate: number, options: GateOptions): Float32Array[] {
  const open = Math.pow(10, options.threshold / 20);
  const close = open / 2;
  const floor = Math.pow(10, -options.reduction / 20);
  const attack = 1 - Math.exp(-3 / Math.max(1, sampleRate * options.attack));
  const release = 1 - Math.exp(-3 / Math.max(1, sampleRate * options.release));
  const fall = Math.exp(-1 / (sampleRate * 0.02));
  const hold = Math.round(sampleRate * (options.attack + BEFORE_WORD_SEC + 0.08));
  const ahead = Math.round(sampleRate * (options.attack + BEFORE_WORD_SEC));
  const length = channels[0].length;
  const out = channels.map(() => new Float32Array(length));
  let level = 0;
  let quietFor = hold;
  let gain = floor;
  for (let i = -ahead; i < length; i++) {
    let peak = 0;
    for (const c of channels) peak = Math.max(peak, Math.abs(c[i + ahead] ?? 0));
    level = Math.max(peak, level * fall);
    if (level > open) quietFor = 0;
    else if (level < close) quietFor++;
    const target = quietFor < hold ? 1 : floor;
    gain += (target - gain) * (target > gain ? attack : release);
    if (i >= 0) for (let c = 0; c < channels.length; c++) out[c][i] = channels[c][i] * gain;
  }
  return out;
}
