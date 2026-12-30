import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("self", globalThis);
const { ExportEngine } = await import("./export-engine");

const run = async (chipFails: boolean) => {
  const engine = new ExportEngine() as any;
  const software: boolean[] = [];
  engine.writeVideo = async function* (_p: unknown, _s: unknown, _w: unknown, inSoftware: boolean) {
    software.push(inSoftware);
    yield { phase: "rendering" };
    engine.chipFailed = chipFails && !inSoftware;
    return { success: !engine.chipFailed };
  };
  const file = { seek: vi.fn(async () => {}), truncate: vi.fn(async () => {}) };
  const steps = engine.exportVideo({}, {}, file);
  let step = await steps.next();
  while (!step.done) step = await steps.next();
  return { software, file, result: step.value };
};

describe("a video chip that stops part-way", () => {
  it("starts the file over in software, once", async () => {
    const { software, file, result } = await run(true);
    expect(software).toEqual([false, true]);
    expect(file.truncate).toHaveBeenCalledWith(0);
    expect(result.success).toBe(true);
  });
  it("is left alone when it works", async () => {
    const { software, file } = await run(false);
    expect(software).toEqual([false]);
    expect(file.truncate).not.toHaveBeenCalled();
  });
});
