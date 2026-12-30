/**
 * Entry/Exit Transitions surface — wraps the Inspector's
 * ClipTransitionSection.tsx. Same generateClipTransitionKeyframes export
 * the section uses, same updateClipKeyframes store method the section's
 * "Apply Transitions" button calls.
 */

import type { InspectorSurface } from "./types";
import { generateClipTransitionKeyframes } from "../../components/editor/inspector/ClipTransitionSection";

export interface TransitionsConfig {
  entry?: {
    preset?:
      | "none" | "fade"
      | "slide-left" | "slide-right" | "slide-up" | "slide-down"
      | "zoom-in" | "zoom-out" | "rotate" | "blur"
      | "iris-circle" | "iris-rectangle" | "iris-diamond" | "iris-star";
    durationSec?: number;
    easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out";
  };
  exit?: {
    preset?:
      | "none" | "fade"
      | "slide-left" | "slide-right" | "slide-up" | "slide-down"
      | "zoom-in" | "zoom-out" | "rotate" | "blur"
      | "iris-circle" | "iris-rectangle" | "iris-diamond" | "iris-star";
    durationSec?: number;
    easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out";
  };
}

const PRESET_ENUM = [
  "none", "fade",
  "slide-left", "slide-right", "slide-up", "slide-down",
  "zoom-in", "zoom-out", "rotate", "blur",
  "iris-circle", "iris-rectangle", "iris-diamond", "iris-star",
] as const;

const EASING_ENUM = ["linear", "ease-in", "ease-out", "ease-in-out"] as const;

