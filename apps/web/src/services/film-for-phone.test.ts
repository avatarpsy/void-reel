import { describe, expect, it, vi } from "vitest";
import { filmFor, urlOfMedia } from "./film-for-phone";

const project = (url: string) => ({ settings: { width: 1080, height: 1920, frameRate: 24 }, mediaLibrary: { items: [{ id: "v", originalUrl: url }] } }) as never;
const plan = { width: 1080, height: 1920, fps: 30, duration: 2, clips: [] };
const engine = (o: object = {}) => ({
  planFilm: vi.fn(async () => ({ ok: true, plan, pictures: [{ id: "t0", blob: new Blob(["p"]), x: 0, y: 0, width: 1, height: 1 }], media: ["v"] })),
  hasSound: () => true,
  exportAudio: async function* () { yield {}; return { success: true, blob: new Blob(["sound"]) }; },
  ...o,
}) as never;
const size = { width: 1080, height: 1920, frameRate: 30, bitrate: 8000 };
const run = (e: never, url = "https://x/v.mp4", s = size) => filmFor(e, project(url), s, urlOfMedia, () => {}, () => false);

describe("what a phone is handed to make a video by itself", () => {
  it("is the plan, the titles, the sound and where the files are, at the export's frame rate and bits", async () => {
    const e = engine() as { planFilm: ReturnType<typeof vi.fn> };
    const film = await run(e as never);
    expect(film).toMatchObject({ plan, media: [{ id: "v", url: "https://x/v.mp4" }] });
    expect(film!.pictures.map((p) => p.id)).toEqual(["t0"]);
    expect(film!.sound!.size).toBe(5);
    expect(e.planFilm.mock.calls[0]).toMatchObject([{ settings: { frameRate: 30 } }, { bitrate: 8_000_000 }]);
  });
  it("has no sound when the video has none", async () => expect((await run(engine({ hasSound: () => false })))!.sound).toBeNull());
  it.each([
    ["the phone cannot draw it", engine({ planFilm: async () => ({ ok: false, why: "an effect" }) }), undefined, undefined],
    ["a file is only on the page", engine(), "blob:https://x/1", undefined],
    ["the file is another size than the project", engine(), undefined, { ...size, width: 720 }],
    ["its sound failed", engine({ exportAudio: async function* () { return { success: false }; } }), undefined, undefined],
  ])("is nothing when %s, so the page makes it", async (_n, e, url, s) => expect(await run(e as never, url, s)).toBeNull());
});
