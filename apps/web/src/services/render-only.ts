/**
 * RENDER-ONLY: this editor is open only to turn a project into a file.
 *
 * Two callers open it that way, and both say so with `render=1` in the URL:
 *   - the background export (`public/tools/export-worker.mjs`), a headless page
 *     on the person's own computer;
 *   - the chat tab's hidden render (website `composables/studio/hiddenRender.ts`),
 *     an invisible frame that nobody looks at.
 *
 * Nobody edits in such a copy, so it keeps nothing and fetches nothing it does
 * not need to render: no autosave (it used to leave a local copy of the project
 * behind in the chat tab's browser), no recovery of an older local copy (the
 * render must be of what is stored, not of what this browser kept), and no
 * download of the teleprompter's speech model. When it opens a project by its
 * id it tells the page that opened it the moment the cut is built
 * (`voidspace:project-ready`), so nothing has to poll for it.
 */
export function isRenderOnly(): boolean {
  try {
    return new URLSearchParams(window.location.search).get("render") === "1";
  } catch {
    return false;
  }
}
