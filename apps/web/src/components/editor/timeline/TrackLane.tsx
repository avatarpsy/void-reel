import React, { useRef, useCallback, useEffect, useState, useMemo } from "react";
import { dropProjectPayload } from "../../../services/project-sequence";
import type {
  Track,
  TextClip,
  ShapeClip,
  SVGClip,
  StickerClip,
} from "@openreel/core";
import { ClipComponent } from "./ClipComponent";
import { TextClipComponent } from "./TextClipComponent";
import { ShapeClipComponent } from "./ShapeClipComponent";
import { KeyframeTrack } from "./KeyframeTrack";
import { calculateSnap, getKeyframeLaneHeight } from "./utils";
import { useTimelineStore } from "../../../stores/timeline-store";
import { useUIStore } from "../../../stores/ui-store";
import { useProjectStore } from "../../../stores/project-store";
import { toast } from "../../../stores/notification-store";
import { resolveDroppedMediaId, lastDropFailure } from "../../../services/library-drop";
import { replaceClipTake } from "../../../services/replace-clip-take";
import { RollSeam } from "./RollSeam";
import { areButted, canRoll, clampRollDelta, sourceDurationOf } from "./fine-edit";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip;

interface TrackLaneProps {
  track: Track;
  allTracks: Track[];
  pixelsPerSecond: number;
  selectedClipIds: string[];
  textClips: TextClip[];
  shapeClips: GraphicClipUnion[];
  trackHeights: Map<string, number>;
  timelineRef: React.RefObject<HTMLDivElement>;
  onSelectClip: (clipId: string, addToSelection: boolean) => void;
  onDropMedia: (trackId: string, mediaId: string, startTime: number) => void;
  onMoveClip: (
    clipId: string,
    newStartTime: number,
    targetTrackId?: string,
  ) => void;
  onMoveTextClip: (clipId: string, newStartTime: number) => void;
  onSnapIndicator: (time: number | null) => void;
  onTrimClip?: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  onTrimEnd?: (clipId: string) => void;
  onTrimTextClip: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  onTrimShapeClip: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  scrollX: number;
  trackHeight: number;
  onResizeTrack: (trackId: string, newHeight: number) => void;
  onKeyframeSelect?: (keyframeId: string, addToSelection: boolean) => void;
  onKeyframeMove?: (keyframeId: string, newTime: number) => void;
  onKeyframeDelete?: (keyframeId: string) => void;
  selectedKeyframeIds?: string[];
}

