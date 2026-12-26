import type { PlaybackController, PlaybackEvent } from "@openreel/core";
import { useTimelineStore, type PlaybackState } from "../stores/timeline-store";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";

export interface TrackAudibility {
  trackId: string;
  isAudible: boolean;
  isMuted: boolean;
  isSolo: boolean;
}

export class PlaybackBridge {
  private playbackController: PlaybackController | null = null;
  private unsubscribeTimelineStore: (() => void) | null = null;
  private unsubscribePlaybackEvents: (() => void) | null = null;
  private initialized = false;
  private isUpdatingProject = false;

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // Get the playback controller from the engine store
    const engineState = useEngineStore.getState();

    if (!engineState.initialized) {
      throw new Error("EngineStore must be initialized before PlaybackBridge");
    }

    this.playbackController = engineState.playbackController;

    if (!this.playbackController) {
      throw new Error("PlaybackController not available in EngineStore");
    }

    // Set up the project in the playback controller
    const projectState = useProjectStore.getState();
    this.playbackController.setProject(projectState.project);

    // Subscribe to playback events from the controller
    this.setupPlaybackEventSubscriptions();

    // Subscribe to project changes to update the playback controller
    this.setupProjectSubscription();

    this.initialized = true;
  }

  /**
   * Set up subscriptions to playback events from the controller
   */
  private setupPlaybackEventSubscriptions(): void {
    if (!this.playbackController) return;

    const handlePlaybackEvent = (event: PlaybackEvent) => {
      const timelineStore = useTimelineStore.getState();

      switch (event.type) {
        case "timeupdate":
          if (!this.isUpdatingProject && !this.playbackController?.getIsScrubbing()) {
            timelineStore.setPlayheadPosition(event.time);
          }
          break;

        case "statechange":
          this.syncPlaybackState(event.state);
          break;

        case "ended":
          // Handle playback end
          timelineStore.pause();
          break;

        case "framerendered":
          // Update current frame in engine store if needed
          if (event.frame) {
            // Through the action, not setState — it closes the bitmap this
            // replaces. This path predates nested sequences and leaked the
            // same way.
            useEngineStore.getState().setCurrentFrame(event.frame);
          }
          break;
      }
    };

    // Subscribe to all playback events
    this.playbackController.addEventListener("timeupdate", handlePlaybackEvent);
    this.playbackController.addEventListener(
      "statechange",
      handlePlaybackEvent,
    );
    this.playbackController.addEventListener("ended", handlePlaybackEvent);
    this.playbackController.addEventListener(
      "framerendered",
      handlePlaybackEvent,
    );

    // Store cleanup function
    this.unsubscribePlaybackEvents = () => {
      this.playbackController?.removeEventListener(
        "timeupdate",
        handlePlaybackEvent,
      );
      this.playbackController?.removeEventListener(
        "statechange",
        handlePlaybackEvent,
      );
      this.playbackController?.removeEventListener(
        "ended",
        handlePlaybackEvent,
      );
      this.playbackController?.removeEventListener(
        "framerendered",
        handlePlaybackEvent,
      );
    };
  }

  /**
   * Set up subscription to project changes
   */
  private setupProjectSubscription(): void {
    /**
     * THE AUDIO GLITCH: DO NOT TOUCH THE SHARED AUDIO GRAPH WHILE PLAYING.
     *
     * The editor's PREVIEW drives playback and schedules sound on the one
     * realtime audio graph. This subscription used to push EVERY project
     * change into the PlaybackController while playing — `setProject` stops
     * that graph's scheduler and clears its clips, `scrubTo` seeks it, and
     * `play()` restarts it with the controller's own scheduler. So any store
     * update mid-play (a media file finishing its download, a waveform
     * healing a clip length, an agent edit, autosave bookkeeping) cut the
     * narration dead for seconds and swapped which code was scheduling sound.
     * Measured: a narration stopped 1.5 s in and stayed silent.
     *
     * While playing, the newest project is held and applied when playback
     * stops; nothing here needs it sooner (the controller only serves seeks
     * from markers and the scene navigator, which pause first).
     */
    const apply = (project: import("@openreel/core").Project) => {
      if (!this.playbackController) return;
      const timelineStore = useTimelineStore.getState();
      const currentTime = timelineStore.playheadPosition;
      this.isUpdatingProject = true;
      this.playbackController.setProject(project);
      this.isUpdatingProject = false;
      this.playbackController.scrubTo(currentTime);
      // Explicitly restore position — scrubTo may be blocked by isScrubbing
      timelineStore.setPlayheadPosition(currentTime);
    };
    let pending: import("@openreel/core").Project | null = null;
    this.unsubscribeTimelineStore = useProjectStore.subscribe(
      (state) => state.project,
      (project) => {
        if (!this.playbackController) return;
        if (useTimelineStore.getState().playbackState === "playing") {
          pending = project;
          return;
        }
        apply(project);
      },
    );
    const unsubPlayState = useTimelineStore.subscribe((s, prev) => {
      if (prev.playbackState === "playing" && s.playbackState !== "playing" && pending) {
        const p = pending;
        pending = null;
        apply(p);
      }
    });
    const unsubProject = this.unsubscribeTimelineStore;
    this.unsubscribeTimelineStore = () => { unsubProject(); unsubPlayState(); };
  }

  /**
   * Sync playback state from controller to timeline store
   * Note: Core PlaybackState includes "seeking" which maps to "paused" in UI
   */
  private syncPlaybackState(
    controllerState: "stopped" | "playing" | "paused" | "seeking",
  ): void {
    if (this.isUpdatingProject) {
      return;
    }

    if (this.playbackController?.getIsScrubbing()) {
      return;
    }

    const timelineStore = useTimelineStore.getState();
    const currentState = timelineStore.playbackState;

    // Map controller state to timeline store state
    // "seeking" is treated as "paused" in the UI
    const mappedState =
      controllerState === "seeking" ? "paused" : controllerState;

    // Only update if state actually changed
    if (currentState !== mappedState) {
      switch (mappedState) {
        case "playing":
          timelineStore.play();
          break;
        case "paused":
          timelineStore.pause();
          break;
        case "stopped":
          timelineStore.stop();
          break;
      }
    }
  }

  /**
   * Check if the bridge is fully initialized with playback controller
   */
  isReady(): boolean {
    return this.initialized && this.playbackController !== null;
  }

  /**
   * Start playback
   *
   * Start synchronized video and audio playback
   * Feature: core-ui-integration, Property 5: Playback State Transitions
   */
  async play(): Promise<void> {
    if (this.playbackController) {
      await this.playbackController.play();
    }
    useTimelineStore.getState().play();
  }

  /**
   * Pause playback
   *
   * Stop playback and display frame at current position
   * Feature: core-ui-integration, Property 5: Playback State Transitions
   */
  pause(): void {
    if (this.playbackController) {
      this.playbackController.pause();
    }
    useTimelineStore.getState().pause();
  }

  /**
   * Stop playback and reset to beginning
   *
   * Feature: core-ui-integration, Property 5: Playback State Transitions
   */
  stop(): void {
    if (this.playbackController) {
      this.playbackController.stop();
    }
    const store = useTimelineStore.getState();
    store.stop();
    store.seekToStart();
  }

  /**
   * Toggle between play and pause
   */
  async togglePlayback(): Promise<void> {
    if (this.playbackController) {
      await this.playbackController.togglePlayback();
    } else {
      useTimelineStore.getState().togglePlayback();
    }
  }

  /**
   * Seek to a specific time
   *
   * Update both video and audio positions synchronously
   * Feature: core-ui-integration, Property 7: Seek Position Synchronization
   */
  async seek(time: number): Promise<void> {
    if (this.playbackController) {
      await this.playbackController.seek(time);
    }
    useTimelineStore.getState().seekTo(time);
  }

  /**
   * Start scrubbing mode
   */
  startScrubbing(): void {
    if (this.playbackController) {
      this.playbackController.startScrubbing();
    }
    useTimelineStore
      .getState()
      .startScrubbing(useTimelineStore.getState().playheadPosition);
  }

  /**
   * Update scrub position
   */
  scrubTo(time: number): void {
    // The playhead moves NOW, before anything slow. This used to await a
    // full frame render in the controller first; a click released before
    // that render finished ended the scrub, and the late position update was
    // dropped — so clicking the ruler never moved the playhead. The Preview
    // paints from the timeline store, and nothing reads the controller's
    // frame, so the controller only needs its clock moved.
    const t = Math.max(0, time);
    const store = useTimelineStore.getState();
    if (store.isScrubbing) store.updateScrubPosition(t);
    else store.setPlayheadPosition(t);
    this.playbackController?.seekClock(t);
  }

  /**
   * End scrubbing mode
   */
  endScrubbing(): void {
    if (this.playbackController) {
      this.playbackController.endScrubbing();
    }
    useTimelineStore.getState().endScrubbing();
  }

  /**
   * Set playback rate
   */
  setPlaybackRate(rate: number): void {
    if (this.playbackController) {
      this.playbackController.setPlaybackRate(rate);
    }
    useTimelineStore.getState().setPlaybackRate(rate);
  }

  // ============================================
  // Track Mute/Solo Handling
  // Feature: core-ui-integration
  // Property 8: Track Mute Exclusion
  // Property 9: Track Solo Behavior
  // ============================================

  /**
   * Check if a track is audible based on mute/solo state
   *
   * Muted tracks excluded from audio mix
   * Solo tracks mute all non-soloed tracks
   * Feature: core-ui-integration, Property 8: Track Mute Exclusion
   * Feature: core-ui-integration, Property 9: Track Solo Behavior
   *
   * @param track - The track to check
   * @param hasSoloTracks - Whether any track in the timeline has solo enabled
   * @returns true if the track should be audible
   */
  isTrackAudible(
    track: { muted: boolean; solo: boolean },
    hasSoloTracks: boolean,
  ): boolean {
    // If track is explicitly muted, it's not audible (Requirement 2.5)
    if (track.muted) {
      return false;
    }

    // If any track has solo enabled, only soloed tracks are audible (Requirement 2.6)
    if (hasSoloTracks && !track.solo) {
      return false;
    }

    return true;
  }

  /**
   * Get the effective audibility of all tracks considering mute/solo
   *
   * Muted tracks excluded from audio mix
   * Solo tracks mute all non-soloed tracks
   * Feature: core-ui-integration, Property 8: Track Mute Exclusion
   * Feature: core-ui-integration, Property 9: Track Solo Behavior
   *
   * @param tracks - Array of tracks to evaluate
   * @returns Array of TrackAudibility objects
   */
  getTrackAudibility(
    tracks: Array<{ id: string; muted: boolean; solo: boolean }>,
  ): TrackAudibility[] {
    const hasSoloTracks = tracks.some((t) => t.solo);

    return tracks.map((track) => ({
      trackId: track.id,
      isAudible: this.isTrackAudible(track, hasSoloTracks),
      isMuted: track.muted,
      isSolo: track.solo,
    }));
  }

  /**
   * Get audible track IDs from the current project
   *
   * Handle mute/solo for audio mixing
   * Feature: core-ui-integration, Property 8, Property 9
   *
   * @returns Set of track IDs that should be included in the audio mix
   */
  getAudibleTrackIds(): Set<string> {
    const projectState = useProjectStore.getState();
    const tracks = projectState.project.timeline.tracks;

    const audibility = this.getTrackAudibility(tracks);
    const audibleIds = new Set<string>();

    for (const track of audibility) {
      if (track.isAudible) {
        audibleIds.add(track.trackId);
      }
    }

    return audibleIds;
  }

  /**
   * Check if any track has solo enabled
   *
   * @returns true if at least one track has solo enabled
   */
  hasSoloTracks(): boolean {
    const projectState = useProjectStore.getState();
    const tracks = projectState.project.timeline.tracks;
    return tracks.some((t) => t.solo);
  }

  /**
   * Get current playback state
   */
  getState(): PlaybackState {
    return useTimelineStore.getState().playbackState;
  }

  /**
   * Get current playback time
   */
  getCurrentTime(): number {
    if (this.playbackController) {
      return this.playbackController.getCurrentTime();
    }
    return useTimelineStore.getState().playheadPosition;
  }

  /**
   * Check if currently playing
   */
  isPlaying(): boolean {
    return this.playbackController?.isPlaying() ?? false;
  }

  /**
   * Check if currently scrubbing
   */
  isScrubbing(): boolean {
    return this.playbackController?.getIsScrubbing() ?? false;
  }

  /**
   * Get playback statistics
   */
  getStats() {
    return this.playbackController?.getStats() ?? null;
  }

  /**
   * Dispose of the playback bridge and clean up subscriptions
   */
  dispose(): void {
    // Unsubscribe from playback events
    if (this.unsubscribePlaybackEvents) {
      this.unsubscribePlaybackEvents();
      this.unsubscribePlaybackEvents = null;
    }

    // Unsubscribe from timeline store
    if (this.unsubscribeTimelineStore) {
      this.unsubscribeTimelineStore();
      this.unsubscribeTimelineStore = null;
    }

    this.playbackController = null;
    this.initialized = false;
  }
}

// Singleton instance
let playbackBridgeInstance: PlaybackBridge | null = null;

/**
 * Get the shared PlaybackBridge instance
 */
export function getPlaybackBridge(): PlaybackBridge {
  if (!playbackBridgeInstance) {
    playbackBridgeInstance = new PlaybackBridge();
  }
  return playbackBridgeInstance;
}

/**
 * Initialize the shared PlaybackBridge
 */
export async function initializePlaybackBridge(): Promise<PlaybackBridge> {
  const bridge = getPlaybackBridge();
  await bridge.initialize();
  return bridge;
}

/**
 * Dispose of the shared PlaybackBridge
 */
export function disposePlaybackBridge(): void {
  if (playbackBridgeInstance) {
    playbackBridgeInstance.dispose();
    playbackBridgeInstance = null;
  }
}
