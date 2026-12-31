/**
 * Tracks: the timeline's rows. The same store calls as the track header, its
 * menu and the audio mixer. One entry for the family, because "which tracks
 * are there, and change this one" is one subject.
 */
import type { Track } from "@openreel/core";
import type { InspectorSurface } from "./types";
import { useProjectStore } from "../../stores/project-store";
import { coverOf } from "../../services/seen-track";

const TYPES = ["video", "audio", "image", "text", "graphics"] as const;

export interface TracksConfig {
  op: "add" | "update" | "remove";
  trackId?: string;
  type?: (typeof TYPES)[number];
  name?: string;
  position?: number;
  hidden?: boolean;
  muted?: boolean;
  solo?: boolean;
  locked?: boolean;
  volume?: number;
  pan?: number;
}

const SETTERS = [
  ["hidden", "hideTrack"], ["muted", "muteTrack"], ["solo", "soloTrack"],
  ["volume", "setTrackVolume"], ["pan", "setTrackPan"], ["locked", "lockTrack"],
] as const;
const DEFAULTS = { hidden: false, muted: false, solo: false, volume: 1, pan: 0, locked: false };

export const surface: InspectorSurface<TracksConfig> = {
  name: "tracks",
  description:
    "The timeline's tracks: add, name, reorder (which layer is on top), hide, mute, solo, lock, set volume and pan, or remove one. Read it first for the ids. Works on the timeline, so no clipIds.",
  appliesTo: ["project"],
  schema: {
    type: "object",
    required: ["op"],
    properties: {
      op: { enum: ["add", "update", "remove"] },
      trackId: { type: "string", description: "For update and remove. From a read." },
      type: { enum: [...TYPES], description: "For add." },
      name: { type: "string", minLength: 1 },
      position: {
        type: "integer", minimum: 0,
        description: "Row in the list, 0 = top. A higher row covers a lower one. Text and graphics start out over every picture, wherever their row is: move a picture's track above a graphics track and it covers that graphic. For a logo on a coloured card: the shape, then the logo's track moved above the shape's.",
      },
      hidden: { type: "boolean", description: "Leave the track out of the picture and the film." },
      muted: { type: "boolean" },
      solo: { type: "boolean", description: "Only solo tracks are heard." },
      locked: { type: "boolean", description: "Refuse clip edits on this track until unlocked." },
      volume: { type: "number", minimum: 0, maximum: 4, description: "Whole track, on top of each clip's own. 1 = unchanged." },
      pan: { type: "number", minimum: -1, maximum: 1, description: "-1 left, 0 centre, 1 right." },
    },
    additionalProperties: false,
    examples: [{ op: "update", trackId: "track-2", position: 0, name: "Logo" }],
  },

  apply: async (_target, config, ctx) => {
    const store = ctx.store as any;
    const tracks = () => useProjectStore.getState().project.timeline.tracks;
    const failed = (r: any, what: string) => ({ ok: false, error: `${what}: ${r?.error?.message ?? "failed"}` });
    const row = (n: number, count: number) => Math.min(n, count);

    let id = config.trackId ?? "";
    if (config.op === "add") {
      if (id) return { ok: false, error: "trackId: not for op add, the new id comes back in the note" };
      if (!config.type) return { ok: false, error: `type: required for op add. One of: ${TYPES.join(", ")}` };
      const had = new Set(tracks().map((t) => t.id));
      const r = await store.addTrack(config.type, config.position === undefined ? undefined : row(config.position, had.size), config.name);
      if (!r?.success) return failed(r, "add");
      id = tracks().find((t) => !had.has(t.id))!.id;
    } else {
      if (config.type) return { ok: false, error: "type: only for op add, a track cannot change type" };
      if (!id) return { ok: false, error: `trackId: required for op ${config.op}. Read this tool for the ids` };
      const at = tracks().findIndex((t) => t.id === id);
      if (at < 0) return { ok: false, error: `trackId: no track "${id}". There are: ${tracks().map((t) => t.id).join(", ")}` };
      if (config.op === "remove") {
        const clips = tracks()[at].clips.length;
        const r = await store.removeTrack(id);
        return r?.success ? { ok: true, note: `removed ${id} with ${clips} clip(s)` } : failed(r, "remove");
      }
      if (config.name && config.name !== tracks()[at].name) store.renameTrack(id, config.name);
      const to = config.position === undefined ? at : row(config.position, tracks().length - 1);
      if (config.position !== undefined) {
        const r = await store.reorderTrack(id, to);
        if (!r?.success) return failed(r, "position");
      }
    }
    const now = { ...DEFAULTS, ...tracks().find((t) => t.id === id) } as Record<string, unknown>;
    for (const [field, method] of SETTERS) {
      if (config[field] === undefined || config[field] === (now[field] ?? DEFAULTS[field])) continue;
      const r = await store[method](id, config[field]);
      if (!r?.success) return failed(r, field);
    }
    const over = [...new Set((tracks().find((t) => t.id === id)?.clips ?? []).flatMap((c) => coverOf(c.id)).map((c) => c.clipId))];
    return { ok: true, note: `${config.op === "add" ? "added" : "updated"} ${id}${over.length ? `, still under ${over.join(", ")}` : ""}` };
  },

  read: (_target, ctx) => describe(ctx.project.timeline.tracks),
};

function describe(tracks: readonly Track[]) {
  return tracks.map((t, position) => ({
    trackId: t.id, type: t.type, name: t.name, position,
    hidden: !!t.hidden, muted: !!t.muted, solo: !!t.solo, locked: !!t.locked,
    volume: t.volume ?? 1, pan: t.pan ?? 0,
    clipIds: t.clips.map((c) => c.id),
  }));
}
