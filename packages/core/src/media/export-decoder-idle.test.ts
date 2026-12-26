import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportFrameDecoder, MediaBunnyEngine } from "./mediabunny-engine";

/** An engine with one or two clips' decoders, each holding one open cursor. */
function engineWith(...ids: string[]) {
  const engine = new MediaBunnyEngine() as any;
  const closed: string[] = [];
  for (const id of ids) {
    const decoder = new ExportFrameDecoder({} as any, new Blob([])) as any;
    decoder.cursors = [{ lastUsed: 0, close: () => closed.push(id) }];
    engine.exportDecoders.set(id, decoder);
  }
  /** What asking a clip for its next frame does to its cursor. */
  const frame = (id: string) => {
    const decoder = engine.getExportDecoder(id);
    for (const c of decoder.cursors) c.lastUsed = decoder.request;
  };
  return { frame, closed };
}

afterEach(() => { vi.useRealTimers(); });

describe("when a clip's decoder is closed during an export", () => {
  it("stays open however slowly the device makes each frame", () => {
    vi.useFakeTimers();
    const { frame, closed } = engineWith("a");
    for (let i = 0; i < 300; i++) { frame("a"); vi.advanceTimersByTime(10_000); }
    expect(closed).toEqual([]);
  });
  it("closes once its clip has finished playing", () => {
    const { frame, closed } = engineWith("a", "b");
    frame("a");
    for (let i = 0; i < 200; i++) frame("b");
    expect(closed).toEqual(["a"]);
  });
});
