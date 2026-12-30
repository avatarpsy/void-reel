import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Two postMessage handlers in App.tsx, pinned by source because they run
 * inside the editor's message switch, which needs a whole editor to exercise
 * (same approach as state-readback.test.ts).
 */
const app = readFileSync(join(process.cwd(), "src/App.tsx"), "utf8");
const handler = (name: string): string => {
  const start = app.indexOf(`case "voidspace:${name}": {`);
  expect(start).toBeGreaterThan(-1);
  const next = app.indexOf('\n          case "voidspace:', start + 1);
  return app.slice(start, next > start ? next : undefined);
};

describe("add-clip with startTime \"end\" and a trackId (bug B4)", () => {
  it("appends after the last clip on THAT track instead of placing at 0", () => {
    expect(handler("add-clip")).toMatch(
      /if \(isAppend && targetTrackId\) \{[\s\S]{0,300}startTime = Math\.max\(0, \.\.\.\(own\?\.clips/,
    );
  });
});

describe("set-aspect is a saved edit (bug C2)", () => {
  it("goes through updateSettings, which stamps modifiedAt and can be undone", async () => {
    expect(handler("set-aspect")).toContain(".updateSettings({ width: dim.width, height: dim.height })");
    const { useProjectStore } = await import("../stores/project-store");
    const st = () => useProjectStore.getState();
    useProjectStore.setState({ project: { ...st().project, modifiedAt: 1 } });
    const { width } = st().project.settings;
    await st().updateSettings({ width: width + 2 });
    expect(st().project.modifiedAt).toBeGreaterThan(1);
    await st().undo();
    expect(st().project.settings.width).toBe(width);
  });
});
