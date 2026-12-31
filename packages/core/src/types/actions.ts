import type { ProjectSettings } from "./project";
import type {
  Transform,
  EasingType,
  SubtitleStyle,
  AutomationPoint,
} from "./timeline";
import type { TransitionType } from "./effects";
export interface Action {
  readonly type: string;
  readonly id: string;
  readonly timestamp: number;
  readonly params: Record<string, unknown>;
}

// Action result returned after execution
export interface ActionResult {
  readonly success: boolean;
  readonly error?: ActionError;
  readonly warnings?: string[];
  readonly actionId?: string;
}

// Error codes for action validation and execution
export type ActionErrorCode =
  | "INVALID_PARAMS" // Missing or malformed parameters
  | "CLIP_NOT_FOUND" // Referenced clip doesn't exist
  | "TRACK_NOT_FOUND" // Referenced track doesn't exist
  | "TRACK_LOCKED" // Attempting to modify locked track
  | "INCOMPATIBLE_TYPE" // e.g., video clip on audio track
  | "OVERLAP_DETECTED" // Clip placement would cause overlap
  | "INSUFFICIENT_HANDLES" // Not enough frames for transition
  | "MEDIA_NOT_FOUND" // Referenced media doesn't exist
  | "UNSUPPORTED_FORMAT" // Media format not supported
  | "STORAGE_FULL" // IndexedDB quota exceeded
  | "DECODE_ERROR" // Failed to decode media
  | "EXPORT_ERROR" // Failed during export
  | "INVALID_TIME_RANGE"
  | "OUT_OF_BOUNDS" // Time or position outside valid range
  | "CIRCULAR_REFERENCE" // Nested sequence references itself
  | "EFFECT_NOT_FOUND" // Referenced effect doesn't exist
  | "KEYFRAME_CONFLICT"; // Keyframe already exists at time

// Action error with detailed information
export interface ActionError {
  readonly code: ActionErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly suggestion?: string; // User-friendly recovery suggestion
}

// Validation result for action parameters
export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: ValidationError[];
}

