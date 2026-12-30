/** Opening a project over a connection that drops for a moment: it still opens, and with the person's own cut. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ offline: 0, reads: 0, record: {} as Record<string, unknown> }));
vi.mock("../config/firebase-config", () => ({ auth: { currentUser: { uid: "u1", getIdToken: async () => "t" } }, db: {}, storage: {} }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged: () => () => {} }));
vi.mock("firebase/storage", () => ({ ref: () => ({}), getDownloadURL: async () => "" }));
vi.mock("./work-root", () => ({ workRoot: async () => "folders/f" }));
vi.mock("firebase/firestore", () => ({
  collection: () => ({}), doc: () => ({}), query: () => ({}), orderBy: () => ({}), onSnapshot: () => () => {},
  getDocs: async () => ({ docs: [], empty: true, size: 0, forEach: () => {} }),
  getDoc: async () => {
    state.reads++;
    if (state.offline-- > 0) throw new Error("Failed to get document because the client is offline.");
    return { exists: () => true, id: "p1", data: () => state.record };
  },
}));
import { subscribeSceneListAsProject } from "./voidspace-loader";

const CUT = JSON.stringify({ id: "voidspace:v2:u1:_:p1", name: "My cut", createdAt: 1, modifiedAt: 2, settings: { width: 1080, height: 1920, frameRate: 30, sampleRate: 48000, channels: 2 },
  mediaLibrary: { items: [] }, timeline: { tracks: [{ id: "mine", type: "video", name: "Mine", clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false }], subtitles: [], duration: 0, markers: [] } });

beforeEach(() => { vi.useFakeTimers(); state.reads = 0; state.offline = 0; state.record = { title: "V", aspect_ratio: "9:16" }; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("tries again until the project lands, once", async () => {
  state.offline = 3;
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ hasBlob: false, json: null, savedAt: "" })));
  const got = vi.fn();
  const stop = subscribeSceneListAsProject("u1", "p1", got);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(got).toHaveBeenCalledTimes(1);
  const reads = state.reads;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(state.reads).toBe(reads);
  stop();
});

it("waits for the saved cut instead of showing one built without the edits", async () => {
  state.record.project_state = { storage_path: "x/project_state.json", saved_at: {} };
  let answers = 0;
  vi.stubGlobal("fetch", async () => (++answers < 3 ? new Response("", { status: 502 }) : new Response(JSON.stringify({ hasBlob: true, json: CUT, savedAt: "2026-12-30T10:00:00.000Z" }))));
  const got = vi.fn();
  const stop = subscribeSceneListAsProject("u1", "p1", got);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(got).toHaveBeenCalledTimes(1);
  expect(got.mock.calls[0][0].timeline.tracks.some((t: { id: string }) => t.id === "mine")).toBe(true);
  expect(got.mock.calls[0][0].__stateSavedAt).toBe("2026-12-30T10:00:00.000Z");
  stop();
});

it("stops trying when the window closes", async () => {
  state.offline = 1000;
  const stop = subscribeSceneListAsProject("u1", "p1", vi.fn());
  await vi.advanceTimersByTimeAsync(8_000);
  stop();
  const reads = state.reads;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(state.reads).toBe(reads);
});