export const surface: InspectorSurface<TransitionsConfig> = {
  name: "entry-exit-transitions",
  description:
    "How ONE clip comes in and leaves: fade, slide, zoom, blur, rotate, or an iris that opens over footage. slide-left comes in from the left edge and leaves by it. A side that touches another clip is skipped: use clip-transitions for that join.",
  appliesTo: ["video", "image", "text", "graphics", "shape", "sticker", "svg"],
  schema: {
    type: "object",
    properties: {
      entry: {
        type: "object",
        properties: {
          preset: { enum: [...PRESET_ENUM] },
          durationSec: { type: "number", minimum: 0.05, maximum: 5 },
          easing: { enum: [...EASING_ENUM] },
        },
        additionalProperties: false,
      },
      exit: {
        type: "object",
        properties: {
          preset: { enum: [...PRESET_ENUM] },
          durationSec: { type: "number", minimum: 0.05, maximum: 5 },
          easing: { enum: [...EASING_ENUM] },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
    examples: [{ entry: { preset: "fade", durationSec: 0.5 } }],
  },
  apply: (clip, config, ctx) => {
    const raw = clip.raw as Record<string, unknown>;
    const dur = Number((raw as any).duration) || 0;
    if (dur <= 0) return { ok: false, error: "clip has no duration" };

    /**
     * A CONFIG THAT NAMES NO PRESET IS A MISTAKE, NOT A REQUEST TO CLEAR.
     *
     * Everything below reads `config.entry.preset` and `config.exit.preset`,
     * defaulting each to "none". So a caller that guessed the field names —
     * `{ entry: { type: "fade", duration: 0.5 } }` is the natural guess, and
     * one this harness made — fell straight through to "none / none", WIPED
     * any entry and exit animation the clip already had, and was answered
     * `ok: "cleared"`. Destroying work and reporting success is the worst
     * possible response to a typo.
     *
     * Clearing stays available and stays EXPLICIT: `{ entry: { preset: "none" } }`.
     */
    const named = (side?: { preset?: string }) => typeof side?.preset === "string";
    const gaveSomething = config != null && Object.keys(config).length > 0;
    if (gaveSomething && !named(config?.entry) && !named(config?.exit)) {
      return {
        ok: false,
        error:
          'no preset given. Use { entry: { preset: "fade", durationSec: 0.5 } } and/or ' +
          '{ exit: { preset: "fade" } }. To remove an animation pass preset: "none" explicitly. ' +
          `Got: ${JSON.stringify(config).slice(0, 160)}`,
      };
    }

    // Detect adjacent clips to avoid black dips at boundaries.
    // Entry transitions are skipped when a predecessor ends at this clip's
    // start; exit transitions are skipped when a successor starts at this
    // clip's end. This prevents both clips from being invisible at the
    // boundary frame.
    const track = ctx.project.timeline.tracks.find(
      (t) => t.id === clip.trackId,
    );
    const clipStart = Number((raw as any).startTime) || 0;
    const clipEnd = clipStart + dur;
    let hasPredecessor = false;
    let hasSuccessor = false;
    if (track) {
      for (const other of track.clips) {
        if (other.id === clip.id) continue;
        const oStart = other.startTime ?? 0;
        const oEnd = oStart + (other.duration ?? 0);
        if (Math.abs(oEnd - clipStart) < 0.016) hasPredecessor = true;
        if (Math.abs(oStart - clipEnd) < 0.016) hasSuccessor = true;
      }
    }

    const entryCfg = {
      preset: (hasPredecessor
        ? "none"
        : (config?.entry?.preset ?? "none")) as any,
      duration: Math.min(
        Math.max(0.05, config?.entry?.durationSec ?? 0.5),
        dur / 2,
      ),
      easing: (config?.entry?.easing ?? "ease-out") as any,
    };
    const exitCfg = {
      preset: (hasSuccessor
        ? "none"
        : (config?.exit?.preset ?? "none")) as any,
      duration: Math.min(
        Math.max(0.05, config?.exit?.durationSec ?? 0.5),
        dur / 2,
      ),
      easing: (config?.exit?.easing ?? "ease-in") as any,
    };
    const settings = (ctx.project.settings ?? {}) as any;
    const canvas = {
      width: typeof settings.width === "number" ? settings.width : 1920,
      height: typeof settings.height === "number" ? settings.height : 1080,
    };

    // Strip prior entry/exit keyframes — same as the Inspector's
    // applyTransitions: re-applying replaces, never stacks.
    const existingKfs = Array.isArray((raw as any).keyframes)
      ? ((raw as any).keyframes as any[])
      : [];
    const preserved = existingKfs.filter(
      (kf) =>
        !(
          typeof kf?.id === "string" &&
          (kf.id.startsWith("kf-entry-") || kf.id.startsWith("kf-exit-"))
        ),
    );

    const fresh = generateClipTransitionKeyframes(
      {
        id: clip.id,
        duration: dur,
        transform: (raw as any).transform,
        keyframes: existingKfs,
      },
      entryCfg,
      exitCfg,
      clip.kind === "video" || clip.kind === "image" ? "regular" : "text",
      canvas,
    );

    const store = ctx.store as any;
    let ok = false;
    if (clip.kind === "text") {
      ok = !!store.updateTextClipKeyframes?.(clip.id, [...preserved, ...fresh]);
    } else {
      ok = !!store.updateClipKeyframes?.(clip.id, [...preserved, ...fresh]);
    }
    if (!ok) return { ok: false, error: "store update failed" };

    const parts: string[] = [];
    if (entryCfg.preset !== "none")
      parts.push(`entry ${entryCfg.preset} ${entryCfg.duration.toFixed(2)}s`);
    if (exitCfg.preset !== "none")
      parts.push(`exit ${exitCfg.preset} ${exitCfg.duration.toFixed(2)}s`);
    if (hasPredecessor && config?.entry?.preset && config.entry.preset !== "none")
      parts.push("entry skipped: another clip ends right there, use clip-transitions for that join");
    if (hasSuccessor && config?.exit?.preset && config.exit.preset !== "none")
      parts.push("exit skipped: another clip starts right there, use clip-transitions for that join");
    return { ok: true, note: parts.length ? parts.join(", ") : "cleared" };
  },
  /**
   * Entry/exit presets are not stored as a preset name — `apply` compiles them
   * into opacity/transform KEYFRAMES at the head and tail of the clip. So the
   * honest read is "what is keyed near each edge", which is what tells the
   * agent whether it has already faded this clip in.
   */
  read: (clip) => {
    const raw = clip.raw as any;
    const dur = Number(raw.duration) || 0;
    const kfs: Array<{ time: number; property: string }> = raw.keyframes ?? [];
    if (dur <= 0 || kfs.length === 0) return null;
    const edge = Math.min(1, dur / 2);
    const entry = kfs.filter((k) => k.time <= edge);
    const exit = kfs.filter((k) => k.time >= dur - edge);
    if (entry.length === 0 && exit.length === 0) return null;
    const props = (list: typeof kfs) => [...new Set(list.map((k) => k.property))].sort();
    return {
      entry: entry.length ? { keyedProperties: props(entry), keyframes: entry.length } : null,
      exit: exit.length ? { keyedProperties: props(exit), keyframes: exit.length } : null,
    };
  },
};
