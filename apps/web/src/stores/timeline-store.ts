import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";

export const ZOOM_PRESETS = {
  MIN: 10,
  DEFAULT: 50,
  MAX: 500,
} as const;

/** Width of the track-header column left of the lanes (Timeline's `w-32`). */
export const TRACK_HEADER_PX = 128;
/** Breathing room kept to the right of the content when zoomed to fit. */
const FIT_MARGIN_PX = 32;
/** Never below this, however long the film: a hard floor against divide-by-zero. */
const ABSOLUTE_MIN_ZOOM = 0.01;

/**
 * The zoom at which `duration` seconds exactly fill the visible lanes.
 * Pure, so the fit rule is testable and shared by the slider, ctrl+wheel,
 * "\" and the fit button.
 */
export function fitZoomFor(duration: number, viewportWidth: number): number {
  const lanes = Math.max(100, viewportWidth - TRACK_HEADER_PX - FIT_MARGIN_PX);
  return lanes / Math.max(0.5, duration);
}

/**
 * HOW FAR OUT YOU CAN ZOOM is derived from what is on the timeline, not fixed:
 * the furthest zoom-out always shows the WHOLE timeline (a 25-minute film, or
 * a 3-hour one), with a small margin. The fixed 10 px/s floor stopped a long
 * film at ~1.5 minutes per screen.
 */
export function minZoomFor(contentDuration: number, viewportWidth: number): number {
  return Math.max(ABSOLUTE_MIN_ZOOM, Math.min(ZOOM_PRESETS.MIN, fitZoomFor(contentDuration * 1.02, viewportWidth)));
}

export type PlaybackState = "stopped" | "playing" | "paused";

export type PreviewQuality = "full" | "half" | "third" | "quarter" | "eighth" | "sixteenth" | "auto";

export interface TimelineState {
  playheadPosition: number;
  playbackState: PlaybackState;
  playbackRate: number;
  pixelsPerSecond: number;
  scrollX: number;
  scrollY: number;
  viewportWidth: number;
  viewportHeight: number;
  trackHeight: number;
  trackHeights: Record<string, number>;
  loopEnabled: boolean;
  loopStart: number;
  loopEnd: number;
  isScrubbing: boolean;
  scrubPosition: number | null;
  expandedTracks: Set<string>;
  expandedClipKeyframes: Set<string>;
  keyframeEditMode: boolean;
  previewQuality: PreviewQuality;
  play: () => void;
  pause: () => void;
  stop: () => void;
  togglePlayback: () => void;
  setPlaybackRate: (rate: number) => void;
  setPlayheadPosition: (position: number) => void;
  seekTo: (position: number) => void;
  seekRelative: (delta: number) => void;
  seekToStart: () => void;
  seekToEnd: (duration: number) => void;
  startScrubbing: (position: number) => void;
  updateScrubPosition: (position: number) => void;
  endScrubbing: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  setZoom: (pixelsPerSecond: number) => void;
  /** Fit the given duration, or the current timeline's content when omitted. */
  zoomToFit: (duration?: number) => void;
  /** Seconds of content on the timeline being shown (master, or the open sequence). */
  contentDuration: number;
  setContentDuration: (seconds: number) => void;
  /** Current furthest zoom-out (px/s), see minZoomFor. */
  getMinZoom: () => number;
  resetZoom: () => void;
  setScrollX: (scrollX: number) => void;
  setScrollY: (scrollY: number) => void;
  scrollToPlayhead: () => void;
  setViewportDimensions: (width: number, height: number) => void;
  setTrackHeight: (height: number) => void;
  setTrackHeightById: (trackId: string, height: number) => void;
  getTrackHeight: (trackId: string) => number;
  setLoopEnabled: (enabled: boolean) => void;
  setLoopRange: (start: number, end: number) => void;
  timeToPixels: (time: number) => number;
  pixelsToTime: (pixels: number) => number;
  getVisibleTimeRange: () => { start: number; end: number };
  isTimeVisible: (time: number) => boolean;
  toggleTrackExpanded: (trackId: string) => void;
  setTrackExpanded: (trackId: string, expanded: boolean) => void;
  isTrackExpanded: (trackId: string) => boolean;
  toggleClipKeyframesExpanded: (clipId: string) => void;
  setClipKeyframesExpanded: (clipId: string, expanded: boolean) => void;
  isClipKeyframesExpanded: (clipId: string) => boolean;
  setKeyframeEditMode: (enabled: boolean) => void;
  setPreviewQuality: (quality: PreviewQuality) => void;
  getPreviewScale: () => number;
}

