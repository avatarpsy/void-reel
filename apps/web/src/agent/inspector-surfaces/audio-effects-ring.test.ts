/** Which reverb and delay ring on after their clip, through the surface, on the real store. */
import { beforeEach, describe, expect, it } from "vitest";
import { heardTimeline, type Clip, type Effect, type Project } from "@openreel/core";
import { setClipAudioEffect } from "../../services/clip-audio-effects";
import { useProjectStore } from "../../stores/project-store";
import { surface } from "./audio-effects";

const st = () => useProjectStore.getState();
const load = (audioEffects: Effect[]) => useProjectStore.setState({
  project: {
    ...st().project,
    mediaLibrary: { items: [{ id: "m", name: "m.wav", type: "audio", metadata: { duration: 30, channels: 2 } }] },
    timeline: { ...st().project.timeline, tracks: [{ id: "t", type: "audio", name: "t", locked: false, hidden: false, muted: false, solo: false, transitions: [], clips: [{
      id: "a", mediaId: "m", trackId: "t", startTime: 0, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects, volume: 1, keyframes: [],
      transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
    } as unknown as Clip] }] },
  } as unknown as Project,
});
const target = { id: "a", kind: "audio", trackId: "t", raw: {} } as never;
const ctx = () => ({ project: st().project, store: st() }) as never;
const run = (config: object) => surface.apply(target, config as never, ctx());
const read = () => surface.read!(target, ctx()) as Array<Record<string, unknown>>;
const ringing = (project = st().project) => heardTimeline(project).tracks[0].clips.filter((c) => c.id.endsWith("|ring")).length;
const saved: Effect = { id: "old", type: "reverb", enabled: true, params: { roomSize: 0.5, damping: 0.5, wetLevel: 0.3, dryLevel: 1, preDelay: 0 } };

describe("audio-effects, what rings on", () => {
  beforeEach(() => { st().createNewProject(); load([]); });

  it.each(["reverb", "delay"])("a %s added now rings on, also after a save, an undo and a redo", async (type) => {
    expect(await run({ op: "add", effect: { type } })).toMatchObject({ ok: true });
    expect(ringing()).toBe(1);
    expect(ringing(JSON.parse(JSON.stringify(st().project)))).toBe(1);
    expect(JSON.stringify(read())).not.toMatch(/"v"|endsWithClip/);
    await st().undo();
    expect(ringing()).toBe(0);
    await st().redo();
    expect(ringing()).toBe(1);
  });

  it("one saved before stops with its clip, whoever changes it, and says so", async () => {
    load([saved]);
    expect(st().getClip("a")!.audioEffects).toEqual([saved]);
    expect(ringing()).toBe(0);
    await run({ op: "update", effectId: "old", params: { wetLevel: 0.6 } });
    await run({ op: "add", effect: { type: "reverb", params: { roomSize: 0.8 } } });
    setClipAudioEffect("a", "reverb", { damping: 0.2 });
    expect(ringing()).toBe(0);
    expect(read()).toMatchObject([{ id: "old", endsWithClip: true, params: { wetLevel: 0.6, roomSize: 0.8, damping: 0.2 } }]);
    await run({ op: "remove", effectId: "old" });
    await run({ op: "add", effect: { type: "reverb" } });
    expect(ringing()).toBe(1);
  });

  it("other effects carry no mark", async () => {
    await run({ op: "add", effect: { type: "compressor" } });
    expect(st().getClip("a")!.audioEffects[0].params).not.toHaveProperty("v");
  });
});
