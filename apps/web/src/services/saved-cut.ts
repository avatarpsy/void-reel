/**
 * ONE PROJECT, SEVERAL DEVICES (26 Dec 2026).
 *
 * A video changed on the phone went back to its old music level: a browser that
 * had opened the project earlier recovered ITS copy, older than the save, and
 * wrote it over the newer one. Two rules, both about which copy is the newest:
 *   - a copy this browser kept is recovered only when it is newer than the
 *     project's last save (it holds edits that never reached the server);
 *   - a window with no edits of its own takes a newer save made elsewhere, so
 *     the next change made in it is made on that cut.
 */
export function localCopyIsNewest(localTimestamp: number, savedAtMs: number | null): boolean {
  return savedAtMs === null || localTimestamp > savedAtMs;
}

export function shouldTakeNewerSave(o: { savedAt: unknown; baseSavedAt: string | null; editedHere: boolean }): boolean {
  if (o.editedHere || !o.baseSavedAt || typeof o.savedAt !== "string") return false;
  return Date.parse(o.savedAt) > Date.parse(o.baseSavedAt);
}
