/**
 * A PROJECT NO EDITOR HAS OPENED, BUILT FROM A PROVIDED TREE (`provideSceneTree`).
 *
 * The background export's page has no sign-in, so it hands the loader the
 * project's documents as read through the site. These check that the loader
 * then reads nothing from Firestore and builds the same cut it builds in a
 * signed-in editor: the shots in order on the picture track, the narration
 * windows, word-by-word captions from the word timings, and the music.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

vi.mock("../config/firebase-config", () => ({ auth: { currentUser: null }, db: {}, storage: {} }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged: () => () => {} }));
vi.mock("firebase/storage", () => ({
  ref: () => ({}),
  getDownloadURL: async () => { throw new Error("storage must not be asked"); },
}));
const firestoreTouched: string[] = [];
vi.mock("firebase/firestore", () => {
  const no = (name: string) => (..._a: unknown[]) => { firestoreTouched.push(name); throw new Error(`Firestore ${name} must not be called`); };
  return {
    collection: no("collection"), getDocs: no("getDocs"), doc: no("doc"), getDoc: no("getDoc"),
    query: no("query"), orderBy: no("orderBy"), onSnapshot: no("onSnapshot"),
  };
});

import { buildSceneBoundaryTransitions, loadSceneListAsProject, provideSceneTree, type ProvidedSceneTree } from "./voidspace-loader";

const CLIP1 = "https://storage.googleapis.com/test-bucket/cert-proof-clip-1.mp4";
const CLIP2 = "https://storage.googleapis.com/test-bucket/cert-proof-clip-2.mp4";
const VOICE = "https://storage.googleapis.com/test-bucket/cert-proof-voice.mp3";
const MUSIC = "https://storage.googleapis.com/test-bucket/cert-proof-music.mp3";
const WORDS = [
  { word: "Shot", start: 0.3, end: 0.6 }, { word: "one", start: 0.6, end: 1.0 },
  { word: "speaks", start: 1.1, end: 1.6 }, { word: "Shot", start: 3.6, end: 3.9 },
  { word: "two", start: 3.9, end: 4.3 }, { word: "answers", start: 4.4, end: 5.0 },
];

/** Two shots as `make_video_project` writes them (shot-list-scenes.ts): a clip, a window of one voice line, the music. */
function tree(): ProvidedSceneTree {
  const shot = (n: number, clip: string, from: number, to: number) => ({
    id: `scene_${n}`,
    data: {
      scene_number: n,
      video_url: clip,
      take_list: [{ id: `take_${n}`, url: clip, duration_sec: 4, primary: true, label: "Take 1", source_shot_id: `shot_${n}` }],
      duration_seconds: 4,
      kind: "video",
      scene_kind: "video",
      narration_text: n === 1 ? "Shot one speaks" : "Shot two answers",
      dialogue: n === 1 ? "Shot one speaks" : "Shot two answers",
      voice_mode: "narrator",
      narration_url: VOICE,
      narration_start_ms: from,
      narration_end_ms: to,
      music_url: MUSIC,
      source_shot_id: `shot_${n}`,
      status: "ready",
    },
    narrations: [{
      id: `narration_${n}`, narration_url: VOICE, url: VOICE, word_timestamps: WORDS,
      duration_ms: 6191, start_ms: from, end_ms: to, voice_mode: "narrator",
    }],
    videos: [], images: [], sfxs: [],
  });
  return {
    id: "proj-tree-1",
    sceneList: { name: "Cert proof tree", aspect_ratio: "9:16", bgm_url: MUSIC, music_volume: 0.3, source: "agent" },
    scenes: [shot(1, CLIP1, 0, 3300), shot(2, CLIP2, 3300, 6191)],
  };
}

