import { beforeEach, expect, it, vi } from "vitest";
import { MODEL, loadModel, modelHere } from "./model";

const shelf = new Map<string, Response>();
const url = "http://here/studio/models/x.onnx";
const good = new Uint8Array(3000).fill(7);
const stream = (parts: Uint8Array[], cut = false) =>
  new Response(new ReadableStream({
    start(c) {
      parts.forEach((p) => c.enqueue(p));
      if (cut) c.error(new TypeError("network error"));
      else c.close();
    },
  }));

beforeEach(async () => {
  shelf.clear();
  vi.stubGlobal("location", { href: "http://here/studio/" });
  vi.stubGlobal("caches", { open: async () => ({
    match: async (u: string) => shelf.get(u)?.clone(),
    put: async (u: string, r: Response) => void shelf.set(u, r),
    keys: async () => [...shelf.keys()].map((k) => ({ url: k })),
    delete: async (r: { url: string }) => shelf.delete(r.url),
  }) });
  MODEL.bytes = good.length;
  MODEL.sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", good))].map((b) => b.toString(16).padStart(2, "0")).join("");
});

it("a download that is cut off, short or damaged is told, kept nowhere, and works on the next try", async () => {
  const fetches = vi.fn();
  vi.stubGlobal("fetch", fetches);
  const bad = good.slice();
  bad[9] = 0;
  fetches
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(stream([good.slice(0, 900)], true))
    .mockResolvedValueOnce(stream([good.slice(0, 900)]))
    .mockResolvedValueOnce(stream([bad]))
    .mockResolvedValueOnce(new Response("no", { status: 404 }));
  for (const text of [/could not be downloaded/, /could not be downloaded/, /did not arrive whole/, /did not arrive whole/, /could not be downloaded/]) {
    await expect(loadModel(url, () => {})).rejects.toThrow(text);
    expect(shelf.size).toBe(0);
    expect(await modelHere(url)).toBe(false);
  }
  fetches.mockResolvedValueOnce(stream([good.slice(0, 900), good.slice(900)]));
  expect(new Uint8Array(await loadModel(url, () => {}))).toEqual(good);
  expect(await modelHere(url)).toBe(true);
  await loadModel(url, () => {});
  expect(fetches).toHaveBeenCalledTimes(6);
});