// Validation error for specific parameter
export interface ValidationError {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

// Project actions
export type ProjectAction =
  | {
      type: "project/create";
      params: { name: string; settings: ProjectSettings };
    }
  | { type: "project/updateSettings"; params: Partial<ProjectSettings> }
  | { type: "project/rename"; params: { name: string } };

// Media actions
export type MediaAction =
  | { type: "media/import"; params: { file: File } }
  | { type: "media/delete"; params: { mediaId: string } }
  | { type: "media/rename"; params: { mediaId: string; name: string } };

// Track actions
export type TrackAction =
  | {
      type: "track/add";
      params: {
        trackType: "video" | "audio" | "image" | "text" | "graphics";
        position?: number;
        /** Pre-assigned track ID. When omitted, the executor generates one. */
        trackId?: string;
      };
    }
  | { type: "track/remove"; params: { trackId: string } }
  /** `overGraphics` is for undo: the picture tracks that covered graphics before the move. */
  | { type: "track/reorder"; params: { trackId: string; newPosition: number; overGraphics?: string[] } }
  | { type: "track/lock"; params: { trackId: string; locked: boolean } }
  | { type: "track/hide"; params: { trackId: string; hidden: boolean } }
  | { type: "track/mute"; params: { trackId: string; muted: boolean } }
  | { type: "track/solo"; params: { trackId: string; solo: boolean } }
  | { type: "track/volume"; params: { trackId: string; volume: number } }
  | { type: "track/pan"; params: { trackId: string; pan: number } };

// Clip actions
export type ClipAction =
  | {
      type: "clip/add";
      params: { trackId: string; mediaId: string; startTime: number };
    }
  | { type: "clip/remove"; params: { clipId: string } }
  | {
      type: "clip/move";
      params: { clipId: string; startTime: number; trackId?: string };
    }
  | {
      type: "clip/trim";
      params: { clipId: string; inPoint?: number; outPoint?: number };
    }
  | { type: "clip/split"; params: { clipId: string; time: number } }
  | { type: "clip/rippleDelete"; params: { clipId: string } }
  /**
   * Swap the media a clip plays, in place: same clip id, track and startTime,
   * every effect/transform/volume kept. This is how a regenerated or alternate
   * take goes on the timeline — never remove + add, which loses the clip's id
   * and with it everything that refers to it (linked captions, edits).
   */
  | {
      type: "clip/replaceMedia";
      params: { clipId: string; mediaId: string; inPoint: number; outPoint: number };
    };

// Effect actions
export type EffectAction =
  | {
      type: "effect/add";
      params: {
        clipId: string;
        effectType: string;
        params?: Record<string, unknown>;
      };
    }
  | { type: "effect/remove"; params: { clipId: string; effectId: string } }
  | {
      type: "effect/update";
      params: {
        clipId: string;
        effectId: string;
        params: Record<string, unknown>;
      };
    }
  | {
      type: "effect/reorder";
      params: { clipId: string; effectId: string; newIndex: number };
    };
export type TransformAction = {
  type: "transform/update";
  params: { clipId: string; transform: Partial<Transform> };
};

// Keyframe actions
export type KeyframeAction =
  | {
      type: "keyframe/add";
      params: {
        clipId: string;
        property: string;
        time: number;
        value: unknown;
      };
    }
  | {
      type: "keyframe/remove";
      params: { clipId: string; property: string; time: number };
    }
  | {
      type: "keyframe/update";
      params: {
        clipId: string;
        property: string;
        time: number;
        value?: unknown;
        easing?: EasingType;
      };
    };

// Transition actions
export type TransitionAction =
  | {
      type: "transition/add";
      params: {
        clipAId: string;
        clipBId: string;
        transitionType: TransitionType;
        duration: number;
        params?: Record<string, unknown>;
      };
    }
  | { type: "transition/remove"; params: { transitionId: string } }
  | {
      type: "transition/update";
      params: {
        transitionId: string;
        duration?: number;
        params?: Record<string, unknown>;
      };
    };

// Audio actions
export type AudioAction =
  | { type: "audio/setVolume"; params: { clipId: string; volume: number } }
  | { type: "audio/setMuted"; params: { clipId: string; muted: boolean } }
  | {
      type: "audio/setFade";
      params: { clipId: string; fadeIn?: number; fadeOut?: number };
    }
  | {
      type: "audio/addAutomation";
      params: { clipId: string; points: AutomationPoint[] };
    };

// Subtitle actions
export type SubtitleAction =
  | { type: "subtitle/import"; params: { srtContent: string } }
  | {
      type: "subtitle/add";
      params: { text: string; startTime: number; endTime: number };
    }
  | {
      type: "subtitle/update";
      params: {
        subtitleId: string;
        text?: string;
        startTime?: number;
        endTime?: number;
      };
    }
  | { type: "subtitle/remove"; params: { subtitleId: string } }
  | { type: "subtitle/setStyle"; params: { style: SubtitleStyle } };

// Text-clip actions — caption / title overlays live in the TitleEngine
// (Map<id, TextClip>), not in timeline.tracks. They were previously
// mutated directly via titleEngine.updateTextClip() which bypassed
// ActionHistory entirely, so caption edits couldn't be undone and the
// chat's revert-on-edit-and-resend couldn't roll them back. These
// actions route every text-clip mutation through ActionExecutor so
// the editor's native undo/redo (and the named-snapshot revert via
// undoStack walk) covers captions too.
//
// `previous` is set by the project-store wrapper from the current
// engine state BEFORE the action runs — InverseActionGenerator reads
// it to produce the symmetric undo. Without it the executor would
// have to round-trip through the engine for every inverse, which is
// both slower and a layering violation.
export type TextClipAction =
  | {
      type: "text/add";
      params: {
        textClip: import("../text/types").TextClip;
      };
    }
  | {
      type: "text/remove";
      params: {
        clipId: string;
        previous?: import("../text/types").TextClip; // captured for inverse
      };
    }
  | {
      type: "text/update";
      params: {
        clipId: string;
        updates: {
          text?: string;
          startTime?: number;
          duration?: number;
          style?: Partial<import("../text/types").TextStyle>;
          transform?: Partial<Transform>;
          animation?: import("../text/types").TextAnimation;
        };
        previous?: {
          text?: string;
          startTime?: number;
          duration?: number;
          style?: Partial<import("../text/types").TextStyle>;
          transform?: Partial<Transform>;
          animation?: import("../text/types").TextAnimation;
        };
      };
    };

// Generic before/after clip-state patch. The agent's inspector-tool applies
// (emphasis animation, transitions, transforms, keyframes, text style, …)
// mutate clips through direct store setters that never route through the
// executor, so they were invisible to undo/redo. This action carries FULL
// clip objects; applying it replaces the clip's state wholesale. The pusher
// constructs the inverse itself (same type, before/after swapped) — no
// InverseActionGenerator support required.
export type ClipStateAction = {
  type: "clip/applyState";
  params: {
    /** Human label for the History panel (e.g. "Apply emphasis-animation"). */
    label?: string;
    /** Timeline media clips: full clip objects to install, keyed by id. */
    clips?: Array<{ clipId: string; state: Record<string, unknown> }>;
    /** Title-engine text clips: full text-clip objects, keyed by id. Null = no such title.
     *  `made`: the other side has no such title, so this side puts it there. Without it
     *  the state is for a title that is there: histories saved before a title's delete
     *  could be undone still hold edits of deleted ones, and must not bring them back. */
    textClips?: Array<{ clipId: string; state: Record<string, unknown> | null; made?: boolean }>;
    /** What the app keeps for a clip outside the clip itself (effect chain,
     *  retiming). Handed back through `ActionExecutorOptions.applyEngineState`. */
    engines?: Array<{ clipId: string; state: ClipEngineState }>;
    /** What belongs to the timeline and to no clip. */
    timeline?: TimelineMetaState;
  };
};

/** Null = the engine held nothing for the clip. */
export interface ClipEngineState {
  effects: Record<string, unknown> | null;
  speed: Record<string, unknown> | null;
  /** The whole clip, for a shape, SVG or sticker: those live in the graphics
   *  engine alone. Absent for every other kind. */
  graphic?: Record<string, unknown> | null;
}

/** Only what is given is put back. */
export interface TimelineMetaState {
  markers?: import("./timeline").Marker[];
  beats?: Pick<import("./timeline").Timeline, "beatMarkers" | "beatAnalysis">;
  trackNames?: Array<{ trackId: string; name: string; role?: import("./timeline").Track["role"] }>;
}

export type TimelineAction =
  | ProjectAction
  | MediaAction
  | TrackAction
  | ClipAction
  | EffectAction
  | TransformAction
  | KeyframeAction
  | TransitionAction
  | AudioAction
  | SubtitleAction
  | TextClipAction
  | ClipStateAction;
