import { describe, expect, it } from "vitest";
import { slimForSave } from "./project-slim";
import { imageThumbnailOf, isVideoFileUrl } from "./media-thumbs";

describe("slimForSave", () => {
  it("drops waveform peaks from what is saved and leaves the live project alone", () => {
    const peaks = new Float32Array([0.1, 0.2]);
    const project: any = { id: "p", mediaLibrary: { items: [{ id: "a", waveformData: peaks }, { id: "b", waveformData: null }] } };
    const slim: any = slimForSave(project);
    expect(slim.mediaLibrary.items[0].waveformData).toBeNull();
    expect(project.mediaLibrary.items[0].waveformData).toBe(peaks);
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(project).length);
  });

  it("returns the same object when there is nothing to drop", () => {
    const project: any = { id: "p", mediaLibrary: { items: [{ id: "a", waveformData: null }] } };
    expect(slimForSave(project)).toBe(project);
  });
});

describe("imageThumbnailOf", () => {
  it("never hands a video file to an <img>", () => {
    const mp4 = "https://storage.googleapis.com/voidspace-v1.appspot.com/studio-mirrors/u/studio_x.mp4";
    expect(isVideoFileUrl(mp4)).toBe(true);
    expect(imageThumbnailOf({ type: "video", thumbnailUrl: mp4, originalUrl: mp4 })).toBeNull();
    expect(imageThumbnailOf({ type: "video", thumbnailUrl: "https://x/clip?id=1", originalUrl: "https://x/clip?id=1" })).toBeNull();
  });

  it("keeps real image thumbnails", () => {
    expect(imageThumbnailOf({ type: "video", thumbnailUrl: "https://x/frame.jpg", originalUrl: "https://x/clip.mp4" })).toBe("https://x/frame.jpg");
    expect(imageThumbnailOf({ type: "video", thumbnailUrl: "data:image/jpeg;base64,AA", originalUrl: "https://x/c.mp4" })).toBe("data:image/jpeg;base64,AA");
  });
});
