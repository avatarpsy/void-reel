import { Blob as RealBlob } from "node:buffer";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../config/firebase-config", () => ({ auth: { currentUser: null }, db: {}, storage: {} }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged: () => () => {} }));
vi.mock("firebase/storage", () => ({ ref: () => ({}), getDownloadURL: async () => { throw new Error("no storage"); } }));

import { loadSceneListAsProject, probeMediaDuration, provideSceneTree } from "./voidspace-loader";

/** Silence, as a real file. */
function wav(seconds: number): Blob {
  const rate = 8000, bytes = rate * 2 * seconds;
  const v = new DataView(new ArrayBuffer(44 + bytes));
  const text = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
  text(0, "RIFF"); v.setUint32(4, 36 + bytes, true); text(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, "data"); v.setUint32(40, bytes, true);
  return new Blob([v.buffer], { type: "audio/wav" });
}

// jsdom's Blob cannot be read. Its players never answer, as in the page an iPhone makes its video in; here they say "no".
beforeEach(() => {
  vi.stubGlobal("Blob", RealBlob);
  Object.assign(URL, { createObjectURL: () => "blob:none", revokeObjectURL: () => {} });
  vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, to: string) {
    if (to === "blob:none") asked += 1;
    setTimeout(() => this.onerror?.("no"), 0);
  });
});
let asked = 0;
afterEach(() => { provideSceneTree(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); asked = 0; });

describe("how long a file is", () => {
  // No player answers there: that was 5 s for every voice line.
  it("is read from the file, without waiting for a player", async () => {
    expect(await probeMediaDuration(wav(1.5), "audio")).toBeCloseTo(1.5, 2);
    expect(asked).toBe(0);
  });

  it("says nothing of a file it cannot read", async () => {
    expect(await probeMediaDuration(new Blob(["not a sound"]), "audio")).toBe(0);
  });

  it("puts right a voice line whose record is too short, and waits for none of them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(wav(5), { headers: { "content-type": "audio/wav" } })));
    const shot = (n: number) => ({
      id: `scene_${n}`, data: { scene_number: n, duration_seconds: 3 }, videos: [], images: [], sfxs: [],
      narrations: [{ id: `n_${n}`, narration_url: `https://storage.googleapis.com/b/v${n}.wav`, url: `https://storage.googleapis.com/b/v${n}.wav`, duration_ms: 2000, voice_mode: "narrator" }],
    });
    provideSceneTree({ id: "p1", sceneList: { name: "x", aspect_ratio: "9:16" }, scenes: [1, 2, 3, 4].map(shot) } as never);
    const project: any = await loadSceneListAsProject("uid-1", "p1");
    expect(project.mediaLibrary.items.filter((m: any) => m.type === "audio").map((m: any) => Math.round(m.metadata.duration))).toEqual([5, 5, 5, 5]);
    expect(asked).toBe(0);
  });
});