export const TrackLane: React.FC<TrackLaneProps> = ({
  track,
  allTracks,
  pixelsPerSecond,
  selectedClipIds,
  textClips,
  shapeClips,
  trackHeights,
  timelineRef,
  onSelectClip,
  onDropMedia,
  onMoveClip,
  onMoveTextClip,
  onSnapIndicator,
  onTrimClip,
  onTrimEnd,
  onTrimTextClip,
  onTrimShapeClip,
  trackHeight,
  onResizeTrack,
  onKeyframeSelect,
  onKeyframeMove,
  onKeyframeDelete,
  selectedKeyframeIds = [],
}) => {
  const { isTrackExpanded, playheadPosition } = useTimelineStore();
  const isExpanded = isTrackExpanded(track.id);
  const { snapSettings } = useUIStore();
  const [isDragOver, setIsDragOver] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const laneRef = useRef<HTMLDivElement>(null);
  const resizeStartY = useRef<number>(0);
  const resizeStartHeight = useRef<number>(0);

  // Media clips drawn by ClipComponent (text / graphic clips draw themselves).
  const mediaClips = useMemo(
    () =>
      track.clips.filter(
        (clip) => !textClips.some((tc) => tc.id === clip.id) && !shapeClips.some((sc) => sc.id === clip.id),
      ),
    [track.clips, textClips, shapeClips],
  );

  /**
   * A cut between two butted clips gets a roll handle ONLY WHEN IT CAN ROLL.
   *
   * The handle sits on top of both clips' trim handles. With no spare footage
   * on either side (every generated scene: the clip plays its whole take) a
   * roll cannot move one frame either way, so the handle was a dead strip that
   * swallowed the user's grab of either edge: dragging a clip's end did
   * nothing (24 Dec 2026). Without it, each edge trims its own clip.
   */
  const mediaItems = useProjectStore((s) => s.project.mediaLibrary.items);
  const seams = useMemo(() => {
    if (track.locked || (track.type !== "video" && track.type !== "audio")) return [];
    const srcDur = (id: string) => sourceDurationOf(mediaItems.find((m) => m.id === id));
    const sorted = [...mediaClips].sort((a, b) => a.startTime - b.startTime);
    const out: { left: (typeof sorted)[number]; right: (typeof sorted)[number] }[] = [];
    for (let i = 0; i + 1 < sorted.length; i++) {
      const l = sorted[i], r = sorted[i + 1];
      if (!areButted(l, r) || !canRoll(l, r)) continue;
      const d = srcDur(l.mediaId);
      const room = Math.max(clampRollDelta(1, l, r, d), -clampRollDelta(-1, l, r, d));
      if (room > 0.02) out.push({ left: l, right: r });
    }
    return out;
  }, [mediaClips, mediaItems, track.locked, track.type]);

  // Alt + drop on a clip REPLACES its take (same place, length, fades).
  const [replaceTargetId, setReplaceTargetId] = useState<string | null>(null);
  const clipAtPointer = useCallback(
    (clientX: number) => {
      const rect = laneRef.current?.getBoundingClientRect();
      if (!rect) return undefined;
      const t = (clientX - rect.left) / pixelsPerSecond;
      return mediaClips.find((c) => t >= c.startTime && t < c.startTime + c.duration);
    },
    [mediaClips, pixelsPerSecond],
  );
  const replaceTarget = mediaClips.find((c) => c.id === replaceTargetId);

  const clipsWithKeyframes = useMemo(() => {
    return track.clips.filter((clip) => clip.keyframes && clip.keyframes.length > 0);
  }, [track.clips]);

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setIsDragOver(true);
      setReplaceTargetId(e.altKey && !track.locked ? clipAtPointer(e.clientX)?.id ?? null : null);
    },
    [clipAtPointer, track.locked],
  );

  const handleDragLeave = useCallback(() => {
    setIsDragOver(false);
    setReplaceTargetId(null);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      setReplaceTargetId(null);

      // Alt held over a clip → swap its take; otherwise add a clip.
      const target = e.altKey && !track.locked ? clipAtPointer(e.clientX) : undefined;
      const place = async (mediaId: string, time: number, name?: string) => {
        if (!target) {
          onDropMedia(track.id, mediaId, time);
          if (name) toast.success("Added to timeline", name);
          return;
        }
        const res = await replaceClipTake(target.id, mediaId);
        if (res.ok) toast.success("Take replaced", name ?? "Same place, length and fades");
        else toast.error("Couldn't replace the take", res.reason);
      };

      // External OS file drop (e.g. from Windows Explorer)
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const rect = laneRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x = e.clientX - rect.left;
        const rawTime = Math.max(0, x / pixelsPerSecond);
        const snapResult = calculateSnap(
          rawTime,
          "",
          allTracks,
          playheadPosition,
          snapSettings,
          pixelsPerSecond,
        );
        const { importMedia } = useProjectStore.getState();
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
                // onDropMedia routes by MEDIA type (an image dropped on a
                // video lane lands on an image track) — same path internal
                // drags take, so both drop flavors behave identically.
                await place(newItem.id, snapResult.time, file.name);
              }
            }
          } catch (err) {
            console.error("[TrackLane] External file drop failed:", err);
          }
        }
        return;
      }

      // Internal drag from the assets panel OR the Library tab. Read the
      // payload synchronously (dataTransfer clears after the event), compute
      // the snapped drop time, THEN resolve the mediaId — a native item
      // returns immediately; a Library item is imported into the project here
      // (async) and returns its new mediaId, so it drops just like a native one.
      try {
        const rawData = e.dataTransfer.getData("application/json");
        if (!rawData) return;
        const rect = laneRef.current?.getBoundingClientRect();
        if (!rect) return;
        // The lane lives INSIDE the scrolled content, so its rect already moves
        // with the scroll: clientX - rect.left is the content x. Adding scrollX
        // again put every drop one scroll-width late (9 Oct 2026: a whoosh
        // dropped at 3:02 landed minutes away).
        const x = e.clientX - rect.left;
        const rawTime = Math.max(0, x / pixelsPerSecond);
        const snapResult = calculateSnap(
          rawTime,
          "",
          allTracks,
          playheadPosition,
          snapSettings,
          pixelsPerSecond,
        );
        // Another of their projects → a nested sequence, right here.
        const proj = await dropProjectPayload(rawData, {
          trackId: track.type === "video" || track.type === "image" ? track.id : undefined,
          startTime: snapResult.time,
        });
        if (proj.handled) {
          if (proj.error) toast.error("Couldn't add the project", proj.error);
          else toast.success("Added as a nested sequence", proj.name);
          return;
        }
        const mediaId = await resolveDroppedMediaId(rawData);
        if (mediaId) {
          await place(mediaId, snapResult.time);
        } else {
          // A drop that lands nothing must SAY so — a silent no-op is the one
          // outcome a person cannot act on (9 Oct 2026: Library drops 401'd and
          // looked like the timeline ignoring the mouse).
          const why = lastDropFailure();
          if (why) toast.error("Couldn't add to timeline", why);
        }
      } catch (err) {
        console.error("[TrackLane] Drop failed:", err);
        toast.error("Couldn't add to timeline", String((err as Error)?.message ?? err).slice(0, 160));
      }
    },
    [
      track.id,
      track.name,
      track.locked,
      clipAtPointer,
      pixelsPerSecond,
      onDropMedia,
      allTracks,
      playheadPosition,
      snapSettings,
    ],
  );

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsResizing(true);
      resizeStartY.current = e.clientY;
      resizeStartHeight.current = trackHeight;
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
    },
    [trackHeight],
  );

  useEffect(() => {
    if (!isResizing) return;

    const handleMouseMove = (e: MouseEvent) => {
      const deltaY = e.clientY - resizeStartY.current;
      const newHeight = resizeStartHeight.current + deltaY;
      onResizeTrack(track.id, newHeight);
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing, track.id, onResizeTrack]);

  return (
    <div className="relative">
      <div
        ref={laneRef}
        style={{ height: trackHeight }}
        className={`border-b border-border/50 relative transition-colors ${
          isDragOver
            ? "bg-primary/10 border-primary/30"
            : "bg-background-secondary/20"
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {mediaClips.map((clip) => (
            <ClipComponent
              key={clip.id}
              clip={clip}
              track={track}
              allTracks={allTracks}
              pixelsPerSecond={pixelsPerSecond}
              isSelected={selectedClipIds.includes(clip.id)}
              trackHeights={trackHeights}
              timelineRef={timelineRef}
              onSelect={onSelectClip}
              onMoveClip={onMoveClip}
              onSnapIndicator={onSnapIndicator}
              onTrimClip={onTrimClip}
              onTrimEnd={onTrimEnd}
            />
          ))}
        {seams.map(({ left, right }) => (
          <RollSeam key={`${left.id}|${right.id}`} left={left} right={right} pixelsPerSecond={pixelsPerSecond} onTrimClip={onTrimClip} onTrimEnd={onTrimEnd} />
        ))}
        {textClips.map((textClip) => (
          <TextClipComponent
            key={textClip.id}
            textClip={textClip}
            trackId={track.id}
            pixelsPerSecond={pixelsPerSecond}
            isSelected={selectedClipIds.includes(textClip.id)}
            onSelect={onSelectClip}
            onTrim={onTrimTextClip}
            onMoveClip={onMoveTextClip}
          />
        ))}
        {shapeClips.map((shapeClip) => (
          <ShapeClipComponent
            key={shapeClip.id}
            shapeClip={shapeClip}
            trackId={track.id}
            pixelsPerSecond={pixelsPerSecond}
            isSelected={selectedClipIds.includes(shapeClip.id)}
            onSelect={onSelectClip}
            onTrim={onTrimShapeClip}
            onMoveClip={onMoveClip}
          />
        ))}
        {isDragOver && !replaceTarget && (
          <div className="absolute inset-0 border-2 border-dashed border-primary/50 rounded pointer-events-none flex items-center justify-center">
            <span className="text-xs text-primary bg-background/80 px-2 py-1 rounded">
              Drop to add clip · hold Alt over a clip to replace it
            </span>
          </div>
        )}
        {replaceTarget && (
          <div
            data-replace-target={replaceTarget.id}
            className="absolute top-0.5 bottom-0.5 z-40 rounded-lg border-2 border-primary bg-primary/25 pointer-events-none flex items-center justify-center"
            style={{
              left: `${replaceTarget.startTime * pixelsPerSecond}px`,
              width: `${replaceTarget.duration * pixelsPerSecond}px`,
            }}
          >
            <span className="text-xs font-medium text-white bg-primary px-2 py-0.5 rounded whitespace-nowrap">
              Replace take
            </span>
          </div>
        )}
        <div
          className={`absolute bottom-0 left-0 right-0 h-1 cursor-row-resize hover:bg-primary/50 transition-colors z-10 ${
            isResizing ? "bg-primary" : ""
          }`}
          onMouseDown={handleResizeStart}
        />
      </div>
      {isExpanded && clipsWithKeyframes.length > 0 && (
        // In normal flow (not absolute) so the expanded lane pushes the
        // following tracks down instead of painting over them. Explicit
        // height keeps the header column (which adds the same
        // getKeyframeLaneHeight) pixel-aligned with this lane.
        <div
          className="overflow-hidden border-b border-border/50"
          style={{ height: getKeyframeLaneHeight(track, true) }}
        >
          {clipsWithKeyframes.map((clip) => (
            // Full-width block; KeyframeTrack anchors markers/labels at
            // offsetPx (the clip's timeline x) so they align with the clip
            // above — shifting the whole block here would double-offset and
            // push content past the scroll container's right edge.
            <div key={`keyframes-${clip.id}`} className="relative">
              <KeyframeTrack
                clip={clip}
                pixelsPerSecond={pixelsPerSecond}
                offsetPx={clip.startTime * pixelsPerSecond}
                onKeyframeSelect={onKeyframeSelect ?? (() => {})}
                onKeyframeMove={onKeyframeMove ?? (() => {})}
                onKeyframeDelete={onKeyframeDelete ?? (() => {})}
                selectedKeyframeIds={selectedKeyframeIds}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