const fetched: string[] = [];
beforeAll(() => {
  // jsdom has no object urls; the loader only hands them to a media element.
  if (typeof URL.createObjectURL !== "function") (URL as any).createObjectURL = () => "blob:test";
  if (typeof URL.revokeObjectURL !== "function") (URL as any).revokeObjectURL = () => {};
  // A media element in jsdom never loads: answer at once so the loader keeps the recorded lengths.
  Object.defineProperty(HTMLMediaElement.prototype, "src", {
    configurable: true,
    set(this: HTMLMediaElement) { setTimeout(() => this.onerror?.(new Event("error") as any), 0); },
    get() { return ""; },
  });
  globalThis.fetch = vi.fn(async (input: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    fetched.push(url);
    if (url.includes("/timeline-state")) {
      return new Response(JSON.stringify({ hasBlob: false, json: null, history: null, savedAt: "" }), { status: 200 });
    }
    return new Response(new Uint8Array(64), { status: 200, headers: { "content-type": url.includes(".mp3") ? "audio/mpeg" : "video/mp4" } });
  }) as any;
});
afterEach(() => provideSceneTree(null));

describe("loadSceneListAsProject with a provided tree", () => {
  it("builds the cut without reading Firestore", async () => {
    fetched.length = 0;
    provideSceneTree(tree());
    const project: any = await loadSceneListAsProject("uid-1", "proj-tree-1");
    expect(firestoreTouched).toEqual([]);
    expect(project.name).toBe("Cert proof tree");
    // 9:16 from the scene list.
    expect(project.settings.width).toBe(1080);
    expect(project.settings.height).toBe(1920);
    // Both shots, in order, on the picture track.
    const video = project.timeline.tracks.find((t: any) => t.type === "video" && t.clips.length >= 2);
    expect(video).toBeTruthy();
    const clips = [...video.clips].sort((a: any, b: any) => a.startTime - b.startTime);
    const urlOf = (c: any) => project.mediaLibrary.items.find((m: any) => m.id === c.mediaId)?.originalUrl;
    expect(clips.map(urlOf)).toEqual([CLIP1, CLIP2]);
    expect(clips[1].startTime).toBeCloseTo(4, 1);
    // The voice, in two windows of the one file.
    const narrationClips = project.timeline.tracks.flatMap((t: any) => t.clips)
      .filter((c: any) => project.mediaLibrary.items.find((m: any) => m.id === c.mediaId)?.originalUrl === VOICE);
    expect(narrationClips.length).toBe(2);
    // Captions, word by word, from the word timings.
    expect((project.textClips ?? []).length).toBeGreaterThan(0);
    const captionText = (project.textClips ?? []).map((t: any) => t.text).join(" ").toLowerCase();
    for (const w of ["shot", "one", "speaks", "two", "answers"]) expect(captionText).toContain(w);
    // The music under it.
    const musicItem = project.mediaLibrary.items.find((m: any) => m.originalUrl === MUSIC);
    expect(musicItem).toBeTruthy();
    // Its media came over the network (through the page's media proxy), and the
    // saved-timeline check still asked the site first, as in a signed-in editor.
    expect(fetched.some((u) => decodeURIComponent(u).includes("cert-proof-clip-1.mp4"))).toBe(true);
    expect(fetched.some((u) => u.includes("/api/studio/projects/proj-tree-1/timeline-state"))).toBe(true);
  });

  /**
   * ── THE PROJECT'S OWN SHAPE (30 Dec 2026) ──
   * A 9:16 phone video was built 1920x1080: a shape in the page's address won over the project's, a shape the table
   * did not know became 16:9, and every file was said to be as large as the canvas.
   */
  it("builds the project in its own shape, whatever the address says", async () => {
    window.history.replaceState({}, "", "/studio/index.html?sceneListId=proj-tree-1&aspect=16:9");
    provideSceneTree(tree());
    const project: any = await loadSceneListAsProject("uid-1", "proj-tree-1");
    window.history.replaceState({}, "", "/");
    expect([project.settings.width, project.settings.height]).toEqual([1080, 1920]);
  });

  it.each([
    [{ aspect_ratio: "16:9" }, 1920, 1080], [{ aspect_ratio: "9:16" }, 1080, 1920], [{ aspect_ratio: "1:1" }, 1080, 1080],
    [{ aspect_ratio: "4:5" }, 1080, 1350], [{ aspect_ratio: "5:4" }, 1350, 1080], [{ aspect_ratio: "3:4" }, 1080, 1440],
    [{ aspect_ratio: "4:3" }, 1440, 1080], [{ aspect_ratio: "2:3" }, 1080, 1620], [{ aspect_ratio: "3:2" }, 1620, 1080],
    [{ aspect_ratio: "21:9" }, 2560, 1080], [{ aspect: "9x16" }, 1080, 1920],
    // No shape by name: the size kept with the project.
    [{ canvas_width: 1080, canvas_height: 1350 }, 1080, 1350], [{ aspect_ratio: "odd", width: 1080, height: 1920 }, 1080, 1920],
    [{}, 1920, 1080],
  ])("opens %j at its size", async (shape, width, height) => {
    const t = tree();
    delete t.sceneList.aspect_ratio;
    Object.assign(t.sceneList, shape);
    provideSceneTree(t);
    const project: any = await loadSceneListAsProject("uid-1", "proj-tree-1");
    expect([project.settings.width, project.settings.height]).toEqual([width, height]);
  });

  it("says how large each file really is, and nothing where that is not known", async () => {
    const wide = vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(416);
    const high = vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(752);
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    Object.defineProperty(HTMLMediaElement.prototype, "src", { configurable: true, get() { return ""; },
      set(this: HTMLMediaElement) { setTimeout(() => this.onloadedmetadata?.(new Event("loadedmetadata")), 0); } });
    try {
      provideSceneTree(tree());
      const project: any = await loadSceneListAsProject("uid-1", "proj-tree-1");
      const size = (url: string) => { const m = project.mediaLibrary.items.find((x: any) => x.originalUrl === url)?.metadata; return [m.width, m.height]; };
      expect(size(CLIP1)).toEqual([416, 752]);
      expect(size(CLIP2)).toEqual([416, 752]);
      expect(size(VOICE)).toEqual([0, 0]);
      expect(size(MUSIC)).toEqual([0, 0]);
      // An old project whose record has no shape at all takes its footage's, not 16:9.
      const old = tree();
      delete old.sceneList.aspect_ratio;
      provideSceneTree(old);
      const opened: any = await loadSceneListAsProject("uid-1", "proj-tree-1");
      expect([opened.settings.width, opened.settings.height]).toEqual([1080, 1920]);
    } finally {
      Object.defineProperty(HTMLMediaElement.prototype, "src", src); wide.mockRestore(); high.mockRestore();
    }
  });

  it("goes back to Firestore once the tree is withdrawn", async () => {
    provideSceneTree(null);
    firestoreTouched.length = 0;
    await expect(loadSceneListAsProject("uid-1", "proj-tree-1")).rejects.toThrow();
    expect(firestoreTouched.length).toBeGreaterThan(0);
  });

  it("answers only the scene list it was given", async () => {
    provideSceneTree(tree());
    firestoreTouched.length = 0;
    await expect(loadSceneListAsProject("uid-1", "another-project")).rejects.toThrow();
    expect(firestoreTouched.length).toBeGreaterThan(0);
  });
});

describe("buildSceneBoundaryTransitions", () => {
  it("marks every new blend as drawn the current way, the default crossfade too", () => {
    const clips = [0, 1, 2, 3].map((i) => ({ id: `c${i}`, startTime: i * 2, duration: 2 })) as any;
    const kinds: Record<string, any> = { c2: { transitionIn: { kind: "slide-up" } }, c3: { transitionIn: { kind: "zoom" } } };
    expect(buildSceneBoundaryTransitions(clips, (id) => kinds[id]).map((t) => [t.type, t.params])).toEqual([
      ["crossfade", { v: 2 }], ["slide", { direction: "up", v: 2 }], ["zoom", { v: 2 }],
    ]);
  });
});
