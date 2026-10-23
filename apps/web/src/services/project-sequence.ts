import { useProjectStore } from "../stores/project-store";
import { parseVoidspaceProjectId } from "./voidspace-project-id";

/**
 * ANOTHER VIDEO PROJECT AS A NESTED SEQUENCE (Premiere: drag a sequence in).
 *
 * The person's projects are their scene lists (`users/{uid}/scene_lists`),
 * the same source the welcome screen and the agent's project tools read. The
 * chosen one is loaded exactly as the editor would open it — its saved
 * arrangement when there is one — and copied in as ONE nested sequence named
 * after it. It is a copy: editing the source project later does not change it.
 */

export interface ProjectChoice {
  id: string;
  name: string;
  updatedAt: number;
  thumbnailUrl?: string;
}

/** Drag payload type, read by the timeline's drop handlers. */
export const PROJECT_DRAG_TYPE = "voidspace-project";

function currentIds(): { userId: string | null; sceneListId: string | null } {
  const parsed = parseVoidspaceProjectId(useProjectStore.getState().project.id);
  return { userId: parsed?.userId ?? null, sceneListId: parsed?.sceneListId ?? null };
}

async function userId(): Promise<string | null> {
  const { getCurrentUserId } = await import("./voidspace-loader");
  return currentIds().userId ?? getCurrentUserId();
}

/** `null` when nobody is signed in (there is no projects list to show). */
export async function listOtherProjects(): Promise<ProjectChoice[] | null> {
  const uid = await userId();
  if (!uid) return null;
  const { fetchSceneLists } = await import("./voidspace-loader");
  const here = currentIds().sceneListId;
  const lists = await fetchSceneLists(uid);
  return lists
    .filter((l) => l.id !== here && l.content_type !== "music")
    .map((l) => ({
      id: l.id,
      name: (l.name || l.title || "Untitled project").trim(),
      updatedAt: (l.updated_at?.seconds ?? l.created_at?.seconds ?? 0) * 1000,
      thumbnailUrl: l.thumbnail_url,
    }));
}

/** Load project `sceneListId` and insert it as a nested sequence. */
export async function insertProjectSequence(
  sceneListId: string,
  at: { trackId?: string; startTime?: number | "end"; name?: string } = {},
): Promise<{ ok: true; sequenceId: string; name: string; durationSec: number } | { ok: false; error: string }> {
  const uid = await userId();
  if (!uid) return { ok: false, error: "Sign in to use your other projects." };
  if (sceneListId === currentIds().sceneListId) {
    return { ok: false, error: "A project cannot be nested inside itself." };
  }
  const { loadSceneListAsProject } = await import("./voidspace-loader");
  let source;
  try {
    source = await loadSceneListAsProject(uid, sceneListId);
  } catch (e) {
    return { ok: false, error: `Could not open that project: ${String((e as Error)?.message ?? e)}` };
  }
  const id = await useProjectStore.getState().insertProjectAsSequence(source, at);
  if (!id) return { ok: false, error: "That project has nothing on its timeline yet." };
  const comp = useProjectStore.getState().project.compoundClips?.find((c) => c.id === id);
  return { ok: true, sequenceId: id, name: comp?.name ?? source.name, durationSec: comp?.content.duration ?? 0 };
}

/** If a drag payload is a project, insert it and return true. */
export async function dropProjectPayload(
  raw: string,
  at: { trackId?: string; startTime: number },
): Promise<{ handled: boolean; error?: string; name?: string }> {
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return { handled: false }; }
  if (parsed?.type !== PROJECT_DRAG_TYPE || typeof parsed.sceneListId !== "string") return { handled: false };
  const r = await insertProjectSequence(parsed.sceneListId, { ...at, name: parsed.name });
  return r.ok ? { handled: true, name: r.name } : { handled: true, error: r.error };
}
