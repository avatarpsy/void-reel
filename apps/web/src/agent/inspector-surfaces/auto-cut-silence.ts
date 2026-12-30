/**
 * Cut the pauses out of a recorded take, by its sound, on this computer. The
 * same bridge as the inspector's Auto Cut Silence.
 */
import type { InspectorSurface } from "./types";
import {
  getSilenceCutBridge,
  DEFAULT_SILENCE_SETTINGS,
  type SilenceSettings,
} from "../../bridges/silence-cut-bridge";

interface AutoCutSilenceConfig {
  /** dB a pause stays under. Default: worked out from the recording. */
  thresholdDb?: number;
  /** Ignore silences shorter than this (seconds). Default 0.5. */
  minSilenceSec?: number;
  /** Breath kept on each side of a cut (seconds). Default 0.1. */
  padSec?: number;
  /** Analyse and report only — make no edits. */
  dryRun?: boolean;
}

export const surface: InspectorSurface<AutoCutSilenceConfig> = {
  name: "auto-cut-silence",
  description:
    "Detect silent gaps in a recorded take's audio and ripple-delete them, tightening pauses and dead air. Covers EVERY clip of the same file on the clip's track, so a take already cut into pieces (e.g. by its words) is cleaned in one call — target any one piece. On-device waveform analysis — exact, free, and far more precise than cutting from a transcript. Use for 'remove the pauses', 'tighten this up', 'cut the dead air' on a webcam/screen/uploaded take.",
  appliesTo: ["video", "audio"],
  schema: {
    type: "object",
    additionalProperties: false,
    examples: [{ minSilenceSec: 0.6, dryRun: true }],
    properties: {
      thresholdDb: {
        type: "number",
        minimum: -80,
        maximum: -10,
        description:
          "A pause is where no peak is louder than this, in dB. Leave it out: it is worked out from the recording's own room noise and voice. Higher cuts more.",
      },
      minSilenceSec: {
        type: "number",
        minimum: 0.05,
        maximum: 10,
        description:
          "Shortest gap worth cutting, in seconds (default 0.5). Below ~0.3 the result starts sounding clipped and unnatural.",
      },
      padSec: {
        type: "number",
        minimum: 0,
        maximum: 1,
        description:
          "Breath left on each side of every cut, in seconds (default 0.1). Keeps speech from being chopped at the consonant.",
      },
      dryRun: {
        type: "boolean",
        description:
          "Report what WOULD be cut without changing the timeline. Use this first when the user wants to see the damage before committing.",
      },
    },
  },
  async apply(clip, config, _ctx) {
    const cfg = config || {};
    const settings: SilenceSettings = {
      threshold:
        typeof cfg.thresholdDb === "number" ? cfg.thresholdDb : DEFAULT_SILENCE_SETTINGS.threshold,
      minSilenceDuration:
        typeof cfg.minSilenceSec === "number"
          ? cfg.minSilenceSec
          : DEFAULT_SILENCE_SETTINGS.minSilenceDuration,
      paddingBefore:
        typeof cfg.padSec === "number" ? cfg.padSec : DEFAULT_SILENCE_SETTINGS.paddingBefore,
      paddingAfter:
        typeof cfg.padSec === "number" ? cfg.padSec : DEFAULT_SILENCE_SETTINGS.paddingAfter,
    };

    try {
      const bridge = getSilenceCutBridge();
      // The WHOLE TAKE: every clip of this file on this track. After a cut by
      // words that is several pieces, and one call covers all of them.
      const analysis = await bridge.analyzeClip(clip.id, settings);
      const found = analysis.silentRegions.length;
      const across = analysis.pieceCount > 1 ? ` across ${analysis.pieceCount} clips of this take` : "";
      const leftAlone = analysis.skipped > 0
        ? ` ${analysis.skipped} clip${analysis.skipped === 1 ? "" : "s"} of this take ${analysis.skipped === 1 ? "is" : "are"} reversed or ramped and ${analysis.skipped === 1 ? "was" : "were"} left alone.`
        : "";

      if (found === 0) {
        return { ok: true, note: `nothing changed: no pause of ${settings.minSilenceDuration}s or more${across}.${leftAlone}` };
      }

      const summary = (n: number, sec: number) =>
        `${n} silent gap${n === 1 ? "" : "s"}${across}, ` +
        `${sec.toFixed(1)}s of ${analysis.clipDuration.toFixed(1)}s`;

      if (cfg.dryRun) {
        return {
          ok: true,
          note: `Would cut ${summary(found, analysis.totalSilenceDuration)} (dry run — timeline unchanged).${leftAlone}`,
        };
      }

      const res = await bridge.cutSilence(analysis);
      if (!res.success) {
        return { ok: false, error: res.error || "Silence cut failed" };
      }
      // Report what was really removed. A gap that could not be isolated is
      // skipped; saying it was cut would put a claim in the chat the timeline
      // does not back up.
      const notIsolated = res.planned - res.cut;
      return {
        ok: true,
        note:
          `Cut ${summary(res.cut, res.removed)}.` +
          (notIsolated > 0 ? ` ${notIsolated} gap${notIsolated === 1 ? "" : "s"} could not be isolated and were left.` : "") +
          leftAlone +
          (res.cut > 0 ? " The cut pieces have new clip ids; call read_timeline before the next edit." : ""),
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  /**
   * Deliberately absent. This surface CUTS — it splits the clip and removes
   * ranges — so there is no "current setting" to report, and a read returning
   * `{}` would imply otherwise. `read_timeline` shows the result.
   */
};
