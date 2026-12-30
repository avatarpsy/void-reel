import { afterEach, expect, it } from "vitest";
import type { Clip } from "@openreel/core";
import { surface } from "../agent/inspector-surfaces/particles";
import { useProjectStore } from "../stores/project-store";
import { particlesOf } from "./particles";

const initial = useProjectStore.getState();
afterEach(() => useProjectStore.setState(initial, true));

const open = () => {
  const clip = { id: "a", mediaId: "film", trackId: "t", startTime: 2, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects: [], volume: 1, keyframes: [] } as unknown as Clip;
  useProjectStore.setState({ project: { ...initial.project, timeline: { ...initial.project.timeline, tracks: [{ id: "t", type: "video", clips: [clip] }] as never } } });
  return clip;
};
const run = (config: object) => surface.apply({ id: "a", kind: "video", trackId: "t", raw: useProjectStore.getState().getClip("a") as never }, config, {} as never) as { ok: boolean; error?: string; note?: string };

it("a clip saved without particles stays as it was", () => {
  const clip = open();
  expect(surface.read!({ id: "a" } as never, {} as never)).toBeNull();
  expect(run({ op: "remove", preset: "snow-fall" }).note).toBe("no snow-fall on this clip");
  expect(useProjectStore.getState().getClip("a")).toBe(clip);
});

it("saves them on the clip, in one step, once per preset", async () => {
  open();
  run({ preset: "confetti-celebration", start: 0.5, duration: 2, minSize: 40, colors: ["#FFD93D"] });
  expect(particlesOf("a")).toMatchObject([{ presetId: "confetti-celebration", startTime: 0.5, duration: 2, config: { colors: ["#FFD93D"], size: { min: 40, max: 40 } } }]);
  const [first] = particlesOf("a");
  run({ preset: "confetti-celebration", start: 0.5, duration: 2, minSize: 40, colors: ["#FFD93D"] });
  expect(particlesOf("a")).toEqual([first]);
  expect(JSON.parse(JSON.stringify(useProjectStore.getState().project)).timeline.tracks[0].clips[0].particles).toHaveLength(1);
  run({ op: "off", preset: "confetti-celebration" });
  expect(particlesOf("a")[0].enabled).toBe(false);
  run({ op: "remove", id: first.id });
  expect("particles" in useProjectStore.getState().getClip("a")!).toBe(false);
});

it("names what is wrong and what fits", () => {
  open();
  expect(run({ preset: "snow-fall", start: 5 }).error).toBe("start is 5. This clip lasts 4 s: give less than that.");
  expect(run({ preset: "snow-fall", colors: ["red"] }).error).toContain('colors has "red"');
  expect(run({ id: "x" }).error).toContain("There are: none");
  expect(particlesOf("a")).toEqual([]);
});
