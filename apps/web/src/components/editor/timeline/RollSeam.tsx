import React, { useRef, useState } from "react";
import type { Clip } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";
import { useEditMonitorStore, formatFrameDelta } from "../../../stores/edit-monitor-store";
import {
  clampRollDelta,
  commitRoll,
  geomOf,
  patchClips,
  sourceDurationOf,
  useFineEditDrag,
  ROLL_CURSOR,
  type ClipGeom,
} from "./fine-edit";

/**
 * The cut between two butted clips. Drag it to ROLL the edit: the outgoing
 * clip gets longer and the incoming one shorter by the same amount (or the
 * reverse), so nothing else on the timeline moves — "cut one beat later".
 *
 * Sits ON the seam, 10px wide, above both clips' trim handles; the outer part
 * of each clip's handle still trims that clip alone. The viewer shows the last
 * frame out and the first frame in while dragging.
 */
type TrimFn = (clipId: string, edge: "left" | "right", newTime: number) => void;

/**
 * A ROLL THAT CANNOT MOVE BECOMES A TRIM.
 *
 * The seam covers the inner part of both clips' trim handles. When neither
 * side has spare footage that way (generated scenes play their whole take),
 * a roll is stuck at zero (or a frame) and the grab used to do nothing: the user saw a
 * clip edge that would not drag (24 Dec 2026). So the first real move
 * decides: if the roll can follow, it rolls; if it is stuck, dragging left
 * trims the outgoing clip's end and dragging right trims the incoming clip's
 * start, exactly what the plain edge handles do.
 */
