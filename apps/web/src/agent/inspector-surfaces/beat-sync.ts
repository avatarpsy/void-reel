/** Cut to the music: the beats of a clip, and the cuts laid on them. */
import type { TimelineBeatMarker } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { analyzeBeats, applyFit, beatGrid, clipsToFit, cutOnBeats, planFit, setEvenBeats, snapCuts } from "../../services/beats";
import { useProjectStore } from "../../stores/project-store";

export interface BeatSyncConfig {
  op?: "analyze" | "snap" | "cut" | "fit" | "clear";
  bpm?: number;
  toleranceSec?: number;
  maxShiftSec?: number;
  downbeatsOnly?: boolean;
  everyBeats?: number;
  mode?: "smart" | "one-per-beat" | "preserve-duration";
}

const times = (beats: TimelineBeatMarker[]) => ({
  /** Bar lines: put a cue change or a sting here. */
  downbeats: beats.filter((b) => b.isDownbeat).map((b) => b.time).slice(0, 256),
  beats: beats.map((b) => b.time).slice(0, 512),
  ...(beats.length > 512 ? { truncated: true, totalBeats: beats.length } : {}),
});

export const surface: InspectorSurface<BeatSyncConfig> = {
  name: "beat-sync",
  description:
    "Cut to the music. First op analyze on the MUSIC clip: finds its beats and puts them on the ruler, in timeline seconds. Then snap: every picture cut goes to its nearest beat, with no gaps. Or cut: splits this clip on every 4th beat. Or fit: lays the clips of this clip's track out one after another, each a whole number of beats long. clear takes the beats off. A read gives the beat times.",
  appliesTo: ["audio", "video", "image", "text"],
  schema: {
    type: "object",
    properties: {
      op: { enum: ["analyze", "snap", "cut", "fit", "clear"], description: "Default analyze. snap works on the whole film whichever clip is named." },
      bpm: { type: "number", minimum: 40, maximum: 240, description: "analyze: do not listen, lay an even grid at this tempo from the clip's start." },
      toleranceSec: { type: "number", minimum: 0, maximum: 1, description: "snap: leave a cut this close to a beat alone. Default 0.015." },
      maxShiftSec: { type: "number", minimum: 0.01, maximum: 2, description: "snap: never move a cut further than this. Default 0.25." },
      downbeatsOnly: { type: "boolean", description: "snap and fit: bar starts only, for slower cutting. Bars are taken as 4 beats, and where they begin is a best guess. Default false." },
      everyBeats: { type: "integer", minimum: 1, maximum: 64, description: "cut: split on every so many beats, counted from a bar start. Default 4." },
      mode: { enum: ["smart", "one-per-beat", "preserve-duration"], description: "fit: smart keeps each clip near its length (default), one-per-beat gives each one beat, preserve-duration only starts each on a beat." },
    },
    additionalProperties: false,
    examples: [{ op: "analyze" }],
  },

  apply: async (clip, config) => {
    const op = config.op ?? "analyze";
    if (op === "clear") {
      if (!beatGrid().length) return { ok: true, note: "nothing changed" };
      useProjectStore.getState().setBeatGrid([], null);
      return { ok: true, note: "beat grid cleared" };
    }
    if (op === "analyze") {
      try {
        let confidence = 1;
        let bpm = config.bpm ?? 0;
        if (config.bpm !== undefined) setEvenBeats(clip.id, config.bpm);
        else ({ bpm, confidence } = await analyzeBeats(clip.id));
        const beats = beatGrid();
        return {
          ok: true,
          note: `${beats.length} beats at ${bpm.toFixed(1)} BPM (confidence ${confidence.toFixed(2)})`,
          bpm: Math.round(bpm * 10) / 10,
          confidence: Math.round(confidence * 100) / 100,
          ...times(beats),
        };
      } catch (e) {
        return { ok: false, error: `beat analysis failed: ${e instanceof Error ? e.message : e}` };
      }
    }

    if (!beatGrid().length) return { ok: false, error: "no beats yet: run op analyze on the music clip first" };
    if (op === "cut") {
      const cuts = await cutOnBeats(clip.id, config.everyBeats ?? 4);
      return { ok: true, note: cuts ? `${cuts} cut(s) on beats` : "nothing changed: no such beat inside this clip" };
    }
    if (op === "fit") {
      const tracks = useProjectStore.getState().project.timeline.tracks;
      const track = tracks.find((t) => clipsToFit(t).some((c) => c.id === clip.id));
      if (!track) return { ok: false, error: "fit: name a picture or text clip, the music itself stays where it is" };
      const plan = planFit([track.id], { mode: config.mode ?? "smart", subdivision: 1, offsetSec: 0, downbeatsOnly: config.downbeatsOnly === true });
      const { changed } = await applyFit(plan);
      return { ok: true, note: changed ? `${changed} of ${plan.length} clip(s) on ${track.id} laid on beats` : "nothing changed" };
    }
    const { moved, largest, skipped } = await snapCuts({
      toleranceSec: config.toleranceSec ?? 0.015,
      maxShiftSec: config.maxShiftSec ?? 0.25,
      downbeatsOnly: config.downbeatsOnly === true,
    });
    const left = skipped.length ? `. Left where they were, with no footage or room to move: ${skipped.join(", ")}` : "";
    return { ok: true, note: (moved ? `snapped ${moved} cut(s) to beats, the furthest by ${largest.toFixed(3)}s` : "nothing changed") + left };
  },

  /** One song, one grid: the same answer whichever clip is asked. */
  read: () => {
    const beats = beatGrid();
    const { beatAnalysis } = useProjectStore.getState().project.timeline;
    return beats.length
      ? { beatCount: beats.length, bpm: beatAnalysis?.bpm ?? null, confidence: beatAnalysis?.confidence ?? null, ...times(beats) }
      : null;
  },
};
