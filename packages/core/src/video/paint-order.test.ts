import { expect, it } from "vitest";
import { paintOrder } from "./paint-order";

const clip = (inFront?: boolean | string, enabled = true, mode = "transparent") => ({ startTime: 0, duration: 2, effects: inFront === undefined ? [] : [{ id: "e", type: "cutout", enabled, params: { inFront, mode } }] });
const track = (id: string, type: string, clips: unknown[] = [], hidden = false) => ({ id, type, clips, hidden });
const names = (tracks: unknown[], time = 1) => paintOrder(tracks as never, time).map(({ track, subject }) => (track as unknown as { id: string }).id + (subject ? "'s subject" : ""));
const text = track("title", "text"), base = track("footage", "video", [clip()]), logo = track("logo", "graphics");

it("paints titles over footage wherever their track is", () => {
  expect(names([text, base])).toEqual(["footage", "title"]);
  expect(names([base, text])).toEqual(["footage", "title"]);
  expect(names([track("cut", "video", [clip(false)]), text, base])).toEqual(["footage", "cut", "title"]);
});
it("puts a cut out subject in front of every title, or of the one it names", () => {
  const cut = (...c: Parameters<typeof clip>) => track("cut", "video", [clip(...c)]);
  for (const tracks of [[logo, text, cut(true), base], [cut(true), logo, text, base]]) expect(names(tracks)).toEqual(["footage", "title", "logo", "cut"]);
  expect(names([logo, text, cut("title"), base])).toEqual(["footage", "title", "cut", "logo"]);
  expect(names([logo, text, cut("a deleted track"), base])).toEqual(["footage", "title", "logo", "cut"]);
  expect(names([cut(true, false), text, base])).toEqual(["footage", "cut", "title"]);
  expect(names([cut(true), text, base], 3)).toEqual(["footage", "cut", "title"]);
  expect(names([{ ...cut(true), hidden: true }, text, track("sound", "audio")])).toEqual(["title"]);
});
it("keeps two subjects in their own order", () => {
  expect(names([logo, text, track("near", "video", [clip("title")]), track("far", "video", [clip("title")])])).toEqual(["title", "far", "near", "logo"]);
});
it("paints a clip that keeps a background twice: behind the title, and its subject before it", () => {
  for (const mode of ["original", "blur", "color", "image"]) {
    expect(names([logo, text, track("cut", "video", [clip("title", true, mode)])])).toEqual(["cut", "title", "cut's subject", "logo"]);
  }
});
