/**
 * What a phone needs to make this video by itself while its app is in the background: the plan (core film-plan.ts), its
 * titles as pictures, its finished sound, and where its files are. Null when the phone could not make it the same; the
 * reason is in the console.
 */
import type { ExportEngine, FilmPicture, FilmPlan, Project } from "@openreel/core";
import { getEffectsBridge } from "../bridges/effects-bridge";

export interface FilmForPhone {
  plan: FilmPlan;
  pictures: Array<Pick<FilmPicture, "id" | "blob">>;
  sound: Blob | null;
  /** Its own files, by the id the plan calls them, to be fetched by the phone. */
  media: Array<{ id: string; url: string }>;
}

export const urlOfMedia = (m: { originalUrl?: string; url?: string } | undefined): string => m?.originalUrl || m?.url || "";

const isGraded = (clipId: string): boolean => {
  const bridge = getEffectsBridge();
  return bridge.isInitialized() && Object.keys(bridge.getColorGrading(clipId)).length > 0;
};

export async function filmFor(
  engine: Pick<ExportEngine, "planFilm" | "exportAudio" | "hasSound">, project: Project,
  settings: { width: number; height: number; frameRate: number; bitrate: number },
  urlOf: typeof urlOfMedia, phase: (words: string) => void, graded: (clipId: string) => boolean = isGraded,
): Promise<FilmForPhone | null> {
  const no = (why: string) => { console.warn(`[voidspace:export] made in the page: ${why}`); return null; };
  if (settings.width !== project.settings.width || settings.height !== project.settings.height) return no("another size");
  const at = { ...project, settings: { ...project.settings, frameRate: settings.frameRate } };
  const answer = await engine.planFilm(at, { graded, bitrate: settings.bitrate * 1000 });
  if (!answer.ok) return no(answer.why);
  const media = answer.media.map((id) => ({ id, url: urlOf(project.mediaLibrary.items.find((m) => m.id === id) as Parameters<typeof urlOf>[0]) }));
  if (media.some((m) => !/^https:\/\//.test(m.url))) return no("a file that is only on this page");
  let sound: Blob | null = null;
  if (engine.hasSound(at)) {
    phase("Mixing the sound");
    const run = engine.exportAudio(at, { format: "wav", sampleRate: 48000, channels: 2, bitDepth: 16 });
    for (;;) {
      const { value, done } = await run.next();
      if (!done) continue;
      if (!value?.success || !value.blob) return no("its sound could not be mixed");
      sound = value.blob;
      break;
    }
  }
  return { plan: answer.plan, pictures: answer.pictures.map(({ id, blob }) => ({ id, blob })), sound, media };
}
