import { describe, it, expect, beforeEach } from "vitest";
import { getSpeedEngine, type Clip, type Project, type Track } from "@openreel/core";
import { useProjectStore, projectSnapshotForSave } from "./project-store";

/**
 * The save takes retime state from the SpeedEngine, empty included. A project
 * loaded with a 2× entry, then set back to 1×, used to save the loaded 2×
 * again, so after a reload the scene played double speed (24 Dec 2026).
 */
const clip: Clip = {
  id: "v1", mediaId: "m-v1", trackId: "t", startTime: 0, duration: 10, inPoint: 0, outPoint: 10,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
};
const track: Track = { id: "t", type: "video", name: "t", clips: [clip], transitions: [], locked: false, hidden: false, muted: false, solo: false };

describe("save keeps retime state in step with the engine", () => {
  beforeEach(() => {
    getSpeedEngine().clear();
    const base = useProjectStore.getState().project;
    const loaded = {
      ...base,
      timeline: { ...base.timeline, tracks: [track], duration: 10 },
      speedState: { v1: { clipId: "v1", baseSpeed: 2, reverse: false, keyframes: [], pitchCorrection: true, freezeFrames: [], originalDuration: 10 } },
    } as unknown as Project;
    useProjectStore.setState({ project: loaded });
  });

  it("a clip set back to 1× saves no stale 2×", () => {
    // The engine holds nothing for v1 (1×): the loaded copy must not come back.
    const saved = projectSnapshotForSave() as Project & { speedState?: Record<string, { baseSpeed: number }> };
    expect(saved.speedState?.v1?.baseSpeed ?? 1).toBe(1);
  });

  it("a live retime is what gets saved", () => {
    getSpeedEngine().setClipSpeed("v1", 1.5, 10);
    const saved = projectSnapshotForSave() as Project & { speedState?: Record<string, { baseSpeed: number }> };
    expect(saved.speedState?.v1?.baseSpeed).toBe(1.5);
  });
});