export const useTimelineStore = create<TimelineState>()(
  subscribeWithSelector((set, get) => ({
    playheadPosition: 0,
    playbackState: "stopped",
    playbackRate: 1.0,

    pixelsPerSecond: ZOOM_PRESETS.DEFAULT,
    contentDuration: 0,
    scrollX: 0,
    scrollY: 0,

    viewportWidth: 800,
    viewportHeight: 400,
    // Compact by default. Tall tracks pushed a 4-track project past the
    // viewport before a single clip was placed; the small size fits more of
    // the edit on screen, which is what the timeline is for. Per-track heights
    // (trackHeights) and the drag-resize handle still let any track grow.
    trackHeight: 50,
    trackHeights: {},

    loopEnabled: false,
    loopStart: 0,
    loopEnd: 0,

    isScrubbing: false,
    scrubPosition: null,

    expandedTracks: new Set<string>(),
    expandedClipKeyframes: new Set<string>(),
    keyframeEditMode: false,
    previewQuality: "auto" as PreviewQuality,

    play: () => {
      set({ playbackState: "playing" });
    },

    pause: () => {
      set({ playbackState: "paused" });
    },

    stop: () => {
      set({ playbackState: "stopped" });
    },

    togglePlayback: () => {
      const { playbackState } = get();
      if (playbackState === "playing") {
        set({ playbackState: "paused" });
      } else {
        set({ playbackState: "playing" });
      }
    },

    setPlaybackRate: (rate: number) => {
      set({ playbackRate: Math.max(0.1, Math.min(4.0, rate)) });
    },

    setPlayheadPosition: (position: number) => {
      set({ playheadPosition: Math.max(0, position) });
    },

    seekTo: (position: number) => {
      const clampedPosition = Math.max(0, position);
      set({ playheadPosition: clampedPosition });
    },

    seekRelative: (delta: number) => {
      const { playheadPosition } = get();
      const newPosition = Math.max(0, playheadPosition + delta);
      set({ playheadPosition: newPosition });
    },

    seekToStart: () => {
      set({ playheadPosition: 0 });
    },

    seekToEnd: (duration: number) => {
      set({ playheadPosition: duration });
    },

    startScrubbing: (position: number) => {
      set({
        isScrubbing: true,
        scrubPosition: position,
        playheadPosition: position,
      });
    },

    updateScrubPosition: (position: number) => {
      const { isScrubbing } = get();
      if (isScrubbing) {
        const clampedPosition = Math.max(0, position);
        set({
          scrubPosition: clampedPosition,
          playheadPosition: clampedPosition,
        });
      }
    },

    endScrubbing: () => {
      const { scrubPosition } = get();
      set({
        isScrubbing: false,
        scrubPosition: null,
        playheadPosition: scrubPosition ?? get().playheadPosition,
      });
    },

    zoomIn: () => {
      const { pixelsPerSecond } = get();
      // Scale zoom by 1.5x but never exceed max to prevent performance issues at extreme zoom
      const newZoom = Math.min(pixelsPerSecond * 1.5, ZOOM_PRESETS.MAX);
      set({ pixelsPerSecond: newZoom });
    },

    zoomOut: () => {
      const { pixelsPerSecond } = get();
      // Scale zoom down by 1.5x but never go below min to prevent blur at extreme zoom out
      const newZoom = Math.max(pixelsPerSecond / 1.5, get().getMinZoom());
      set({ pixelsPerSecond: newZoom });
    },

    setZoom: (pixelsPerSecond: number) => {
      // Clamp zoom to valid range to ensure consistent rendering and prevent sub-pixel issues
      const clampedZoom = Math.max(
        get().getMinZoom(),
        Math.min(ZOOM_PRESETS.MAX, pixelsPerSecond),
      );
      set({ pixelsPerSecond: clampedZoom });
    },

    zoomToFit: (durationIn?: number) => {
      const { viewportWidth, contentDuration } = get();
      const duration = durationIn ?? contentDuration;
      if (duration > 0) {
        // The lanes exactly hold the duration (headers and a margin excluded).
        // No fixed floor: a long film must still fit.
        const newZoom = Math.max(
          ABSOLUTE_MIN_ZOOM,
          Math.min(ZOOM_PRESETS.MAX, fitZoomFor(duration, viewportWidth)),
        );
        set({
          pixelsPerSecond: newZoom,
          scrollX: 0, // Reset scroll to show beginning of timeline
        });
      }
    },

    setContentDuration: (seconds: number) => {
      if (Math.abs(seconds - get().contentDuration) < 1e-6) return;
      set({ contentDuration: Math.max(0, seconds) });
    },

    getMinZoom: () => {
      const { contentDuration, viewportWidth } = get();
      return minZoomFor(contentDuration, viewportWidth);
    },

    resetZoom: () => {
      set({
        pixelsPerSecond: ZOOM_PRESETS.DEFAULT,
        scrollX: 0,
      });
    },

    setScrollX: (scrollX: number) => {
      set({ scrollX: Math.max(0, scrollX) });
    },

    setScrollY: (scrollY: number) => {
      set({ scrollY: Math.max(0, scrollY) });
    },

    scrollToPlayhead: () => {
      const { playheadPosition, pixelsPerSecond, viewportWidth, scrollX } =
        get();
      // Convert playhead time to pixel position using current zoom level
      const playheadPixels = playheadPosition * pixelsPerSecond;

      // Only scroll if playhead is outside visible viewport range
      // Check: playheadPixels < scrollX (left boundary) OR playheadPixels > scrollX + viewportWidth (right boundary)
      if (
        playheadPixels < scrollX ||
        playheadPixels > scrollX + viewportWidth
      ) {
        // Center playhead in viewport by placing it at 50% width from left edge
        const newScrollX = Math.max(0, playheadPixels - viewportWidth / 2);
        set({ scrollX: newScrollX });
      }
    },

    setViewportDimensions: (width: number, height: number) => {
      set({
        viewportWidth: width,
        viewportHeight: height,
      });
    },

    setTrackHeight: (height: number) => {
      // Update default track height within valid bounds (40px min for usability, 200px max for space)
      set({ trackHeight: Math.max(40, Math.min(200, height)) });
    },

    setTrackHeightById: (trackId: string, height: number) => {
      // Clamp individual track height to prevent extreme values affecting layout calculations
      const clampedHeight = Math.max(40, Math.min(200, height));
      // Use spread operator on trackHeights Map to trigger reactivity in Zustand
      set((state) => ({
        trackHeights: { ...state.trackHeights, [trackId]: clampedHeight },
      }));
    },

    getTrackHeight: (trackId: string) => {
      const { trackHeights, trackHeight } = get();
      // Fallback to default trackHeight if track-specific height not set (nullish coalescing)
      return trackHeights[trackId] ?? trackHeight;
    },

    setLoopEnabled: (enabled: boolean) => {
      set({ loopEnabled: enabled });
    },

    setLoopRange: (start: number, end: number) => {
      if (start < end) {
        set({
          loopStart: Math.max(0, start),
          loopEnd: end,
        });
      }
    },

    timeToPixels: (time: number) => {
      const { pixelsPerSecond } = get();
      // Convert seconds to pixel distance: pixels = time * pixels_per_second
      return time * pixelsPerSecond;
    },

    pixelsToTime: (pixels: number) => {
      const { pixelsPerSecond } = get();
      // Convert pixel distance to seconds: time = pixels / pixels_per_second
      return pixels / pixelsPerSecond;
    },

    getVisibleTimeRange: () => {
      const { scrollX, viewportWidth, pixelsPerSecond } = get();
      // Calculate which time span is visible in the current viewport
      // start: leftmost pixel (scrollX) converted to time
      // end: rightmost pixel (scrollX + viewportWidth) converted to time
      return {
        start: scrollX / pixelsPerSecond,
        end: (scrollX + viewportWidth) / pixelsPerSecond,
      };
    },

    isTimeVisible: (time: number) => {
      const { start, end } = get().getVisibleTimeRange();
      return time >= start && time <= end;
    },

    toggleTrackExpanded: (trackId: string) => {
      set((state) => {
        const newSet = new Set(state.expandedTracks);
        if (newSet.has(trackId)) {
          newSet.delete(trackId);
        } else {
          newSet.add(trackId);
        }
        return { expandedTracks: newSet };
      });
    },

    setTrackExpanded: (trackId: string, expanded: boolean) => {
      set((state) => {
        const newSet = new Set(state.expandedTracks);
        if (expanded) {
          newSet.add(trackId);
        } else {
          newSet.delete(trackId);
        }
        return { expandedTracks: newSet };
      });
    },

    isTrackExpanded: (trackId: string) => {
      return get().expandedTracks.has(trackId);
    },

    toggleClipKeyframesExpanded: (clipId: string) => {
      set((state) => {
        const newSet = new Set(state.expandedClipKeyframes);
        if (newSet.has(clipId)) {
          newSet.delete(clipId);
        } else {
          newSet.add(clipId);
        }
        return { expandedClipKeyframes: newSet };
      });
    },

    setClipKeyframesExpanded: (clipId: string, expanded: boolean) => {
      set((state) => {
        const newSet = new Set(state.expandedClipKeyframes);
        if (expanded) {
          newSet.add(clipId);
        } else {
          newSet.delete(clipId);
        }
        return { expandedClipKeyframes: newSet };
      });
    },

    isClipKeyframesExpanded: (clipId: string) => {
      return get().expandedClipKeyframes.has(clipId);
    },

    setKeyframeEditMode: (enabled: boolean) => {
      set({ keyframeEditMode: enabled });
    },

    setPreviewQuality: (quality: PreviewQuality) => {
      set({ previewQuality: quality });
    },

    getPreviewScale: () => {
      const { previewQuality } = get();
      switch (previewQuality) {
        case "full":      return 1;
        case "half":      return 0.5;
        case "third":     return 1 / 3;
        case "quarter":   return 0.25;
        case "eighth":    return 0.125;
        case "sixteenth": return 0.0625;
        case "auto":      return 0.5;
        default:          return 1;
      }
    },
  })),
);
