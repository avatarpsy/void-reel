/** Nested sequences: several clips folded into one, as in the clip menu. */
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface SequencesConfig {
  op: "nest" | "rename";
  clipIds?: string[];
  sequenceId?: string;
  name?: string;
}

const state = () => useProjectStore.getState();
const all = () => state().getCanonicalProject().compoundClips ?? [];

export const surface: InspectorSurface<SequencesConfig> = {
  name: "sequences",
  description:
    "Nested sequences: fold several clips into one clip that moves, fades and scales as a unit, or rename one. Captions and titles stay outside. Name the clips in config.clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["nest", "rename"] },
      clipIds: { type: "array", items: { type: "string" }, minItems: 1, description: "For nest." },
      sequenceId: { type: "string", description: "For rename. From a read." },
      name: { type: "string", minLength: 1 },
    },
    additionalProperties: false,
    examples: [{ op: "nest", clipIds: ["clip-1", "clip-2"], name: "Intro" }],
  },
  apply: (_target, { op, clipIds, sequenceId, name }) => {
    if (op === "nest") {
      if (!clipIds) return { ok: false, error: "clipIds: required for op nest" };
      const known = new Set(state().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
      const missing = clipIds.filter((id) => !known.has(id));
      if (missing.length) return { ok: false, error: `clipIds: no clip on a track called ${missing.join(", ")}` };
      const id = state().nestClipsAsSequence(clipIds, name);
      return id ? { ok: true, note: `nested as ${id}` } : { ok: false, error: "clipIds: these clips cannot be nested together" };
    }
    if (!sequenceId || !all().some((s) => s.id === sequenceId)) {
      return { ok: false, error: `sequenceId: ${sequenceId ? `no sequence "${sequenceId}"` : "required for op rename"}. There are: ${all().map((s) => s.id).join(", ") || "none"}` };
    }
    if (!name) return { ok: false, error: "name: required for op rename" };
    state().renameSequence(sequenceId, name);
    return { ok: true, note: `renamed ${sequenceId}` };
  },
  read: () => all().map((s) => ({
    sequenceId: s.id, name: s.name,
    clipIds: s.content.tracks.flatMap((t) => t.clips.map((c) => c.id)),
  })),
};