export const RollSeam: React.FC<{
  left: Clip;
  right: Clip;
  pixelsPerSecond: number;
  onTrimClip?: TrimFn;
  onTrimEnd?: (clipId: string) => void;
}> = ({ left, right, pixelsPerSecond, onTrimClip, onTrimEnd }) => {
  const fps = useProjectStore((s) => s.project.settings.frameRate) || 30;
  const setMonitor = useEditMonitorStore((s) => s.setMonitor);
  const [active, setActive] = useState(false);
  const [mode, setMode] = useState<"roll" | "trim" | null>(null);
  const sess = useRef({
    mouseX: 0,
    origL: geomOf(left) as ClipGeom,
    origR: geomOf(right) as ClipGeom,
    delta: 0,
    srcDurL: Infinity,
    mode: null as null | "roll" | "trim-left" | "trim-right",
  });

  const show = (delta: number) => {
    const { origL, origR } = sess.current;
    setMonitor({
      title: "Roll cut",
      badge: formatFrameDelta(delta, fps),
      frames: [
        { mediaId: left.mediaId, time: Math.max(origL.inPoint, origL.outPoint + delta - 1 / fps), label: "Outgoing" },
        { mediaId: right.mediaId, time: origR.inPoint + delta, label: "Incoming" },
      ],
    });
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    sess.current = {
      mouseX: e.clientX,
      origL: geomOf(left),
      origR: geomOf(right),
      delta: 0,
      srcDurL: sourceDurationOf(useProjectStore.getState().getMediaItem(left.mediaId)),
      mode: null,
    };
    setMode(null);
    setActive(true);
    show(0);
  };

  /**
   * THE TRIM OUTLIVES THE SEAM. As soon as the trim pulls the two clips
   * apart they are no longer butted, TrackLane drops this seam, and React
   * unmounts it mid-drag, taking useFineEditDrag's listeners along: the
   * release never arrived, nothing was committed to undo, and the next trim
   * started from stale bookkeeping (24 Dec 2026). So the trim runs on its own
   * window listeners that remove themselves on release or Escape.
   */
  const startDetachedTrim = (mode: "trim-left" | "trim-right", first: MouseEvent) => {
    const s = sess.current;
    const id = mode === "trim-left" ? left.id : right.id;
    const apply = (ev: MouseEvent) => {
      const want = Math.round(((ev.clientX - s.mouseX) / pixelsPerSecond) * fps) / fps;
      if (mode === "trim-left") {
        onTrimClip?.(left.id, "right", Math.max(s.origL.startTime + 0.1, s.origL.startTime + s.origL.duration + want));
      } else {
        const end = s.origR.startTime + s.origR.duration;
        onTrimClip?.(right.id, "left", Math.min(end - 0.1, s.origR.startTime + want));
      }
    };
    const stop = (commit: boolean) => {
      window.removeEventListener("mousemove", apply);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("keydown", onKey, true);
      document.body.style.cursor = "";
      if (!commit) {
        if (mode === "trim-left") onTrimClip?.(left.id, "right", s.origL.startTime + s.origL.duration);
        else onTrimClip?.(right.id, "left", s.origR.startTime);
      }
      onTrimEnd?.(id);
    };
    const onUp = () => stop(true);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      stop(false);
    };
    window.addEventListener("mousemove", apply);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("keydown", onKey, true);
    apply(first);
  };

  useFineEditDrag(
    active,
    ROLL_CURSOR,
    (e) => {
      const s = sess.current;
      const want = Math.round(((e.clientX - s.mouseX) / pixelsPerSecond) * fps) / fps;
      // A trim runs on its own listeners (startDetachedTrim) from here on.
      if (s.mode === "trim-left" || s.mode === "trim-right") return;
      const base = { ...left, ...s.origL } as Clip;
      const delta = clampRollDelta(want, base, { ...right, ...s.origR } as Clip, s.srcDurL);
      if (s.mode === null && Math.abs(want) >= 1 / fps) {
        // Stuck, or held to a frame or two (a take a few ms longer than
        // its clip): the roll cannot follow the hand, so trim instead.
        if (Math.abs(delta) < Math.min(Math.abs(want), 2 / fps) - 1e-9 && onTrimClip) {
          s.mode = want < 0 ? "trim-left" : "trim-right";
          setMode("trim");
          setMonitor(null);
          startDetachedTrim(s.mode, e);
          return;
        }
        s.mode = "roll";
        setMode("roll");
      }
      if (Math.abs(delta - s.delta) < 1e-9) return;
      s.delta = delta;
      patchClips({
        [left.id]: { duration: s.origL.duration + delta, outPoint: s.origL.outPoint + delta },
        [right.id]: {
          startTime: s.origR.startTime + delta,
          inPoint: s.origR.inPoint + delta,
          duration: s.origR.duration - delta,
        },
      });
      show(delta);
    },
    (commit) => {
      const s = sess.current;
      setActive(false);
      setMode(null);
      setMonitor(null);
      if (s.mode === "trim-left" || s.mode === "trim-right") return; // the detached trim ends itself
      void commitRoll(left.id, right.id, s.origL, s.origR, commit ? s.delta : 0);
    },
  );

  const x = (left.startTime + left.duration) * pixelsPerSecond;
  return (
    <div
      data-roll-seam={`${left.id}|${right.id}`}
      onMouseDown={onMouseDown}
      onClick={(e) => e.stopPropagation()}
      title="Drag to roll the cut — one clip gets longer, the other shorter"
      className="absolute top-1 bottom-1 w-2.5 -ml-[5px] z-30 group/seam"
      style={{ left: `${x}px`, cursor: ROLL_CURSOR }}
    >
      <div
        className={`mx-auto h-full w-0.5 rounded-full transition-opacity ${
          active ? "bg-primary opacity-100" : "bg-white/80 opacity-0 group-hover/seam:opacity-100"
        }`}
      />
      {active && mode !== "trim" && (
        <div className="absolute -top-0.5 left-1/2 -translate-x-1/2 -translate-y-full px-1.5 py-0.5 rounded bg-black/80 text-white text-[10px] font-mono whitespace-nowrap pointer-events-none">
          Roll {formatFrameDelta(sess.current.delta, fps)}
        </div>
      )}
    </div>
  );
};
