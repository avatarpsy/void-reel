import { afterEach, expect, it, vi } from "vitest";
import { useProjectStore } from "../stores/project-store";
import { useVoidspaceStore } from "../stores/voidspace-store";
import { backgroundRemovalOf, removeBackground } from "./background-removal";

vi.mock("./media-fetch-scheduler", async (real) => ({ ...(await real<object>()), fetchMediaBytes: async () => new Blob(["film"]) }));
vi.mock("./media-storage", async (real) => ({ ...(await real<object>()), loadMediaBlobForProject: async () => new Blob(["matte"], { type: "video/mp4" }) }));
vi.mock("@openreel/cutout", async (real) => ({
  ...(await real<object>()),
  cutOutVideo: async () => ({ matte: new Blob(["matte"], { type: "video/mp4" }), from: 0, to: 2, kept: 0.3, jumps: [], empty: [], seen: [] }),
}));

const initial = useProjectStore.getState();
const host = window as unknown as { __voidspaceSaveToCloud?: unknown };
afterEach(() => { useProjectStore.setState(initial, true); useVoidspaceStore.setState({ sceneList: null }); delete host.__voidspaceSaveToCloud; });

const matte = () => useProjectStore.getState().project.mediaLibrary.items.find((m) => m.id === "matte")!;

function open(originalUrl?: string) {
  let effects: object[] = [];
  useVoidspaceStore.setState({ sceneList: { sceneListId: "p" } as never });
  useProjectStore.setState({
    project: {
      ...initial.project, mediaLibrary: { items: [{ id: "film", name: "gate.mp4", type: "video", originalUrl, metadata: {} }] } as never,
      timeline: { ...initial.project.timeline, tracks: [{ id: "t", type: "video", clips: [{ id: "a", mediaId: "film", trackId: "t", startTime: 0, duration: 2, inPoint: 0, outPoint: 2, effects: [], keyframes: [] }] }] as never },
    },
    importMedia: async (file: File) => {
      useProjectStore.setState((s) => ({ project: { ...s.project, mediaLibrary: { items: [...s.project.mediaLibrary.items, { id: "matte", name: file.name, type: "video", metadata: {} } as never] } } }));
      return { success: true } as never;
    },
    getVideoEffects: () => effects as never,
    addVideoEffect: (_: string, type: string, params?: object) => (effects = [{ id: "e", type, enabled: true, params }])[0] as never,
  });
}

/** Without `madeHere` the website asks with a box that freezes the page until it is answered (30 Dec 2026). */
it("saves the cutout of footage that is online without a question", async () => {
  const save = vi.fn(async () => ({ url: "https://x.test/matte.mp4" }));
  host.__voidspaceSaveToCloud = save;
  open("https://x.test/gate.mp4");
  await removeBackground("a");
  await vi.waitFor(() => expect((matte() as { originalUrl?: string }).originalUrl).toBe("https://x.test/matte.mp4"));
  expect(save).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ madeHere: true, kind: "recordings" }));
  expect(backgroundRemovalOf("a")!.notes).toEqual([]);
});

it("says why when it could not be saved, and the cutout is there all the same", async () => {
  host.__voidspaceSaveToCloud = async (_: Blob, meta: { onRefused: (why: string) => void }) => (meta.onRefused("storage_full"), null);
  open("https://x.test/gate.mp4");
  await removeBackground("a");
  await vi.waitFor(() => expect(backgroundRemovalOf("a")!.notes).toEqual([expect.stringContaining("Your storage is full")]));
  expect(backgroundRemovalOf("a")!.matteId).toBe("matte");
});

it("uploads nothing when the footage itself is only on this computer", async () => {
  const save = vi.fn();
  host.__voidspaceSaveToCloud = save;
  open();
  await removeBackground("a");
  await new Promise((r) => setTimeout(r, 20));
  expect(save).not.toHaveBeenCalled();
});
