import { expect, it } from "vitest";
import { paintOrder } from "./paint-order";

const clip = (inFront?: boolean, enabled = true) => ({ startTime: 0, duration: 2, effects: inFront === undefined ? [] : [{ id: "e", type: "cutout", enabled, params: { inFront } }] });
const names = (tracks: Array<{ name: string; type: string; clips: unknown[]; hidden?: boolean }>, time = 1) => paintOrder(tracks as never, time).map((t) => (t as unknown as { name: string }).name);
const text = { name: "title", type: "text", clips: [] }, base = { name: "footage", type: "video", clips: [clip()] };

it("paints titles over footage wherever their track is", () => {
  expect(names([text, base])).toEqual(["footage", "title"]);
  expect(names([base, text])).toEqual(["footage", "title"]);
  expect(names([{ name: "cut", type: "video", clips: [clip(false)] }, text, base])).toEqual(["footage", "cut", "title"]);
});
it("lets a cut out subject stand in front of the tracks below it only", () => {
  const cut = (on = true) => ({ name: "cut", type: "video", clips: [clip(true, on)] }), logo = { name: "logo", type: "graphics", clips: [] };
  expect(names([logo, cut(), text, base])).toEqual(["footage", "title", "cut", "logo"]);
  expect(names([cut(false), text, base])).toEqual(["footage", "cut", "title"]);
  expect(names([cut(), text, base], 3)).toEqual(["footage", "cut", "title"]);
  expect(names([{ ...cut(), hidden: true }, text, { name: "sound", type: "audio", clips: [] }])).toEqual(["title"]);
});
