/**
 * How the Media tab groups and orders the project's media.
 *
 * Items are bucketed by `category` (missing → "Imported"). The person's own
 * takes live in "Recordings", which always comes first and lists the newest
 * take first, so a take they just recorded (here or on their phone) is the
 * first thing they see. Every other section keeps its old order: by scene
 * number, then by name.
 */

export const RECORDINGS_CATEGORY = "Recordings";
export const IMPORTED_CATEGORY = "Imported";

/** Fixed section order. Anything else sorts alphabetically, then Imported last. */
export const SECTION_ORDER = [RECORDINGS_CATEGORY, "Scene Videos", "Narrations", "Voice", "Music", "Frames"];

export interface SectionItem {
  category?: string;
  sceneNumber?: number;
  addedAt?: number;
  sourceFile?: { lastModified?: number } | null;
}

export function sectionOf(item: SectionItem): string {
  return String(item.category || IMPORTED_CATEGORY);
}

export function compareSections(a: string, b: string): number {
  const ai = SECTION_ORDER.indexOf(a);
  const bi = SECTION_ORDER.indexOf(b);
  if (ai !== -1 && bi !== -1) return ai - bi;
  if (ai !== -1) return -1;
  if (bi !== -1) return 1;
  if (a === IMPORTED_CATEGORY) return 1;
  if (b === IMPORTED_CATEGORY) return -1;
  return a.localeCompare(b);
}

/** When a take was made: addedAt, else the file's own time, else unknown (0). */
function takenAt(item: SectionItem): number {
  if (typeof item.addedAt === "number" && Number.isFinite(item.addedAt)) return item.addedAt;
  const lm = item.sourceFile?.lastModified;
  return typeof lm === "number" && Number.isFinite(lm) ? lm : 0;
}

/** Sort one section's items in place and return them. */
export function sortSectionItems<T extends SectionItem>(
  section: string,
  items: T[],
  nameOf: (item: T) => string,
): T[] {
  if (section === RECORDINGS_CATEGORY) {
    // Newest first. Takes are named "Webcam_20261020T101500" etc., so a name
    // sorted descending is also newest first when no time is known.
    return items.sort((a, b) => takenAt(b) - takenAt(a) || nameOf(b).localeCompare(nameOf(a)));
  }
  return items.sort((a, b) => {
    const an = a.sceneNumber ?? Number.POSITIVE_INFINITY;
    const bn = b.sceneNumber ?? Number.POSITIVE_INFINITY;
    if (an !== bn) return an - bn;
    return nameOf(a).localeCompare(nameOf(b));
  });
}

/** Group items into ordered sections, each section sorted. */
export function groupMediaSections<T extends SectionItem>(
  items: readonly T[],
  nameOf: (item: T) => string,
): Array<{ section: string; items: T[] }> {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = sectionOf(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(item);
  }
  return Array.from(buckets.keys())
    .sort(compareSections)
    .map((section) => ({ section, items: sortSectionItems(section, buckets.get(section)!, nameOf) }));
}

export interface RecordingSummary {
  mediaId: string;
  name: string;
  kind: string;
  durationSec: number | null;
  addedAt: number | null;
}

/**
 * The person's own takes, newest first, for the agent (`get-state` →
 * read_tracks `recordings`): what they recorded here or sent from their phone,
 * so "use my recording" is a lookup and not a guess.
 */
export function recentRecordings(
  items: ReadonlyArray<SectionItem & { id: string; name?: string; type?: string; metadata?: { duration?: number } | null }>,
  limit = 20,
): RecordingSummary[] {
  return recentInSection(items, RECORDINGS_CATEGORY, limit);
}

/**
 * Files the person brought in themselves (Media → Imported: dropped, picked or
 * uploaded), newest first, for read_tracks `imported`. Without it the agent
 * could not find "the video I just added".
 */
export function recentImports(
  items: ReadonlyArray<SectionItem & { id: string; name?: string; type?: string; metadata?: { duration?: number } | null }>,
  limit = 20,
): RecordingSummary[] {
  return recentInSection(items, IMPORTED_CATEGORY, limit);
}

function recentInSection(
  items: ReadonlyArray<SectionItem & { id: string; name?: string; type?: string; metadata?: { duration?: number } | null }>,
  section: string,
  limit: number,
): RecordingSummary[] {
  const own = items.filter((m) => sectionOf(m) === section);
  // Newest first in both sections, whatever order the Media tab shows.
  return sortSectionItems(RECORDINGS_CATEGORY, [...own], (m) => String(m.name ?? ""))
    .slice(0, limit)
    .map((m) => ({
      mediaId: m.id,
      name: String(m.name ?? ""),
      kind: String(m.type ?? "video"),
      durationSec:
        typeof m.metadata?.duration === "number" && Number.isFinite(m.metadata.duration)
          ? Math.round(m.metadata.duration * 10) / 10
          : null,
      addedAt: typeof m.addedAt === "number" ? m.addedAt : null,
    }));
}
