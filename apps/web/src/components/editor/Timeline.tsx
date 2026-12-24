import './TimelineToolbar.css';
import { dropProjectPayload } from "../../services/project-sequence";
import { SequenceTabs } from "./timeline/SequenceTabs";
import React, {
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import {
  Undo2,
  Redo2,
  Layers,
  Film,
  Music,
  Image,
  Type,
  Shapes,
  Scissors,
  ChevronUp,
  ChevronDown,
  Trash2,
  Plus,
  ChevronDown as ChevronDownIcon,
  Magnet,
  ScanLine,
  Info,
  ZoomIn,
  Maximize,
} from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore, ZOOM_PRESETS } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";

import { resolveDroppedMediaId, lastDropFailure } from "../../services/library-drop";
import { toast } from "../../stores/notification-store";
import { useEngineStore } from "../../stores/engine-store";
import { getPlaybackBridge } from "../../bridges/playback-bridge";
import {
  IconButton,
  Popover,
  PopoverTrigger,
  PopoverContent,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@openreel/ui";
import { useEditMonitorStore } from "../../stores/edit-monitor-store";
import {
  canSlip,
  clampSlipIn,
  patchClips,
  sourceDurationOf,
  sourceSpan,
} from "./timeline/fine-edit";
import {
  Playhead,
  TimeRuler,
  TrackHeader,
  TrackLane,
  BeatMarkerOverlay,
  MarkerIndicator,
  getTrackInfo,
  getKeyframeLaneHeight,
} from "./timeline/index";

/**
 * Zoom slider mapping — LOGARITHMIC on purpose.
 *
 * Zoom runs 10 → 500 px/s, a 50x range, and the store's own zoomIn/zoomOut
 * step by a constant FACTOR (1.5x) rather than a constant amount. A linear
 * slider over that range would spend three quarters of its travel between 200
 * and 500 px/s, where the difference is barely visible, and cram every useful
 * working zoom into the first few pixels. Mapping through log space makes one
 * millimetre of travel mean the same proportional change everywhere.
 */
// The slider's left end is the CURRENT furthest zoom-out (whole timeline in
// view), not a fixed px/s — see minZoomFor in the timeline store.
const zoomToSlider = (pps: number, MIN: number): number => {
  const { MAX } = ZOOM_PRESETS;
  const clamped = Math.max(MIN, Math.min(MAX, pps));
  return Math.round((Math.log(clamped / MIN) / Math.log(MAX / MIN)) * 1000) / 10;
};
const sliderToZoom = (v: number, MIN: number): number => {
  const { MAX } = ZOOM_PRESETS;
  const t = Math.max(0, Math.min(100, v)) / 100;
  return MIN * Math.pow(MAX / MIN, t);
};

/** The INFO card's gesture list — what each spot on the timeline does. */
const TIMELINE_GESTURES: [string, string][] = [
  ["Drag a clip", "Move it."],
  ["Drag a clip edge", "Trim it. Playback speed stays the same."],
  ["Drag a cut", "Roll it: where two clips touch, one gets longer and the other shorter."],
  ["Alt + drag a clip", "Slip it: same place and length, different frames. Alt + , / . moves one frame (Shift: ten)."],
  ["Alt + drop media", "Replace the take under the pointer, keeping its timing and fades."],
  ["Drag a corner dot", "Fade the clip's sound in or out."],
  ["Hover the tracks", "Skim frames without moving the playhead. SKIM turns it off."],
  ["Ctrl + scroll", "Zoom around the pointer."],
];

export const Timeline: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const tracksRef = useRef<HTMLDivElement>(null);

  const {
    project,
    undo,
    redo,
    canUndo,
    canRedo,
    splitClip,
    removeClip,
    addTrack,
    reorderTrack,
    deleteShapeClip,
    deleteSVGClip,
    deleteTextClip,
    removeMarker,
    updateMarker,
    updateClipKeyframes,
  } = useProjectStore();
  const tracks = project.timeline.tracks;

  const [draggedTrackId, setDraggedTrackId] = React.useState<string | null>(
    null,
  );

  const {
    playheadPosition,
    playbackState,
    pixelsPerSecond,
    scrollX,
    scrollY,
    viewportWidth,
    setScrollX,
    setScrollY,
    setViewportDimensions,
    setZoom,
    setTrackHeightById,
    getTrackHeight,
    isTrackExpanded,
    expandedTracks,
  } = useTimelineStore();

  // Effective row height: base lane + the in-flow keyframe lane when
  // expanded. Every cumulative-Y computation (drag targeting, box
  // selection, total height) must use this, or rows below an expanded
  // track are hit-tested against the wrong Y ranges.
  const getEffectiveTrackHeight = useCallback(
    (track: (typeof tracks)[number]) =>
      getTrackHeight(track.id) + getKeyframeLaneHeight(track, isTrackExpanded(track.id)),
    [getTrackHeight, isTrackExpanded],
  );

  const [showLayersPanel, setShowLayersPanel] = useState(false);

  const { select, selectMultiple, clearSelection, getSelectedClipIds, snapSettings, toggleSnap } =
    useUIStore();
  const selectedClipIds = getSelectedClipIds();

  const { getTitleEngine, getGraphicsEngine } = useEngineStore();
  const titleEngine = getTitleEngine();
  const allTextClips = useMemo(() => {
    return titleEngine?.getAllTextClips() ?? [];
    // project.textClips: every engine reload (recovery, live merge) also writes the
    // store's textClips, often WITHOUT a new modifiedAt; keyed on modifiedAt alone
    // the timeline kept showing a stale caption set (24 Oct).
  }, [titleEngine, project.modifiedAt, project.textClips]);

  const getTextClipsForTrack = useCallback(
    (trackId: string) => {
      return allTextClips.filter((tc) => tc.trackId === trackId);
    },
    [allTextClips],
  );

  const graphicsEngine = getGraphicsEngine();
  const allShapeClips = useMemo(() => {
    const shapes = graphicsEngine?.getAllShapeClips() ?? [];
    const svgs = graphicsEngine?.getAllSVGClips() ?? [];
    const stickers = graphicsEngine?.getAllStickerClips() ?? [];
    return [...shapes, ...svgs, ...stickers];
  }, [graphicsEngine, project.modifiedAt]);

  const getShapeClipsForTrack = useCallback(
    (trackId: string) => {
      return allShapeClips.filter((sc) => sc.trackId === trackId);
    },
    [allShapeClips],
  );
  const [isBoxSelecting, setIsBoxSelecting] = React.useState(false);
  const [selectionBox, setSelectionBox] = React.useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  // A marquee drag (mousedown→drag→mouseup) also emits a trailing `click` on the
  // timeline background, whose handler (handleBackgroundClick) clears the
  // selection — so the box would select clips and then instantly deselect them.
  // Set this on a real drag so the very next background click is ignored.
  const suppressNextBgClickRef = React.useRef(false);

  const timelineDuration = useMemo(() => {
    let maxEnd = 0;
    for (const track of tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return Math.max(maxEnd, 60); // Minimum 60 seconds
  }, [tracks]);

  // What zoom-out and "fit" are measured against: the content of the timeline
  // on screen (the master, or the open sequence).
  const contentEnd = useMemo(() => {
    let maxEnd = 0;
    for (const track of tracks) for (const clip of track.clips) maxEnd = Math.max(maxEnd, clip.startTime + clip.duration);
    return maxEnd;
  }, [tracks]);
  const setContentDuration = useTimelineStore((s) => s.setContentDuration);
  const zoomToFit = useTimelineStore((s) => s.zoomToFit);
  const minZoom = useTimelineStore((s) => s.getMinZoom());
  useEffect(() => { setContentDuration(Math.max(contentEnd, 10)); }, [contentEnd, setContentDuration]);

  const totalTracksHeight = useMemo(() => {
    let height = 0;
    for (const track of tracks) {
      height += getEffectiveTrackHeight(track);
    }
    return height;
  }, [tracks, getEffectiveTrackHeight, expandedTracks]);

  const trackHeightsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const track of tracks) {
      map.set(track.id, getEffectiveTrackHeight(track));
    }
    return map;
  }, [tracks, getEffectiveTrackHeight, expandedTracks]);

  const handleTrackDragStart = useCallback(
    (e: React.DragEvent, trackId: string) => {
      e.dataTransfer.setData("trackId", trackId);
      e.dataTransfer.effectAllowed = "move";
      setDraggedTrackId(trackId);
    },
    [],
  );

  const handleTrackDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  }, []);

  const handleTrackDrop = useCallback(
    async (e: React.DragEvent, targetTrackId: string) => {
      e.preventDefault();
      const sourceTrackId = e.dataTransfer.getData("trackId");
      setDraggedTrackId(null);

      if (sourceTrackId && sourceTrackId !== targetTrackId) {
        const targetIndex = tracks.findIndex((t) => t.id === targetTrackId);
        if (targetIndex !== -1) {
          await reorderTrack(sourceTrackId, targetIndex);
        }
      }
    },
    [tracks, reorderTrack],
  );

  useEffect(() => {
    if (!containerRef.current) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setViewportDimensions(
          entry.contentRect.width,
          entry.contentRect.height,
        );
      }
    });

    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [setViewportDimensions]);

  /**
   * KEEP THE PLAYHEAD ON SCREEN WHEN IT MOVES.
   *
   * Runs only when the playhead itself moves, never when the person scrolls,
   * so scrolling away from a paused playhead to look at another part of the
   * timeline is left alone. Playing: the view slides along before the
   * playhead reaches the right edge (and jumps back when playback wraps to
   * the start). Paused: a jump that lands off screen (Go to start/end,
   * previous/next clip, a marker, a scene) brings it into view. It used to
   * follow only rightward while playing, so Go to start left the playhead
   * off screen with the view stuck at the end.
   */
  const lastFollowPhRef = useRef(playheadPosition);
  useEffect(() => {
    const el = tracksRef.current;
    const moved = playheadPosition !== lastFollowPhRef.current;
    lastFollowPhRef.current = playheadPosition;
    if (!el || !moved) return;
    const x = playheadPosition * pixelsPerSecond;
    const left = el.scrollLeft;
    const width = el.clientWidth || viewportWidth;
    if (playbackState === "playing") {
      if (x > left + width - 150) el.scrollLeft = Math.max(0, x - width + 200);
      else if (x < left) el.scrollLeft = Math.max(0, x - 40);
      return;
    }
    if (useTimelineStore.getState().isScrubbing) return;
    if (x < left || x > left + width - 20) {
      el.scrollLeft = Math.max(0, x - width / 3);
    }
  }, [playheadPosition, playbackState, pixelsPerSecond, viewportWidth]);

  const handleSelectClip = useCallback(
    (clipId: string, addToSelection: boolean) => {
      const isTextClip = allTextClips.some((tc) => tc.id === clipId);
      if (isTextClip) {
        const textClip = allTextClips.find((tc) => tc.id === clipId);
        select(
          { type: "text-clip", id: clipId, trackId: textClip?.trackId },
          addToSelection,
        );
        return;
      }
      const isShapeClip = allShapeClips.some((sc) => sc.id === clipId);
      if (isShapeClip) {
        const shapeClip = allShapeClips.find((sc) => sc.id === clipId);
        select(
          { type: "shape-clip", id: clipId, trackId: shapeClip?.trackId },
          addToSelection,
        );
        return;
      }

      let trackId: string | undefined;
      for (const track of tracks) {
        if (track.clips.some((c) => c.id === clipId)) {
          trackId = track.id;
          break;
        }
      }
      select({ type: "clip", id: clipId, trackId }, addToSelection);
    },
    [tracks, select, allTextClips, allShapeClips],
  );

  const [selectedKeyframeIds, setSelectedKeyframeIds] = useState<string[]>([]);

  const handleKeyframeSelect = useCallback(
    (keyframeId: string, addToSelection: boolean) => {
      if (addToSelection) {
        setSelectedKeyframeIds((prev) =>
          prev.includes(keyframeId)
            ? prev.filter((id) => id !== keyframeId)
            : [...prev, keyframeId]
        );
      } else {
        setSelectedKeyframeIds([keyframeId]);
      }
    },
    []
  );

  const handleKeyframeMove = useCallback(
    (keyframeId: string, newTime: number) => {
      for (const track of tracks) {
        for (const clip of track.clips) {
          const keyframe = clip.keyframes?.find((kf) => kf.id === keyframeId);
          if (keyframe) {
            const updatedKeyframes = clip.keyframes?.map((kf) =>
              kf.id === keyframeId ? { ...kf, time: Math.max(0, newTime) } : kf
            );
            if (updatedKeyframes) {
              updateClipKeyframes(clip.id, updatedKeyframes);
            }
            return;
          }
        }
      }
    },
    [tracks, updateClipKeyframes]
  );

  const handleKeyframeDelete = useCallback(
    (keyframeId: string) => {
      for (const track of tracks) {
        for (const clip of track.clips) {
          const keyframe = clip.keyframes?.find((kf) => kf.id === keyframeId);
          if (keyframe) {
            const updatedKeyframes = clip.keyframes?.filter(
              (kf) => kf.id !== keyframeId
            );
            if (updatedKeyframes) {
              updateClipKeyframes(clip.id, updatedKeyframes);
            }
            setSelectedKeyframeIds((prev) =>
              prev.filter((id) => id !== keyframeId)
            );
            return;
          }
        }
      }
    },
    [tracks, updateClipKeyframes]
  );

  const handleSplit = useCallback(async () => {
    if (selectedClipIds.length === 1) {
      await splitClip(selectedClipIds[0], playheadPosition);
    }
  }, [selectedClipIds, playheadPosition, splitClip]);

  const handleDelete = useCallback(async () => {
    if (selectedClipIds.length === 0) return;

    for (const id of selectedClipIds) {
      const textClip = allTextClips.find((tc) => tc.id === id);
      if (textClip) {
        deleteTextClip(id);
        continue;
      }

      const graphicClip = allShapeClips.find((gc) => gc.id === id);
      if (graphicClip) {
        if (graphicClip.type === "svg") {
          deleteSVGClip(id);
        } else {
          deleteShapeClip(id);
        }
        continue;
      }

      removeClip(id);
    }
    clearSelection();
  }, [
    selectedClipIds,
    removeClip,
    clearSelection,
    allTextClips,
    allShapeClips,
    deleteTextClip,
    deleteShapeClip,
    deleteSVGClip,
  ]);

  const handleBackgroundClick = useCallback(() => {
    // Swallow the click that trails a marquee drag — otherwise it would clear
    // the selection the box just made. A genuine empty click (no drag) leaves
    // the flag false and still deselects.
    if (suppressNextBgClickRef.current) {
      suppressNextBgClickRef.current = false;
      return;
    }
    clearSelection();
  }, [clearSelection]);

  const handleBoxSelectionStart = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest(".clip-component")) return;

      const rect = tracksRef.current?.getBoundingClientRect();
      if (!rect) return;

      // Fresh gesture — clear any stale suppress flag left by a prior drag that
      // ended without a trailing background click (e.g. released off-timeline).
      suppressNextBgClickRef.current = false;

      // Convert viewport coordinates to timeline coordinates by accounting for scroll position
      const x = e.clientX - rect.left + scrollX;
      const y = e.clientY - rect.top + scrollY;

      setIsBoxSelecting(true);
      setSelectionBox({
        startX: x,
        startY: y,
        currentX: x,
        currentY: y,
      });
    },
    [scrollX, scrollY],
  );

  const handleBoxSelectionMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isBoxSelecting || !selectionBox) return;

      const rect = tracksRef.current?.getBoundingClientRect();
      if (!rect) return;

      const x = e.clientX - rect.left + scrollX;
      const y = e.clientY - rect.top + scrollY;

      setSelectionBox({
        ...selectionBox,
        currentX: x,
        currentY: y,
      });
    },
    [isBoxSelecting, selectionBox, scrollX, scrollY],
  );

  const handleBoxSelectionEnd = useCallback(() => {
    if (!isBoxSelecting || !selectionBox) {
      setIsBoxSelecting(false);
      setSelectionBox(null);
      return;
    }

    // If the pointer actually moved, this was a drag (not a click) — swallow the
    // trailing background `click` so it doesn't clear what we're about to select.
    const dragDist = Math.max(
      Math.abs(selectionBox.currentX - selectionBox.startX),
      Math.abs(selectionBox.currentY - selectionBox.startY),
    );
    if (dragDist > 3) suppressNextBgClickRef.current = true;

    // Intersect the marquee with each clip's ACTUAL rendered rect. Doing it in
    // viewport coordinates (getBoundingClientRect) is bulletproof — it needs no
    // assumptions about track heights, keyframe lanes, gaps, ruler offset, or
    // scroll, all of which the old content-coordinate math got subtly wrong
    // (why the box selected nothing across tracks). selectionBox.startX/Y are
    // CONTENT coords, so map them back to the viewport via tracksRef + scroll.
    // Any overlap (even 1px) counts — the AABB test below is a strict overlap,
    // not containment, so a clip the box merely grazes is still selected.
    const container = tracksRef.current;
    const selectedItems: {
      type: "clip" | "text-clip" | "shape-clip";
      id: string;
      trackId: string;
    }[] = [];
    if (container) {
      const cr = container.getBoundingClientRect();
      const toViewX = (cx: number) => cx + cr.left - scrollX;
      const toViewY = (cy: number) => cy + cr.top - scrollY;
      const bx1 = toViewX(Math.min(selectionBox.startX, selectionBox.currentX));
      const bx2 = toViewX(Math.max(selectionBox.startX, selectionBox.currentX));
      const by1 = toViewY(Math.min(selectionBox.startY, selectionBox.currentY));
      const by2 = toViewY(Math.max(selectionBox.startY, selectionBox.currentY));
      const seen = new Set<string>();
      container.querySelectorAll<HTMLElement>("[data-clip-id]").forEach((el) => {
        const r = el.getBoundingClientRect();
        // AABB overlap in viewport space.
        if (bx1 < r.right && bx2 > r.left && by1 < r.bottom && by2 > r.top) {
          const id = el.getAttribute("data-clip-id");
          const trackId = el.getAttribute("data-track-id") || "";
          // Captions (text-clip) and graphics (shape-clip) carry a kind so the
          // selection gets the right type — the store keys highlight, move and
          // delete off it. Regular media clips default to "clip".
          const kind =
            (el.getAttribute("data-clip-kind") as
              | "text-clip"
              | "shape-clip"
              | null) || "clip";
          if (id && !seen.has(id)) {
            seen.add(id);
            selectedItems.push({ type: kind, id, trackId });
          }
        }
      });
    }

    if (selectedItems.length > 0) {
      selectMultiple(selectedItems);
    } else {
      clearSelection();
    }

    setIsBoxSelecting(false);
    setSelectionBox(null);
  }, [
    isBoxSelecting,
    selectionBox,
    scrollX,
    scrollY,
    selectMultiple,
    clearSelection,
  ]);

  useEffect(() => {
    if (!isBoxSelecting) return;

    const handleMouseUp = () => handleBoxSelectionEnd();
    document.addEventListener("mouseup", handleMouseUp);
    return () => document.removeEventListener("mouseup", handleMouseUp);
  }, [isBoxSelecting, handleBoxSelectionEnd]);

  /**
   * SKIMMING — hover the lanes and the paused viewer shows the frame under the
   * pointer; the playhead does not move (Final Cut's skimmer). Off while
   * playing, while a mouse button is down (drags, marquee) and outside the
   * lanes. Toggle next to SNAP; the choice is remembered per browser.
   */
  const { skimEnabled, skimTime, setSkimEnabled, setSkimTime } = useEditMonitorStore();
  const updateSkim = useCallback(
    (e: React.MouseEvent) => {
      const el = tracksRef.current;
      if (!el || !skimEnabled || e.buttons !== 0 || useTimelineStore.getState().playbackState === "playing") {
        setSkimTime(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      const pps = useTimelineStore.getState().pixelsPerSecond || 1;
      setSkimTime(Math.max(0, (e.clientX - rect.left + el.scrollLeft) / pps));
    },
    [skimEnabled, setSkimTime],
  );
  useEffect(() => {
    if (playbackState === "playing") setSkimTime(null);
  }, [playbackState, setSkimTime]);
  useEffect(() => () => setSkimTime(null), [setSkimTime]);

  /**
   * Alt + , / Alt + .  slip the selected clip one frame earlier / later in its
   * source (Shift: ten frames) — the keyboard half of Alt+drag slip.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || (e.code !== "Comma" && e.code !== "Period")) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const store = useProjectStore.getState();
      const fps = store.project.settings.frameRate || 30;
      const step = ((e.code === "Period" ? 1 : -1) * (e.shiftKey ? 10 : 1)) / fps;
      const ids = new Set(getSelectedClipIds());
      const clips = store.project.timeline.tracks.flatMap((tr) => (tr.locked ? [] : tr.clips)).filter((c) => ids.has(c.id));
      if (clips.length === 0) return;
      e.preventDefault();
      for (const c of clips) {
        const media = store.getMediaItem(c.mediaId);
        if (!canSlip(media)) continue;
        const next = clampSlipIn((c.inPoint ?? 0) + step, sourceSpan(c), sourceDurationOf(media));
        const delta = next - (c.inPoint ?? 0);
        if (Math.abs(delta) > 1e-9) void store.slipClip(c.id, delta);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [getSelectedClipIds]);

  /**
   * ZOOM KEEPS ONE TIME STILL ON SCREEN — the After Effects / Premiere rule.
   *
   * Every zoom names an anchor: a time, and the viewport x it must stay at.
   * Ctrl/⌘+wheel anchors on the pointer; anything else (slider, keys, the
   * agent) anchors on the playhead when it is in view, else the viewport centre.
   *
   * The scroll is re-anchored in a layout effect AFTER the new width renders.
   * Setting scrollLeft in the wheel handler itself (the old code) ran against
   * the OLD content width, so the browser clamped it and zooming in slid away
   * from the pointer (9 Oct 2026). Wheel events that arrive before the render
   * keep the FIRST anchor, so a fast flick still converges on the same spot.
   */
  const zoomAnchorRef = useRef<{ time: number; viewX: number } | null>(null);
  const lastPpsRef = useRef(pixelsPerSecond);

  useLayoutEffect(() => {
    const el = tracksRef.current;
    const prevPps = lastPpsRef.current;
    lastPpsRef.current = pixelsPerSecond;
    if (!el || prevPps === pixelsPerSecond) {
      zoomAnchorRef.current = null;
      return;
    }
    let anchor = zoomAnchorRef.current;
    zoomAnchorRef.current = null;
    if (!anchor) {
      const width = el.clientWidth;
      const prevScroll = el.scrollLeft;
      const { playheadPosition: ph } = useTimelineStore.getState();
      const phX = ph * prevPps - prevScroll;
      anchor =
        phX >= 0 && phX <= width
          ? { time: ph, viewX: phX }
          : { time: (prevScroll + width / 2) / (prevPps || 1), viewX: width / 2 };
    }
    el.scrollLeft = Math.max(0, anchor.time * pixelsPerSecond - anchor.viewX);
    // onScroll does not fire when the value is unchanged or clamped to 0,
    // and the ruler reads the store, so sync it directly.
    setScrollX(el.scrollLeft);
  }, [pixelsPerSecond, setScrollX]);

  // Ctrl/⌘ + mouse-wheel (and trackpad pinch, which arrives as ctrlKey wheel)
  // zooms anywhere in the timeline panel — ruler, lanes or track headers.
  // Native listener with { passive:false }: React's onWheel is passive and
  // cannot stop the browser's own page zoom.
  useEffect(() => {
    const panel = containerRef.current;
    const el = tracksRef.current;
    if (!panel || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return; // plain scroll is untouched
      e.preventDefault();
      const { pixelsPerSecond: curPps } = useTimelineStore.getState();
      if (!zoomAnchorRef.current) {
        const rect = el.getBoundingClientRect();
        const viewX = e.clientX - rect.left;
        // Over the lanes or ruler: the time under the pointer. Over the track
        // headers (left of the lanes) there is no time under the pointer, so
        // leave the anchor empty and the layout effect uses the playhead.
        if (viewX >= 0 && viewX <= rect.width) {
          zoomAnchorRef.current = { time: (el.scrollLeft + viewX) / (curPps || 1), viewX };
        }
      }
      // wheel up → zoom in, down → zoom out; exp keeps it smooth + symmetric.
      const factor = Math.exp(-e.deltaY * 0.0015);
      setZoom(curPps * factor);
      // Clamped at a limit → no re-render → drop the anchor so it can't go stale.
      if (useTimelineStore.getState().pixelsPerSecond === curPps) zoomAnchorRef.current = null;
    };
    panel.addEventListener("wheel", onWheel, { passive: false });
    return () => panel.removeEventListener("wheel", onWheel);
  }, [setZoom]);

  /** The media resolved but the clip could not be placed — say why rather
   *  than leaving the drop looking ignored. */
  const reportPlacement = (res: { success?: boolean; error?: { message?: string } } | undefined) => {
    if (res && res.success === false) {
      toast.error("Couldn't add to timeline", res.error?.message ?? "The clip could not be placed there.");
    }
  };

  const handleDropMedia = useCallback(
    async (trackId: string, mediaId: string, startTime: number) => {
      const store = useProjectStore.getState();
      const { addClip, addClipToNewTrack, getMediaItem } = store;
      // Route by MEDIA type — an image dropped on a video lane goes to an
      // image track (audio → audio track, etc.), reusing an existing
      // same-type track with a free slot before creating one. Same type
      // mapping addClipToNewTrack uses; keeps video tracks video-only.
      const media = getMediaItem(mediaId);
      const targetType =
        media?.type === "image" ? "image"
        : media?.type === "audio" ? "audio"
        : "video";
      const target = trackId
        ? store.project.timeline.tracks.find((t) => t.id === trackId)
        : undefined;
      const estDur = media?.metadata?.duration && media.metadata.duration > 0
        ? media.metadata.duration
        : 5;
      const occupied = (t: { clips: readonly { startTime: number; duration: number }[] }) =>
        t.clips.some(
          (c) => c.startTime < startTime + estDur && c.startTime + c.duration > startTime,
        );
      /**
       * A GRAPHIC LANDS OVER THE PICTURE, NEVER INSIDE IT.
       *
       * A rendered block is an overlay — it is meant to sit on top of whatever
       * is playing. Dropped onto a lane that is already occupied at that moment
       * it would be placed INTO the footage: overlapping it, or displacing it,
       * neither of which is ever what the drag meant. So an occupied lane sends
       * it up a layer, the same way a type mismatch already sends media to a
       * lane that can hold it.
       *
       * An EMPTY spot on the lane the user aimed at is respected as-is. They
       * pointed at a gap; putting the clip somewhere else because of a rule
       * would be the surprising half of this behaviour.
       */
      const isGraphic = !!media?.metadata?.graphic;
      const mustRelocate =
        (target && target.type !== targetType) ||
        (target && isGraphic && occupied(target));
      if (mustRelocate) {
        /**
         * A GRAPHIC RELOCATES ONTO A GRAPHICS LAYER, OR ONTO A NEW ONE.
         *
         * The generic rule — "any free track of the right type" — is wrong for
         * an overlay: the first free video track is usually the FOOTAGE track
         * with a gap in it, and a lower third dropped into a gap plays INSTEAD
         * of the picture rather than over it. That is the opposite of what the
         * drag meant, and it looks like the graphic ate a shot.
         *
         * So a graphic only reuses a lane that is already a graphics layer;
         * anything else gets a fresh one, which stacks above the picture.
         */
        const isGraphicLane = (t: { id: string; name: string }) =>
          t.id.startsWith("track-graphic-") || /^Graphic \d+$/.test(t.name);
        const free = store.project.timeline.tracks.find(
          (t) => t.type === targetType && !occupied(t) && (!isGraphic || isGraphicLane(t)),
        );
        const res = free
          ? await addClip(free.id, mediaId, startTime)
          : await addClipToNewTrack(mediaId, startTime);
        reportPlacement(res);
        return;
      }
      const res = trackId
        ? await addClip(trackId, mediaId, startTime)
        : await addClipToNewTrack(mediaId, startTime);
      reportPlacement(res);
    },
    [],
  );

  const { moveClip } = useProjectStore();

  // A move GESTURE (single clip OR a marquee-selected group) = ONE undoable
  // step. Like trims, the per-mousemove updates write direct/engine state (fast,
  // no history spam); on release (handleMoveEnd) we register a SINGLE
  // clip/applyState entry (before→after) so Ctrl+Z restores the whole move —
  // media clips AND captions (text) together. Cross-track moves still go
  // through the executor's clip/move because it can change tracks (applyState
  // replaces state in place and can't).
  const moveSessionRef = useRef<{
    anchorId: string;
    before: Map<string, { kind: "clip" | "text" | "shape"; state: any }>;
    executorCommitted: Set<string>;
  } | null>(null);

  // Locate a movable by id across the three collections (media clips live in
  // track.clips; captions in the title engine; graphics in the graphics engine).
  const findMovable = useCallback(
    (id: string): { kind: "clip" | "text" | "shape"; clip: any } | null => {
      for (const t of tracks) {
        const c = t.clips.find((x) => x.id === id);
        if (c) return { kind: "clip", clip: c };
      }
      const tc = allTextClips.find((x) => x.id === id);
      if (tc) return { kind: "text", clip: tc };
      const sc = allShapeClips.find((x) => x.id === id);
      if (sc) return { kind: "shape", clip: sc };
      return null;
    },
    [tracks, allTextClips, allShapeClips],
  );

  // Set one movable's absolute startTime (direct — no history), routing by kind.
  const setMovableStart = useCallback(
    (id: string, kind: "clip" | "text" | "shape", startTime: number) => {
      const st = Math.max(0, startTime);
      if (kind === "text") {
        titleEngine?.updateTextClip(id, { startTime: st });
        // Sync engine → project.textClips (the persisted load SSOT) so a moved
        // caption survives save/reload — without this it reverts to its old
        // position on load. Mirrors updateTextTransform etc.
        useProjectStore.setState((s) => ({
          project: {
            ...s.project,
            textClips: titleEngine?.getAllTextClips() ?? s.project.textClips,
            modifiedAt: Date.now(),
          },
        }));
      } else if (kind === "shape") {
        const gc = allShapeClips.find((c) => c.id === id);
        if (gc && graphicsEngine) {
          if (gc.type === "sticker" || gc.type === "emoji") graphicsEngine.updateStickerClip(id, { startTime: st });
          else if (gc.type === "svg") graphicsEngine.updateSVGClip(id, { startTime: st });
          else graphicsEngine.updateShapeClip(id, { startTime: st });
        }
        useProjectStore.setState((s) => ({ project: { ...s.project, modifiedAt: Date.now() } }));
      } else {
        useProjectStore.setState((s) => ({
          project: {
            ...s.project,
            timeline: {
              ...s.project.timeline,
              tracks: s.project.timeline.tracks.map((t) => ({
                ...t,
                clips: t.clips.map((c) => (c.id === id ? { ...c, startTime: st } : c)),
              })),
            },
            modifiedAt: Date.now(),
          },
        }));
      }
    },
    [titleEngine, graphicsEngine, allShapeClips],
  );

  const handleMoveClip = useCallback(
    async (clipId: string, newStartTime: number, targetTrackId?: string) => {
      const sel = getSelectedClipIds();
      const isGroup = sel.length > 1 && sel.includes(clipId);
      const movingIds = isGroup ? sel : [clipId];

      // Begin a gesture — snapshot BEFORE states of everything that will move.
      if (!moveSessionRef.current || moveSessionRef.current.anchorId !== clipId) {
        const before = new Map<string, { kind: "clip" | "text" | "shape"; state: any }>();
        for (const id of movingIds) {
          const m = findMovable(id);
          if (m) before.set(id, { kind: m.kind, state: JSON.parse(JSON.stringify(m.clip)) });
        }
        moveSessionRef.current = { anchorId: clipId, before, executorCommitted: new Set() };
      }
      const session = moveSessionRef.current;

      // Cross-track move (release only, single dragged media clip): the executor
      // handles it — it can change tracks and records its own undo. Restore the
      // clip's pre-gesture position first so the executor captures a true before.
      if (targetTrackId) {
        const b = session.before.get(clipId);
        if (b && b.kind === "clip") setMovableStart(clipId, "clip", b.state.startTime);
        await moveClip(clipId, newStartTime, targetTrackId);
        session.executorCommitted.add(clipId);
        return;
      }

      // Same-track shift: move the WHOLE group rigidly by the anchor's delta.
      const anchor = session.before.get(clipId);
      if (!anchor) return;
      let delta = newStartTime - anchor.state.startTime;
      // Clamp so the earliest clip in the group never crosses 0 (stays rigid).
      let minStart = Infinity;
      for (const [, v] of session.before) minStart = Math.min(minStart, v.state.startTime);
      if (minStart + delta < 0) delta = -minStart;
      for (const [id, v] of session.before) {
        if (session.executorCommitted.has(id)) continue;
        setMovableStart(id, v.kind, v.state.startTime + delta);
      }
    },
    [getSelectedClipIds, findMovable, setMovableStart, moveClip],
  );

  // Commit the move gesture as ONE undoable clip/applyState entry (media +
  // captions). Registered on any mouseup (see effect below) so it fires whether
  // the anchor was a media clip, a caption, or a graphic.
  const handleMoveEnd = useCallback(() => {
    const session = moveSessionRef.current;
    moveSessionRef.current = null;
    if (!session) return;
    const freshTracks = useProjectStore.getState().project.timeline.tracks;
    const freshText: any[] = titleEngine?.getAllTextClips?.() ?? [];
    const clips: Array<{ clipId: string; state: any }> = [];
    const textClips: Array<{ clipId: string; state: any }> = [];
    const invClips: Array<{ clipId: string; state: any }> = [];
    const invTextClips: Array<{ clipId: string; state: any }> = [];
    for (const [id, b] of session.before) {
      if (session.executorCommitted.has(id)) continue; // already an executor entry
      if (b.kind === "shape") continue; // graphics aren't executor-reachable
      let after: any = null;
      if (b.kind === "text") after = freshText.find((t) => t?.id === id);
      else
        for (const t of freshTracks) {
          const c = t.clips.find((x) => x.id === id);
          if (c) { after = c; break; }
        }
      if (!after) continue;
      const a = JSON.parse(JSON.stringify(after));
      if (JSON.stringify(a) === JSON.stringify(b.state)) continue; // didn't move
      (b.kind === "text" ? textClips : clips).push({ clipId: id, state: a });
      (b.kind === "text" ? invTextClips : invClips).push({ clipId: id, state: b.state });
    }
    if (clips.length > 0 || textClips.length > 0) {
      const now = Date.now();
      const label = clips.length + textClips.length > 1 ? "Move clips" : "Move clip";
      (useProjectStore.getState() as any).actionHistory.push(
        { id: `move-${now.toString(36)}`, type: "clip/applyState", timestamp: now, params: { label, clips, textClips } },
        { id: `move-inv-${now.toString(36)}`, type: "clip/applyState", timestamp: now, params: { label, clips: invClips, textClips: invTextClips } },
      );
      useProjectStore.setState((s) => ({ project: { ...s.project, modifiedAt: Date.now() } }));
    }
  }, [titleEngine]);

  // Commit the move gesture on release. Deferred a tick so a cross-track move's
  // async executor commit (handleMoveClip → moveClip) settles first, and so all
  // synchronous mouseup handlers run before we snapshot the final positions.
  // Fires for any anchor type (media clip, caption, graphic). Also suppresses the
  // trailing background click SYNCHRONOUSLY (before it fires): a dragged clip has
  // pointer-events:none, so the post-drag click lands on the timeline background
  // and would clearSelection — collapsing the group so the NEXT drag moves only
  // one clip. Suppressing it keeps the marquee group selected across drags.
  useEffect(() => {
    const onUp = () => {
      if (moveSessionRef.current) {
        suppressNextBgClickRef.current = true;
        // The trailing click fires before this macrotask, so clearing here can't
        // pre-empt it — but it guarantees the flag never lingers if no bg-click
        // followed (e.g. the click landed on the clip instead of the canvas).
        setTimeout(() => {
          suppressNextBgClickRef.current = false;
          handleMoveEnd();
        }, 0);
      }
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, [handleMoveEnd]);

  const [snapIndicatorTime, setSnapIndicatorTime] = React.useState<
    number | null
  >(null);

  // The snap line is only meaningful mid-drag. Clear it on any mouseup so it
  // never lingers — trims on captions/graphics have no explicit trim-end hook.
  useEffect(() => {
    const clear = () => setSnapIndicatorTime(null);
    document.addEventListener("mouseup", clear);
    return () => document.removeEventListener("mouseup", clear);
  }, []);

  const handleSnapIndicator = useCallback((time: number | null) => {
    setSnapIndicatorTime(time);
  }, []);

  // Premiere-style trim snapping: snap the dragged edge to the nearest clip
  // start/end on ANY track — video / audio / narration / image AND captions
  // (text) + graphics (shape) — or the playhead, within the snap threshold.
  // NOTE captions/graphics do NOT live in track.clips (the title/graphics
  // engines own them), so calculateSnap can't see them — we gather edges from
  // allTextClips / allShapeClips explicitly. Grid snapping is intentionally OFF
  // for trims so a handle locks onto real content edges, not every whole second.
  // Drives the yellow snap line while engaged; returns the (maybe) snapped time.
  const snapTrimEdge = useCallback(
    (clipId: string, rawTime: number): number => {
      if (!snapSettings.enabled || !snapSettings.snapToClips) {
        setSnapIndicatorTime(null);
        return rawTime;
      }
      const threshold = snapSettings.snapThreshold / (pixelsPerSecond || 1);
      const edges: number[] = [];
      const pushEdges = (
        items: { id: string; startTime: number; duration: number }[],
      ) => {
        for (const c of items) {
          if (c.id === clipId) continue; // never snap a clip to its own edge
          edges.push(c.startTime, c.startTime + c.duration);
        }
      };
      for (const t of tracks) pushEdges(t.clips);
      pushEdges(allTextClips); // captions
      pushEdges(allShapeClips); // graphics
      if (snapSettings.snapToPlayhead) edges.push(playheadPosition);

      let best: number | null = null;
      let bestDist = threshold;
      for (const e of edges) {
        const d = Math.abs(e - rawTime);
        if (d <= bestDist) {
          bestDist = d;
          best = e;
        }
      }
      setSnapIndicatorTime(best);
      return best ?? rawTime;
    },
    [
      tracks,
      allTextClips,
      allShapeClips,
      playheadPosition,
      snapSettings,
      pixelsPerSecond,
    ],
  );

  const handleTrimTextClip = useCallback(
    (clipId: string, edge: "left" | "right", rawNewTime: number) => {
      if (!titleEngine) return;

      const textClip = allTextClips.find((tc) => tc.id === clipId);
      if (!textClip) return;

      const newTime = snapTrimEdge(clipId, rawNewTime);

      const oldDuration = textClip.duration;
      const newDuration =
        edge === "left"
          ? Math.max(0.1, textClip.startTime + textClip.duration - newTime)
          : Math.max(0.1, newTime - textClip.startTime);

      const adjustedKeyframes = textClip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      if (edge === "left") {
        titleEngine.updateTextClip(clipId, {
          startTime: newTime,
          duration: newDuration,
        });
      } else {
        titleEngine.updateTextClip(clipId, {
          duration: newDuration,
        });
      }

      useProjectStore
        .getState()
        .updateTextClipKeyframes(clipId, adjustedKeyframes);

      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [titleEngine, allTextClips, snapTrimEdge],
  );

  // Captions move through the SAME unified handler as media/graphics, so a
  // marquee group that includes captions shifts them together and the whole
  // gesture lands in one undo entry (see handleMoveClip / handleMoveEnd).
  const handleMoveTextClip = handleMoveClip;

  const handleTrimShapeClip = useCallback(
    (clipId: string, edge: "left" | "right", rawNewTime: number) => {
      if (!graphicsEngine) return;

      const graphicClip = allShapeClips.find((sc) => sc.id === clipId);
      if (!graphicClip) return;

      const newTime = snapTrimEdge(clipId, rawNewTime);
      const oldDuration = graphicClip.duration;
      const newDuration =
        edge === "left"
          ? Math.max(
              0.1,
              graphicClip.startTime + graphicClip.duration - newTime,
            )
          : Math.max(0.1, newTime - graphicClip.startTime);

      const updates =
        edge === "left"
          ? {
              startTime: newTime,
              duration: newDuration,
            }
          : {
              duration: newDuration,
            };

      const adjustedKeyframes = graphicClip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      if (graphicClip.type === "sticker" || graphicClip.type === "emoji") {
        graphicsEngine.updateStickerClip(clipId, updates);
      } else if (graphicClip.type === "svg") {
        graphicsEngine.updateSVGClip(clipId, updates);
      } else {
        graphicsEngine.updateShapeClip(clipId, updates);
      }

      useProjectStore.getState().updateClipKeyframes(clipId, adjustedKeyframes);

      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [graphicsEngine, allShapeClips, snapTrimEdge],
  );

  // One trim GESTURE = one undoable history entry. The per-mousemove
  // updates below write the store directly (fast, no history spam); on
  // release we silently restore the gesture's original geometry and commit
  // the final values through the ActionExecutor so Ctrl+Z restores the
  // whole drag in one step (previously trims were not undoable at all).
  const trimSessionRef = useRef<{
    clipId: string;
    orig: { startTime: number; duration: number; inPoint: number; outPoint: number };
  } | null>(null);

  const handleTrimEnd = useCallback((clipId: string) => {
    setSnapIndicatorTime(null); // clear the snap line when the gesture ends
    const sess = trimSessionRef.current;
    trimSessionRef.current = null;
    if (!sess || sess.clipId !== clipId) return;
    const store = useProjectStore.getState();
    const clip = store.project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
    if (!clip) return;
    const finalGeom = {
      startTime: clip.startTime,
      duration: clip.duration,
      inPoint: clip.inPoint ?? 0,
      outPoint: clip.outPoint ?? (clip.inPoint ?? 0) + clip.duration,
    };
    const o = sess.orig;
    const changed =
      Math.abs(finalGeom.startTime - o.startTime) > 1e-6 ||
      Math.abs(finalGeom.duration - o.duration) > 1e-6 ||
      Math.abs(finalGeom.inPoint - o.inPoint) > 1e-6 ||
      Math.abs(finalGeom.outPoint - o.outPoint) > 1e-6;
    if (!changed) return;
    // Silently restore the pre-gesture geometry (keyframe adjustments made
    // during the drag stay — they track the final duration), then commit
    // the final geometry as ONE executor action so the inverse generator
    // captures the correct "before".
    patchClips({ [clipId]: o });
    void store.trimClip(clipId, finalGeom.inPoint, finalGeom.outPoint, finalGeom.startTime);
  }, []);

  const handleTrimClip = useCallback(
    (clipId: string, edge: "left" | "right", rawNewTime: number) => {
      const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
      if (!clip) return;

      // Snap the dragged edge to nearby clip edges / playhead across all tracks.
      const newTime = snapTrimEdge(clipId, rawNewTime);

      // First tick of a new gesture — remember the original geometry for
      // the single undoable commit in handleTrimEnd.
      if (!trimSessionRef.current || trimSessionRef.current.clipId !== clipId) {
        trimSessionRef.current = {
          clipId,
          orig: {
            startTime: clip.startTime,
            duration: clip.duration,
            inPoint: clip.inPoint ?? 0,
            outPoint: clip.outPoint ?? (clip.inPoint ?? 0) + clip.duration,
          },
        };
      }

      const oldDuration = clip.duration;
      const oldInPoint = clip.inPoint ?? 0;
      const oldOutPoint = clip.outPoint ?? oldInPoint + clip.duration;

      // Premiere/Resolve trim bounds:
      //  • never overlap a neighbouring clip on the same track,
      //  • never extend past the SOURCE media (video/audio; stills have no
      //    intrinsic end). Previously the right handle could drag past EOF
      //    (frozen last frame / silent tail) and either handle could plough
      //    into the neighbour.
      const ownTrack = tracks.find((t) => t.clips.some((c) => c.id === clipId));
      const prevEnd = ownTrack
        ? ownTrack.clips
            .filter((c) => c.id !== clipId && c.startTime < clip.startTime)
            .reduce((m, c) => Math.max(m, c.startTime + c.duration), 0)
        : 0;
      const nextStart = ownTrack
        ? ownTrack.clips
            .filter((c) => c.id !== clipId && c.startTime > clip.startTime)
            .reduce((m, c) => Math.min(m, c.startTime), Infinity)
        : Infinity;
      const trimMedia = useProjectStore.getState().getMediaItem(clip.mediaId);
      const sourceDur =
        trimMedia && trimMedia.type !== "image" && (trimMedia.metadata?.duration ?? 0) > 0
          ? trimMedia.metadata.duration
          : Infinity;

      let updates: {
        startTime?: number;
        duration: number;
        inPoint?: number;
        outPoint?: number;
      };

      if (edge === "left") {
        // Hard stops: previous clip's end, and the media's own start
        // (startTime - oldInPoint is where source time 0 sits on the
        // timeline — dragging further left would freeze the first frame).
        const minTime = Math.max(prevEnd, clip.startTime - oldInPoint);
        const clampedTime = Math.max(newTime, minTime);
        const trimDelta = clampedTime - clip.startTime;
        const nextInPoint = Math.max(0, oldInPoint + trimDelta);
        const nextDuration = Math.max(0.1, oldOutPoint - nextInPoint);

        updates = {
          startTime: clampedTime,
          inPoint: nextInPoint,
          outPoint: oldOutPoint,
          duration: nextDuration,
        };
      } else {
        const maxDuration = Math.min(
          Number.isFinite(nextStart) ? Math.max(0.1, nextStart - clip.startTime) : Infinity,
          Number.isFinite(sourceDur) ? Math.max(0.1, sourceDur - oldInPoint) : Infinity,
        );
        const nextDuration = Math.min(
          Math.max(0.1, newTime - clip.startTime),
          maxDuration,
        );
        const nextOutPoint = oldInPoint + nextDuration;

        updates = {
          outPoint: nextOutPoint,
          duration: nextDuration,
        };
      }

      const newDuration = updates.duration;

      const adjustedKeyframes = clip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      patchClips({ [clipId]: { ...updates, keyframes: adjustedKeyframes } });
    },
    [tracks, snapTrimEdge],
  );

  const visualOrderTracks = useMemo(() => tracks, [tracks]);

  return (
    <div
      data-tour="timeline"
      className="h-full bg-background border-t border-border flex flex-col"
    >
      <div className="timeline-toolbar h-12 border-b border-border flex items-center justify-between px-4 bg-background-secondary relative z-[100]">
        <div className="flex items-center gap-2">
          <div className="flex bg-background-tertiary rounded-lg p-1 border border-border">
            <IconButton
              icon={Undo2}
              onClick={undo}
              disabled={!canUndo()}
              title="Undo (Cmd+Z)"
            />
            <IconButton
              icon={Redo2}
              onClick={redo}
              disabled={!canRedo()}
              title="Redo (Cmd+Shift+Z)"
            />
          </div>

          <div className="w-px h-6 bg-border mx-1" />

          <div className="flex bg-background-tertiary rounded-lg p-1 border border-border gap-1">
            <button
              onClick={handleSplit}
              disabled={selectedClipIds.length !== 1}
              title="Split clip at playhead (S)"
              className={`flex items-center gap-1.5 px-2 py-1 rounded transition-colors ${
                selectedClipIds.length === 1
                  ? "bg-orange-500/20 text-orange-700 dark:text-orange-400 hover:bg-orange-500/30 border border-orange-500/30"
                  : "text-text-muted opacity-50 cursor-not-allowed"
              }`}
            >
              <Scissors size={14} />
              <span className="timeline-action-label text-[10px] font-medium">SPLIT</span>
            </button>
            <IconButton
              icon={Trash2}
              onClick={handleDelete}
              disabled={selectedClipIds.length === 0}
              title="Delete clip (Del)"
              className="hover:text-red-500"
            />
          </div>

          <div className="w-px h-6 bg-border mx-1" />

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 border border-primary/20 transition-colors"
                title="Add new track"
              >
                <Plus size={14} />
                <span className="timeline-action-label text-[11px] font-semibold">Add Track</span>
                <ChevronDownIcon size={12} className="ml-0.5 opacity-60" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-48">
              <DropdownMenuItem onClick={() => addTrack("video")}>
                <Film size={16} className="text-green-700 dark:text-green-400" />
                <span>Video Track</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => addTrack("audio")}>
                <Music size={16} className="text-blue-700 dark:text-blue-400" />
                <span>Audio Track</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => addTrack("image")}>
                <Image size={16} className="text-purple-700 dark:text-purple-400" />
                <span>Image Track</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => addTrack("text")}>
                <Type size={16} className="text-yellow-700 dark:text-yellow-400" />
                <span>Text Track</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => addTrack("graphics")}>
                <Shapes size={16} className="text-pink-700 dark:text-pink-400" />
                <span>Graphics Track</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="w-px h-6 bg-border mx-1" />

          <Popover open={showLayersPanel} onOpenChange={setShowLayersPanel}>
            <PopoverTrigger asChild>
              <button
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
                  showLayersPanel
                    ? "bg-primary/20 text-primary"
                    : "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
                }`}
                title="Manage track layers"
              >
                <Layers size={14} />
                <span className="timeline-action-label text-[10px] font-medium tracking-wide">LAYERS</span>
              </button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              className="w-64 p-0 bg-background-secondary border-border"
            >
              <div className="flex items-center justify-between px-3 py-2.5 border-b border-border bg-background-tertiary">
                <span className="text-xs font-semibold text-text-primary">
                  Track Layers
                </span>
              </div>
              <div className="p-2 max-h-60 overflow-y-auto">
                {tracks.length === 0 ? (
                  <p className="text-xs text-text-muted text-center py-6">
                    No tracks yet
                  </p>
                ) : (
                  <div className="space-y-0.5">
                    {tracks.map((track, index) => {
                      const info = getTrackInfo(track, index);
                      return (
                        <div
                          key={track.id}
                          className="flex items-center gap-2.5 px-2 py-2 rounded-md hover:bg-background-tertiary group transition-colors cursor-default"
                        >
                          <div
                            className={`w-7 h-7 rounded-md flex items-center justify-center ${info.bgLight}`}
                          >
                            <info.icon size={14} className={info.textColor} />
                          </div>
                          <span className="text-[11px] font-medium text-text-primary flex-1 truncate">
                            {track.name || info.label}
                          </span>
                          <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              onClick={() =>
                                index > 0 && reorderTrack(track.id, index - 1)
                              }
                              disabled={index === 0}
                              className="p-1.5 rounded-md hover:bg-background-elevated disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              title="Move up"
                            >
                              <ChevronUp size={12} />
                            </button>
                            <button
                              onClick={() =>
                                index < tracks.length - 1 &&
                                reorderTrack(track.id, index + 1)
                              }
                              disabled={index === tracks.length - 1}
                              className="p-1.5 rounded-md hover:bg-background-elevated disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              title="Move down"
                            >
                              <ChevronDown size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>

          <div className="w-px h-6 bg-border mx-1" />

          <button
            onClick={toggleSnap}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
              snapSettings.enabled
                ? "bg-yellow-500/20 text-yellow-700 dark:text-yellow-400 border border-yellow-500/30"
                : "hover:bg-background-elevated text-text-muted hover:text-text-secondary"
            }`}
            title={snapSettings.enabled ? "Disable snapping" : "Enable snapping"}
          >
            <Magnet size={14} />
            <span className="timeline-action-label text-[10px] font-medium tracking-wide">SNAP</span>
          </button>

          <button
            onClick={() => setSkimEnabled(!skimEnabled)}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
              skimEnabled
                ? "bg-pink-500/15 text-pink-700 dark:text-pink-300 border border-pink-500/30"
                : "hover:bg-background-elevated text-text-muted hover:text-text-secondary"
            }`}
            title={
              skimEnabled
                ? "Skimming on — hover a clip to see its frames without moving the playhead"
                : "Skimming off — turn on to preview frames by hovering"
            }
            data-skim-toggle
          >
            <ScanLine size={14} />
            <span className="timeline-action-label text-[10px] font-medium tracking-wide">SKIM</span>
          </button>

          <Popover>
            <PopoverTrigger asChild>
              <button
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-secondary transition-colors"
                title="Timeline behavior help"
              >
                <Info size={14} />
                <span className="timeline-action-label text-[10px] font-medium tracking-wide">INFO</span>
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={8} className="w-80 p-3">
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-text-primary">How Timeline Editing Works</h4>
                {/* One row per gesture — keep in step with fine-edit.ts. */}
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs leading-snug">
                  {TIMELINE_GESTURES.map(([how, what]) => (
                    <React.Fragment key={how}>
                      <dt className="font-medium text-text-primary whitespace-nowrap">{how}</dt>
                      <dd className="text-text-secondary">{what}</dd>
                    </React.Fragment>
                  ))}
                </dl>
                <p className="text-xs text-text-secondary leading-relaxed pt-1 border-t border-border">
                  Snap aligns to clip edges, the playhead and markers. Esc cancels a drag, and every
                  gesture is a single undo.
                </p>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        {/* The transport moved to the player's own control row, where playback
            controls belong. It lived here only because a timeline drag could
            swallow that row; the row now has a floor, so the workaround is no
            longer needed — and this toolbar is edit tools + zoom, one purpose
            per end, with nothing stranded in the middle. */}

        {/* Zoom, as one continuous control.
            The track-height toggle is gone — tracks are compact by default and
            any track can still be dragged taller individually, so a global
            two-state switch was a permanent fixture for a one-off preference.
            "Maximize timeline" is gone too: it duplicated the panel drag
            handle. What remains is the only control needed continuously. */}
        {/* Just the slider. A single magnifier glyph anchors what it does
            without bringing back the −/+ pair this replaced; the exact px/s
            lives in the tooltip, where a number nobody reads mid-edit belongs.
            14px glyph and a 1.5 gap match the LAYERS / SNAP / INFO buttons at
            the other end, so the toolbar keeps one rhythm across its width. */}
        <div className="flex items-center gap-1.5 text-text-muted">
          <ZoomIn size={14} className="shrink-0" />
          <input
            type="range"
            min={0}
            max={100}
            step={0.1}
            value={zoomToSlider(pixelsPerSecond, minZoom)}
            onChange={(e) => setZoom(sliderToZoom(Number(e.target.value), minZoom))}
            title={`Timeline zoom — ${pixelsPerSecond < 1 ? pixelsPerSecond.toFixed(2) : Math.round(pixelsPerSecond)} px/s`}
            aria-label="Timeline zoom"
            className="timeline-zoom-slider w-28 cursor-pointer"
          />
          <button
            type="button"
            onClick={() => zoomToFit()}
            title="Zoom to fit (\)"
            aria-label="Zoom to fit"
            data-zoom-fit
            className="p-1 rounded hover:text-text-primary hover:bg-background-tertiary"
          >
            <Maximize size={13} />
          </button>
        </div>
      </div>

      {/* Sequence tabs: top-left of the timeline, always present. */}
      <SequenceTabs />

      <div
        ref={containerRef}
        className="flex-1 flex flex-col overflow-hidden relative"
        onClick={handleBackgroundClick}
      >
        <div className="flex shrink-0">
          <div className="w-32 h-8 bg-background-tertiary border-b border-r border-border shrink-0" />
          <div className="flex-1 overflow-hidden relative">
            <div
              style={{
                width: `${timelineDuration * pixelsPerSecond}px`,
                transform: `translateX(-${scrollX}px)`,
              }}
            >
              <TimeRuler
                duration={timelineDuration}
                pixelsPerSecond={pixelsPerSecond}
                scrollX={scrollX}
                viewportWidth={viewportWidth}
                onSeek={(time) => {
                  const bridge = getPlaybackBridge();
                  bridge.scrubTo(time);
                }}
                onScrubStart={() => {
                  const bridge = getPlaybackBridge();
                  bridge.startScrubbing();
                }}
                onScrubEnd={() => {
                  const bridge = getPlaybackBridge();
                  bridge.endScrubbing();
                }}
              />
            </div>
          </div>
        </div>

        <div className="flex-1 flex overflow-hidden">
          <div className="w-32 bg-background-secondary border-r border-border shrink-0 z-20 shadow-lg overflow-hidden">
            <div
              className="flex flex-col"
              style={{ transform: `translateY(-${scrollY}px)` }}
            >
              {visualOrderTracks.map((track, i) => {
                const keyframeCount = track.clips.reduce(
                  (sum, clip) => sum + (clip.keyframes?.length || 0),
                  0
                );
                return (
                  <div
                    key={track.id}
                    className={draggedTrackId === track.id ? "opacity-50" : ""}
                  >
                    <TrackHeader
                      track={track}
                      index={i}
                      onDragStart={handleTrackDragStart}
                      onDragOver={handleTrackDragOver}
                      onDrop={handleTrackDrop}
                      keyframeCount={keyframeCount}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <div
            ref={tracksRef}
            className="flex-1 bg-background relative overflow-auto custom-scrollbar"
            onScroll={(e) => {
              setScrollX(e.currentTarget.scrollLeft);
              setScrollY(e.currentTarget.scrollTop);
            }}
            onMouseDown={handleBoxSelectionStart}
            onMouseMove={(e) => {
              handleBoxSelectionMove(e);
              updateSkim(e);
            }}
            onMouseLeave={() => setSkimTime(null)}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDrop={async (e) => {
              e.preventDefault();

              const rect = tracksRef.current?.getBoundingClientRect();
              if (!rect) return;
              const x = e.clientX - rect.left + (tracksRef.current?.scrollLeft ?? 0);
              const rawTime = Math.max(0, x / pixelsPerSecond);

              const allClips = project.timeline.tracks.flatMap(t => t.clips);
              let snappedTime = rawTime;
              if (snapSettings.enabled) {
                const threshold = snapSettings.snapThreshold / pixelsPerSecond;
                let bestDist = Infinity;
                for (const clip of allClips) {
                  const clipEnd = clip.startTime + clip.duration;
                  const distToEnd = Math.abs(rawTime - clipEnd);
                  const distToStart = Math.abs(rawTime - clip.startTime);
                  if (distToEnd < threshold && distToEnd < bestDist) {
                    bestDist = distToEnd;
                    snappedTime = clipEnd;
                  }
                  if (distToStart < threshold && distToStart < bestDist) {
                    bestDist = distToStart;
                    snappedTime = clip.startTime;
                  }
                }
                if (snapSettings.snapToPlayhead) {
                  const distToPlayhead = Math.abs(rawTime - playheadPosition);
                  if (distToPlayhead < threshold && distToPlayhead < bestDist) {
                    snappedTime = playheadPosition;
                  }
                }
              }

              // External OS file drop (e.g. from Windows Explorer)
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                const { importMedia, addClipToNewTrack } = useProjectStore.getState();
                for (const file of Array.from(e.dataTransfer.files)) {
                  try {
                    const beforeIds = new Set(
                      useProjectStore.getState().project.mediaLibrary.items.map(i => i.id)
                    );
                    const result = await importMedia(file);
                    if (result.success) {
                      const newItem = useProjectStore
                        .getState()
                        .project.mediaLibrary.items.find(i => !beforeIds.has(i.id));
                      if (newItem) {
                        await addClipToNewTrack(newItem.id, snappedTime);
                        const track = useProjectStore
                          .getState()
                          .project.timeline.tracks.find(t =>
                            t.clips.some(c => c.mediaId === newItem.id)
                          );
                        if (track) {
                          toast.success(`Added to ${track.name}`, file.name);
                        }
                      }
                    }
                  } catch (err) {
                    console.error("[Timeline] External file drop failed:", err);
                  }
                }
                return;
              }

              // Internal drag from the assets panel OR the Library tab. Read
              // the payload SYNCHRONOUSLY (dataTransfer is cleared after the
              // event), then resolve it — a native item returns its mediaId
              // immediately; a Library item is imported here (async) first.
              try {
                const rawData = e.dataTransfer.getData("application/json");
                if (!rawData) return;
                const proj = await dropProjectPayload(rawData, { startTime: snappedTime });
                if (proj.handled) {
                  if (proj.error) toast.error("Couldn't add the project", proj.error);
                  else toast.success("Added as a nested sequence", proj.name);
                  return;
                }
                const mediaId = await resolveDroppedMediaId(rawData);
                if (mediaId) {
                  handleDropMedia("", mediaId, snappedTime);
                } else {
                  const why = lastDropFailure();
                  if (why) toast.error("Couldn't add to timeline", why);
                }
              } catch (err) {
                console.error("[Timeline] Drop failed:", err);
                toast.error("Couldn't add to timeline", String((err as Error)?.message ?? err).slice(0, 160));
              }
            }}
          >
            <div
              style={{ width: `${timelineDuration * pixelsPerSecond}px` }}
              className="min-w-full"
            >
              {visualOrderTracks.map((track) => (
                <TrackLane
                  key={track.id}
                  track={track}
                  allTracks={visualOrderTracks}
                  pixelsPerSecond={pixelsPerSecond}
                  selectedClipIds={selectedClipIds}
                  textClips={getTextClipsForTrack(track.id)}
                  shapeClips={getShapeClipsForTrack(track.id)}
                  trackHeights={trackHeightsMap}
                  timelineRef={tracksRef}
                  onSelectClip={handleSelectClip}
                  onDropMedia={handleDropMedia}
                  onMoveClip={handleMoveClip}
                  onSnapIndicator={handleSnapIndicator}
                  onTrimClip={
                    track.type === "video" ||
                    track.type === "image" ||
                    track.type === "audio"
                      ? handleTrimClip
                      : undefined
                  }
                  onTrimEnd={
                    track.type === "video" ||
                    track.type === "image" ||
                    track.type === "audio"
                      ? handleTrimEnd
                      : undefined
                  }
                  onTrimTextClip={handleTrimTextClip}
                  onMoveTextClip={handleMoveTextClip}
                  onTrimShapeClip={handleTrimShapeClip}
                  scrollX={scrollX}
                  trackHeight={getTrackHeight(track.id)}
                  onResizeTrack={setTrackHeightById}
                  onKeyframeSelect={handleKeyframeSelect}
                  onKeyframeMove={handleKeyframeMove}
                  onKeyframeDelete={handleKeyframeDelete}
                  selectedKeyframeIds={selectedKeyframeIds}
                />
              ))}

              <BeatMarkerOverlay
                pixelsPerSecond={pixelsPerSecond}
                scrollX={scrollX}
                viewportWidth={viewportWidth}
                totalHeight={totalTracksHeight}
              />

              {project.timeline.markers.map((marker) => (
                <MarkerIndicator
                  key={marker.id}
                  marker={marker}
                  pixelsPerSecond={pixelsPerSecond}
                  scrollX={scrollX}
                  onSeek={(time) => {
                    const bridge = getPlaybackBridge();
                    bridge.scrubTo(time);
                  }}
                  onRemove={removeMarker}
                  onUpdate={updateMarker}
                />
              ))}

              {skimTime !== null && (
                <div
                  data-skimmer
                  className="absolute top-0 bottom-0 w-px bg-pink-500/80 z-30 pointer-events-none"
                  style={{ left: `${skimTime * pixelsPerSecond}px` }}
                />
              )}

              {snapIndicatorTime !== null && (
                <div
                  className="absolute top-0 bottom-0 w-px bg-yellow-400 z-30 pointer-events-none"
                  style={{ left: `${snapIndicatorTime * pixelsPerSecond}px` }}
                >
                  <div className="absolute -top-1 left-1/2 -translate-x-1/2 w-2 h-2 bg-yellow-400 rounded-full" />
                </div>
              )}

              {isBoxSelecting && selectionBox && (
                <div
                  className="absolute border-2 border-primary bg-primary/10 pointer-events-none z-40"
                  style={{
                    // startX/startY are CONTENT coords (already include scroll).
                    // This box is absolutely positioned INSIDE the scrolling
                    // content, so it scrolls with it — use the content coords
                    // directly. Subtracting scroll here double-compensated and
                    // offset the box by the scroll amount (why it started in the
                    // wrong place once the timeline was scrolled).
                    left: Math.min(selectionBox.startX, selectionBox.currentX),
                    top: Math.min(selectionBox.startY, selectionBox.currentY),
                    width: Math.abs(
                      selectionBox.currentX - selectionBox.startX,
                    ),
                    height: Math.abs(
                      selectionBox.currentY - selectionBox.startY,
                    ),
                  }}
                />
              )}
            </div>
          </div>
        </div>

        <Playhead
          position={playheadPosition}
          pixelsPerSecond={pixelsPerSecond}
          scrollX={scrollX}
          headerOffset={128}
        />
      </div>
    </div>
  );
};

export default Timeline;
