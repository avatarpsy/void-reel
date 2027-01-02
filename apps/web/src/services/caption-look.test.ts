import { describe, expect, it } from "vitest";
import { captionLookOf, captionSettingsOf, loudnessOf } from "./caption-look";

const route = (r: Record<string, unknown>) => ({ video_route: r });
const H = 1920;

describe("a video's captions", () => {
  it("made before looks existed keep the captions they had", () => {
    const big = captionLookOf(null, H);
    expect(big).toMatchObject({ id: "older", y: 0.85, words: true, highlight: "#FFE600", capitals: true, wordsEach: 4 });
    expect(big.style).toMatchObject({ fontFamily: "Anton", fontSize: 138, fontWeight: "bold", strokeWidth: 12, shadowBlur: 25, shadowOffsetY: 8 });
    const quiet = captionLookOf(route({ caption_look: "quiet", caption_color: "#7FD4FF" }), H);
    expect(quiet).toMatchObject({ words: false, highlight: "#7FD4FF" });
    expect(quiet.style).toMatchObject({ fontFamily: "Inter", fontSize: 61, strokeWidth: 0 });
    expect(captionLookOf(route({ caption_color: "blue" }), H).highlight).toBe("#FFE600");
  });

  it("a new video is Clean unless its look says otherwise", () => {
    const clean = captionLookOf(route({ caption_style: { look: "clean" } }), H);
    expect(clean).toMatchObject({ id: "clean", y: 0.72, words: true, highlight: "#FFFFFF", capitals: false });
    expect(clean.style).toMatchObject({ fontFamily: "DM Sans", fontWeight: 700, fontSize: 100, strokeWidth: 0 });
    expect(captionLookOf(route({ caption_style: { look: "nonsense" } }), H).id).toBe("clean");
    expect(captionLookOf(route({ caption_style: { look: "quiet" } }), H).words).toBe(false);
  });

  it("what the person set wins over the avatar's colour, which wins over the look's", () => {
    const at = (s: object, brand?: string) => captionLookOf(route({ caption_style: s, caption_color: brand }), H);
    expect(at({ look: "bold" }).highlight).toBe("#FFD84D");
    expect(at({ look: "bold" }, "#7FD4FF").highlight).toBe("#7FD4FF");
    expect(at({ look: "bold", highlight: "#112233" }, "#7FD4FF").highlight).toBe("#112233");
    // Clean's spoken word is the colour of the rest, whatever colour they gave it.
    expect(at({ look: "clean", color: "#FFEEDD" }).highlight).toBe("#FFEEDD");
    const mine = at({ look: "clean", font: "poppins", weight: 600, size: "large", place: "top", moving: false });
    expect(mine).toMatchObject({ y: 0.16, words: false });
    expect(mine.style).toMatchObject({ fontFamily: "Poppins", fontWeight: 600, fontSize: 120 });
  });

  it("ignores values it cannot draw", () => {
    const at = captionLookOf(route({ caption_style: { look: "clean", font: "Comic Unknown", weight: 650, color: "red", size: "huge", place: "moon" } }), H);
    expect(at).toEqual(captionLookOf(route({ caption_style: { look: "clean" } }), H));
  });

  it("a video cut from the person's own clip has its look too, clear of a speaker's mouth", () => {
    const own = { video_look: { caption_style: { look: "clean", size: "small", place: "bottom" }, caption_color: "#7FD4FF", loudness: -14 } };
    const look = captionLookOf(own, H);
    expect(look).toMatchObject({ id: "clean", highlight: "#7FD4FF", y: 0.82 });
    // Two lines stay under 0.75 of the height, where a close-up face has its mouth.
    expect(look.y - (look.style.fontSize * look.style.lineHeight) / H).toBeGreaterThan(0.75);
    expect(loudnessOf(own)).toEqual({ loudness: -14 });
    // Kept with the open project: a caption added by hand or by the agent is drawn the same.
    expect(captionLookOf({ video_look: captionSettingsOf(own).captions }, H)).toEqual(look);
    expect(captionSettingsOf(null)).toEqual({});
  });

  it("asks for a loudness only when the video says one a person could want", () => {
    expect(loudnessOf(route({ loudness: -14 }))).toEqual({ loudness: -14 });
    for (const bad of [null, route({}), route({ loudness: 0 }), route({ loudness: "x" })]) expect(loudnessOf(bad)).toEqual({});
  });
});
