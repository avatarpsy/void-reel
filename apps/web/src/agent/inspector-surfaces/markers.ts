/** Markers: named points on the timeline. They never show in the film. */
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";

export interface MarkersConfig {
  op: "add" | "update" | "remove";
  markerId?: string;
  time?: number;
  label?: string;
  color?: string;
}

const all = () => useProjectStore.getState().project.timeline.markers ?? [];

export const surface: InspectorSurface<MarkersConfig> = {
  name: "markers",
  description:
    "Named points on the timeline, to note where something happens: add, move, rename or remove one. For the person editing; they are not in the film. No clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove"] },
      markerId: { type: "string", description: "For update and remove. From a read." },
      time: { type: "number", minimum: 0, description: "Timeline seconds. Required for add." },
      label: { type: "string", minLength: 1 },
      color: { type: "string", description: 'Like "#3b82f6".' },
    },
    additionalProperties: false,
    examples: [{ op: "add", time: 12.5, label: "Chorus" }],
  },
  apply: (_target, { op, markerId, time, label, color }) => {
    const store = useProjectStore.getState();
    if (op === "add") {
      if (time === undefined) return { ok: false, error: "time: required for op add, in timeline seconds" };
      const same = all().find((m) => m.time === time && m.label === (label ?? "Marker"));
      if (same) return { ok: true, note: `already there: ${same.id}` };
      const had = new Set(all().map((m) => m.id));
      store.addMarker(time, label, color);
      return { ok: true, note: `added ${all().find((m) => !had.has(m.id))?.id}` };
    }
    if (!markerId || !all().some((m) => m.id === markerId)) {
      return { ok: false, error: `markerId: ${markerId ? `no marker "${markerId}"` : `required for op ${op}`}. There are: ${all().map((m) => m.id).join(", ") || "none"}` };
    }
    if (op === "remove") store.removeMarker(markerId);
    else store.updateMarker(markerId, JSON.parse(JSON.stringify({ time, label, color })));
    return { ok: true, note: `${op === "remove" ? "removed" : "changed"} ${markerId}` };
  },
  read: () => [...all()].sort((a, b) => a.time - b.time)
    .map((m) => ({ markerId: m.id, time: m.time, label: m.label, color: m.color })),
};
