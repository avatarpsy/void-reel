/**
 * THE VIDEO ENDS WHEN THE LAST THING ON IT ENDS, titles and graphics included.
 *
 * The export has always counted them. `timeline.duration`, which the playhead,
 * the preview and the agent's frames go by, counted footage only: an end card
 * after the last clip was exported and could not be played or looked at
 * (31 Dec 2026: an agent took that for a broken shape tool and gave up).
 */
import { useProjectStore } from "../stores/project-store";
import { calculateTimelineDuration } from "../stores/project/project-helpers";
import { allGraphicClips } from "./clip-engine-state";

export function videoEnd(): number {
  const s = useProjectStore.getState();
  const placed = [...s.getAllTextClips(), ...allGraphicClips()] as Array<{ startTime: number; duration: number }>;
  return placed.reduce((end, c) => Math.max(end, c.startTime + c.duration || 0), calculateTimelineDuration(s.project));
}

let started = false;
export function startTimelineLength(): void {
  if (started) return;
  started = true;
  useProjectStore.subscribe((s) => s.project, (project) => {
    const end = videoEnd();
    if (Math.abs((project.timeline.duration || 0) - end) < 1e-6) return;
    // In place, as the action executor writes it: edits under way hold this object.
    (project.timeline as { duration: number }).duration = end;
    useProjectStore.setState({ project: { ...project } });
  });
}
