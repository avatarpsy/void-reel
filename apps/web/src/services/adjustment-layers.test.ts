import { beforeEach, describe, expect, it } from "vitest";
import { ADJUSTMENT_MEDIA_ID, TitleEngine, GraphicsEngine, getSpeedEngine, type Project } from "@openreel/core";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { getSurface, resolveTargetClips } from "../agent/inspector-surfaces";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import { adjustmentLayers } from "./adjustment-layers";

const st = () => useProjectStore.getState();
const layer = (config: unknown) => {
  const s = getSurface("adjustment-layer")!;
  return s.apply(resolveTargetClips(st().project, s, {})[0], config, { project: st().project, store: st() as never });
};
const trackOf = (id: string) => st().project.timeline.tracks.findIndex((t) => t.clips.some((c) => c.id === id));

beforeEach(() => {
  const titles = new TitleEngine(), graphics = new GraphicsEngine();
  useEngineStore.setState({ titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics } as never);
  getSpeedEngine().clear();
  Object.assign(getEffectsBridge(), { initialized: true, clipColorGrading: new Map(), clipEffects: new Map() });
  st().createNewProject();
  const p = st().project;
  const track = (id: string) => ({
    id, type: "video", name: id, locked: false, hidden: false, muted: false, solo: false, transitions: [],
    clips: [{
      id: `${id}-clip`, mediaId: "m", trackId: id, startTime: 0, duration: 8, inPoint: 0, outPoint: 8, effects: [], audioEffects: [], volume: 1, keyframes: [],
      transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
    }],
  });
  useProjectStore.setState({
    project: {
      ...p, mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 10 } }] },
      timeline: { ...p.timeline, duration: 8, tracks: [track("top"), track("bottom")] },
    } as unknown as Project,
  });
});

describe("adjustment layers", () => {
  it("lays one directly over a track, shares its row and comes off with it", async () => {
    expect((await layer({ op: "add", start: 0, end: 2, overTrackId: "bottom", effects: [{ effectType: "blur", params: { radius: 4 } }] })).ok).toBe(true);
    const [first] = adjustmentLayers();
    expect(first.clip).toMatchObject({ mediaId: ADJUSTMENT_MEDIA_ID, startTime: 0, duration: 2 });
    expect([trackOf("top-clip"), trackOf(first.clip.id), trackOf("bottom-clip")]).toEqual([0, 1, 2]);
    expect(st().getVideoEffects(first.clip.id)[0]).toMatchObject({ type: "blur", params: { radius: 4 } });

    await layer({ op: "add", start: 3, end: 5, overTrackId: "bottom" });
    expect(st().project.timeline.tracks).toHaveLength(3);
    await layer({ op: "add", start: 1, end: 4, overTrackId: "bottom" });
    expect(st().project.timeline.tracks).toHaveLength(4);

    for (const l of adjustmentLayers()) await layer({ op: "remove", layerId: l.clip.id });
    expect(st().project.timeline.tracks.map((t) => t.id)).toEqual(["top", "bottom"]);
  });

  it("says when it is already there, and takes a name, a strength and an off switch", async () => {
    const add = { op: "add", start: 0, end: 2, effects: [{ effectType: "saturation", params: { value: 0 } }] };
    await layer(add);
    expect((await layer(add)).note).toMatch(/already/);
    expect(adjustmentLayers()).toHaveLength(1);
    await layer({ op: "update", opacity: 0.5, hidden: true, name: "Look" });
    expect(adjustmentLayers()[0]).toMatchObject({ name: "Look", hidden: true, clip: { transform: { opacity: 0.5 } } });
  });

  it("names the field that is wrong", async () => {
    expect((await layer({ op: "add", overTrackId: "x" })).error).toMatch(/overTrackId: no picture track "x"\. There are: top, bottom/);
    expect((await layer({ op: "update" })).error).toMatch(/layerId: say which one/);
    await layer({ op: "add" });
    expect((await layer({ op: "update", effects: [{ effectType: "sparkle" }] })).error).toMatch(/effects: no effect "sparkle"\. One of: brightness/);
  });
});
