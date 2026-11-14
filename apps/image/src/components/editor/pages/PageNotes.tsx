/**
 * Speaker notes for the page being edited — PowerPoint's "Click to add notes".
 *
 * ── WHY ──────────────────────────────────────────────────────────────────────
 * A deck is given out loud. The presenter needs somewhere to keep what they mean
 * to say over each slide — the number to remember, the line to land on — next
 * to the slide itself, not in a separate document that drifts out of date. The
 * notes are stored on the page (`artboard.notes`), never drawn into the page or
 * an exported image, shown in Present mode on request (S), and carried into a
 * PowerPoint export as the slide's own notes.
 *
 * ── ONE UNDO STEP PER PAUSE, NOT PER KEYSTROKE ───────────────────────────────
 * Typing edits a local draft. The page is written when the typing pauses, when
 * the box loses focus, and before another page is shown — so Ctrl+Z after a
 * sentence takes back the sentence, not one letter, and switching pages never
 * loses the last few words.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../../../stores/project-store';

const COMMIT_AFTER_MS = 700;

export function PageNotes({ readOnly = false }: { readOnly?: boolean }) {
  const project = useProjectStore((s) => s.project);
  const selectedArtboardId = useProjectStore((s) => s.selectedArtboardId);
  const updateArtboard = useProjectStore((s) => s.updateArtboard);

  const artboard = project?.artboards.find((a) => a.id === selectedArtboardId) ?? project?.artboards[0];
  const pageId = artboard?.id ?? null;
  const stored = artboard?.notes ?? '';
  const pageNumber = artboard && project ? project.artboards.indexOf(artboard) + 1 : 0;

  const [draft, setDraft] = useState(stored);
  const focused = useRef(false);
  /** The edit not yet written, and the page it belongs to. */
  const pending = useRef<{ id: string; text: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const p = pending.current;
    pending.current = null;
    if (!p) return;
    const ab = useProjectStore.getState().project?.artboards.find((a) => a.id === p.id);
    if (!ab) return;
    const next = p.text.replace(/\s+$/, '');
    if ((ab.notes ?? '') === next) return;
    updateArtboard(p.id, { notes: next || undefined });
  }, [updateArtboard]);

  // Another page: write what was typed on the last one, then show this one's.
  useEffect(() => {
    flush();
    setDraft(useProjectStore.getState().project?.artboards.find((a) => a.id === pageId)?.notes ?? '');
  }, [pageId, flush]);

  // Notes changed from outside (undo, the agent): follow them unless mid-typing.
  useEffect(() => {
    if (!focused.current && !pending.current) setDraft(stored);
  }, [stored]);

  useEffect(() => () => flush(), [flush]);

  if (!artboard) return null;

  return (
    <div className="px-3 pb-2" data-testid="page-notes">
      <div className="flex items-center justify-between gap-3 mb-1">
        <span className="text-[11px] font-medium text-muted-foreground truncate">
          Speaker notes · {pageNumber}. {artboard.name}
        </span>
        <span className="text-[10px] text-muted-foreground/80 whitespace-nowrap hidden sm:inline">
          Never shown on the slide · press S while presenting
        </span>
      </div>
      <textarea
        aria-label={`Speaker notes for ${artboard.name}`}
        value={draft}
        readOnly={readOnly}
        rows={4}
        spellCheck
        placeholder={readOnly ? 'No notes for this slide.' : 'Click to add notes: what to say over this slide, the number to remember, the line to land on.'}
        onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; flush(); }}
        onChange={(e) => {
          const text = e.target.value;
          setDraft(text);
          if (readOnly || !pageId) return;
          pending.current = { id: pageId, text };
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(flush, COMMIT_AFTER_MS);
        }}
        onKeyDown={(e) => {
          // Escape leaves the box rather than reaching the canvas's deselect.
          if (e.key === 'Escape') { e.stopPropagation(); (e.target as HTMLTextAreaElement).blur(); }
        }}
        className="w-full min-h-[88px] max-h-[40vh] resize-y rounded-md bg-background border border-border px-3 py-2 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-1 focus:ring-primary"
      />
    </div>
  );
}

/** The toggle remembers itself per browser; storage can be missing or blocked. */
const OPEN_KEY = 'openreel-image:notes-open';
export function readNotesOpen(): boolean {
  try { return localStorage.getItem(OPEN_KEY) === '1'; } catch { return false; }
}
export function writeNotesOpen(open: boolean): void {
  try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch { /* not persisted */ }
}
