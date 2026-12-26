import { describe, expect, it } from "vitest";
import { localCopyIsNewest, shouldTakeNewerSave } from "./saved-cut";

const T1 = "2026-12-26T13:00:00.000Z", T2 = "2026-12-26T13:05:00.000Z";

describe("which copy of a project is the newest", () => {
  it("does not recover a browser's copy older than the last save", () => {
    expect(localCopyIsNewest(Date.parse(T1), Date.parse(T2))).toBe(false);
  });
  it("recovers edits that never reached the server, and a project never saved there", () => {
    expect(localCopyIsNewest(Date.parse(T2), Date.parse(T1))).toBe(true);
    expect(localCopyIsNewest(Date.parse(T1), null)).toBe(true);
  });
  it("takes a save made on another device only when nothing was edited here", () => {
    expect(shouldTakeNewerSave({ savedAt: T2, baseSavedAt: T1, editedHere: false })).toBe(true);
    expect(shouldTakeNewerSave({ savedAt: T2, baseSavedAt: T1, editedHere: true })).toBe(false);
  });
  it("leaves its own save, an older one and an unknown base alone", () => {
    expect(shouldTakeNewerSave({ savedAt: T1, baseSavedAt: T1, editedHere: false })).toBe(false);
    expect(shouldTakeNewerSave({ savedAt: T1, baseSavedAt: T2, editedHere: false })).toBe(false);
    expect(shouldTakeNewerSave({ savedAt: undefined, baseSavedAt: T1, editedHere: false })).toBe(false);
    expect(shouldTakeNewerSave({ savedAt: T2, baseSavedAt: null, editedHere: false })).toBe(false);
  });
});
