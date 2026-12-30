/**
 * Captions as an SRT file, in and out. A read gives the captions on the
 * timeline as SRT; an apply puts an SRT's lines on the captions track through
 * the store call auto captions use, so they look and behave the same.
 */
import { exportSRT, parseSRT } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface CaptionsFileConfig {
  srt: string;
  replace?: boolean;
}

const captions = () => {
  const { project, getAllTextClips } = useProjectStore.getState();
  const tracks = new Set(project.timeline.tracks
    .filter((t) => t.type === "text" && (t.id === "track-captions" || t.name === "Captions")).map((t) => t.id));
  return getAllTextClips().filter((c) => tracks.has(c.trackId));
};

export const surface: InspectorSurface<CaptionsFileConfig> = {
  name: "captions-file",
  description:
    "Captions as SRT text: read gives the timeline's captions as an SRT, apply adds the lines of an SRT you were given. To caption speech use caption_clip instead. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["srt"],
    properties: {
      srt: { type: "string", minLength: 1, description: "The whole SRT. Times are timeline times." },
      replace: { type: "boolean", description: "Take the captions already there off first. Default false." },
    },
    additionalProperties: false,
    examples: [{ srt: "1\n00:00:00,500 --> 00:00:02,000\nHello there" }],
  },
  apply: async (_target, { srt, replace }, ctx) => {
    const parsed = parseSRT(srt);
    if (!parsed.success || parsed.subtitles.length === 0) {
      const why = parsed.errors.slice(0, 3).map((e) => `line ${e.line}: ${e.message}`).join("; ");
      return { ok: false, error: `srt: ${why || "no captions in it"}` };
    }
    const there = captions();
    const same = (c: { startTime: number; duration: number; text: string }, s: { startTime: number; endTime: number; text: string }) =>
      c.text === s.text && Math.abs(c.startTime - s.startTime) < 1e-3 && Math.abs(c.startTime + c.duration - s.endTime) < 1e-3;
    if (replace) {
      for (const c of there.filter((c) => !parsed.subtitles.some((s) => same(c, s)))) {
        const r = await (ctx.store as any).removeTextClip(c.id);
        if (!r?.success) return { ok: false, error: `could not take off "${c.text}"` };
      }
    }
    const fresh = parsed.subtitles.filter((s) => !there.some((c) => same(c, s)));
    for (const s of fresh) await useProjectStore.getState().addSubtitle(s);
    return { ok: true, note: `${fresh.length} caption(s) added` };
  },
  read: () => {
    const all = captions();
    return all.length === 0 ? null : {
      srt: exportSRT(all.map((c) => ({ id: c.id, text: c.text, startTime: c.startTime, endTime: c.startTime + c.duration }))),
    };
  },
};
