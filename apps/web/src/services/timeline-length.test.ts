import { beforeEach, describe, expect, it } from "vitest";
import { GraphicsEngine, TitleEngine } from "@openreel/core";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import { startTimelineLength } from "./timeline-length";

const st = () => useProjectStore.getState();
const length = () => st().project.timeline.duration;

describe("how long the video is", () => {
  beforeEach(() => {
    const titles = new TitleEngine(), graphics = new GraphicsEngine();
    useEngineStore.setState({ titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics } as never);
    startTimelineLength();
    st().createNewProject();
  });

  it("counts a graphic and a title after the last clip, and lets go of them", async () => {
    await st().addTrack("graphics");
    const row = st().project.timeline.tracks.find((t) => t.type === "graphics")!;
    const card = st().createShapeClip(row.id, 10, "rectangle", 4)!;
    expect(length()).toBe(14);
    await st().addTrack("text");
    const words = st().project.timeline.tracks.find((t) => t.type === "text")!;
    st().createTextClip(words.id, 12, "Call us", 5);
    expect(length()).toBe(17);
    st().deleteTextClip(st().getAllTextClips()[0]!.id);
    st().deleteShapeClip(card.id);
    expect(length()).toBe(0);
  });
});
