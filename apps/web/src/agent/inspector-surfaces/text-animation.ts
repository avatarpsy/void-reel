/** Text animation: how a title comes in and leaves, letter by letter. */
import type { TextAnimationPreset } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

const PRESETS: TextAnimationPreset[] = [
  "none", "typewriter", "fade", "slide-left", "slide-right", "slide-up", "slide-down", "scale", "blur",
  "bounce", "rotate", "wave", "shake", "pop", "glitch", "split", "flip", "word-by-word", "rainbow",
];

export interface TextAnimationConfig {
  preset: TextAnimationPreset;
  inSec?: number;
  outSec?: number;
}

export const surface: InspectorSurface<TextAnimationConfig> = {
  name: "text-animation",
  description:
    "How a title comes in and leaves: typewriter, word-by-word, pop, wave, glitch, bounce and more. For titles, not captions (caption-style moves those). none takes it off.",
  appliesTo: ["text"],
  schema: {
    type: "object",
    required: ["preset"],
    properties: {
      preset: { enum: PRESETS, description: "slide-left moves to the left: it comes from the right and leaves on the left. The other slides follow their names too. Loops for the whole title: wave, shake, glitch, rainbow." },
      inSec: { type: "number", minimum: 0, maximum: 10, description: "Seconds to come in. Default 0.5." },
      outSec: { type: "number", minimum: 0, maximum: 10, description: "Seconds to leave. Default 0.5." },
    },
    additionalProperties: false,
    examples: [{ preset: "typewriter", inSec: 1.2, outSec: 0.3 }],
  },
  apply: (clip, { preset, inSec, outSec }) => {
    const r = useProjectStore.getState().applyTextAnimationPreset(clip.id, preset, inSec, outSec);
    return r ? { ok: true, note: preset } : { ok: false, error: `no text clip "${clip.id}"` };
  },
  read: (clip) => {
    const a = useProjectStore.getState().getTextClip(clip.id)?.animation;
    return a && a.preset !== "none" ? { preset: a.preset, inSec: a.inDuration, outSec: a.outDuration } : null;
  },
};
