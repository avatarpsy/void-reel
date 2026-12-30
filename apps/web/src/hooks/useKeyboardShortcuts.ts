import { useEffect, useCallback, useState } from "react";
import {
  keyboardShortcuts,
  type ShortcutHandler,
} from "../services/keyboard-shortcuts";
import { useProjectStore } from "../stores/project-store";
import { deleteGraphic } from "../services/clip-engine-state";
import { useUIStore } from "../stores/ui-store";
import { useTimelineStore } from "../stores/timeline-store";

export function useKeyboardShortcuts() {
  const [showShortcutsOverlay, setShowShortcutsOverlay] = useState(false);

  const {
    undo,
    redo,
    splitClip,
    removeClip,
    rippleDeleteClip,
    copyClips,
    pasteClips,
    duplicateClip,
    getClip,
    getTextClip,
    deleteTextClip,
    project,
    addMarker,
  } = useProjectStore();

  const { getSelectedClipIds, clearSelection, toggleSnap, select } =
    useUIStore();
  const {
    togglePlayback,
    seekRelative,
    seekTo,
    playheadPosition,
    zoomIn,
    zoomOut,
    zoomToFit,
  } = useTimelineStore();

  const handlePlayPause = useCallback(() => {
    togglePlayback();
  }, [togglePlayback]);

  const handleFrameBack = useCallback(() => {
    seekRelative(-1 / 30);
  }, [seekRelative]);

  const handleFrameForward = useCallback(() => {
    seekRelative(1 / 30);
  }, [seekRelative]);

  const handleSecondBack = useCallback(() => {
    seekRelative(-1);
  }, [seekRelative]);

  const handleSecondForward = useCallback(() => {
    seekRelative(1);
  }, [seekRelative]);

  const handleJump5Back = useCallback(() => {
    seekRelative(-5);
  }, [seekRelative]);

  const handleJump5Forward = useCallback(() => {
    seekRelative(5);
  }, [seekRelative]);

  const handleGoToStart = useCallback(() => {
    seekTo(0);
  }, [seekTo]);

  const handleGoToEnd = useCallback(() => {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    seekTo(maxEnd);
  }, [seekTo, project.timeline.tracks]);

  const handlePrevClip = useCallback(() => {
    const currentTime = playheadPosition;
    let prevEdge = 0;

    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const endTime = clip.startTime + clip.duration;
        if (clip.startTime < currentTime - 0.001 && clip.startTime > prevEdge) {
          prevEdge = clip.startTime;
        }
        if (endTime < currentTime - 0.001 && endTime > prevEdge) {
          prevEdge = endTime;
        }
      }
    }

    seekTo(prevEdge);
  }, [seekTo, project.timeline.tracks, playheadPosition]);

  const handleNextClip = useCallback(() => {
    const currentTime = playheadPosition;
    let nextEdge = Infinity;

    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const endTime = clip.startTime + clip.duration;
        if (clip.startTime > currentTime + 0.001 && clip.startTime < nextEdge) {
          nextEdge = clip.startTime;
        }
        if (endTime > currentTime + 0.001 && endTime < nextEdge) {
          nextEdge = endTime;
        }
      }
    }

    if (nextEdge !== Infinity) {
      seekTo(nextEdge);
    }
  }, [seekTo, project.timeline.tracks, playheadPosition]);

  const handleUndo = useCallback(() => {
    undo();
  }, [undo]);

  const handleRedo = useCallback(() => {
    redo();
  }, [redo]);

  const handleCopy = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length > 0) {
      copyClips(selectedIds);
    }
  }, [getSelectedClipIds, copyClips]);

  const handleCut = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length > 0) {
      copyClips(selectedIds);
      selectedIds.forEach((id) => removeClip(id));
    }
  }, [getSelectedClipIds, copyClips, removeClip]);

  const handlePaste = useCallback(() => {
    const currentTime = playheadPosition;
    const firstTrack = project.timeline.tracks[0];
    if (firstTrack) {
      pasteClips(firstTrack.id, currentTime);
    }
  }, [pasteClips, playheadPosition, project.timeline.tracks]);

  const handleDuplicate = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      duplicateClip(selectedIds[0]);
    }
  }, [getSelectedClipIds, duplicateClip]);

  const handleDelete = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    selectedIds.forEach((id) => {
      // Captions are text clips that live in the title engine, NOT in
      // timeline.tracks[].clips — removeClip is a silent no-op for them, which
      // is why pressing Delete on a caption did nothing.
      if (getTextClip(id)) {
        deleteTextClip(id);
      } else if (!deleteGraphic(id)) {
        removeClip(id);
      }
    });
    clearSelection();
  }, [getSelectedClipIds, removeClip, getTextClip, deleteTextClip, clearSelection]);

  const handleRippleDelete = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    selectedIds.forEach((id) => {
      // Text/caption clips have no ripple semantics on a text track — just
      // delete them (mirrors handleDelete) instead of a no-op rippleDeleteClip.
      if (getTextClip(id)) {
        deleteTextClip(id);
      } else if (!deleteGraphic(id)) {
        rippleDeleteClip(id);
      }
    });
    clearSelection();
  }, [
    getSelectedClipIds,
    rippleDeleteClip,
    getTextClip,
    deleteTextClip,
    clearSelection,
  ]);

  const handleSplit = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      const clip = getClip(selectedIds[0]);
      if (
        clip &&
        currentTime > clip.startTime &&
        currentTime < clip.startTime + clip.duration
      ) {
        splitClip(selectedIds[0], currentTime);
      }
    }
  }, [getSelectedClipIds, playheadPosition, getClip, splitClip]);

  const handleTrimStart = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      useProjectStore
        .getState()
        .trimToPlayhead(selectedIds[0], currentTime, true);
    }
  }, [getSelectedClipIds, playheadPosition]);

  const handleTrimEnd = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      useProjectStore
        .getState()
        .trimToPlayhead(selectedIds[0], currentTime, false);
    }
  }, [getSelectedClipIds, playheadPosition]);

  const handleSelectAll = useCallback(() => {
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        select({ id: clip.id, type: "clip" });
      }
    }
  }, [select, project.timeline.tracks]);

  const handleDeselect = useCallback(() => {
    clearSelection();
  }, [clearSelection]);

  const handleToggleSnap = useCallback(() => {
    toggleSnap();
  }, [toggleSnap]);

  const handleZoomIn = useCallback(() => {
    zoomIn();
  }, [zoomIn]);

  const handleZoomOut = useCallback(() => {
    zoomOut();
  }, [zoomOut]);

  const handleFitTimeline = useCallback(() => {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    // The timeline on screen: the master, or the open sequence's own tracks.
    zoomToFit(maxEnd || 60);
  }, [zoomToFit, project.timeline.tracks]);

  const handleShowShortcuts = useCallback(() => {
    setShowShortcutsOverlay(true);
  }, []);

  /** Tab — collapse both docked columns, or bring them back. See
   *  `view.togglePanels` in keyboard-shortcuts.ts for why it lives there. */
  const handleTogglePanels = useCallback(() => {
    useUIStore.getState().toggleAllPanels();
  }, []);

  const handleSave = useCallback(() => {}, []);

  const handleExport = useCallback(() => {}, []);

  /**
   * T: a title at the playhead, the same clip the Text tab's "Add Title"
   * makes. Goes on the first plain text track with room there (never the
   * captions track), else on a new text track. Was an empty stub, so the
   * shortcut listed in the help did nothing (24 Dec 2026). Undo removes it.
   */
  const handleAddText = useCallback(async () => {
    const at = Math.max(0, useTimelineStore.getState().playheadPosition);
    const LEN = 5;
    const state = useProjectStore.getState();
    const textClips = state.project.textClips ?? [];
    const free = (trackId: string) =>
      !textClips.some((c) => c.trackId === trackId && c.startTime < at + LEN && c.startTime + c.duration > at);
    let track = state.project.timeline.tracks.find(
      (t) => t.type === "text" && !/caption/i.test(`${t.id} ${t.name ?? ""}`) && !t.locked && free(t.id),
    );
    if (!track) {
      const before = new Set(state.project.timeline.tracks.map((t) => t.id));
      await state.addTrack("text", 0);
      track = useProjectStore.getState().project.timeline.tracks.find((t) => t.type === "text" && !before.has(t.id));
    }
    if (track) useProjectStore.getState().createTextClip(track.id, at, "New Title");
  }, []);

  const handleAddMarker = useCallback(() => {
    const currentTime = playheadPosition;
    const markerCount = project.timeline.markers.length;
    addMarker(currentTime, `Marker ${markerCount + 1}`, "#3b82f6");
  }, [playheadPosition, project.timeline.markers.length, addMarker]);

  useEffect(() => {
    keyboardShortcuts.startListening();
    return () => {
      keyboardShortcuts.stopListening();
    };
  }, []);

  useEffect(() => {
    const handlers: Array<[string, ShortcutHandler]> = [
      ["playback.playPause", handlePlayPause],
      ["playback.frameBack", handleFrameBack],
      ["playback.frameForward", handleFrameForward],
      ["playback.secondBack", handleSecondBack],
      ["playback.secondForward", handleSecondForward],
      ["playback.jump5Back", handleJump5Back],
      ["playback.jump5Forward", handleJump5Forward],
      ["playback.goToStart", handleGoToStart],
      ["playback.goToEnd", handleGoToEnd],
      ["playback.prevClip", handlePrevClip],
      ["playback.nextClip", handleNextClip],
      ["editing.undo", handleUndo],
      ["editing.redo", handleRedo],
      ["editing.cut", handleCut],
      ["editing.copy", handleCopy],
      ["editing.paste", handlePaste],
      ["editing.duplicate", handleDuplicate],
      ["editing.delete", handleDelete],
      ["editing.rippleDelete", handleRippleDelete],
      ["editing.split", handleSplit],
      ["editing.trimStart", handleTrimStart],
      ["editing.trimEnd", handleTrimEnd],
      ["selection.selectAll", handleSelectAll],
      ["selection.deselect", handleDeselect],
      ["timeline.toggleSnap", handleToggleSnap],
      ["timeline.zoomIn", handleZoomIn],
      ["timeline.zoomOut", handleZoomOut],
      ["timeline.fitTimeline", handleFitTimeline],
      ["view.showShortcuts", handleShowShortcuts],
      ["view.togglePanels", handleTogglePanels],
      ["file.save", handleSave],
      ["file.export", handleExport],
      ["tools.addText", handleAddText],
      ["tools.addMarker", handleAddMarker],
    ];

    const unsubscribes = handlers.map(([action, handler]) =>
      keyboardShortcuts.registerHandler(action, handler),
    );

    return () => {
      unsubscribes.forEach((unsub) => unsub());
    };
  }, [
    handlePlayPause,
    handleFrameBack,
    handleFrameForward,
    handleSecondBack,
    handleSecondForward,
    handleJump5Back,
    handleJump5Forward,
    handleGoToStart,
    handleGoToEnd,
    handlePrevClip,
    handleNextClip,
    handleUndo,
    handleRedo,
    handleCut,
    handleCopy,
    handlePaste,
    handleDuplicate,
    handleDelete,
    handleRippleDelete,
    handleSplit,
    handleTrimStart,
    handleTrimEnd,
    handleSelectAll,
    handleDeselect,
    handleToggleSnap,
    handleZoomIn,
    handleZoomOut,
    handleFitTimeline,
    handleShowShortcuts,
    handleTogglePanels,
    handleSave,
    handleExport,
    handleAddText,
    handleAddMarker,
  ]);

  return {
    showShortcutsOverlay,
    setShowShortcutsOverlay,
  };
}
