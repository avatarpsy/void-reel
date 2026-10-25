import type { Project } from "@openreel/core";

/**
 * WHAT A SAVED PROJECT MUST NOT CARRY.
 *
 * `waveformData` is a Float32Array of peaks the editor regenerates on open
 * (ClipComponent → ensureMediaWaveform, cached per device). Saved through
 * JSON it became an object of string keys ({"0":0.0016…,"1":…}) that nothing
 * reads back (every consumer checks `.length`), and it was 16.4 MB of the
 * workshop master's 16.6 MB timeline (25 Oct 2026) — downloaded, parsed and
 * re-uploaded on every open and save, and copied into every local autosave
 * slot. Dropped from what is saved; the live store keeps it.
 */
export function slimForSave(project: Project): Project {
  const items = project?.mediaLibrary?.items;
  if (!Array.isArray(items) || !items.some((m: any) => m && m.waveformData != null)) return project;
  return {
    ...project,
    mediaLibrary: {
      ...project.mediaLibrary,
      items: items.map((m: any) => (m && m.waveformData != null ? { ...m, waveformData: null } : m)),
    },
  };
}
