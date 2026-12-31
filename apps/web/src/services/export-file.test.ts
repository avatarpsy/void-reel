import { describe, expect, it } from "vitest";
import { exportKbps, openExportFile } from "./export-file";

const read = (b: Blob) => new Promise<Uint8Array>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
  r.onerror = () => reject(r.error);
  r.readAsArrayBuffer(b);
});

describe("a finished video kept in pieces", () => {
  it("is byte for byte what was written, a patched header and a piece's edge included", async () => {
    const size = 9 * 1024 * 1024 + 123, want = new Uint8Array(size).map((_, i) => (i * 31) % 251);
    const f = await openExportFile("video/mp4", false);
    for (let at = 0; at < size; at += 3_000_001) await f.writable.write(want.slice(at, at + 3_000_001) as any);
    want.set([9, 8, 7], 40);
    await f.writable.seek(40);
    await f.writable.write(new Uint8Array([9, 8, 7]) as any);
    expect(await f.file()).toBeNull(); // not closed yet
    await f.writable.close();
    const made = (await f.file())!;
    expect([made.size, made.type]).toEqual([size, "video/mp4"]);
    expect(Buffer.compare(Buffer.from(await read(made)), Buffer.from(want))).toBe(0);
  });
  it("starts over when the encoder does", async () => {
    const f = await openExportFile("video/mp4", false);
    await f.writable.write(new Uint8Array(5000) as any);
    await f.writable.seek(0);
    await f.writable.truncate(0);
    await f.writable.write(new Uint8Array([1, 2]) as any);
    await f.writable.close();
    expect([...await read((await f.file())!)]).toEqual([1, 2]);
  });
  it("falls back to memory where the device refuses its storage", async () => {
    const f = await openExportFile("video/mp4", true);
    await f.writable.write(new Uint8Array([3]) as any);
    await f.writable.close();
    expect((await f.file())!.size).toBe(1);
  });
});

describe("how many bits an export gets", () => {
  it("a short video and a computer keep the usual rate", () => {
    expect(exportKbps(1080, 1920, 17, true)).toBe(12000);
    expect(exportKbps(1080, 1920, 1500, false)).toBe(12000);
    expect(exportKbps(480, 854, 60, true)).toBe(2500);
  });
  it("five minutes on a phone stays under 280 MB, and a very long one still looks clean", () => {
    const k = exportKbps(1080, 1920, 300, true);
    expect((k * 1000 * 300) / 8 / 1024 / 1024).toBeLessThan(280);
    expect(k).toBeGreaterThan(7000);
    expect(exportKbps(1080, 1920, 1200, true)).toBe(5000);
  });
});
