import { afterEach, describe, expect, it, vi } from "vitest";
import { rewriteToProxy } from "./cors-proxy";

const at = (origin: string) => vi.stubGlobal("window", { location: new URL(origin) });
const BUCKET = "https://storage.googleapis.com/voidspace-v1.appspot.com/studio-mirrors/u/clip.mp4";
const FB = "https://firebasestorage.googleapis.com/v0/b/voidspace-v1.appspot.com/o/x.mp4?alt=media&token=t";

describe("rewriteToProxy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads our own bucket straight from Google on voidspace.ai", () => {
    at("https://voidspace.ai/studio/index.html");
    expect(rewriteToProxy(BUCKET)).toBe(BUCKET);
    expect(rewriteToProxy(FB)).toBe(FB);
  });

  it("still proxies third-party hosts", () => {
    at("https://voidspace.ai/studio/index.html");
    expect(rewriteToProxy("https://tempfile.redpandaai.co/a.mp4")).toBe(
      "https://voidspace.ai/api/studio/media-proxy?url=" + encodeURIComponent("https://tempfile.redpandaai.co/a.mp4"),
    );
    // Another bucket on the same Google host is not ours.
    expect(rewriteToProxy("https://storage.googleapis.com/other-bucket/a.mp4")).toContain("/api/studio/media-proxy?url=");
  });

  it("keeps the proxy where the export worker answers it from its disk cache", () => {
    at("https://127.0.0.1:51234/studio/index.html");
    expect(rewriteToProxy(BUCKET)).toBe("https://127.0.0.1:51234/api/studio/media-proxy?url=" + encodeURIComponent(BUCKET));
  });
});
