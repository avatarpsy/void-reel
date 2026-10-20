import { describe, expect, it, vi } from "vitest";
import { canRecordOnPhone, readPhoneResult, sendRecordOnPhone } from "./record-on-phone";

describe("record on phone protocol", () => {
  it("reads only the answer to its own request", () => {
    expect(readPhoneResult({ type: "voidspace:record-on-phone-result", requestId: "r1", ok: true }, "r1")).toEqual({ ok: true });
    expect(readPhoneResult({ type: "voidspace:record-on-phone-result", requestId: "r2", ok: true }, "r1")).toBeNull();
    expect(readPhoneResult({ type: "voidspace:media-added", requestId: "r1", ok: true }, "r1")).toBeNull();
    expect(readPhoneResult({ type: "voidspace:record-on-phone-result", requestId: "r1", ok: 1, message: " Not signed in. " }, "r1"))
      .toEqual({ ok: false, message: "Not signed in." });
  });

  it("is offered only inside a host page, and not to a collaborator", () => {
    const top = {} as Window;
    const loc = (search: string) => ({ search } as Location);
    expect(canRecordOnPhone({ self: top, top, location: loc("") } as any)).toBe(false);
    expect(canRecordOnPhone({ self: {} as Window, top, location: loc("?embed=1") } as any)).toBe(true);
    expect(canRecordOnPhone({ self: {} as Window, top, location: loc("?shared=1") } as any, "editor")).toBe(false);
    expect(canRecordOnPhone({ self: {} as Window, top, location: loc("?shared=1") } as any, "owner")).toBe(true);
  });

  it("posts to the parent and resolves with the parent's answer", async () => {
    const listeners: Array<(e: MessageEvent) => void> = [];
    const parent = {
      postMessage: vi.fn((msg: any, _origin?: string) => {
        queueMicrotask(() => {
          // A stranger's message first: ignored.
          for (const l of listeners) l({ source: {}, origin: "https://x.test", data: { type: "voidspace:record-on-phone-result", requestId: msg.requestId, ok: false } } as any);
          for (const l of listeners) l({ source: parent, origin: "https://x.test", data: { type: "voidspace:record-on-phone-result", requestId: msg.requestId, ok: true } } as any);
        });
      }),
    };
    const win = {
      parent,
      location: { origin: "https://x.test" },
      addEventListener: (_: string, l: any) => listeners.push(l),
      removeEventListener: () => {},
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (t: any) => clearTimeout(t),
    } as unknown as Window;
    const r = await sendRecordOnPhone({ script: "Hi", aspect: "9:16" }, { win });
    expect(r).toEqual({ ok: true });
    const sent = parent.postMessage.mock.calls[0];
    expect(sent[0]).toMatchObject({ type: "voidspace:record-on-phone", script: "Hi", aspect: "9:16" });
    expect(sent[1]).toBe("https://x.test");
  });

  it("times out with a plain message", async () => {
    const win = {
      parent: { postMessage: () => {} },
      location: { origin: "https://x.test" },
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (t: any) => clearTimeout(t),
    } as unknown as Window;
    const r = await sendRecordOnPhone({ script: "", aspect: "" }, { win, timeoutMs: 5 });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Try again/);
  });
});
