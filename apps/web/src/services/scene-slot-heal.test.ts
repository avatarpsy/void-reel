import { describe, it, expect } from "vitest";
import { planSceneSlotHeal, type SlotHealInput } from "./scene-slot-heal";

const slot = (n: number, start: number, extra: Partial<SlotHealInput["tracks"][0]["clips"][0]> = {}) => ({
  id: `clip-video-${n}`, mediaId: `m${n}`, startTime: start, duration: 6, inPoint: 0, outPoint: 6, ...extra,
});
const media = (durs: number[]) => durs.map((d, i) => ({ id: `m${i + 1}`, type: "video", metadata: { duration: d } }));
const base = (clips: any[], durs: number[], more: Partial<SlotHealInput> = {}): SlotHealInput => ({
  tracks: [{ id: "track-video", clips }], media: media(durs), textClips: [], shapeClips: [], markers: [], ...more,
});

describe("planSceneSlotHeal", () => {
  it("lays an untouched loader layout back to back at the real lengths (the 24 Dec PPF ad)", () => {
    const durs = [3.9, 7.5, 1.0];
    const plan = planSceneSlotHeal(base([slot(1, 0), slot(2, 6), slot(3, 12)], durs))!;
    expect(plan.clips.get("clip-video-1")).toEqual({ startTime: 0, duration: 3.9, outPoint: 3.9 });
    expect(plan.clips.get("clip-video-2")!.startTime).toBeCloseTo(3.9);
    expect(plan.clips.get("clip-video-2")!.duration).toBeCloseTo(7.5);
    expect(plan.clips.get("clip-video-3")!.startTime).toBeCloseTo(11.4);
    expect(plan.clips.get("clip-video-3")!.duration).toBeCloseTo(1.0);
  });

  it("moves captions, graphics and markers after a shrunk slot by the same amount", () => {
    const plan = planSceneSlotHeal(base([slot(1, 0), slot(2, 6)], [4, 6], {
      textClips: [{ id: "cap-in-2", startTime: 7, duration: 2 }, { id: "cap-in-1", startTime: 1, duration: 2 }],
      shapeClips: [{ id: "g", startTime: 6, duration: 6 }],
      markers: [{ id: "mk", time: 8 }],
    }))!;
    expect(plan.textStarts.get("cap-in-2")).toBeCloseTo(5);
    expect(plan.textStarts.has("cap-in-1")).toBe(false);
    expect(plan.shapeStarts.get("g")).toBeCloseTo(4);
    expect(plan.markerTimes.get("mk")).toBeCloseTo(6);
  });

  it("never grows a slot once anyone has edited the layout; still removes black tails", () => {
    const plan = planSceneSlotHeal(base([slot(1, 0), slot(2, 6, { inPoint: 1, outPoint: 7 }), slot(3, 12)], [9, 9, 2]))!;
    expect(plan.clips.has("clip-video-1")).toBe(false); // 9 s footage, deliberate 6 s cut stays
    expect(plan.clips.get("clip-video-3")!.duration).toBeCloseTo(2);
  });

  it("leaves a slot alone when a voiceover runs into its tail", () => {
    const plan = planSceneSlotHeal({
      tracks: [
        { id: "track-video", clips: [slot(1, 0), slot(2, 6)] },
        { id: "track-nar", clips: [{ id: "clip-narration-1", mediaId: "n1", startTime: 0, duration: 5.5, inPoint: 0, outPoint: 5.5 }] },
      ],
      media: media([3, 6]), textClips: [], shapeClips: [], markers: [],
    });
    expect(plan).toBeNull();
  });

  it("is idempotent and ignores unknown lengths", () => {
    expect(planSceneSlotHeal(base([slot(1, 0)], [6]))).toBeNull();
    expect(planSceneSlotHeal(base([slot(1, 0)], [0]))).toBeNull();
    expect(planSceneSlotHeal(base([{ ...slot(1, 0), duration: 3, outPoint: 3 }], [3]))).toBeNull();
  });
});
