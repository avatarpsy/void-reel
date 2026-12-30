import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type {
  ClipEngineState,
  Project,
  ProjectSettings,
  MediaItem,
  Track,
  Clip,
  Action,
  ActionResult,
  TextClip,
  TextStyle,
  TextAnimation,
  CaptionAnimationStyle,
  TextAnimationPreset,
  TextAnimationParams,
  ShapeClip,
  ShapeType,
  ShapeStyle,
  SVGClip,
  StickerClip,
  PhotoProject,
  CreateLayerOptions,
  PhotoBlendMode,
  Effect,
  Keyframe,
  Transform,
} from "@openreel/core";
import {
  ActionExecutor,
  ActionHistory,
  SUBTITLE_STYLE_PRESETS,
  exportSRT,
  getSpeedEngine,
  parseSRT,
  textAnimationEngine,
  openSequenceView,
  foldSequenceView,
  nestClips,
  OWNS_OVERLAYS,
  sequenceFromProject,
  compoundInstanceClip,
  type SequenceFrame,
  type SequenceOverlays,
} from "@openreel/core";
import { v4 as uuidv4 } from "uuid";
import type {
  VideoEffect,
  VideoEffectType,
  ColorGradingSettings,
} from "../bridges/effects-bridge";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { getBeatSyncBridge } from "../bridges/beat-sync-bridge";
import {
  autoSaveManager,
  initializeAutoSave,
  type AutoSaveMetadata,
} from "../services/auto-save";
import { allGraphicClips, applyClipEngineState, asUndoStep, captureClipEngineState } from "../services/clip-engine-state";
import { useEngineStore } from "./engine-store";
import { useTimelineStore } from "./timeline-store";
import { useUIStore } from "./ui-store";
import { getMediaBridge, initializeMediaBridge } from "../bridges/media-bridge";
import {
  createEmptyProject,
  calculateTimelineDuration,
  type ClipHistoryEntry,
} from "./project/index";
import {
  saveMediaBlob,
  deleteMediaBlob,
  loadProjectMedia,
  loadFileHandle,
  loadDirectoryHandle,
} from "../services/media-storage";
import { restoreMediaItem } from "../utils/media-recovery";
import { planSceneSlotHeal } from "../services/scene-slot-heal";
import { collectFolder, buildRelinkPlan, type RelinkableItem } from "../services/media-relink";
import { projectManager } from "../services/project-manager";

/** Repair known legacy persisted shapes for cloud AND local recovery. */
function normalizeSavedEditorProject(project: Project): Project {
  // Text lives outside track.clips. Old additive imports dropped the
  // empty caption track, making saved captions invisible in the export.
  if (project.textClips?.some(clip => clip.trackId === "track-captions")
    && !project.timeline.tracks.some(track => track.id === "track-captions")
    && !project.deletedTracks?.some(track => track.id === "track-captions")) {
    project = { ...project, timeline: { ...project.timeline, tracks: [{
      id: "track-captions", type: "text", name: "Captions", clips: [],
      transitions: [], locked: false, hidden: false, muted: false, solo: false,
    }, ...project.timeline.tracks] } };
  }
  // Older inspector rollback code accidentally persisted its targeting
  // wrapper instead of the native clip. Recover only that exact shape.
  project = {
    ...project,
    timeline: {
      ...project.timeline,
      tracks: project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => {
          let restored = clip as any;
          for (let depth = 0; depth < 8 && !Number.isFinite(restored.duration); depth++) {
            if (!restored.raw || restored.raw.id !== clip.id || !restored.kind) break;
            const { raw, kind: _wrapperKind, ...edits } = restored;
            restored = { ...raw, ...edits };
          }
          return typeof restored.mediaId === "string"
            && Number.isFinite(restored.startTime) && Number.isFinite(restored.duration)
            ? restored : clip;
        }),
      })),
    },
  };
  return project;
}

/**
 * ProjectState - Complete state interface for project management
 *
 * Provides comprehensive API for:
 * - Project CRUD operations
 * - Media library management
 * - Track and clip manipulation
 * - Text clip and animation handling
 * - Graphics (shapes, SVG, stickers) management
 * - Video and audio effects
 * - Subtitle handling
 * - Photo editing
 * - Undo/redo functionality
 *
 * All async methods return ActionResult with success status and error details.
 */
export interface ProjectState {
  // Project data
  project: Project;

  // Photo projects
  photoProjects: Map<string, PhotoProject>;

  // Action system
  actionExecutor: ActionExecutor;
  actionHistory: ActionHistory;

  // Clip history for graphics/text clips (outside main timeline)
  clipUndoStack: ClipHistoryEntry[];
  clipRedoStack: ClipHistoryEntry[];

  // Loading state
  isLoading: boolean;
  error: string | null;

  createNewProject: (
    name?: string,
    settings?: Partial<ProjectSettings>,
  ) => void;
  loadProject: (project: Project) => void;
  renameProject: (name: string) => Promise<ActionResult>;
  updateSettings: (settings: Partial<ProjectSettings>) => Promise<ActionResult>;

  // Media library actions
  importMedia: (file: File) => Promise<ActionResult>;
  deleteMedia: (mediaId: string) => Promise<ActionResult>;
  replaceMediaAsset: (mediaId: string, file: File, sourceFolder?: string) => Promise<ActionResult>;
  renameMedia: (mediaId: string, name: string) => Promise<ActionResult>;
  getMediaItem: (mediaId: string) => MediaItem | undefined;
  /** Patch lazily-generated waveform peaks onto a media item. Runtime
   *  only — the serializer strips waveformData, so this drives timeline
   *  rendering without persisting peaks into the project blob, and must
   *  NOT bump modifiedAt (no autosave churn). */
  setMediaWaveform: (mediaId: string, peaks: Float32Array) => void;
  /** Attach lazily-generated filmstrip thumbnails (runtime-only patch). */
  setMediaFilmstrip: (mediaId: string, thumbs: import("@openreel/core").FilmstripThumbnail[]) => void;
  /** Cache resolved bytes onto a media item (runtime-only patch). */
  setMediaBlob: (mediaId: string, blob: Blob) => void;
  /** Correct a media item's recorded duration (and extend a full-take
   *  audio clip) when decode reveals the stored duration was wrong. */
  healClipDurationFromMedia: (clipId: string, mediaId: string, realDuration: number) => void;
  /** Repair scene slots whose length never matched their footage. See scene-slot-heal.ts. */
  healSceneSlots: () => number;
  /** Add a pending placeholder for a background KieAI task */
  addPlaceholderMedia: (item: MediaItem) => void;
  /** Replace a pending placeholder with the actual result blob */
  replacePlaceholderMedia: (mediaId: string, blob: Blob, name: string) => Promise<void>;
  /** Flip isPending / kieaiError flags on a placeholder without full replacement */
  setKieAIItemState: (mediaId: string, isPending: boolean, kieaiError: boolean) => void;

  // Track actions
  addTrack: (
    trackType: "video" | "audio" | "image" | "text" | "graphics",
    position?: number,
    /** Override the generated "Video 3" label. See the executor's note. */
    name?: string,
  ) => Promise<ActionResult>;
  removeTrack: (trackId: string) => Promise<ActionResult>;
  reorderTrack: (trackId: string, newPosition: number) => Promise<ActionResult>;
  lockTrack: (trackId: string, locked: boolean) => Promise<ActionResult>;
  hideTrack: (trackId: string, hidden: boolean) => Promise<ActionResult>;
  muteTrack: (trackId: string, muted: boolean) => Promise<ActionResult>;
  soloTrack: (trackId: string, solo: boolean) => Promise<ActionResult>;
  renameTrack: (trackId: string, name: string, role?: Track["role"]) => void;
  getTrack: (trackId: string) => Track | undefined;

  // Clip actions
  addClip: (
    trackId: string,
    mediaId: string,
    startTime: number,
    duration?: number,
    opts?: {
      transform?: Partial<Transform>;
      keyframes?: Keyframe[];
      blendMode?: import("@openreel/core").BlendMode;
    },
  ) => Promise<ActionResult>;
  addClipToNewTrack: (
    mediaId: string,
    startTime?: number,
  ) => Promise<ActionResult>;
  removeClip: (clipId: string) => Promise<ActionResult>;
  moveClip: (
    clipId: string,
    startTime: number,
    trackId?: string,
  ) => Promise<ActionResult>;
  trimClip: (
    clipId: string,
    inPoint?: number,
    outPoint?: number,
    startTime?: number,
  ) => Promise<ActionResult>;
  splitClip: (clipId: string, time: number) => Promise<ActionResult>;
  rippleDeleteClip: (clipId: string) => Promise<ActionResult>;
  slipClip: (clipId: string, delta: number) => Promise<ActionResult>;
  slideClip: (clipId: string, delta: number) => Promise<ActionResult>;
  rollEdit: (
    leftClipId: string,
    rightClipId: string,
    delta: number,
  ) => Promise<ActionResult>;
  trimToPlayhead: (
    clipId: string,
    playheadTime: number,
    trimStart: boolean,
  ) => Promise<ActionResult>;
  getClip: (clipId: string) => Clip | undefined;
  /**
   * Text-clip mutations through ActionExecutor — call these instead of
   * `useEngineStore.getState().getTitleEngine().updateTextClip(...)` so
   * the change enters ActionHistory and is undoable.
   */
  updateTextClip: (
    clipId: string,
    updates: Record<string, unknown>,
  ) => Promise<ActionResult>;
  addTextClip: (textClip: any) => Promise<ActionResult>;
  removeTextClip: (clipId: string) => Promise<ActionResult>;
  separateAudio: (clipId: string) => Promise<ActionResult>;
  updateClipTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => boolean;
  updateClipBlendMode: (
    clipId: string,
    blendMode: import("@openreel/core").BlendMode,
  ) => boolean;
  updateClipBlendOpacity: (clipId: string, opacity: number) => boolean;
  updateClipRotate3D: (
    clipId: string,
    rotate3d: { x: number; y: number; z: number },
  ) => boolean;
  updateClipPerspective: (clipId: string, perspective: number) => boolean;
  updateClipTransformStyle: (
    clipId: string,
    transformStyle: "flat" | "preserve-3d",
  ) => boolean;
  updateClipEmphasisAnimation: (
    clipId: string,
    emphasisAnimation: import("@openreel/core").EmphasisAnimation,
  ) => boolean;

  // Clipboard actions
  clipboard: CopiedClip[];
  copyClips: (clipIds: string[]) => void;
  pasteClips: (trackId: string, startTime: number) => Promise<ActionResult[]>;
  duplicateClip: (clipId: string) => Promise<ActionResult>;
  copyEffects: (clipId: string) => void;
  pasteEffects: (clipId: string) => Promise<ActionResult>;
  copiedEffects: Pick<ClipEngineState, "effects"> | null;

  // Text clip actions
  createTextClip: (
    trackId: string,
    startTime: number,
    text: string,
    duration?: number,
    style?: Partial<TextStyle>,
  ) => TextClip | null;
  updateTextContent: (clipId: string, text: string) => TextClip | null;
  updateTextStyle: (
    clipId: string,
    style: Partial<TextStyle>,
  ) => TextClip | null;
  updateTextAnimation: (
    clipId: string,
    animation: TextAnimation,
  ) => TextClip | null;
  updateTextTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => TextClip | null;
  updateCaptionFields: (
    clipId: string,
    fields: {
      captionHighlight?: boolean;
      captionHighlightColor?: string;
      captionAnimation?: CaptionAnimationStyle;
    },
  ) => TextClip | null;
  getTextClip: (clipId: string) => TextClip | undefined;
  getAllTextClips: () => TextClip[];
  updateTextClipKeyframes: (
    clipId: string,
    keyframes: Keyframe[],
  ) => TextClip | null;

  // Text animation actions
  applyTextAnimationPreset: (
    clipId: string,
    preset: TextAnimationPreset,
    inDuration?: number,
    outDuration?: number,
    params?: Partial<TextAnimationParams>,
  ) => TextClip | null;
  getAvailableAnimationPresets: () => TextAnimationPreset[];

  // Subtitle actions - subtitles are created as text clips on a Captions track
  addSubtitle: (subtitle: import("@openreel/core").Subtitle) => Promise<void>;
  removeSubtitle: (subtitleId: string) => void;
  updateSubtitle: (
    subtitleId: string,
    updates: Partial<import("@openreel/core").Subtitle>,
  ) => void;
  getSubtitle: (
    subtitleId: string,
  ) => import("@openreel/core").Subtitle | undefined;
  importSRT: (
    srtContent: string
  ) => Promise<{ success: boolean; errors: string[] }>;
  exportSRT: () => Promise<string>;
  applySubtitleStylePreset: (presetName: string) => Promise<boolean>;
  getSubtitleStylePresets: () => Promise<string[]>;

  // Marker actions
  addMarker: (time: number, label?: string, color?: string) => void;
  removeMarker: (markerId: string) => void;
  updateMarker: (
    markerId: string,
    updates: Partial<import("@openreel/core").Marker>,
  ) => void;
  getMarker: (markerId: string) => import("@openreel/core").Marker | undefined;
  getMarkers: () => import("@openreel/core").Marker[];
  /**
   * Commit a beat analysis to the PROJECT, not just to the bridge.
   *
   * `Timeline.beatMarkers` / `beatAnalysis` have been on the type since beat
   * detection was written, and nothing ever wrote them: the BeatSyncBridge kept
   * the grid in its own state, so analysing a track drew beats on the ruler and
   * lost them on reload. Cutting to a grid that disappears is worse than having
   * no grid, because the cuts stay and the reason for them does not.
   */
  setBeatGrid: (
    beatMarkers: import("@openreel/core").TimelineBeatMarker[],
    beatAnalysis: import("@openreel/core").TimelineBeatAnalysis | null,
  ) => void;

  // Graphics actions
  createShapeClip: (
    trackId: string,
    startTime: number,
    shapeType: ShapeType,
    duration?: number,
    style?: Partial<ShapeStyle>,
  ) => ShapeClip | null;
  updateShapeStyle: (
    clipId: string,
    style: Partial<ShapeStyle>,
  ) => ShapeClip | null;
  updateShapeTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => ShapeClip | SVGClip | StickerClip | null;
  importSVG: (
    svgContent: string,
    trackId: string,
    startTime: number,
    duration?: number,
  ) => SVGClip | null;
  getShapeClip: (clipId: string) => ShapeClip | undefined;
  deleteShapeClip: (clipId: string) => boolean;
  getSVGClip: (clipId: string) => SVGClip | undefined;
  getSVGClipById: (clipId: string) => SVGClip | undefined;
  updateSVGClip: (
    clipId: string,
    updates: {
      startTime?: number;
      duration?: number;
      transform?: Partial<Transform>;
      entryAnimation?: import("@openreel/core").GraphicAnimation;
      exitAnimation?: import("@openreel/core").GraphicAnimation;
      colorStyle?: import("@openreel/core").SVGColorStyle;
    },
  ) => SVGClip | null;
  deleteSVGClip: (clipId: string) => boolean;
  createStickerClip: (clip: StickerClip) => StickerClip | null;
  getStickerClip: (clipId: string) => StickerClip | undefined;
  deleteStickerClip: (clipId: string) => boolean;
  deleteTextClip: (clipId: string) => boolean;

  // Photo editing actions
  createPhotoProject: (
    width?: number,
    height?: number,
    name?: string,
  ) => PhotoProject | null;
  importPhotoForEditing: (
    image: ImageBitmap,
    name?: string,
  ) => PhotoProject | null;
  addPhotoLayer: (
    projectId: string,
    options?: CreateLayerOptions,
  ) => PhotoProject | null;
  removePhotoLayer: (projectId: string, layerId: string) => PhotoProject | null;
  reorderPhotoLayers: (
    projectId: string,
    fromIndex: number,
    toIndex: number,
  ) => PhotoProject | null;
  setPhotoLayerVisibility: (
    projectId: string,
    layerId: string,
    visible?: boolean,
  ) => PhotoProject | null;
  setPhotoLayerOpacity: (
    projectId: string,
    layerId: string,
    opacity: number,
  ) => PhotoProject | null;
  setPhotoLayerBlendMode: (
    projectId: string,
    layerId: string,
    blendMode: PhotoBlendMode,
  ) => PhotoProject | null;
  getPhotoProject: (projectId: string) => PhotoProject | null;

  // Video effects actions
  addVideoEffect: (
    clipId: string,
    effectType: VideoEffectType,
    params?: Record<string, unknown>,
  ) => VideoEffect | null;
  updateVideoEffect: (
    clipId: string,
    effectId: string,
    params: Record<string, unknown>,
  ) => VideoEffect | null;
  removeVideoEffect: (clipId: string, effectId: string) => boolean;
  reorderVideoEffects: (clipId: string, effectIds: string[]) => boolean;
  toggleVideoEffect: (
    clipId: string,
    effectId: string,
    enabled: boolean,
  ) => VideoEffect | null;
  getVideoEffects: (clipId: string) => VideoEffect[];
  getVideoEffect: (clipId: string, effectId: string) => VideoEffect | undefined;

  // Color grading actions
  updateColorGrading: (
    clipId: string,
    settings: Partial<ColorGradingSettings>,
  ) => boolean;
  getColorGrading: (clipId: string) => ColorGradingSettings;
  resetColorGrading: (clipId: string) => boolean;

  // Audio effects actions
  addAudioEffect: (clipId: string, effect: Effect) => boolean;
  updateAudioEffect: (
    clipId: string,
    effectId: string,
    params: Record<string, unknown>,
  ) => boolean;
  removeAudioEffect: (clipId: string, effectId: string) => boolean;
  toggleAudioEffect: (
    clipId: string,
    effectId: string,
    enabled: boolean,
  ) => boolean;
  getAudioEffects: (clipId: string) => Effect[];

  // Keyframe actions
  updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => boolean;

  // Undo/Redo
  /** `floor`: never undo below this main-history depth (used by restore). */
  undo: (floor?: unknown) => Promise<ActionResult>;
  redo: () => Promise<ActionResult>;
  canUndo: () => boolean;
  canRedo: () => boolean;
  // Snapshot restore — walks undo/redo stack until undoStack.length matches
  // snapshot.stackIndex, replaying inverse actions to bring the project
  // back to the state it had when the snapshot was taken.
  /** Mark this moment on BOTH undo stacks (edits, and caption/shape creation). */
  createSnapshot: (name: string) => import("@openreel/core").HistorySnapshot;
  /** Undo everything made since the mark, or change nothing and say why. */
  restoreToSnapshot: (snapshotId: string) => Promise<ActionResult & { undone?: number }>;
  /** Both undo stacks and the marks, for the save. */
  serializeHistory: () => string;
  restoreHistory: (json: string) => void;

  // Execute arbitrary action
  setTrackVolume: (trackId: string, volume: number) => Promise<ActionResult>;
  setTrackPan: (trackId: string, pan: number) => Promise<ActionResult>;
  executeAction: (action: Action) => Promise<ActionResult>;

  // Computed values
  getTimelineDuration: () => number;

  // Auto-save
  initializeAutoSave: () => Promise<void>;
  checkForRecovery: () => Promise<AutoSaveMetadata[]>;
  recoverFromAutoSave: (saveId: string) => Promise<boolean>;
  forceSave: () => Promise<void>;

  // ── Nested sequences open as timeline tabs (see sequence-view.ts) ──
  /** Set while a sequence is open: its tracks are `project.timeline`. */
  sequenceFrame: SequenceFrame | null;
  /** Open sequence tabs, in the order they were opened. Master is implicit. */
  sequenceTabs: string[];
  /** Switch the timeline to a sequence (`null` = master). Opens a tab. */
  openSequence: (compoundId: string | null, opts?: { silent?: boolean }) => boolean;
  /** Close a sequence tab; if it was active, return to where you were. */
  closeSequenceTab: (compoundId: string) => void;
  /** Premiere's "Nest…": wrap these clips in a new sequence, in place. */
  nestClipsAsSequence: (clipIds: string[], name?: string) => string | null;
  renameSequence: (compoundId: string, name: string) => void;
  /**
   * Put a whole other project in as a nested sequence (a copy, Premiere-style).
   * `startTime` "end" appends after the track's last clip. Returns the new
   * sequence id. One undo step.
   */
  insertProjectAsSequence: (
    source: Project,
    at?: { trackId?: string; startTime?: number | "end"; name?: string },
  ) => Promise<string | null>;
  /** The project as it is saved and exported: any open sequence folded in. */
  getCanonicalProject: () => Project;
  /**
   * What an export renders: the canonical project, and — while a sequence tab
   * is open — marked as carrying its own overlays, because the title/graphics
   * engines hold the SEQUENCE's captions at that moment, not the master's.
   */
  getExportProject: () => Project;
}

/** Markers live on the timeline itself, so their undo step carries them whole. */
function editMarkers(get: () => ProjectState, label: string, edit: () => void): void {
  if (get().actionHistory.hasOpenGroup()) return edit();
  const snap = () => {
    const { markers, tracks } = get().project.timeline;
    return { markers: structuredClone(markers), trackNames: tracks.map((t) => ({ trackId: t.id, name: t.name, role: t.role })) };
  };
  const before = snap();
  edit();
  const after = snap();
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  const step = (id: string, timeline: typeof before) =>
    ({ id: `${id}-${uuidv4()}`, type: "clip/applyState", timestamp: Date.now(), params: { label, timeline } }) as never;
  get().actionHistory.push(step("marker", after), step("marker-inv", before));
}

/** One undo step, unless the caller already opened one. */
async function asOneStep<T>(history: ActionHistory, label: string, run: () => Promise<T>): Promise<T> {
  if (history.hasOpenGroup()) return run();
  history.beginGroup(label);
  try { return await run(); } finally { history.endGroup(); }
}

const pickFields = <K extends keyof Clip>(clip: Clip, keys: readonly K[]) =>
  Object.fromEntries(keys.filter((k) => clip[k] !== undefined).map((k) => [k, structuredClone(clip[k])])) as Partial<Clip>;

const SOUND = ["duration", "inPoint", "outPoint", "speed", "reversed", "volume", "fade", "automation", "audioEffects"] as const;
const soundOf = (clip: Clip) => pickFields(clip, SOUND);

/** What a copy of a clip carries. Not its links to a board shot: only one clip is that shot. */
const copyableClipState = (clip: Clip) => pickFields(clip, [
  ...SOUND, "muted", "effects", "transform", "keyframes", "blendMode", "blendOpacity", "emphasisAnimation", "audioTrackIndex",
]);

/** A copied clip. A title or a graphic is no timeline clip: it is kept whole. */
type CopiedClip = { engine: ClipEngineState } & ({ clip: Clip } | { overlay: TextClip | ShapeClip | SVGClip | StickerClip });

function copyOfClip(id: string): CopiedClip | null {
  const engine = captureClipEngineState(id);
  const clip = useProjectStore.getState().getClip(id);
  if (clip) return { clip: structuredClone(clip), engine };
  const overlay = engine.graphic ?? useEngineStore.getState().getTitleEngine()?.getTextClip(id);
  return overlay ? { overlay: structuredClone(overlay) as unknown as TextClip, engine } : null;
}

const placeOf = (c: CopiedClip) => ("clip" in c ? c.clip : c.overlay);

/** Room on a track between two times. Titles and graphics are kept outside the track. */
function trackHasRoom(track: Track, from: number, to: number): boolean {
  const overlays = [...(useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? []), ...allGraphicClips()]
    .filter((c) => c.trackId === track.id) as Array<{ startTime: number; duration: number }>;
  return [...track.clips, ...overlays].every((c) => c.startTime >= to - 1e-6 || c.startTime + c.duration <= from + 1e-6);
}

const addedIdOf = (action: Action) => (action.params as { __addedId?: string }).__addedId ?? "";

/** Effects, wheels, curves, HSL and LUT are kept per clip id, so a new clip
 *  made from another has to be given them. */
function copyClipLook(fromId: string, action: Action): void {
  const look = getEffectsBridge();
  const to = addedIdOf(action);
  if (to && look.isInitialized() && look.hasStoredState(fromId)) {
    look.restoreAllEffects({ [to]: structuredClone(look.serializeEffects(fromId)) });
  }
}

/**
 * MIRROR THE EFFECT CHAIN ONTO THE CLIP, WHICH IS WHERE THE RENDERER LOOKS.
 *
 * ── THE SPLIT BRAIN THIS CLOSES ─────────────────────────────────────────────
 * `EffectsBridge` keeps per-clip effects in its OWN Map. The live Preview
 * consults that map (`Preview.tsx` → `hasClipEffects` → `canvas-renderers`), so
 * an effect applied from the Inspector or by the agent appears on screen
 * immediately and everything looks fine.
 *
 * `VideoEngine` — which draws `render-frame` AND every frame of the EXPORT —
 * reads `clip.effects`, the field on the clip. Nothing ever wrote it:
 * `addVideoEffect` only called the bridge, and `updateVideoEffect` mapped over
 * `clip.effects` entries that were therefore never there.
 *
 * Net effect: every blur, grade, vignette and chroma key the agent applied was
 * visible while editing and ABSENT FROM THE FILE. Measured on a live editor —
 * apply exposure/saturation/temperature, read it back fine, render the same
 * frame before and after: rgb(190,36,64) → rgb(190,36,64), moved 0.0.
 *
 * One source of truth: after any chain mutation, copy the bridge's chain (in
 * `order`) onto the clip. The bridge stays the editing model, the clip stays
 * what the renderer and the project file carry, and they can no longer
 * disagree.
 */
function mirrorClipEffectsToProject(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  clipId: string,
): void {
  const bridge = getEffectsBridge();
  const chain = (bridge.isInitialized() ? bridge.getEffects(clipId) : []) ?? [];
  const effects = [...chain]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((e) => ({
      id: e.id,
      type: e.type as string,
      params: { ...(e.params ?? {}) },
      enabled: e.enabled !== false,
    }));

  const { project } = get();
  let found = false;
  const tracks = project.timeline.tracks.map((track: Track) => {
    if (!track.clips.some((c: Clip) => c.id === clipId)) return track;
    found = true;
    return {
      ...track,
      clips: track.clips.map((c: Clip) => (c.id === clipId ? { ...c, effects } : c)),
    };
  });

  set({
    project: found
      ? { ...project, timeline: { ...project.timeline, tracks }, modifiedAt: Date.now() }
      : { ...project, modifiedAt: Date.now() },
  });
}

// ── Sequence tabs: helpers shared by the store actions above ────────────────

/** The overlays the title/graphics engines currently hold. */
function readEngineOverlays(): SequenceOverlays {
  const eng = useEngineStore.getState();
  const te = eng.getTitleEngine();
  const ge = eng.getGraphicsEngine();
  const p = useProjectStore.getState().project;
  return {
    textClips: te ? te.getAllTextClips() : (p.textClips ?? []),
    shapeClips: ge ? ge.getAllShapeClips() : (p.shapeClips ?? []),
    svgClips: ge ? ge.getAllSVGClips() : (p.svgClips ?? []),
    stickerClips: ge ? ge.getAllStickerClips() : (p.stickerClips ?? []),
  };
}

function loadEngineOverlays(o: SequenceOverlays): void {
  const eng = useEngineStore.getState();
  eng.getTitleEngine()?.loadTextClips((o.textClips ?? []) as TextClip[]);
  const ge = eng.getGraphicsEngine();
  if (ge) {
    ge.loadShapeClips((o.shapeClips ?? []) as ShapeClip[]);
    ge.loadSVGClips((o.svgClips ?? []) as SVGClip[]);
    ge.loadStickerClips((o.stickerClips ?? []) as StickerClip[]);
  }
}

/** Which tab was active before each switch, so closing a tab goes back. */
const tabHistory: Array<string | null> = [];
/** Each tab keeps its own playhead and scroll, like Premiere's sequences. */
const tabViews = new Map<string, { playhead: number; scrollX: number; zoom: number }>();
const MASTER_KEY = "__master__";

function rememberTabView(id: string | null): void {
  try {
    const t = useTimelineStore.getState();
    tabViews.set(id ?? MASTER_KEY, { playhead: t.playheadPosition, scrollX: t.scrollX, zoom: t.pixelsPerSecond });
  } catch { /* timeline store not ready */ }
}

function restoreTabView(id: string | null): void {
  try {
    const saved = tabViews.get(id ?? MASTER_KEY);
    const t = useTimelineStore.getState();
    if (t.playbackState === "playing") t.pause();
    // Each tab keeps its own zoom; a sequence opened for the first time is
    // shown whole (zoom to fit), the way Premiere opens a sequence.
    const tracks = useProjectStore.getState().project.timeline.tracks;
    const end = tracks.reduce((m, tr) => tr.clips.reduce((n, c) => Math.max(n, c.startTime + c.duration), m), 0);
    t.setContentDuration(Math.max(end, 10));
    if (saved) {
      t.setZoom(saved.zoom);
      t.setPlayheadPosition(saved.playhead);
      t.setScrollX(saved.scrollX);
    } else {
      t.zoomToFit(Math.max(end, 1));
      t.setPlayheadPosition(0);
      t.setScrollX(0);
    }
    // A selection names clips of the timeline you just left.
    useUIStore.getState().clearSelection();
  } catch { /* timeline store not ready */ }
}

/** Tag every history entry with the sequence that was open when it was made. */
function withSequenceContext(h: ActionHistory): ActionHistory {
  h.setContextProvider(() => useProjectStore.getState().sequenceFrame?.compoundId);
  return h;
}

/** Open the sequence a history entry was made in, before replaying it. */
function alignSequenceContext(context: string | undefined): void {
  const state = useProjectStore.getState();
  const want = context ?? null;
  if ((state.sequenceFrame?.compoundId ?? null) !== want) state.openSequence(want);
}

const EXECUTOR_OPTIONS = {
  getTitleEngine: () => useEngineStore.getState().getTitleEngine() ?? null,
  applyEngineState: applyClipEngineState,
};

/** Put a caption/shape back exactly as it was, same id, on redo. */
function reinsertCreatedClip(entry: ClipHistoryEntry, trackId: string): boolean {
  const eng = useEngineStore.getState();
  const clip = { ...entry.clipData, trackId };
  const without = <T extends { id: string }>(all: T[]) => all.filter((c) => c.id !== entry.clipId);
  if (entry.type === "text") {
    const te = eng.getTitleEngine();
    te?.loadTextClips([...without(te.getAllTextClips()), clip as TextClip]);
    return !!te;
  }
  const ge = eng.getGraphicsEngine();
  if (!ge) return false;
  if (entry.type === "shape") ge.loadShapeClips([...without(ge.getAllShapeClips()), clip as ShapeClip]);
  else if (entry.type === "svg") ge.loadSVGClips([...without(ge.getAllSVGClips()), clip as SVGClip]);
  else ge.loadStickerClips([...without(ge.getAllStickerClips()), clip as StickerClip]);
  return true;
}

/** A title copied on purpose, which the clean-up of leftover captions must keep. */
export const TITLE_COPY = "copy-";

/** Put a copy on a track, under a new id, with everything the original had. */
async function placeCopy(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  copied: CopiedClip,
  trackId: string,
  startTime: number,
): Promise<ActionResult> {
  if ("overlay" in copied) {
    const id = `${TITLE_COPY}${uuidv4()}`;
    const overlay = { ...structuredClone(copied.overlay), id, trackId, startTime };
    if (!copied.engine.graphic) return get().addTextClip(overlay);
    asUndoStep(id, "Add copy", () => {
      applyClipEngineState(id, { ...copied.engine, graphic: overlay as never });
      set({ project: { ...get().project, modifiedAt: Date.now() } });
    }, true);
    return { success: true };
  }
  const { clip, engine } = copied;
  const action: Action = {
    type: "clip/add",
    id: uuidv4(),
    timestamp: Date.now(),
    params: { trackId, mediaId: clip.mediaId, startTime, state: copyableClipState(clip) },
  };
  const { project, actionExecutor } = get();
  const result = await actionExecutor.execute(action, project);
  if (result.success) {
    applyClipEngineState(addedIdOf(action), engine);
    set({ project: { ...project, modifiedAt: Date.now() } });
  }
  return result;
}

/** The project after a caption was undone (`gone`) or redone: `textClips` is
 *  what a remote tick rebuilds from, and without the tombstone the additive
 *  merge hands an undone caption straight back. */
function withCaptionHistory(project: Project, clipId: string, gone: boolean): Project {
  const te = useEngineStore.getState().getTitleEngine();
  const key = `clip:${clipId}`;
  const tombs = (project.deletedTracks ?? []).filter((d) => d.id !== key);
  return {
    ...project,
    textClips: te ? te.getAllTextClips() : project.textClips,
    deletedTracks: gone ? [...tombs, { id: key, clipIds: [clipId], at: Date.now() }] : tombs,
  };
}

/** The captions on the timeline, whichever way they got there. */
export const captionClips = ({ project, getAllTextClips }: Pick<ProjectState, "project" | "getAllTextClips">): TextClip[] => {
  const tracks = new Set(
    project.timeline.tracks
      .filter((t) => t.type === "text" && (t.id === "track-captions" || t.name === "Captions"))
      .map((t) => t.id),
  );
  return getAllTextClips().filter((c) => tracks.has(c.trackId));
};

/** Edits a panel makes straight on a clip, and the name each has in the history. */
const PANEL_EDITS = {
  updateClipTransform: "Transform", updateClipBlendMode: "Blend mode", updateClipBlendOpacity: "Opacity",
  updateClipEmphasisAnimation: "Animation", updateClipPerspective: "Perspective", updateClipTransformStyle: "3D style",
  updateClipRotate3D: "3D rotation", updateClipKeyframes: "Keyframes", updateTextClipKeyframes: "Keyframes",
  updateTextContent: "Edit text", updateTextStyle: "Text style", updateTextAnimation: "Text animation",
  applyTextAnimationPreset: "Text animation", updateTextTransform: "Move title", deleteTextClip: "Delete title",
  updateShapeStyle: "Shape style", updateShapeTransform: "Move graphic", updateSVGClip: "SVG style",
  deleteShapeClip: "Delete shape", deleteSVGClip: "Delete SVG", deleteStickerClip: "Delete sticker",
  addVideoEffect: "Add effect", updateVideoEffect: "Change effect", removeVideoEffect: "Remove effect",
  reorderVideoEffects: "Reorder effects", toggleVideoEffect: "Turn effect on or off",
  updateColorGrading: "Colour", resetColorGrading: "Reset colour",
  addAudioEffect: "Add sound effect", updateAudioEffect: "Change sound effect",
  removeAudioEffect: "Remove sound effect", toggleAudioEffect: "Turn sound effect on or off",
} satisfies Partial<Record<keyof ProjectState, string>>;

/** Each of those is one undo step. They all take the clip's id first. */
function withPanelUndo<S extends ProjectState>(store: S): S {
  const out = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const [name, label] of Object.entries(PANEL_EDITS)) {
    const edit = out[name];
    out[name] = (...args) => asUndoStep(String(args[0]), label, () => edit(...args));
  }
  return store;
}

export const useProjectStore = create<ProjectState>()(
  subscribeWithSelector((set, get) => {
    const actionHistory = withSequenceContext(new ActionHistory());
    // Inject the live TitleEngine accessor so text/* actions
    // (caption add / remove / update) route through ActionExecutor
    // and enter ActionHistory — without this, caption mutations were
    // bypassing undo entirely (executor would silent-no-op text/*).
    const actionExecutor = new ActionExecutor(actionHistory, EXECUTOR_OPTIONS);

    /** Footage, title, shape, SVG or sticker: whichever has this id. */
    const setClipLook = (
      clipId: string,
      patch: Pick<Clip, "blendMode" | "blendOpacity" | "emphasisAnimation">,
    ): boolean => {
      const { project } = get();
      const has = (t: Track) => t.clips.some((c) => c.id === clipId);
      if (project.timeline.tracks.some(has)) {
        const tracks = project.timeline.tracks.map((t) =>
          has(t) ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)) } : t);
        set({ project: { ...project, timeline: { ...project.timeline, tracks }, modifiedAt: Date.now() } });
        return true;
      }
      const titles = useEngineStore.getState().getTitleEngine();
      const graphics = useEngineStore.getState().getGraphicsEngine();
      const done =
        (titles?.getTextClip(clipId) && titles.updateTextClip(clipId, patch)) ||
        (graphics?.getShapeClip(clipId) && graphics.updateShapeClip(clipId, patch)) ||
        (graphics?.getSVGClip(clipId) && graphics.updateSVGClip(clipId, patch)) ||
        (graphics?.getStickerClip(clipId) && graphics.updateStickerClip(clipId, patch));
      if (done) set({ project: { ...project, modifiedAt: Date.now() } });
      return !!done;
    };

    return withPanelUndo({
      // Initial state - create empty project (Requirement 1.1)
      project: createEmptyProject(),
      photoProjects: new Map(),
      actionExecutor,
      actionHistory,
      clipUndoStack: [] as ClipHistoryEntry[],
      clipRedoStack: [] as ClipHistoryEntry[],
      isLoading: false,
      error: null,
      clipboard: [] as ProjectState["clipboard"],
      copiedEffects: null as ProjectState["copiedEffects"],
      sequenceFrame: null,
      sequenceTabs: [] as string[],

      openSequence: (compoundId: string | null, opts?: { silent?: boolean }) => {
        const state = get();
        const active = state.sequenceFrame?.compoundId ?? null;
        if (active === compoundId) return true;
        if (compoundId && !state.getCanonicalProject().compoundClips?.some((c) => c.id === compoundId)) {
          return false;
        }
        // `silent`: an internal round trip (a merge, an agent edit) — the
        // person's tab, playhead and scroll are not theirs to move.
        if (!opts?.silent) rememberTabView(active);
        // Fold whatever is open back into its compound first.
        let project = state.project;
        if (state.sequenceFrame) {
          const folded = foldSequenceView(project, state.sequenceFrame, readEngineOverlays());
          project = folded.project;
          loadEngineOverlays(folded.masterOverlays);
        }
        let frame: SequenceFrame | null = null;
        if (compoundId) {
          const opened = openSequenceView(project, compoundId, readEngineOverlays());
          if (!opened) return false;
          project = opened.project;
          frame = opened.frame;
          loadEngineOverlays(opened.overlays);
        }
        if (!opts?.silent) tabHistory.push(active);
        const tabs = compoundId && !state.sequenceTabs.includes(compoundId)
          ? [...state.sequenceTabs, compoundId]
          : state.sequenceTabs;
        set({ project: { ...project, modifiedAt: Date.now() }, sequenceFrame: frame, sequenceTabs: tabs });
        if (!opts?.silent) restoreTabView(compoundId);
        return true;
      },

      closeSequenceTab: (compoundId: string) => {
        const state = get();
        const tabs = state.sequenceTabs.filter((id) => id !== compoundId);
        if (state.sequenceFrame?.compoundId === compoundId) {
          // Back to where you were: the most recent tab still open.
          let back: string | null = null;
          while (tabHistory.length) {
            const prev = tabHistory.pop()!;
            if (prev === null || tabs.includes(prev)) { back = prev; break; }
          }
          set({ sequenceTabs: tabs });
          get().openSequence(back);
          set({ sequenceTabs: tabs });
        } else {
          set({ sequenceTabs: tabs });
        }
      },

      nestClipsAsSequence: (clipIds: string[], name?: string) => {
        const { project } = get();
        const count = (get().getCanonicalProject().compoundClips ?? []).length;
        const id = `seq-${uuidv4().slice(0, 8)}`;
        const nested = nestClips(project, clipIds, { id, name: name?.trim() || `Nested Sequence ${count + 1}` });
        if (!nested) return null;
        // One undoable step, before/after of the whole structure.
        const snap = (p: Project) => ({
          tracks: JSON.parse(JSON.stringify(p.timeline.tracks)),
          compoundClips: JSON.parse(JSON.stringify(p.compoundClips ?? [])),
        });
        const now = Date.now();
        const mk = (params: object) =>
          ({ type: "sequence/state", id: uuidv4(), timestamp: now, params: { label: "Nest", ...params } }) as unknown as Action;
        get().actionHistory.push(mk(snap(nested.project)), mk(snap(project)));
        set({ project: nested.project });
        return id;
      },

      insertProjectAsSequence: async (source, at = {}) => {
        // A picture track to sit on: the one asked for, else the first video
        // track, else a new one.
        let project = get().project;
        let track = at.trackId
          ? project.timeline.tracks.find((t) => t.id === at.trackId)
          : project.timeline.tracks.find((t) => t.type === "video");
        if (!track || (track.type !== "video" && track.type !== "image")) {
          if (at.trackId && track) return null;
          await get().addTrack("video");
          project = get().project;
          track = project.timeline.tracks.find((t) => t.type === "video");
          if (!track) return null;
        }
        const id = `seq-${uuidv4().slice(0, 8)}`;
        const built = sequenceFromProject(source, project, {
          id,
          name: (at.name ?? source.name ?? "Project").trim() || "Project",
          prefix: `${id}-`,
        });
        if (built.compound.content.duration <= 0) return null;
        const trackEnd = track.clips.reduce((m, c) => Math.max(m, c.startTime + c.duration), 0);
        let start = at.startTime === "end" || at.startTime === undefined ? trackEnd : Math.max(0, at.startTime);
        const len = built.compound.content.duration;
        // Never on top of what is already there: a busy spot appends instead.
        if (track.clips.some((c) => start < c.startTime + c.duration - 1e-3 && start + len > c.startTime + 1e-3)) {
          start = trackEnd;
        }
        const instance = compoundInstanceClip(built.compound, track.id, start);
        const next: Project = {
          ...project,
          mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, ...built.media] },
          timeline: {
            ...project.timeline,
            duration: Math.max(project.timeline.duration, start + len),
            tracks: project.timeline.tracks.map((t) =>
              t.id === track!.id ? { ...t, clips: [...t.clips, instance].sort((a, b) => a.startTime - b.startTime) } : t),
          },
          compoundClips: [...(project.compoundClips ?? []), ...built.extraCompounds, built.compound],
          modifiedAt: Date.now(),
        };
        const snap = (p: Project) => ({
          tracks: JSON.parse(JSON.stringify(p.timeline.tracks)),
          compoundClips: JSON.parse(JSON.stringify(p.compoundClips ?? [])),
        });
        const mk = (params: object) =>
          ({ type: "sequence/state", id: uuidv4(), timestamp: Date.now(), params: { label: "Insert project", ...params } }) as unknown as Action;
        get().actionHistory.push(mk(snap(next)), mk(snap(project)));
        set({ project: next });
        return id;
      },

      renameSequence: (compoundId: string, name: string) => {
        const { project } = get();
        const clean = name.trim();
        if (!clean) return;
        const was = project.compoundClips?.find((c) => c.id === compoundId)?.name;
        if (was === undefined || was === clean) return;
        set({
          project: {
            ...project,
            compoundClips: (project.compoundClips ?? []).map((c) =>
              c.id === compoundId ? { ...c, name: clean, modifiedAt: Date.now() } : c),
            modifiedAt: Date.now(),
          },
        });
        if (get().actionHistory.hasOpenGroup()) return;
        const step = (p: Project) => ({
          type: "sequence/state", id: uuidv4(), timestamp: Date.now(),
          params: structuredClone({ label: "Rename sequence", tracks: p.timeline.tracks, compoundClips: p.compoundClips ?? [] }),
        }) as unknown as Action;
        get().actionHistory.push(step(get().project), step(project));
      },

      getExportProject: () => {
        const p = get().getCanonicalProject();
        return get().sequenceFrame ? ({ ...p, [OWNS_OVERLAYS]: true } as Project) : p;
      },

      getCanonicalProject: () => {
        const { project, sequenceFrame } = get();
        if (!sequenceFrame) return project;
        return foldSequenceView(project, sequenceFrame, readEngineOverlays()).project;
      },

      createNewProject: (
        name?: string,
        settings?: Partial<ProjectSettings>,
      ) => {
        const newHistory = withSequenceContext(new ActionHistory());
        const newExecutor = new ActionExecutor(newHistory, EXECUTOR_OPTIONS);
        set({
          project: createEmptyProject(name, settings),
          actionHistory: newHistory,
          actionExecutor: newExecutor,
          clipUndoStack: [],
          clipRedoStack: [],
          error: null,
          sequenceFrame: null,
          sequenceTabs: [],
        });
      },

      loadProject: (project: Project) => {
        project = normalizeSavedEditorProject(project);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        // Restore video effects + color grading captured by the autosave
        // (project.effectsState → EffectsBridge maps). Pre-init loads are
        // buffered inside the bridge and flushed when it initializes.
        try {
          const effectsState = (project as any).effectsState;
          console.log(`[loadProject] effectsState: ${effectsState ? Object.keys(effectsState).length + ' clip(s)' : 'ABSENT'}`);
          if (effectsState) getEffectsBridge().restoreAllEffects(effectsState);
        } catch (e) {
          console.warn('[loadProject] effects restore failed:', e);
        }

        // Retiming, same contract. The SpeedEngine is a plain singleton with
        // no async init, so this needs no buffering — but it DOES need to run
        // before playback starts, which is why it sits beside the effects
        // restore rather than in a later effect.
        try {
          const speedState = (project as any).speedState;
          console.log(`[loadProject] speedState: ${speedState ? Object.keys(speedState).length + ' clip(s)' : 'ABSENT'}`);
          if (speedState) getSpeedEngine().restoreAll(speedState);
        } catch (e) {
          console.warn('[loadProject] speed restore failed:', e);
        }

        // The beat grid lives on the timeline (so it saves) and is CACHED in
        // the BeatSyncBridge (so the ruler and the snapping can read it without
        // walking the project). The project is the source of truth; this is the
        // one place the cache is filled from it.
        try {
          const bm = project.timeline?.beatMarkers;
          if (Array.isArray(bm) && bm.length > 0) {
            getBeatSyncBridge().setBeatMarkers(
              bm,
              project.timeline?.beatAnalysis ?? { bpm: 0, confidence: 0, analyzedAt: Date.now() },
            );
            console.log(`[loadProject] beatMarkers: ${bm.length}`);
          }
        } catch (e) {
          console.warn('[loadProject] beat grid restore failed:', e);
        }

        if (titleEngine && project.textClips) {
          titleEngine.loadTextClips(project.textClips);
        }
        if (graphicsEngine) {
          if (project.shapeClips) {
            graphicsEngine.loadShapeClips(project.shapeClips);
          }
          if (project.svgClips) {
            graphicsEngine.loadSVGClips(project.svgClips);
          }
          if (project.stickerClips) {
            graphicsEngine.loadStickerClips(project.stickerClips);
          }
        }

        const newHistory = withSequenceContext(new ActionHistory());
        const newExecutor = new ActionExecutor(newHistory, EXECUTOR_OPTIONS);

        // Fix legacy projects where timeline.duration was never persisted
        const computedDuration = project.timeline.tracks.reduce((max, track) =>
          track.clips.reduce((m, c) => Math.max(m, c.startTime + c.duration), max), 0);
        const fixedProject = computedDuration > 0 && project.timeline.duration === 0
          ? { ...project, timeline: { ...project.timeline, duration: computedDuration } }
          : project;

        set({
          project: fixedProject,
          actionHistory: newHistory,
          actionExecutor: newExecutor,
          clipUndoStack: [],
          clipRedoStack: [],
          error: null,
          sequenceFrame: null,
          sequenceTabs: [],
        });

        // Auto-restore placeholder assets from saved FileSystemFileHandles
        // (same machine). Includes items WITHOUT sourceFile — Voidspace
        // scene media carries only originalUrl/sceneNumber/role, and the
        // Tier-2 matcher relinks those from the saved folder.
        const placeholders = fixedProject.mediaLibrary.items.filter(
          (item) => item.isPlaceholder,
        );
        if (placeholders.length > 0 && "FileSystemFileHandle" in window) {
          (async () => {
            let restored = 0;
            const stillMissing: typeof placeholders = [];

            // Tier 1: try individual file handles (follow file across folder
            // moves). Only items that recorded a sourceFile have a handle key.
            for (const item of placeholders) {
              if (!item.sourceFile) { stillMissing.push(item); continue; }
              try {
                const handle = await loadFileHandle(item.sourceFile.name, item.sourceFile.size);
                if (!handle) { stillMissing.push(item); continue; }
                const file = await handle.getFile();
                await get().replaceMediaAsset(item.id, file, item.sourceFile.folder);
                restored++;
              } catch {
                stillMissing.push(item); // stale handle
              }
            }

            // Tier 2: recursively scan the stored relink folder with the
            // manifest-aware matcher (same logic as the Assets panel's
            // "Relink from Folder"). Handles subfolder layouts and
            // sourceFile-less Voidspace scene media.
            if (stillMissing.length > 0) {
              try {
                const dirInfo = await loadDirectoryHandle(fixedProject.id);
                if (dirInfo) {
                  const { files, manifests } = await collectFolder(dirInfo.handle);
                  if (files.length > 0) {
                    const relinkable: RelinkableItem[] = stillMissing.map((item) => ({
                      id: item.id,
                      name: item.name,
                      type: item.type,
                      originalUrl: item.originalUrl,
                      category: item.category,
                      sceneNumber: item.sceneNumber,
                      role: item.role,
                      fileSize: item.metadata?.fileSize,
                      sourceFile: item.sourceFile,
                    }));
                    const plan = buildRelinkPlan(relinkable, files, manifests, {
                      currentProjectId: fixedProject.id,
                    });
                    for (const match of plan.matches) {
                      try {
                        await get().replaceMediaAsset(match.itemId, match.file.file, dirInfo.folderName);
                        restored++;
                      } catch { /* skip */ }
                    }
                  }
                }
              } catch { /* dir handle stale or unavailable */ }
            }

            if (restored > 0) {
              console.info(`[ProjectStore] Auto-restored ${restored} asset(s) from saved folder/handles`);
            }
          })();
        }
      },

      // Rename project
      renameProject: async (name: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "project/rename",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { name },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          // modifiedAt: autosave is hash-gated on
          // {id, modifiedAt, trackCount, clipCount, mediaCount} and the executor
          // mutates the project IN PLACE, so an edit that changes none of those
          // counts — a mute, a fader, a rename, a transition — hashed identically
          // and was never written. It stayed right in memory until the next
          // reload, then vanished. See computeHash in services/auto-save.ts.
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      // Update project settings
      updateSettings: async (settings: Partial<ProjectSettings>) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "project/updateSettings",
          id: uuidv4(),
          timestamp: Date.now(),
          params: settings,
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      // Media library actions
      importMedia: async (file: File) => {
        const { project } = get();

        try {
          const mediaBridge = getMediaBridge();
          if (!mediaBridge.isInitialized()) {
            await initializeMediaBridge();
          }

          const isLargeFile = file.size > 50 * 1024 * 1024;
          const importResult = await mediaBridge.importFile(file, true, isLargeFile);

          if (!importResult.success || !importResult.media) {
            return {
              success: false,
              error: {
                code: "DECODE_ERROR" as const,
                message: importResult.error || "Failed to import media",
              },
            };
          }

          // Create a MediaItem from the processed media
          const processedMedia = importResult.media;

          // Get thumbnail URL from the first thumbnail if available
          // Also collect all thumbnails for filmstrip display
          let thumbnailUrl: string | null = null;
          const filmstripThumbnails: { timestamp: number; url: string }[] = [];

          if (
            processedMedia.thumbnails &&
            processedMedia.thumbnails.length > 0
          ) {
            // Process all thumbnails for filmstrip display
            for (const thumb of processedMedia.thumbnails) {
              let thumbUrl: string | null = null;

              // Check if dataUrl already exists
              if (thumb.dataUrl) {
                thumbUrl = thumb.dataUrl;
              } else if (thumb.canvas) {
                // Convert canvas to a DATA url (not a blob: object URL). Object
                // URLs are scoped to the current document and become dead the
                // moment the page reloads — that's why a recording's thumbnail
                // turned into a broken image in Assets after refresh. A data:
                // URL is self-contained, serializes into project_state, and
                // survives reloads with no re-hydration needed.
                try {
                  if (thumb.canvas instanceof OffscreenCanvas) {
                    const blob = await thumb.canvas.convertToBlob({
                      type: "image/jpeg",
                      quality: 0.7,
                    });
                    thumbUrl = await new Promise<string>((resolve, reject) => {
                      const fr = new FileReader();
                      fr.onload = () => resolve(fr.result as string);
                      fr.onerror = () => reject(fr.error);
                      fr.readAsDataURL(blob);
                    });
                  } else if (thumb.canvas instanceof HTMLCanvasElement) {
                    thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                  }
                } catch (e) {
                  console.warn("Failed to convert thumbnail canvas to URL:", e);
                }
              }

              if (thumbUrl) {
                filmstripThumbnails.push({
                  timestamp: thumb.timestamp,
                  url: thumbUrl,
                });
              }
            }

            // Use first thumbnail as the main thumbnail
            if (filmstripThumbnails.length > 0) {
              thumbnailUrl = filmstripThumbnails[0].url;
            }
          }

          // Determine media type - check file MIME type first for images
          let mediaType: "video" | "audio" | "image";
          if (file.type.startsWith("image/")) {
            mediaType = "image";
          } else if (processedMedia.metadata.hasVideo) {
            mediaType = "video";
          } else if (processedMedia.metadata.hasAudio) {
            mediaType = "audio";
          } else {
            mediaType = "image";
          }

          const newMediaItem: MediaItem = {
            id: uuidv4(),
            name: file.name,
            type: mediaType,
            fileHandle: null,
            blob: file,
            metadata: {
              // Images have no inherent duration (like graphics), duration is set on the clip
              duration: processedMedia.metadata.duration || 0,
              width: processedMedia.metadata.width || 0,
              height: processedMedia.metadata.height || 0,
              frameRate: processedMedia.metadata.frameRate || 0,
              codec: processedMedia.metadata.codec || "",
              sampleRate: processedMedia.metadata.sampleRate || 0,
              channels: processedMedia.metadata.channels || 0,
              fileSize: file.size,
            },
            thumbnailUrl,
            waveformData: processedMedia.waveformData?.peaks || null,
            filmstripThumbnails:
              filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
            sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified },
          };

          const updatedProject = {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: [...project.mediaLibrary.items, newMediaItem],
            },
            modifiedAt: Date.now(),
          };

          set({ project: updatedProject });

          try {
            await saveMediaBlob(
              updatedProject.id,
              newMediaItem.id,
              file,
              newMediaItem.metadata,
            );
          } catch (err) {
            console.error("[ProjectStore] Failed to persist media blob:", err);
          }

          if (isLargeFile && !thumbnailUrl) {
            setTimeout(async () => {
              try {
                const thumbs = await mediaBridge.generateThumbnailsForMedia(
                  file,
                  mediaType,
                );
                if (thumbs.length > 0) {
                  const currentProject = get().project;
                  const mediaIndex = currentProject.mediaLibrary.items.findIndex(
                    (m) => m.id === newMediaItem.id,
                  );
                  if (mediaIndex !== -1) {
                    const updatedItems = [...currentProject.mediaLibrary.items];
                    updatedItems[mediaIndex] = {
                      ...updatedItems[mediaIndex],
                      thumbnailUrl: thumbs[0].dataUrl,
                      filmstripThumbnails: thumbs.map((t) => ({
                        timestamp: t.timestamp,
                        url: t.dataUrl,
                      })),
                    };
                    set({
                      project: {
                        ...currentProject,
                        mediaLibrary: {
                          ...currentProject.mediaLibrary,
                          items: updatedItems,
                        },
                      },
                    });
                  }
                }
              } catch {
                // Background thumbnail generation is best-effort
              }
            }, 100);
          }

          return {
            success: true,
            actionId: newMediaItem.id,
          };
        } catch (error) {
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message:
                error instanceof Error ? error.message : "Unknown import error",
            },
          };
        }
      },

      deleteMedia: async (mediaId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "media/delete",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { mediaId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
          deleteMediaBlob(mediaId).catch((err) =>
            console.warn("[ProjectStore] Failed to delete media blob:", err),
          );
        }
        return result;
      },

      replaceMediaAsset: async (mediaId: string, file: File, sourceFolder?: string) => {
        const { project } = get();

        try {
          const mediaBridge = getMediaBridge();
          if (!mediaBridge.isInitialized()) {
            await initializeMediaBridge();
          }

          const importResult = await mediaBridge.importFile(file, true);

          if (!importResult.success || !importResult.media) {
            return {
              success: false,
              error: {
                code: "DECODE_ERROR" as const,
                message: importResult.error || "Failed to import media",
              },
            };
          }

          const processedMedia = importResult.media;

          let thumbnailUrl: string | null = null;
          const filmstripThumbnails: { timestamp: number; url: string }[] = [];

          if (
            processedMedia.thumbnails &&
            processedMedia.thumbnails.length > 0
          ) {
            for (const thumb of processedMedia.thumbnails) {
              let thumbUrl: string | null = null;

              if (thumb.dataUrl) {
                thumbUrl = thumb.dataUrl;
              } else if (thumb.canvas) {
                try {
                  if (thumb.canvas instanceof OffscreenCanvas) {
                    const blob = await thumb.canvas.convertToBlob({
                      type: "image/jpeg",
                      quality: 0.7,
                    });
                    thumbUrl = URL.createObjectURL(blob);
                  } else if (thumb.canvas instanceof HTMLCanvasElement) {
                    thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                  }
                } catch (e) {
                  console.warn("Failed to convert thumbnail canvas to URL:", e);
                }
              }

              if (thumbUrl) {
                filmstripThumbnails.push({
                  timestamp: thumb.timestamp,
                  url: thumbUrl,
                });
              }
            }

            if (filmstripThumbnails.length > 0) {
              thumbnailUrl = filmstripThumbnails[0].url;
            }
          }

          const updatedItem: MediaItem = {
            id: mediaId,
            name: file.name,
            type: processedMedia.metadata.hasVideo
              ? "video"
              : processedMedia.metadata.hasAudio
                ? "audio"
                : "image",
            fileHandle: null,
            blob: file,
            metadata: {
              duration: processedMedia.metadata.duration || 0,
              width: processedMedia.metadata.width || 0,
              height: processedMedia.metadata.height || 0,
              frameRate: processedMedia.metadata.frameRate || 0,
              codec: processedMedia.metadata.codec || "",
              sampleRate: processedMedia.metadata.sampleRate || 0,
              channels: processedMedia.metadata.channels || 0,
              fileSize: file.size,
            },
            thumbnailUrl,
            waveformData: processedMedia.waveformData?.peaks || null,
            filmstripThumbnails:
              filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
            isPlaceholder: false,
            sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified, folder: sourceFolder },
          };

          const updatedItems = project.mediaLibrary.items.map((item) =>
            item.id === mediaId ? updatedItem : item,
          );

          set({
            project: {
              ...project,
              mediaLibrary: {
                items: updatedItems,
              },
              modifiedAt: Date.now(),
            },
          });

          return {
            success: true,
            actionId: uuidv4(),
          };
        } catch (error) {
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message:
                error instanceof Error ? error.message : "Unknown import error",
            },
          };
        }
      },

      renameMedia: async (mediaId: string, name: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "media/rename",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { mediaId, name },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      getMediaItem: (mediaId: string) => {
        const { project } = get();
        return project.mediaLibrary.items.find((item) => item.id === mediaId);
      },

      setMediaWaveform: (mediaId: string, peaks: Float32Array) => {
        const { project } = get();
        if (!peaks || peaks.length === 0) return; // never cache an empty waveform
        const index = project.mediaLibrary.items.findIndex(
          (item) => item.id === mediaId,
        );
        if (index === -1 || (project.mediaLibrary.items[index].waveformData?.length ?? 0) > 0) {
          return;
        }
        const items = [...project.mediaLibrary.items];
        items[index] = { ...items[index], waveformData: peaks };
        // No modifiedAt bump: waveformData is runtime-only (stripped by
        // the serializer) so patching it must not trigger an autosave.
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items },
          },
        });
      },

      setMediaBlob: (mediaId: string, blob: Blob) => {
        const { project } = get();
        const index = project.mediaLibrary.items.findIndex(
          (item) => item.id === mediaId,
        );
        if (index === -1 || project.mediaLibrary.items[index].blob instanceof Blob) {
          return; // already has bytes — don't clobber
        }
        const items = [...project.mediaLibrary.items];
        items[index] = { ...items[index], blob };
        // Runtime-only, no modifiedAt bump (blobs are stripped on save).
        // Flipping item.blob null→Blob is what retriggers the lazy waveform/
        // filmstrip effects (their dep arrays watch !!mediaItem.blob) and
        // feeds playback, instead of every consumer re-fetching the bytes.
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items },
          },
        });
      },

      healClipDurationFromMedia: (clipId, mediaId, realDuration) => {
        if (!(realDuration > 0)) return;
        const { project } = get();
        const item = project.mediaLibrary.items.find((m) => m.id === mediaId);
        if (!item || item.type !== "audio") return;
        let target: any = null;
        let ownerTrack: any = null;
        for (const t of project.timeline.tracks) {
          const c = t.clips.find((cl) => cl.id === clipId);
          if (c) { target = c; ownerTrack = t; break; }
        }
        if (!target || !ownerTrack) return;
        const recorded = item.metadata?.duration ?? 0;
        const inP = target.inPoint ?? 0;
        const outP = target.outPoint ?? inP + target.duration;
        // Full untrimmed take = starts at source 0 and spans exactly its
        // (wrong) recorded length. Only then do we auto-extend — a user's
        // deliberate trim window is left alone.
        const isFullTake =
          inP <= 0.05 &&
          Math.abs(outP - inP - target.duration) < 0.05 &&
          Math.abs(target.duration - recorded) < 0.3;
        // Guard against noise: only heal an EGREGIOUS shortfall (e.g. 11s
        // saved as 1s), never a rounding difference.
        const tooShort =
          realDuration > target.duration + 1 && realDuration > target.duration * 1.5;
        const metaWrong = Math.abs(recorded - realDuration) > 0.5;
        if (!metaWrong && !(isFullTake && tooShort)) return;
        // Extend a full take up to the real length, but never past the next
        // clip on this track (no overlap, no ripple).
        const nextStart = ownerTrack.clips
          .filter((c: any) => c.id !== clipId && c.startTime > target.startTime)
          .reduce((m: number, c: any) => Math.min(m, c.startTime), Infinity);
        const room = Number.isFinite(nextStart) ? nextStart - target.startTime : realDuration;
        const newDur =
          isFullTake && tooShort
            ? Math.max(target.duration, Math.min(realDuration, room))
            : target.duration;
        set({
          project: {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: project.mediaLibrary.items.map((m) =>
                m.id === mediaId
                  ? { ...m, metadata: { ...m.metadata, duration: realDuration } }
                  : m,
              ),
            },
            timeline: {
              ...project.timeline,
              tracks: project.timeline.tracks.map((t) => ({
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId ? { ...c, duration: newDur, outPoint: inP + newDur } : c,
                ),
              })),
            },
            modifiedAt: Date.now(),
          },
        });
      },

      healSceneSlots: () => {
        const state = get();
        // The master only: a rebuild describes the master, and an open
        // sequence tab has its own tracks on project.timeline.
        if (state.sequenceFrame) return 0;
        const { project } = state;
        const overlays = readEngineOverlays();
        const plan = planSceneSlotHeal({
          tracks: project.timeline.tracks,
          media: project.mediaLibrary.items,
          textClips: overlays.textClips ?? [],
          shapeClips: overlays.shapeClips ?? [],
          markers: project.timeline.markers ?? [],
        });
        if (!plan) return 0;
        const eng = useEngineStore.getState();
        const te = eng.getTitleEngine();
        const ge = eng.getGraphicsEngine();
        for (const [id, startTime] of plan.textStarts) te?.updateTextClip(id, { startTime });
        for (const [id, startTime] of plan.shapeStarts) ge?.updateShapeClip(id, { startTime });
        const tracks = project.timeline.tracks.map((t) => ({
          ...t,
          clips: t.clips.map((c) => {
            const n = plan.clips.get(c.id);
            return n ? { ...c, startTime: n.startTime, duration: n.duration, outPoint: n.outPoint } : c;
          }),
        }));
        const markers = (project.timeline.markers ?? []).map((m) =>
          plan.markerTimes.has(m.id) ? { ...m, time: plan.markerTimes.get(m.id)! } : m,
        );
        const next = {
          ...project,
          textClips: te ? te.getAllTextClips() : project.textClips,
          shapeClips: ge ? ge.getAllShapeClips() : project.shapeClips,
          timeline: { ...project.timeline, tracks, markers },
          modifiedAt: Date.now(),
        };
        set({
          project: {
            ...next,
            timeline: { ...next.timeline, duration: calculateTimelineDuration(next as any) },
          },
        });
        console.info(
          `[editor] ${plan.healed.length} scene slot(s) matched to their footage:`,
          plan.healed.map((h) => `${h.clipId} ${h.from.toFixed(2)}s→${h.to.toFixed(2)}s`).join(", "),
        );
        return plan.healed.length;
      },

      setMediaFilmstrip: (mediaId, thumbs) => {
        const { project } = get();
        const index = project.mediaLibrary.items.findIndex(
          (item) => item.id === mediaId,
        );
        if (
          index === -1 ||
          (project.mediaLibrary.items[index].filmstripThumbnails?.length ?? 0) > 0
        ) {
          return;
        }
        const items = [...project.mediaLibrary.items];
        items[index] = { ...items[index], filmstripThumbnails: thumbs };
        // Mirrors setMediaWaveform: runtime-only patch, no modifiedAt bump
        // (blob: thumb URLs are session-scoped; recovery strips dead ones
        // and this regenerates lazily).
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items },
          },
        });
      },

      addPlaceholderMedia: (item: MediaItem) => {
        const { project } = get();
        set({
          project: {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: [...project.mediaLibrary.items, item],
            },
            modifiedAt: Date.now(),
          },
        });
      },

      setKieAIItemState: (mediaId: string, isPending: boolean, kieaiError: boolean) => {
        const { project } = get();
        const updatedItems = project.mediaLibrary.items.map((item) =>
          item.id === mediaId ? { ...item, isPending, kieaiError } : item,
        );
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items: updatedItems },
            modifiedAt: Date.now(),
          },
        });
      },

      replacePlaceholderMedia: async (mediaId: string, blob: Blob, name: string) => {
        const { project } = get();

        // For images use createImageBitmap (no mediaBridge dependency).
        // This avoids WASM initialisation races and works immediately in any context.
        let thumbnailUrl: string | null = null;
        let width = 0;
        let height = 0;

        if (blob.size > 0 && blob.type.startsWith("image/")) {
          try {
            const bitmap = await createImageBitmap(blob);
            width = bitmap.width;
            height = bitmap.height;

            const THUMB_SIZE = 320;
            const scale = Math.min(THUMB_SIZE / bitmap.width, THUMB_SIZE / bitmap.height, 1);
            const tw = Math.round(bitmap.width * scale);
            const th = Math.round(bitmap.height * scale);

            const canvas = new OffscreenCanvas(tw, th);
            const ctx = canvas.getContext("2d")!;
            ctx.drawImage(bitmap, 0, 0, tw, th);
            bitmap.close();

            const thumbBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 });
            thumbnailUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result as string);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(thumbBlob);
            });
          } catch (thumbErr) {
            console.warn("[ProjectStore] KieAI thumbnail generation failed:", thumbErr);
          }
        }

        const file = new File([blob], name, { type: blob.type || "image/png" });

        const updatedItem: MediaItem = {
          id: mediaId,
          name,
          type: "image",
          fileHandle: null,
          blob: file,
          metadata: {
            duration: 0,
            width,
            height,
            frameRate: 0,
            codec: "",
            sampleRate: 0,
            channels: 0,
            fileSize: file.size,
          },
          thumbnailUrl,
          waveformData: null,
          isPlaceholder: false,
          isPending: false,
        };

        const updatedItems = project.mediaLibrary.items.map((item) =>
          item.id === mediaId ? updatedItem : item,
        );

        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items: updatedItems },
            modifiedAt: Date.now(),
          },
        });

        try {
          await saveMediaBlob(project.id, mediaId, file, updatedItem.metadata);
        } catch (err) {
          console.error("[ProjectStore] Failed to persist KieAI result blob:", err);
        }
      },

      // Track actions
      addTrack: async (
        trackType: "video" | "audio" | "image" | "text" | "graphics",
        position?: number,
        name?: string,
      ) => {
        const { project, actionExecutor } = get();

        // FOUNDATION FIX (F5): apply in place (no pre-clone) so concurrent
        // callers can't clone the same stale base and drop one another's edit;
        // the executor serializes execute() and F4 rolls back on failure.
        const action: Action = {
          type: "track/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackType, position, ...(name ? { name } : {}) },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      removeTrack: async (trackId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/remove",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline },
              modifiedAt: Date.now(),
            },
          });
        }
        return result;
      },

      renameTrack: (trackId: string, name: string, role?: Track["role"]) => {
        const { project } = get();
        const trimmed = name.trim();
        if (!trimmed) return;
        set({
          project: {
            ...project,
            timeline: {
              ...project.timeline,
              tracks: project.timeline.tracks.map((t) =>
                // `role` rides along because naming and meaning are decided
                // at the same moment, and a name without its role leaves every
                // reader matching on text again — which is how a voice on
                // "Audio 1" became invisible to auto-duck.
                t.id === trackId
                  ? { ...t, name: trimmed, ...(role ? { role } : {}) }
                  : t
              ),
            },
            modifiedAt: Date.now(),
          },
        });
      },

      reorderTrack: async (trackId: string, newPosition: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/reorder",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, newPosition },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      lockTrack: async (trackId: string, locked: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/lock",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, locked },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      hideTrack: async (trackId: string, hidden: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/hide",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, hidden },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      muteTrack: async (trackId: string, muted: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/mute",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, muted },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      /**
       * THE CHANNEL FADER — same shape as muteTrack, for the same reasons.
       *
       * Through the executor, so a fader move is undoable and lands on
       * `Track.volume`, which is saved with the project and read by BOTH the
       * preview graph and the export mixer. The AudioMixer used to keep this in
       * React state and push it straight into the live audio graph: audible
       * immediately, gone on reload, never in the rendered file.
       */
      setTrackVolume: async (trackId: string, volume: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/volume",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, volume },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      setTrackPan: async (trackId: string, pan: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/pan",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, pan },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      soloTrack: async (trackId: string, solo: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/solo",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, solo },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      getTrack: (trackId: string) => {
        const { project } = get();
        return project.timeline.tracks.find((track) => track.id === trackId);
      },

      // Clip actions
      addClip: async (
        trackId: string,
        mediaId: string,
        startTime: number,
        duration?: number,
        opts?: {
          transform?: Partial<Transform>;
          keyframes?: Keyframe[];
          blendMode?: import("@openreel/core").BlendMode;
        },
      ) => {
        const { project, actionExecutor } = get();

        // FOUNDATION FIX (F5): apply in place (no pre-clone) so concurrent adds
        // can't clone the same stale base and drop one another's clip; the
        // executor serializes execute() and F4 rolls back on failure.
        const action: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            trackId,
            mediaId,
            startTime,
            // clip/add honours an explicit duration (images/graphics
            // default to 5s otherwise) — used for lyric-timed stills.
            ...(typeof duration === "number" && duration > 0 ? { duration } : {}),
            // Optional initial transform / keyframes / blend so the clip is
            // placed WITH its motion in ONE undoable action.
            ...(opts?.transform ? { transform: opts.transform } : {}),
            ...(opts?.keyframes ? { keyframes: opts.keyframes } : {}),
            ...(opts?.blendMode ? { blendMode: opts.blendMode } : {}),
          },
        };

        const result = await actionExecutor.execute(action, project);

        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      addClipToNewTrack: async (mediaId: string, startTime?: number) => {
        const { project, addTrack, getMediaItem } = get();

        const mediaItem = getMediaItem(mediaId);
        if (!mediaItem) {
          return {
            success: false,
            error: {
              code: "MEDIA_NOT_FOUND" as const,
              message: "Media item not found",
            },
          };
        }

        let trackType: "video" | "audio" | "image" | "text" | "graphics";
        if (mediaItem.type === "video") {
          trackType = "video";
        } else if (mediaItem.type === "audio") {
          trackType = "audio";
        } else if (mediaItem.type === "image") {
          trackType = "image";
        } else {
          trackType = "video";
        }

        const clipStartTime =
          startTime !== undefined
            ? startTime
            : calculateTimelineDuration(project);

        /**
         * A GRAPHIC GETS A GRAPHIC'S NAME.
         *
         * The same label the board handoff uses, so a timeline built from the
         * board and one built by dragging blocks in read identically. Counted
         * over the tracks that are already named this way rather than over all
         * video tracks — otherwise the first graphic on a two-camera edit would
         * come out as "Graphic 3".
         */
        const isGraphic = !!(mediaItem?.metadata as { graphic?: unknown } | undefined)?.graphic;
        const graphicName = isGraphic
          ? `Graphic ${project.timeline.tracks.filter((t) => /^Graphic \d+$/.test(t.name)).length + 1}`
          : undefined;

        const trackResult = await addTrack(trackType, undefined, graphicName);
        if (!trackResult.success) {
          return trackResult;
        }

        const { project: updatedProject, actionExecutor: exec } = get();
        const newTrack = updatedProject.timeline.tracks.find(
          (t) => t.clips.length === 0 && t.type === trackType,
        );

        if (!newTrack) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find newly created track",
            },
          };
        }

        const projectCopy = structuredClone(updatedProject);
        const action: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId: newTrack.id, mediaId, startTime: clipStartTime },
        };

        const result = await exec.execute(action, projectCopy);

        if (result.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };
          set({ project: finalProject });
        }
        return result;
      },

      separateAudio: (clipId: string) => asOneStep(get().actionHistory, "Separate audio", async () => {
        const { project, actionExecutor } = get();

        const videoClip = project.timeline.tracks
          .flatMap((t) => t.clips)
          .find((c) => c.id === clipId);

        if (!videoClip) {
          return {
            success: false,
            error: { code: "CLIP_NOT_FOUND" as const, message: "Clip not found" },
          };
        }

        const mediaItem = project.mediaLibrary.items.find(
          (m) => m.id === videoClip.mediaId,
        );

        if (
          !mediaItem ||
          mediaItem.type !== "video" ||
          !mediaItem.metadata?.channels ||
          mediaItem.metadata.channels === 0
        ) {
          return {
            success: false,
            error: {
              code: "MEDIA_NOT_FOUND" as const,
              message: "Media has no audio to separate",
            },
          };
        }

        // Determine how many audio tracks to separate
        const audioTrackCount = mediaItem.metadata.audioTrackCount ?? 1;

        // Apply all track/add and clip/add actions on a single project copy to
        // avoid race conditions from multiple store updates.
        const projectCopy = structuredClone(project);

        // Add new audio timeline tracks as needed (reuse ones with room: music
        // already playing there would sit under the separated sound's clip)
        const fits = (t: Track) => t.type === "audio" && !t.locked
          && trackHasRoom(t, videoClip.startTime, videoClip.startTime + videoClip.duration);
        const existingAudioCount = projectCopy.timeline.tracks.filter(fits).length;

        const newTrackIds: string[] = [];
        for (let i = existingAudioCount; i < audioTrackCount; i++) {
          const newTrackId = uuidv4();
          newTrackIds.push(newTrackId);
          const trackAction: Action = {
            type: "track/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { trackType: "audio", trackId: newTrackId },
          };
          const trackResult = await actionExecutor.execute(trackAction, projectCopy);
          if (!trackResult.success) {
            return {
              success: false,
              error: {
                code: "TRACK_NOT_FOUND" as const,
                message: "Failed to create audio track",
              },
            };
          }
        }

        // Capture audio track IDs from the (now-updated) projectCopy
        const audioTimelineTracks = projectCopy.timeline.tracks.filter(fits);

        if (audioTimelineTracks.length === 0) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find or create audio track",
            },
          };
        }

        // Add one clip per audio track in the source file
        let lastResult: ActionResult = {
          success: true,
        };

        for (let trackIdx = 0; trackIdx < audioTrackCount; trackIdx++) {
          const targetTrack = audioTimelineTracks[trackIdx];
          if (!targetTrack) break;

          const action: Action = {
            type: "clip/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: {
              trackId: targetTrack.id,
              mediaId: videoClip.mediaId,
              startTime: videoClip.startTime,
              audioTrackIndex: trackIdx,
              state: soundOf(videoClip),
            },
          };

          lastResult = await actionExecutor.execute(action, projectCopy);

          if (!lastResult.success) {
            break;
          }
          getSpeedEngine().copyClip(clipId, addedIdOf(action));
        }

        // The sound is on its own track now. Left on the picture too, the film
        // played it twice.
        if (lastResult.success && !videoClip.muted) {
          lastResult = await actionExecutor.execute(
            { type: "audio/setMuted", id: uuidv4(), timestamp: Date.now(), params: { clipId, muted: true } } as unknown as Action,
            projectCopy,
          );
        }

        if (lastResult.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };
          set({ project: finalProject });
        }

        return lastResult;
      }),

      removeClip: async (clipId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/remove",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      moveClip: async (clipId: string, startTime: number, trackId?: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/move",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, startTime, trackId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      trimClip: async (clipId: string, inPoint?: number, outPoint?: number, startTime?: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/trim",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, inPoint, outPoint, ...(startTime !== undefined ? { startTime } : {}) },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      splitClip: async (clipId: string, time: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/split",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, time },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          copyClipLook(clipId, action);
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      rippleDeleteClip: async (clipId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/rippleDelete",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      slipClip: async (clipId: string, delta: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/slip",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, delta },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      slideClip: async (clipId: string, delta: number) => {
        const { project, actionExecutor, getClip } = get();
        const clip = getClip(clipId);
        if (!clip) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Clip not found",
            },
          };
        }

        const track = project.timeline.tracks.find((t) =>
          t.clips.some((c) => c.id === clipId),
        );
        if (!track) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Track not found",
            },
          };
        }

        const sortedClips = [...track.clips].sort(
          (a, b) => a.startTime - b.startTime,
        );
        const clipIndex = sortedClips.findIndex((c) => c.id === clipId);
        const prevClip = clipIndex > 0 ? sortedClips[clipIndex - 1] : undefined;
        const nextClip =
          clipIndex < sortedClips.length - 1
            ? sortedClips[clipIndex + 1]
            : undefined;

        const action: Action = {
          type: "clip/slide",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            clipId,
            delta,
            prevClipId: prevClip?.id,
            nextClipId: nextClip?.id,
          },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      rollEdit: async (
        leftClipId: string,
        rightClipId: string,
        delta: number,
      ) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/roll",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { leftClipId, rightClipId, delta },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      trimToPlayhead: async (
        clipId: string,
        playheadTime: number,
        trimStart: boolean,
      ) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/trimToPlayhead",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, playheadTime, trimStart },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      getClip: (clipId: string) => {
        const { project } = get();
        for (const track of project.timeline.tracks) {
          const clip = track.clips.find((c) => c.id === clipId);
          if (clip) return clip;
        }
        return undefined;
      },

      /**
       * Update a text-clip (caption / title overlay) through ActionExecutor
       * so the change enters ActionHistory and is undoable. Captures the
       * current values BEFORE the action runs so the inverse-generator
       * has the data it needs — without `previous`, undo treats the
       * entry as no-op.
       *
       * Use this from EVERY caption mutation site (UI panels, voidspace
       * postMessage bridge, agent tools). Calling titleEngine.updateTextClip
       * directly bypasses history and breaks both manual undo AND the
       * chat's per-message snapshot revert.
       */
      updateTextClip: async (
        clipId: string,
        updates: Record<string, unknown>,
      ): Promise<ActionResult> => {
        const { project, actionExecutor } = get();
        const engine = useEngineStore.getState().getTitleEngine();
        if (!engine) {
          return {
            success: false,
            error: { code: "INVALID_PARAMS", message: "title engine not mounted" },
          };
        }
        const before = engine.getTextClip(clipId);
        if (!before) {
          return {
            success: false,
            error: { code: "CLIP_NOT_FOUND", message: `no text clip ${clipId}` },
          };
        }
        // Capture only the fields being changed — keeps the inverse
        // payload tight and avoids accidental "restore field that
        // wasn't touched" undo behaviour.
        const previous: Record<string, unknown> = {};
        for (const k of Object.keys(updates)) {
          // null, not undefined: "this field was not set" must survive a save.
          previous[k] = (before as unknown as Record<string, unknown>)[k] ?? null;
        }
        const action: Action = {
          type: "text/update",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, updates, previous },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      /**
       * Add a text-clip through ActionExecutor. Caller passes the
       * fully-formed TextClip (engine.createTextClip already gives
       * one — pass its result here to register history). Inverse is
       * text/remove(clipId).
       */
      addTextClip: async (textClip: any): Promise<ActionResult> => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "text/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { textClip },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      /**
       * Remove a text-clip through ActionExecutor. Captures the full
       * clip data into `previous` so undo can fully reconstruct it.
       */
      removeTextClip: async (clipId: string): Promise<ActionResult> => {
        const { project, actionExecutor } = get();
        const engine = useEngineStore.getState().getTitleEngine();
        const previous = engine?.getTextClip(clipId);
        if (!previous) {
          return {
            success: false,
            error: { code: "CLIP_NOT_FOUND", message: `no text clip ${clipId}` },
          };
        }
        const action: Action = {
          type: "text/remove",
          id: uuidv4(),
          timestamp: Date.now(),
          // Deep-clone previous so engine-side mutations after this
          // call (extremely unlikely on an already-removed clip but
          // cheap insurance) can't taint the inverse payload.
          params: { clipId, previous: JSON.parse(JSON.stringify(previous)) },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      copyClips: (clipIds: string[]) => {
        // The look and speed are kept beside the clip: after a cut the clip is gone.
        set({ clipboard: clipIds.map(copyOfClip).filter((c) => c !== null) });
      },

      pasteClips: (trackId: string, startTime: number) => asOneStep(get().actionHistory, "Paste", async () => {
        const { clipboard } = get();
        const results: ActionResult[] = [];

        if (clipboard.length === 0) {
          return [
            {
              success: false,
              error: {
                code: "INVALID_PARAMS" as const,
                message: "Clipboard is empty",
              },
            },
          ];
        }

        const minStartTime = Math.min(...clipboard.map((c) => placeOf(c).startTime));

        for (const copied of clipboard) {
          const clip = placeOf(copied);
          const newStartTime = startTime + clip.startTime - minStartTime;
          const type = "clip" in copied
            ? get().getMediaItem(copied.clip.mediaId)?.type ?? "video"
            : copied.engine.graphic ? "graphics" : "text";
          const fits = (t: Track) => !t.locked && (t.type === type || (type === "image" && t.type === "video"));
          const free = (t: Track) => trackHasRoom(t, newStartTime, newStartTime + clip.duration);
          // The asked track, then the one it came from, then any with room.
          const tracks = get().project.timeline.tracks.filter(fits);
          const rank = (t: Track) => (t.id === trackId ? 0 : t.id === clip.trackId ? 1 : 2);
          let target = [...tracks].sort((a, b) => rank(a) - rank(b)).find(free);
          if (!target) {
            const known = new Set(get().project.timeline.tracks.map((t) => t.id));
            const made = await get().addTrack(type);
            if (!made.success) {
              results.push(made);
              continue;
            }
            target = get().project.timeline.tracks.find((t) => !known.has(t.id))!;
          }
          results.push(await placeCopy(set, get, copied, target.id, newStartTime));
        }
        return results;
      }),

      duplicateClip: (clipId: string) => asOneStep(get().actionHistory, "Duplicate clip", async () => {
        const { project, addTrack } = get();
        const copied = copyOfClip(clipId);
        if (!copied) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Clip not found",
            },
          };
        }

        const { trackId, startTime } = placeOf(copied);
        const track = project.timeline.tracks.find((t) => t.id === trackId || t.clips.some((c) => c.id === clipId));
        if (!track) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Track not found",
            },
          };
        }

        const known = new Set(project.timeline.tracks.map((t) => t.id));
        const trackResult = await addTrack(track.type);
        if (!trackResult.success) {
          return trackResult;
        }
        const newTrack = get().project.timeline.tracks.find((t) => !known.has(t.id));
        if (!newTrack) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find newly created track",
            },
          };
        }
        return placeCopy(set, get, copied, newTrack.id, startTime);
      }),

      copyEffects: (clipId: string) => {
        if (get().getClip(clipId)) set({ copiedEffects: { effects: captureClipEngineState(clipId).effects } });
      },

      pasteEffects: async (clipId: string) => {
        const { copiedEffects } = get();
        if (!copiedEffects || !get().getClip(clipId)) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: copiedEffects ? "Clip not found" : "No effects in clipboard",
            },
          };
        }
        // The whole look: every effect, the grade, wheels, curves, HSL and LUT.
        asUndoStep(clipId, "Paste effects", () => {
          applyClipEngineState(clipId, { ...captureClipEngineState(clipId), effects: copiedEffects.effects });
          mirrorClipEffectsToProject(set, get, clipId);
        });
        return { success: true };
      },

      updateClipTransform: (
        clipId: string,
        transformUpdate: Partial<Transform>,
      ) => {
        const { project } = get();

        // Try timeline clips first
        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newTransform = {
            ...clip.transform,
            ...transformUpdate,
            position: {
              ...clip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...clip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...clip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };

          const newClips = [...track.clips];
          newClips[clipIndex] = { ...clip, transform: newTransform };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        // Try text clips
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            const newTransform = {
              ...textClip.transform,
              ...transformUpdate,
              position: {
                ...textClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...textClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...textClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            titleEngine.updateTextClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        // Try shape/SVG clips
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            const newTransform = {
              ...shapeClip.transform,
              ...transformUpdate,
              position: {
                ...shapeClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...shapeClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...shapeClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            graphicsEngine.updateShapeClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            const newTransform = {
              ...svgClip.transform,
              ...transformUpdate,
              position: {
                ...svgClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...svgClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...svgClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            graphicsEngine.updateSVGClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const sticker = graphicsEngine.getStickerClip(clipId);
          if (sticker) {
            const was = sticker.transform;
            graphicsEngine.updateStickerClip(clipId, {
              transform: {
                ...transformUpdate,
                position: { ...was.position, ...transformUpdate.position },
                scale: { ...was.scale, ...transformUpdate.scale },
                anchor: { ...was.anchor, ...transformUpdate.anchor },
              },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipBlendMode: (clipId: string, blendMode) => setClipLook(clipId, { blendMode }),

      updateClipBlendOpacity: (clipId: string, opacity: number) => {
        if (opacity < 0 || opacity > 100) {
          console.error("Blend opacity must be between 0 and 100");
          return false;
        }
        return setClipLook(clipId, { blendOpacity: opacity });
      },

      updateClipEmphasisAnimation: (clipId: string, emphasisAnimation) => setClipLook(clipId, { emphasisAnimation }),

      updateClipRotate3D: (
        clipId: string,
        rotate3d: { x: number; y: number; z: number },
      ) => {
        const { project } = get();

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, rotate3d },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipPerspective: (clipId: string, perspective: number) => {
        const { project } = get();

        if (perspective < 0) {
          console.error("Perspective must be non-negative");
          return false;
        }

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, perspective },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipTransformStyle: (
        clipId: string,
        transformStyle: "flat" | "preserve-3d",
      ) => {
        const { project } = get();

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, transformStyle },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      // Undo/Redo
      undo: async (floorArg?: unknown) => {
        const floor = typeof floorArg === "number" ? floorArg : 0;
        const { project, actionExecutor, actionHistory, clipUndoStack, clipRedoStack } = get();

        // Dual-stack undo/redo system: clipUndoStack handles graphics/text/svg/sticker clips created outside the main timeline
        // This prevents those creations from being mixed with ActionHistory which handles timeline operations.
        // TEMPORAL INTERLEAVE: take the clip-creation stack only when it is at
        // least as recent as the newest ActionHistory entry (moves/trims/etc.).
        // Otherwise a move made AFTER creating a caption would be shadowed —
        // Ctrl+Z would delete the caption instead of undoing the move. Defensive:
        // if either timestamp is missing, keep the legacy "clip stack first".
        const clipUndoTop = clipUndoStack[clipUndoStack.length - 1];
        const execUndoTs = actionHistory.peekUndoTimestamp();
        const takeClipUndo =
          clipUndoStack.length > 0 &&
          (execUndoTs == null ||
            clipUndoTop?.timestamp == null ||
            clipUndoTop.timestamp > execUndoTs ||
            // Same millisecond: a clip is made after its track and before its first edit.
            (clipUndoTop.timestamp === execUndoTs && actionHistory.peekUndo()?.action.type !== "clip/applyState"));
        if (takeClipUndo) {
          const top = clipUndoStack[clipUndoStack.length - 1];
          // Keep the clip as it is NOW (moved, restyled, timed) for redo.
          const liveClip = (() => {
            const eng = useEngineStore.getState();
            if (top.type === "text") return eng.getTitleEngine()?.getTextClip(top.clipId);
            const ge = eng.getGraphicsEngine();
            if (top.type === "shape") return ge?.getShapeClip(top.clipId);
            if (top.type === "svg") return ge?.getSVGClip(top.clipId);
            return ge?.getStickerClip(top.clipId);
          })();
          const entry: ClipHistoryEntry = { ...top, clipData: liveClip ?? top.clipData };
          let deleted = false;

          // Dispatch to appropriate engine based on clip type, then remove from engines' internal state
          if (entry.type === "shape") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteShapeClip(entry.clipId);
            }
          } else if (entry.type === "text") {
            const titleEngine = useEngineStore.getState().getTitleEngine();
            if (titleEngine) {
              deleted = titleEngine.deleteTextClip(entry.clipId);
            }
          } else if (entry.type === "svg") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteSVGClip(entry.clipId);
            }
          } else if (entry.type === "sticker") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteStickerClip(entry.clipId);
            }
          }

          if (deleted) {
            // Move entry from undo to redo stack for redo support, pop from undo
            const base = entry.type === "text" ? withCaptionHistory(project, entry.clipId, true) : project;
            set({
              project: { ...base, modifiedAt: Date.now() },
              clipUndoStack: clipUndoStack.slice(0, -1),
              clipRedoStack: [...clipRedoStack, { ...entry, hadEmptyTrackUndo: false }],
            });

            // Check if the track is now empty and should also be undone
            const trackId = entry.trackId;
            const updatedProject = get().project;
            const track = updatedProject.timeline.tracks.find(t => t.id === trackId);

            if (track) {
              // Check if track has any remaining clips based on track type
              let trackHasClips = false;

              if (track.type === "text") {
                const titleEngine = useEngineStore.getState().getTitleEngine();
                const textClips = titleEngine?.getAllTextClips() || [];
                trackHasClips = textClips.some(c => c.trackId === trackId);
              } else if (track.type === "graphics") {
                const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
                const shapeClips = graphicsEngine?.getAllShapeClips() || [];
                const svgClips = graphicsEngine?.getAllSVGClips() || [];
                const stickerClips = graphicsEngine?.getAllStickerClips() || [];
                trackHasClips = [...shapeClips, ...svgClips, ...stickerClips].some(c => c.trackId === trackId);
              } else if (track.type === "video" || track.type === "audio" || track.type === "image") {
                // For video/audio/image tracks, check clips array directly
                trackHasClips = track.clips.length > 0;
              }

              // If track is empty, check if previous action was creating this track
              if (!trackHasClips && entry.createdTrack) {
                // The caption brought this track with it; it goes with it.
                const p = get().project;
                set({ project: { ...p, timeline: { ...p.timeline, tracks: p.timeline.tracks.filter((t) => t.id !== trackId) } } });
              } else if (!trackHasClips && actionHistory.getUndoStackSize() > floor) {
                const { actionHistory } = get();
                const lastEntry = actionHistory.peekUndo();
                const lastAction = lastEntry?.action;

                // Map clip entry type to track type
                type TrackType = "video" | "audio" | "image" | "text" | "graphics";
                const clipTypeToTrackType: Record<string, TrackType> = {
                  text: "text",
                  shape: "graphics",
                  svg: "graphics",
                  sticker: "graphics",
                };
                const expectedTrackType: TrackType = clipTypeToTrackType[entry.type] || (track.type as TrackType);
                const actionTrackType = lastAction?.params?.trackType as string | undefined;

                if (lastAction &&
                    lastAction.type === "track/add" &&
                    actionTrackType === expectedTrackType) {
                  // Also undo the track creation
                  const trackUndoResult = await actionExecutor.undo(get().project);
                  if (trackUndoResult.success) {
                    // Update the redo entry to indicate track was also undone
                    const updatedRedoStack = get().clipRedoStack;
                    if (updatedRedoStack.length > 0) {
                      const lastRedoEntry = updatedRedoStack[updatedRedoStack.length - 1];
                      set({
                        project: { ...get().project },
                        clipRedoStack: [
                          ...updatedRedoStack.slice(0, -1),
                          { ...lastRedoEntry, hadEmptyTrackUndo: true, trackType: expectedTrackType },
                        ],
                      });
                    }
                  }
                }
              }
            }

            return { success: true };
          }
          // Already deleted some other way (the Delete key, remove_clip): there
          // is nothing left to undo, so go on to the edit before it. Leaving
          // the entry here blocked every older creation behind it.
          set({ clipUndoStack: clipUndoStack.slice(0, -1) });
          return get().undo(floor);
        }

        // Fall back to action executor for timeline operations, track changes, media operations, etc.
        // An edit made inside a sequence is undone inside it: open it first.
        alignSequenceContext(actionHistory.peekUndo()?.context);
        const result = await actionExecutor.undo(get().project);
        if (result.success) {
          // Bump modifiedAt so the hash-gated autosave persists the undone
          // state — previously an undo that changed no clip/track COUNT
          // (moves, effect tweaks, clip/applyState) was never written.
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return result;
      },

      redo: async () => {
        const { actionExecutor, actionHistory, clipUndoStack, clipRedoStack } = get();

        // Inverse of undo: restore clip from redo stack by recreating it with saved clipData.
        // TEMPORAL INTERLEAVE (mirror of undo): redo re-applies undone actions
        // OLDEST-first, so take the clip-redo stack only when its top is at least
        // as OLD as the ActionHistory redo top. Defensive fallback to legacy
        // "clip stack first" when a timestamp is missing.
        const clipRedoTop = clipRedoStack[clipRedoStack.length - 1];
        const execRedoTs = actionHistory.peekRedoTimestamp();
        const takeClipRedo =
          clipRedoStack.length > 0 &&
          (execRedoTs == null ||
            clipRedoTop?.timestamp == null ||
            clipRedoTop.timestamp <= execRedoTs);
        if (takeClipRedo) {
          const entry = clipRedoStack[clipRedoStack.length - 1];
          let newTrackId: string | undefined;

          // If the track was also undone, redo the track creation first
          if (entry.hadEmptyTrackUndo && entry.trackType) {
            const trackRedoResult = await actionExecutor.redo(get().project);
            if (!trackRedoResult.success) {
              return trackRedoResult;
            }
            // Find the newly created track (most recent track of the same type)
            const updatedProject = get().project;
            const tracksOfType = updatedProject.timeline.tracks.filter(
              t => t.type === entry.trackType
            );
            if (tracksOfType.length > 0) {
              // The last track of this type should be the newly created one
              newTrackId = tracksOfType[tracksOfType.length - 1].id;
            }
            set({ project: { ...updatedProject } });
          }

          // Use the new track ID if track was recreated, otherwise use original
          const targetTrackId = newTrackId || entry.trackId;

          if (entry.createdTrack && !get().project.timeline.tracks.some((t) => t.id === entry.trackId)) {
            const p = get().project;
            set({ project: { ...p, timeline: { ...p.timeline, tracks: [{ ...entry.createdTrack }, ...p.timeline.tracks] } } });
          }

          // The same clip comes back, with the same id: later edits in the
          // history (moves, restyles) point at that id.
          const restored = reinsertCreatedClip(entry, targetTrackId);

          if (restored) {
            // Update the entry with new track ID for future undo/redo
            const updatedEntry = newTrackId
              ? { ...entry, trackId: newTrackId, clipData: { ...entry.clipData, trackId: newTrackId } }
              : entry;

            // Move entry from redo back to undo stack, pop from redo
            const redone = entry.type === "text" ? withCaptionHistory(get().project, entry.clipId, false) : get().project;
            set({
              project: { ...redone, modifiedAt: Date.now() },
              clipUndoStack: [...clipUndoStack, updatedEntry],
              clipRedoStack: clipRedoStack.slice(0, -1),
            });
            return { success: true };
          }
        }

        // Fall back to action executor for timeline operations
        alignSequenceContext(actionHistory.peekRedo()?.context);
        const result = await actionExecutor.redo(get().project);
        if (result.success) {
          // Same rationale as undo(): make the redone state autosave-eligible.
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return result;
      },

      canUndo: () => {
        const { actionHistory, clipUndoStack } = get();
        // Check both undo sources: clip-specific stack takes precedence, then global action history
        return clipUndoStack.length > 0 || actionHistory.canUndo();
      },

      canRedo: () => {
        const { actionHistory, clipRedoStack } = get();
        // Check both redo sources: clip-specific stack takes precedence, then global action history
        return clipRedoStack.length > 0 || actionHistory.canRedo();
      },

      createSnapshot: (name: string) =>
        get().actionHistory.createSnapshot(name, get().clipUndoStack.length),

      restoreToSnapshot: async (snapshotId: string) => {
        const refuse = (message: string) => ({ success: false as const, undone: 0, error: { code: "INVALID_PARAMS" as const, message } });
        const { actionHistory } = get();
        const snap = actionHistory.getSnapshots().find((s) => s.id === snapshotId);
        if (!snap) return refuse("MARK_GONE: this checkpoint is no longer in the edit history. Nothing was changed.");
        const mainFloor = snap.stackIndex;
        const clipFloor = snap.clipStackIndex;
        if (typeof clipFloor !== "number") {
          return refuse("MARK_TOO_OLD: this checkpoint does not say which captions existed when it was made, so going back would leave some behind. Nothing was changed.");
        }
        const main = () => get().actionHistory.getUndoStackSize();
        const clips = () => get().clipUndoStack.length;
        if (actionHistory.getHistoryEntries().slice(mainFloor).some((e) => !e.inverseAction)) {
          return refuse("CANNOT_UNDO: an edit made after this checkpoint cannot be undone. Nothing was changed.");
        }

        // Everything a failed step could have touched, so a restore that
        // cannot finish leaves the film as it was found.
        const keep = {
          project: { ...get().project, timeline: JSON.parse(JSON.stringify(get().project.timeline)) },
          sequenceFrame: get().sequenceFrame,
          sequenceTabs: get().sequenceTabs,
          overlays: readEngineOverlays(),
          history: actionHistory.serialize(),
          clipUndoStack: get().clipUndoStack,
          clipRedoStack: get().clipRedoStack,
          engines: get().project.timeline.tracks.flatMap((t) => t.clips.map((c) => [c.id, captureClipEngineState(c.id)] as const)),
        };
        let undone = 0;
        let failed: string | null = null;
        // Both stacks, newest entry first (`undo` picks by time), until each is
        // back at the depth the mark recorded.
        while (main() > mainFloor || clips() > clipFloor) {
          const before = main() + clips();
          const r = await get().undo(mainFloor);
          if (!r.success || main() + clips() >= before) { failed = r.error?.message ?? "an edit could not be undone"; break; }
          undone++;
        }
        // The person had undone past the mark: go forward to it again.
        while (!failed && (main() < mainFloor || clips() < clipFloor)) {
          const before = main() + clips();
          const r = await get().redo();
          if (!r.success || main() + clips() <= before) failed = r.error?.message ?? "an edit could not be redone";
        }
        if (!failed && (main() !== mainFloor || clips() !== clipFloor)) failed = "the history did not line up with the checkpoint";
        if (failed) {
          loadEngineOverlays(keep.overlays);
          for (const [id, state] of keep.engines) applyClipEngineState(id, state);
          get().actionHistory.restore(keep.history);
          set({ project: { ...keep.project, modifiedAt: Date.now() }, sequenceFrame: keep.sequenceFrame, sequenceTabs: keep.sequenceTabs, clipUndoStack: keep.clipUndoStack, clipRedoStack: keep.clipRedoStack });
          return refuse(`RESTORE_FAILED: ${failed}. Nothing was changed.`);
        }
        // Tick modifiedAt to push subscribers (autosave) and fan out a fresh project ref.
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return { success: true, undone };
      },

      serializeHistory: () => {
        const { actionHistory, clipUndoStack, clipRedoStack } = get();
        return JSON.stringify({ ...actionHistory.serialize(), clipUndoStack, clipRedoStack });
      },

      restoreHistory: (json: string) => {
        const data = JSON.parse(json);
        get().actionHistory.restore(data);
        // Saves made before the caption stack was kept: their marks have no
        // clip depth either, so a restore to one refuses rather than guesses.
        set({
          clipUndoStack: Array.isArray(data?.clipUndoStack) ? data.clipUndoStack : [],
          clipRedoStack: Array.isArray(data?.clipRedoStack) ? data.clipRedoStack : [],
        });
      },

      // Execute arbitrary action
      executeAction: async (action: Action) => {
        const { project, actionExecutor } = get();
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      // Computed values
      getTimelineDuration: () => {
        const { project } = get();
        return calculateTimelineDuration(project);
      },

      // Auto-save methods
      initializeAutoSave: async () => {
        await initializeAutoSave();
        autoSaveManager.start(
          projectSnapshotForSave,
          // Capture serialised ActionHistory alongside every autosave
          // so undo/redo + named snapshots survive page reloads. Without
          // this the chat's per-message rewind bookmarks become dangling
          // pointers the moment the tab closes — the bookmark holds a
          // stackIndex but the stack has been wiped.
          () => {
            try {
              return get().serializeHistory();
            } catch {
              return null;
            }
          },
        );

        // Subscribe to project state changes to mark as dirty for auto-save
        // Uses Zustand's subscribeWithSelector middleware to detect changes to project object only
        // Trigger auto-save when any project field changes (timeline, media, settings, etc.)
        useProjectStore.subscribe(
          (state) => state.project,
          () => {
            autoSaveManager.markDirty();
          },
        );
        // Also re-mark dirty when the actionHistory's stacks change —
        // pure undo/redo (without a project mutation between) doesn't
        // bump `project`, but the history itself differs and we want
        // it persisted. The history's notify fires on every push /
        // undo / redo / snapshot mutation.
        try {
          const { actionHistory } = get();
          actionHistory.subscribe(() => autoSaveManager.markDirty());
        } catch {
          /* older builds without subscribe — no-op */
        }
      },

      checkForRecovery: async () => {
        const { project } = get();
        return autoSaveManager.checkForRecovery(project.id);
      },

      recoverFromAutoSave: async (saveId: string) => {
        // Use the with-history variant so a reload restores undo/redo
        // + named snapshots alongside the project. Old autosaves
        // (no historyData) still recover with a fresh history — same
        // behaviour as before this change.
        const recovered = await autoSaveManager.recoverWithHistory(saveId);
        const recoveredProject = recovered?.project ? normalizeSavedEditorProject(recovered.project) : null;
        const persistedHistory = recovered?.historyData ?? null;
        if (recoveredProject) {
          const storedMedia = await loadProjectMedia(recoveredProject.id);
          const blobMap = new Map(storedMedia.map((m) => [m.id, m.blob]));

          const restoredItems = await Promise.all(
            recoveredProject.mediaLibrary.items.map((item) =>
              restoreMediaItem(item, blobMap.get(item.id)),
            ),
          );

          const projectWithMedia: Project = {
            ...recoveredProject,
            mediaLibrary: {
              ...recoveredProject.mediaLibrary,
              items: restoredItems,
            },
          };

          const titleEngine = useEngineStore.getState().getTitleEngine();
          const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

          // Local-recovery is the COMMON reopen path (it wins over the
          // Firestore blob and skips loadProject entirely) — restore video
          // effects + color grading here too or they only survive reloads
          // that happen to cold-load from Firestore.
          try {
            const effectsState = (recoveredProject as any).effectsState;
            console.log(`[recoverFromAutoSave] effectsState: ${effectsState ? Object.keys(effectsState).length + ' clip(s)' : 'ABSENT'}`);
            if (effectsState) getEffectsBridge().restoreAllEffects(effectsState);
            const speedState = (recoveredProject as any).speedState;
            console.log(`[recoverFromAutoSave] speedState: ${speedState ? Object.keys(speedState).length + ' clip(s)' : 'ABSENT'}`);
            if (speedState) getSpeedEngine().restoreAll(speedState);
          } catch (e) {
            console.warn('[recoverFromAutoSave] effects restore failed:', e);
          }

          if (titleEngine && recoveredProject.textClips) {
            titleEngine.loadTextClips(recoveredProject.textClips);
          }
          if (graphicsEngine) {
            if (recoveredProject.shapeClips) {
              graphicsEngine.loadShapeClips(recoveredProject.shapeClips);
            }
            if (recoveredProject.svgClips) {
              graphicsEngine.loadSVGClips(recoveredProject.svgClips);
            }
            if (recoveredProject.stickerClips) {
              graphicsEngine.loadStickerClips(recoveredProject.stickerClips);
            }
          }

          const newHistory = withSequenceContext(new ActionHistory());
          // Rehydrate undo/redo + named snapshots from the autosave
          // record. Older autosaves (no historyData) leave history
          // empty — same behaviour as before this change.
          const newExecutor = new ActionExecutor(newHistory, EXECUTOR_OPTIONS);
          set({
            project: projectWithMedia,
            actionHistory: newHistory,
            actionExecutor: newExecutor,
            clipUndoStack: [],
            clipRedoStack: [],
            error: null,
            sequenceFrame: null,
            sequenceTabs: [],
          });
          if (persistedHistory) {
            try {
              get().restoreHistory(persistedHistory);
            } catch (e) {
              console.warn("[recover] history restore failed, starting fresh:", e);
            }
          }

          await projectManager.addToRecent(projectWithMedia);
          return true;
        }
        return false;
      },

      forceSave: async () => {
        const { project } = get();
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        const fullProject: Project = {
          ...project,
          textClips: titleEngine?.getAllTextClips() || [],
          shapeClips: graphicsEngine?.getAllShapeClips() || [],
          svgClips: graphicsEngine?.getAllSVGClips() || [],
          stickerClips: graphicsEngine?.getAllStickerClips() || [],
        };
        await autoSaveManager.forceSave(fullProject);
      },

      getFullProject: (): Project => {
        const { project } = get();
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        return {
          ...project,
          textClips: titleEngine?.getAllTextClips() || [],
          shapeClips: graphicsEngine?.getAllShapeClips() || [],
          svgClips: graphicsEngine?.getAllSVGClips() || [],
          stickerClips: graphicsEngine?.getAllStickerClips() || [],
        };
      },

      // Text clip actions

      /**
       * Create a new text clip with default styling
       * Create text clips using TitleEngine with default styling
       */
      createTextClip: (
        trackId: string,
        startTime: number,
        text: string,
        duration: number = 5,
        style?: Partial<TextStyle>,
      ) => {
        const titleEngine = useEngineStore.getState().titleEngine;
        if (!titleEngine) {
          console.error("TitleEngine not available yet");
          return null;
        }

        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        const textClip = titleEngine.createTextClip({
          trackId,
          startTime,
          text,
          duration,
          style,
        });

        // Push to undo stack for undo support (separate from main timeline undo/redo)
        // This prevents text clip creation from being conflated with timeline operations
        const { clipUndoStack } = get();
        get().actionHistory.dropSnapshotsAboveClipDepth(clipUndoStack.length);
        const historyEntry: ClipHistoryEntry = {
          type: "text",
          clipId: textClip.id,
          trackId,
          clipData: { ...textClip }, // Store full clip data for redo reconstruction
          timestamp: Date.now(),
        };

        set({
          project: {
            ...project,
            // Snapshot sync — project.textClips is the persisted SSOT the
            // loader rebuilds the engine from; without this, every remote
            // tick wipes clips that existed only inside the title engine.
            textClips: titleEngine.getAllTextClips(),
            modifiedAt: Date.now(), // Mark project as modified
          },
          clipUndoStack: [...clipUndoStack, historyEntry], // Push entry to undo stack
          clipRedoStack: [], // Clear redo stack since new action clears future history
        });

        return textClip;
      },

      /**
       * Update text content in real-time
       * Update text content and style
       */
      updateTextContent: (clipId: string, text: string) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateText(clipId, text);
        if (updatedClip) {
          // Mirror the engine's clips back into project.textClips — the
          // title engine is the live source of truth, but autosave +
          // project_state serialization + reload all read project.textClips.
          // Without this, the edit lives only in the engine and is lost on
          // refresh (stale snapshot serialized) and reset on any rebuild that
          // re-hydrates the engine from the snapshot. (Fixes caption edits
          // not persisting.)
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update text style
       * Update text content and style
       */
      updateTextStyle: (clipId: string, style: Partial<TextStyle>) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateStyle(clipId, style);
        if (updatedClip) {
          // Sync engine → project.textClips so style edits (font, size,
          // colour) persist across autosave / reload. See updateTextContent.
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update text animation preset
       * Apply text animation presets
       */
      updateTextAnimation: (clipId: string, animation: TextAnimation) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateTextClip(clipId, { animation });
        if (updatedClip) {
          // Sync engine → project.textClips so the change persists. See updateTextContent.
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update kinetic-caption fields (word highlight on/off + active colour).
       */
      updateCaptionFields: (
        clipId: string,
        fields: {
          captionHighlight?: boolean;
          captionHighlightColor?: string;
          captionAnimation?: CaptionAnimationStyle;
        },
      ) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }
        const updatedClip = titleEngine.updateTextClip(clipId, fields);
        if (updatedClip) {
          // Sync engine → project.textClips so the highlight colour / word-
          // highlight toggle persists across autosave / reload. See updateTextContent.
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update text clip transform (position, scale, rotation)
       * Text Overlay System
       */
      updateTextTransform: (clipId: string, transform: Partial<Transform>) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateTextClip(clipId, { transform });
        if (updatedClip) {
          // Sync engine → project.textClips so dragging/scaling a caption
          // persists across autosave / reload. See updateTextContent.
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Get a text clip by ID
       */
      getTextClip: (clipId: string) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return undefined;
        }
        return titleEngine.getTextClip(clipId);
      },

      /**
       * Get all text clips
       */
      getAllTextClips: () => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return [];
        }
        return titleEngine.getAllTextClips();
      },

      /**
       * Update text clip keyframes for entry/exit transitions
       */
      updateTextClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateTextClip(clipId, { keyframes });
        if (updatedClip) {
          // Sync engine → project.textClips so caption keyframes persist across
          // autosave / reload / cloud render (see updateStyle).
          set({ project: { ...get().project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      // Text animation actions

      /**
       * Apply text animation preset to a text clip
       * Apply text animation presets (typewriter, fade, slide, bounce, scale, rotate, wave)
       */
      applyTextAnimationPreset: (
        clipId: string,
        preset: TextAnimationPreset,
        inDuration: number = 0.5,
        outDuration: number = 0.5,
        params?: Partial<TextAnimationParams>,
      ) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return null;
        }

        const animation = textAnimationEngine.createAnimationPreset(
          preset,
          inDuration,
          outDuration,
          params,
        );

        const updatedClip = titleEngine.updateTextClip(clipId, { animation });

        if (updatedClip) {
          const { project } = get();
          // Sync engine → project.textClips so the animation preset persists
          // across autosave / reload / cloud render (see updateStyle).
          set({ project: { ...project, textClips: titleEngine.getAllTextClips(), modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Get available animation presets
       * Text animation presets
       */
      getAvailableAnimationPresets: () => {
        return textAnimationEngine.getAvailablePresets();
      },

      // Subtitle actions - subtitles are now created as text clips on a "Captions" track

      /**
       * Add a subtitle as a text clip on a Captions track
       */
      addSubtitle: async (subtitle) => {
        const { createTextClip } = get();

        // Find-or-create the SINGLE canonical captions track. Reuse the avatar
        // pipeline's "track-captions" id so BOTH caption entry points share ONE
        // track (consistent), and create it SYNCHRONOUSLY (no async addTrack +
        // rename) so a burst of phrases can't race into duplicate "Captions" /
        // "Text N" tracks — the rename used to be reverted by the live merge.
        let createdTrack: Track | undefined;
        let captionsTrack =
          get().project.timeline.tracks.find((t) => t.id === "track-captions") ??
          get().project.timeline.tracks.find(
            (t) => t.type === "text" && t.name === "Captions",
          );

        if (!captionsTrack) {
          const newTrack: Track = {
            id: "track-captions",
            type: "text",
            name: "Captions",
            clips: [],
            transitions: [],
            locked: false,
            hidden: false,
            muted: false,
            solo: false,
          };
          captionsTrack = newTrack;
          createdTrack = newTrack;
          set((state) => ({
            project: {
              ...state.project,
              timeline: {
                ...state.project.timeline,
                tracks: [newTrack, ...state.project.timeline.tracks],
              },
            },
          }));
        }

        const duration = subtitle.endTime - subtitle.startTime;

        // Produce the SAME viral caption look the avatar pipeline
        // (voidspace-loader) makes: large (proportional to comp height), bold
        // Anton, outlined + shadowed, with kinetic word-pop.
        const compHeight = get().project.settings?.height || 1080;
        const fontSize = Math.round(compHeight * 0.072);
        const viralStyle: Partial<TextStyle> = {
          fontFamily: "Anton",
          fontSize,
          fontWeight: "bold",
          color: "#FFFFFF",
          textAlign: "center",
          strokeColor: "#000000",
          strokeWidth: Math.max(4, Math.round(fontSize * 0.09)),
          shadowColor: "rgba(0,0,0,0.9)",
          shadowBlur: Math.round(fontSize * 0.18),
          shadowOffsetX: 0,
          shadowOffsetY: Math.round(fontSize * 0.06),
        };

        const created = createTextClip(
          captionsTrack.id,
          subtitle.startTime,
          subtitle.text,
          duration,
          viralStyle,
        );

        if (created && createdTrack) {
          const stack = get().clipUndoStack;
          set({ clipUndoStack: [...stack.slice(0, -1), { ...stack[stack.length - 1], createdTrack }] });
        }

        if (created) {
          // Per-word timing (clip-relative) drives the kinetic word highlight;
          // bottom-centre placement matches the pipeline captions.
          const clipWords = (subtitle.words ?? [])
            .filter((w) => w && typeof w.text === "string")
            .map((w) => ({
              text: w.text,
              start: Math.max(0, w.startTime - subtitle.startTime),
              end: Math.max(0, w.endTime - subtitle.startTime),
            }));
          const titleEngine = useEngineStore.getState().getTitleEngine();
          titleEngine?.updateTextClip(created.id, {
            transform: { position: { x: 0.5, y: 0.85 } },
            ...(clipWords.length > 0
              ? {
                  captionWords: clipWords,
                  captionHighlight: subtitle.animationStyle !== "none",
                  captionHighlightColor: "#FFE600",
                  captionAnimation: subtitle.animationStyle ?? "word-highlight",
                }
              : {}),
          });
          // Snapshot sync (same reason as createTextClip): persist the
          // engine's captions into project.textClips or the next loader
          // tick rebuilds the engine without them.
          set({ project: { ...get().project, textClips: titleEngine?.getAllTextClips() ?? get().project.textClips, modifiedAt: Date.now() } });
        }
      },

      /**
       * Remove a subtitle from the timeline
       */
      removeSubtitle: (subtitleId) => {
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              subtitles: state.project.timeline.subtitles.filter(
                (s) => s.id !== subtitleId,
              ),
            },
          },
        }));
      },

      /**
       * Update a subtitle
       */
      updateSubtitle: (subtitleId, updates) => {
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              subtitles: state.project.timeline.subtitles.map((s) =>
                s.id === subtitleId ? { ...s, ...updates } : s,
              ),
            },
            // Autosave is hash-gated on modifiedAt — without the bump a
            // subtitle edit was never persisted until some LATER edit
            // happened to change the hash.
            modifiedAt: Date.now(),
          },
        }));
      },

      /**
       * Get a subtitle by ID
       */
      getSubtitle: (subtitleId) => {
        return get().project.timeline.subtitles.find(
          (s) => s.id === subtitleId,
        );
      },

      importSRT: async (srtContent: string) => {
        const parsed = parseSRT(srtContent);
        for (const subtitle of parsed.subtitles) await get().addSubtitle(subtitle);
        return {
          success: parsed.success,
          errors: parsed.errors.map((e) => `Line ${e.line}: ${e.message}`),
        };
      },

      exportSRT: async () =>
        exportSRT(
          captionClips(get()).map((c) => ({
            id: c.id,
            text: c.text,
            startTime: c.startTime,
            endTime: c.startTime + c.duration,
          })),
        ),

      applySubtitleStylePreset: async (presetName: string) => {
        const look = SUBTITLE_STYLE_PRESETS[presetName];
        if (!look) return false;
        const { height } = get().project.settings;
        const y = { top: 0.12, center: 0.5, bottom: 0.85 }[look.position];
        for (const clip of captionClips(get())) {
          await get().updateTextClip(clip.id, {
            style: {
              ...clip.style,
              fontFamily: look.fontFamily,
              // The looks are drawn for a 480 line picture.
              fontSize: Math.round(Math.min(look.fontSize / 480, 0.09) * height),
              color: look.color,
              backgroundColor: look.backgroundColor,
              strokeWidth: 0,
            },
            transform: { ...clip.transform, position: { x: 0.5, y } },
            ...(look.highlightColor && { captionHighlightColor: look.highlightColor }),
          });
        }
        return true;
      },

      getSubtitleStylePresets: async () => {
        const subtitleEngine = await useEngineStore
          .getState()
          .getSubtitleEngine();
        return subtitleEngine.getStylePresets();
      },

      // Marker actions

      /**
       * The beat grid, written where it survives a reload.
       *
       * Bumps `modifiedAt` deliberately: the autosave is hash-gated on it, so
       * without the bump an analysis would sit in memory until some unrelated
       * edit happened to trigger a save — the same way a subtitle edit used to
       * go missing (see `updateSubtitle`).
       */
      setBeatGrid: (beatMarkers, beatAnalysis) => {
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              beatMarkers,
              ...(beatAnalysis ? { beatAnalysis } : {}),
            },
            modifiedAt: Date.now(),
          },
        }));
      },

      addMarker: (time, label = "Marker", color = "#3b82f6") => {
        const newMarker: import("@openreel/core").Marker = {
          id: `marker-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          time,
          label,
          color,
        };
        editMarkers(get, "Add marker", () => set((state) => ({
          project: {
            ...state.project,
            modifiedAt: Date.now(),
            timeline: {
              ...state.project.timeline,
              markers: [...state.project.timeline.markers, newMarker],
            },
          },
        })));
      },

      removeMarker: (markerId) => {
        editMarkers(get, "Delete marker", () => set((state) => ({
          project: {
            ...state.project,
            modifiedAt: Date.now(),
            timeline: {
              ...state.project.timeline,
              markers: state.project.timeline.markers.filter(
                (m) => m.id !== markerId,
              ),
            },
          },
        })));
      },

      updateMarker: (markerId, updates) => {
        editMarkers(get, "Edit marker", () => set((state) => ({
          project: {
            ...state.project,
            modifiedAt: Date.now(),
            timeline: {
              ...state.project.timeline,
              markers: state.project.timeline.markers.map((m) =>
                m.id === markerId ? { ...m, ...updates } : m,
              ),
            },
          },
        })));
      },

      getMarker: (markerId) => {
        const state = get();
        return state.project.timeline.markers.find((m) => m.id === markerId);
      },

      getMarkers: () => {
        const state = get();
        return state.project.timeline.markers;
      },

      // Graphics actions

      /**
       * Create a shape clip
       * Create shape clips using GraphicsEngine
       */
      createShapeClip: (
        trackId: string,
        startTime: number,
        shapeType: ShapeType,
        duration: number = 5,
        style?: Partial<ShapeStyle>,
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Verify track exists
        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        // Create shape clip using GraphicsEngine
        // The GraphicsEngine stores the clip internally in its own state
        const shapeClip = graphicsEngine.createShape(
          {
            shapeType,
            width: 200,
            height: 200,
            style,
          },
          trackId,
          startTime,
          duration,
        );

        // Push to clip-specific undo stack (separate from timeline undo/redo)
        // This keeps graphics operations isolated from timeline operations in history
        const { clipUndoStack } = get();
        get().actionHistory.dropSnapshotsAboveClipDepth(clipUndoStack.length);
        const historyEntry: ClipHistoryEntry = {
          type: "shape",
          clipId: shapeClip.id,
          trackId,
          clipData: { ...shapeClip }, // Store full clip data for redo reconstruction
          timestamp: Date.now(),
        };

        // Trigger re-render by updating project state
        // Zustand subscribers will react to project object reference change
        set({
          project: {
            ...project,
            modifiedAt: Date.now(),
          },
          clipUndoStack: [...clipUndoStack, historyEntry], // Add to undo stack
          clipRedoStack: [], // Clear redo stack since new action clears future history
        });

        return shapeClip;
      },

      /**
       * Update shape style properties
       * Update shape properties
       */
      updateShapeStyle: (clipId: string, style: Partial<ShapeStyle>) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Get the shape clip from GraphicsEngine
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (!shapeClip) {
          console.error(`Shape clip ${clipId} not found`);
          return null;
        }

        // Update the shape style in GraphicsEngine's internal state
        const updatedClip = graphicsEngine.updateShapeStyle(shapeClip, style);

        // Trigger re-render by updating project state reference (doesn't need full project clone)
        // This notifies Zustand subscribers that state has changed via modifiedAt timestamp change
        const { project } = get();
        set({
          project: {
            ...project,
            modifiedAt: Date.now(), // Cheap way to signal change without modifying project content
          },
        });

        return updatedClip;
      },

      updateShapeTransform: (clipId: string, transform: Partial<Transform>) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          const updatedClip = graphicsEngine.updateShapeClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          const updatedClip = graphicsEngine.updateSVGClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        const stickerClip = graphicsEngine.getStickerClip(clipId);
        if (stickerClip) {
          const updatedClip = graphicsEngine.updateStickerClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        console.error(`Graphic clip ${clipId} not found`);
        return null;
      },

      /**
       * Import SVG and create SVG clip
       * Parse and render SVG content
       */
      importSVG: (
        svgContent: string,
        trackId: string,
        startTime: number,
        duration: number = 5,
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Verify track exists
        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        try {
          // Import SVG using GraphicsEngine
          // The GraphicsEngine parses SVG content and stores the clip internally
          const svgClip = graphicsEngine.importSVG(
            svgContent,
            trackId,
            startTime,
            duration,
          );

          // Push to clip-specific undo stack for separate undo/redo handling
          const { clipUndoStack } = get();
          get().actionHistory.dropSnapshotsAboveClipDepth(clipUndoStack.length);
          const historyEntry: ClipHistoryEntry = {
            type: "svg",
            clipId: svgClip.id,
            trackId,
            clipData: { ...svgClip }, // Store full SVG clip including svgContent for redo
            timestamp: Date.now(),
          };

          // Trigger re-render by updating project state
          // Update project reference to notify subscribers of change
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
            clipUndoStack: [...clipUndoStack, historyEntry], // Add to undo stack
            clipRedoStack: [], // Clear redo when new action occurs
          });

          return svgClip;
        } catch (error) {
          console.error("Failed to import SVG:", error);
          return null;
        }
      },

      /**
       * Get a shape clip by ID
       */
      getShapeClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getShapeClip(clipId);
      },

      /**
       * Get an SVG clip by ID
       */
      getSVGClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getSVGClip(clipId);
      },

      getSVGClipById: (clipId: string) => {
        return get().getSVGClip(clipId);
      },

      updateSVGClip: (clipId: string, updates) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("[ProjectStore] GraphicsEngine not initialized");
          return null;
        }

        const updatedClip = graphicsEngine.updateSVGClip(clipId, updates);
        if (updatedClip) {
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
        } else {
          console.error(`[ProjectStore] Failed to update SVG clip ${clipId}`);
        }
        return updatedClip || null;
      },

      createStickerClip: (clip: StickerClip) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        const { project } = get();
        const track = project.timeline.tracks.find(
          (t) => t.id === clip.trackId,
        );
        if (!track) {
          console.error(`Track ${clip.trackId} not found`);
          return null;
        }

        graphicsEngine.addStickerClip(clip);

        const { clipUndoStack } = get();
        get().actionHistory.dropSnapshotsAboveClipDepth(clipUndoStack.length);
        set({
          project: {
            ...project,
            modifiedAt: Date.now(),
          },
          clipUndoStack: [...clipUndoStack, { type: "sticker", clipId: clip.id, trackId: clip.trackId, clipData: { ...clip }, timestamp: Date.now() }],
          clipRedoStack: [],
        });

        return clip;
      },

      getStickerClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getStickerClip(clipId);
      },

      deleteShapeClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        const deleted = graphicsEngine.deleteShapeClip(clipId);
        if (deleted) {
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
        }
        return deleted;
      },

      deleteSVGClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        const deleted = graphicsEngine.deleteSVGClip(clipId);
        if (deleted) {
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
        }
        return deleted;
      },

      deleteStickerClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        const deleted = graphicsEngine.deleteStickerClip(clipId);
        if (deleted) {
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
        }
        return deleted;
      },

      deleteTextClip: (clipId: string) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return false;
        }
        const deleted = titleEngine.deleteTextClip(clipId);
        if (deleted) {
          const { project } = get();
          // Sync engine → project.textClips so the deletion PERSISTS. Without
          // this, the engine drops the caption (the live preview looks right)
          // but the stale project.textClips snapshot still carries it — and
          // that snapshot is what gets serialized to autosave / Firestore, read
          // by the cloud render, and reloaded via loadTextClips (which rebuilds
          // the engine FROM the snapshot, resurrecting the deleted caption).
          // Mirrors updateText / updateStyle / updateTextTransform etc.
          // Tombstone it like a timeline clip (`clip:<id>`, see e445f15).
          // Captions are RE-DERIVED from each scene's narration on every
          // rebuild, and both merges add any id the live project lacks — so a
          // deleted caption came straight back (Grok test #5, 29 Sep: the
          // agent removed 7 auto captions, they reappeared 30 s later).
          const key = `clip:${clipId}`;
          const prev = (project.deletedTracks ?? []).filter((d) => d.id !== key);
          const trackTombs = prev.filter((d) => !d.id.startsWith("clip:"));
          const clipTombs = prev.filter((d) => d.id.startsWith("clip:"));
          set({
            project: {
              ...project,
              textClips: titleEngine.getAllTextClips(),
              deletedTracks: [
                ...trackTombs,
                ...[...clipTombs, { id: key, clipIds: [clipId], at: Date.now() }].slice(-500),
              ],
              modifiedAt: Date.now(),
            },
          });
        }
        return deleted;
      },

      // Photo editing actions

      /**
       * Create a new photo project
       * Create PhotoProject with base layer using PhotoEngine
       */
      createPhotoProject: (width?: number, height?: number, name?: string) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const photoProject = photoEngine.createProject(width, height, name);
        const { photoProjects } = get();
        photoProjects.set(photoProject.id, photoProject);

        // Create new Map instance to trigger Zustand reactivity (Maps don't trigger on set operations)
        // This ensures subscribers are notified of photo project changes
        set({ photoProjects: new Map(photoProjects) });
        return photoProject;
      },

      /**
       * Import a photo and create a base layer
       * Create PhotoProject with base layer
       */
      importPhotoForEditing: (image: ImageBitmap, name?: string) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        // Create a new project with image dimensions
        const photoProject = photoEngine.createProject(
          image.width,
          image.height,
          name || "Photo Edit",
        );

        // Import the photo as base layer in the project
        const updatedProject = photoEngine.importPhoto(
          photoProject,
          image,
          name,
        );

        const { photoProjects } = get();
        photoProjects.set(updatedProject.id, updatedProject);

        // Create new Map to notify Zustand subscribers (mutation on existing Map won't trigger)
        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Add a new layer to a photo project
       * Insert layer above current layer in stack
       */
      addPhotoLayer: (projectId: string, options?: CreateLayerOptions) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        // PhotoEngine.addLayer returns updated project with new layer
        const updatedProject = photoEngine.addLayer(photoProject, options);
        photoProjects.set(projectId, updatedProject); // Update Map with new project state

        // Create new Map to notify Zustand and all subscribers of the change
        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Remove a layer from a photo project
       */
      removePhotoLayer: (projectId: string, layerId: string) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        const updatedProject = photoEngine.removeLayer(photoProject, layerId);
        photoProjects.set(projectId, updatedProject);

        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Reorder layers in a photo project
       * Reorder layers and update composite order
       */
      reorderPhotoLayers: (
        projectId: string,
        fromIndex: number,
        toIndex: number,
      ) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        const result = photoEngine.reorderLayers(
          photoProject,
          fromIndex,
          toIndex,
        );
        if (!result.success) {
          console.error(`Failed to reorder layers: ${result.error}`);
          return null;
        }

        const updatedProject = {
          ...photoProject,
          layers: result.layers,
        };
        photoProjects.set(projectId, updatedProject);

        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Toggle layer visibility
       * Toggle layer visibility
       */
      setPhotoLayerVisibility: (
        projectId: string,
        layerId: string,
        visible?: boolean,
      ) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        const updatedProject = photoEngine.setLayerVisibility(
          photoProject,
          layerId,
          visible,
        );
        photoProjects.set(projectId, updatedProject);

        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Set layer opacity
       * Adjust layer opacity
       */
      setPhotoLayerOpacity: (
        projectId: string,
        layerId: string,
        opacity: number,
      ) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        const updatedProject = photoEngine.setLayerOpacity(
          photoProject,
          layerId,
          opacity,
        );
        photoProjects.set(projectId, updatedProject);

        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Set layer blend mode
       * Adjust layer blend mode
       */
      setPhotoLayerBlendMode: (
        projectId: string,
        layerId: string,
        blendMode: PhotoBlendMode,
      ) => {
        const photoEngine = useEngineStore.getState().getPhotoEngine();
        if (!photoEngine) {
          console.error("PhotoEngine not initialized");
          return null;
        }

        const { photoProjects } = get();
        const photoProject = photoProjects.get(projectId);
        if (!photoProject) {
          console.error(`Photo project ${projectId} not found`);
          return null;
        }

        const updatedProject = photoEngine.setLayerBlendMode(
          photoProject,
          layerId,
          blendMode,
        );
        photoProjects.set(projectId, updatedProject);

        set({ photoProjects: new Map(photoProjects) });
        return updatedProject;
      },

      /**
       * Get a photo project by ID
       */
      getPhotoProject: (projectId: string) => {
        const { photoProjects } = get();
        return photoProjects.get(projectId) || null;
      },

      // Video effects actions

      /**
       * Add a video effect to a clip
       * Apply video effect within 200ms
       */
      addVideoEffect: (
        clipId: string,
        effectType: VideoEffectType,
        params?: Record<string, unknown>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.applyVideoEffect(
          clipId,
          effectType,
          params,
        );
        if (!result.success || !result.effectId) {
          console.error("Failed to add video effect:", result.error);
          return null;
        }

        const effect = effectsBridge.getEffect(clipId, result.effectId);
        if (effect) {
          mirrorClipEffectsToProject(set, get, clipId);
        }
        return effect || null;
      },

      /**
       * Update a video effect's parameters
       * Apply changes within 200ms
       */
      updateVideoEffect: (
        clipId: string,
        effectId: string,
        params: Record<string, unknown>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.updateVideoEffect(
          clipId,
          effectId,
          params,
        );
        if (!result.success) {
          console.error("Failed to update video effect:", result.error);
          return null;
        }

        const effect = effectsBridge.getEffect(clipId, effectId);
        if (effect) {
          // Was: map over `clip.effects` and patch the matching id. That could
          // only ever patch an entry `addVideoEffect` had put there, and it
          // never put any there — so the update landed in the bridge alone.
          mirrorClipEffectsToProject(set, get, clipId);
        }
        return effect || null;
      },

      /**
       * Remove a video effect from a clip
       * Restore clip to previous state when effect removed
       */
      removeVideoEffect: (clipId: string, effectId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.removeVideoEffect(clipId, effectId);
        if (!result.success) {
          console.error("Failed to remove video effect:", result.error);
          return false;
        }

        mirrorClipEffectsToProject(set, get, clipId);
        return true;
      },

      /**
       * Reorder video effects in the processing chain
       * Update effect order in clip's effect list
       */
      reorderVideoEffects: (clipId: string, effectIds: string[]) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.reorderEffects(clipId, effectIds);
        if (!result.success) {
          console.error("Failed to reorder video effects:", result.error);
          return false;
        }

        // Order matters to the renderer, so the mirror has to run here too.
        mirrorClipEffectsToProject(set, get, clipId);
        return true;
      },

      /**
       * Toggle a video effect's enabled state
       * Toggle effect enabled state
       */
      toggleVideoEffect: (
        clipId: string,
        effectId: string,
        enabled: boolean,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.toggleEffect(clipId, effectId, enabled);
        if (!result.success) {
          console.error("Failed to toggle video effect:", result.error);
          return null;
        }

        const effect = effectsBridge.getEffect(clipId, effectId);
        if (effect) {
          mirrorClipEffectsToProject(set, get, clipId);
        }
        return effect || null;
      },

      /**
       * Get all video effects for a clip
       */
      getVideoEffects: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return [];
        }
        return effectsBridge.getEffects(clipId);
      },

      /**
       * Get a specific video effect by ID
       */
      getVideoEffect: (clipId: string, effectId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return undefined;
        }
        return effectsBridge.getEffect(clipId, effectId);
      },

      // Color grading actions

      /**
       * Update color grading settings for a clip
       * Apply color grading adjustments
       */
      updateColorGrading: (
        clipId: string,
        settings: Partial<ColorGradingSettings>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        // Apply each setting type
        if (settings.colorWheels) {
          const result = effectsBridge.applyColorWheels(
            clipId,
            settings.colorWheels,
          );
          if (!result.success) {
            console.error("Failed to apply color wheels:", result.error);
            return false;
          }
        }

        if (settings.curves) {
          const result = effectsBridge.applyCurves(clipId, settings.curves);
          if (!result.success) {
            console.error("Failed to apply curves:", result.error);
            return false;
          }
        }

        if (settings.lut) {
          const result = effectsBridge.applyLUT(clipId, settings.lut);
          if (!result.success) {
            console.error("Failed to apply LUT:", result.error);
            return false;
          }
        }

        if (settings.hsl) {
          const result = effectsBridge.applyHSL(clipId, settings.hsl);
          if (!result.success) {
            console.error("Failed to apply HSL:", result.error);
            return false;
          }
        }

        // Trigger re-render by updating project state
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      /**
       * Get color grading settings for a clip
       */
      getColorGrading: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return {};
        }
        return effectsBridge.getColorGrading(clipId);
      },

      /**
       * Reset color grading to defaults for a clip
       */
      resetColorGrading: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.resetColorGrading(clipId);
        if (!result.success) {
          console.error("Failed to reset color grading:", result.error);
          return false;
        }

        // Trigger re-render by updating project state
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      // Audio effects actions

      /**
       * Add an audio effect to a clip
       * Apply audio effects
       */
      addAudioEffect: (clipId: string, effect: Effect) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const currentAudioEffects = clip.audioEffects || [];
            const updatedAudioEffects = [...currentAudioEffects, effect];
            const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
        return false;
      },

      /**
       * Update an audio effect on a clip
       * Update audio effect parameters
       */
      updateAudioEffect: (
        clipId: string,
        effectId: string,
        params: Record<string, unknown>,
      ) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const effectIndex = audioEffects.findIndex(
              (e) => e.id === effectId,
            );
            if (effectIndex !== -1) {
              const effect = audioEffects[effectIndex];
              const updatedEffect = {
                ...effect,
                params: { ...effect.params, ...params },
              };
              const updatedAudioEffects = [...audioEffects];
              updatedAudioEffects[effectIndex] = updatedEffect;
              const updatedClip = {
                ...clip,
                audioEffects: updatedAudioEffects,
              };
              const updatedClips = [...track.clips];
              updatedClips[clipIndex] = updatedClip;
              const updatedTrack = { ...track, clips: updatedClips };
              const updatedTracks = project.timeline.tracks.map((t) =>
                t.id === track.id ? updatedTrack : t,
              );
              const updatedProject = {
                ...project,
                timeline: { ...project.timeline, tracks: updatedTracks },
                modifiedAt: Date.now(),
              };
              set({ project: updatedProject });
              return true;
            }
          }
        }
        return false;
      },

      /**
       * Remove an audio effect from a clip
       */
      removeAudioEffect: (clipId: string, effectId: string) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const updatedAudioEffects = audioEffects.filter(
              (e) => e.id !== effectId,
            );
            const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
        return false;
      },

      /**
       * Toggle an audio effect's enabled state
       */
      toggleAudioEffect: (
        clipId: string,
        effectId: string,
        enabled: boolean,
      ) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const effectIndex = audioEffects.findIndex(
              (e) => e.id === effectId,
            );
            if (effectIndex !== -1) {
              const effect = audioEffects[effectIndex];
              const updatedEffect = { ...effect, enabled };
              const updatedAudioEffects = [...audioEffects];
              updatedAudioEffects[effectIndex] = updatedEffect;
              const updatedClip = {
                ...clip,
                audioEffects: updatedAudioEffects,
              };
              const updatedClips = [...track.clips];
              updatedClips[clipIndex] = updatedClip;
              const updatedTrack = { ...track, clips: updatedClips };
              const updatedTracks = project.timeline.tracks.map((t) =>
                t.id === track.id ? updatedTrack : t,
              );
              const updatedProject = {
                ...project,
                timeline: { ...project.timeline, tracks: updatedTracks },
                modifiedAt: Date.now(),
              };
              set({ project: updatedProject });
              return true;
            }
          }
        }
        return false;
      },

      /**
       * Get all audio effects for a clip
       */
      getAudioEffects: (clipId: string) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clip = track.clips.find((c) => c.id === clipId);
          if (clip) {
            return clip.audioEffects || [];
          }
        }
        return [];
      },

      /**
       * Update keyframes for a clip
       * Keyframe animation support
       */
      updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const updatedClip = { ...clip, keyframes };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
        // Titles and graphics are in the same panel.
        if (get().getTextClip(clipId)) return !!get().updateTextClipKeyframes(clipId, keyframes);
        const engine = captureClipEngineState(clipId);
        if (!engine.graphic) return false;
        applyClipEngineState(clipId, { ...engine, graphic: { ...engine.graphic, keyframes } });
        set({ project: { ...project, modifiedAt: Date.now() } });
        return true;
      },
    });
  }),
);

/** The same engine snapshot feeds autosave and shared editing. */
export function projectSnapshotForSave(): Project {
            // An open sequence is folded back in: the save is always the
            // master timeline with every sequence's content in its compound.
            const state = useProjectStore.getState();
            const project = state.getCanonicalProject();
            const overlays: SequenceOverlays = state.sequenceFrame
              ? state.sequenceFrame.masterOverlays
              : readEngineOverlays();

            // Video effects + color grading live in the EffectsBridge's
            // in-memory maps, NOT on the clips — without embedding them
            // here every agent/inspector-applied effect silently vanished
            // on reload while the autosave "succeeded".
            /**
             * The ENGINE is the truth for both maps, empty included. `project`
             * still carries the copies it was loaded with, and they used to
             * survive whenever the engine had nothing to say: setting a clip
             * back to 1× (which removes its entry) or removing its last effect
             * saved the old value again, so after a reload the scene played 2×
             * (24 Dec 2026). Only an engine that could not be read keeps them.
             */
            let effectsState: Record<string, unknown> | undefined;
            let effectsRead = false;
            try {
              const eb = getEffectsBridge();
              const all = eb.serializeAllEffects();
              effectsRead = true;
              if (Object.keys(all).length > 0) effectsState = all;
            } catch { /* bridge unavailable — save proceeds without */ }

            // Retiming lives in the SpeedEngine's map for exactly the same
            // reason, and losing it is worse than losing an effect: the
            // Inspector also shortens `clip.duration`, so a reload that
            // forgets the speed leaves a 1x clip in a window sized for 2x —
            // the back half of the shot simply stops existing.
            let speedState: Record<string, unknown> | undefined;
            let speedRead = false;
            try {
              const all = getSpeedEngine().serializeAll();
              speedRead = true;
              if (Object.keys(all).length > 0) speedState = all;
            } catch { /* engine unavailable — save proceeds without */ }

            const base: Record<string, unknown> = { ...project };
            if (effectsRead) delete base.effectsState;
            if (speedRead) delete base.speedState;

            return {
              ...(base as unknown as Project),
              textClips: (overlays.textClips ?? []) as TextClip[],
              shapeClips: (overlays.shapeClips ?? []) as ShapeClip[],
              svgClips: (overlays.svgClips ?? []) as SVGClip[],
              stickerClips: (overlays.stickerClips ?? []) as StickerClip[],
              ...(effectsState ? { effectsState } : {}),
              ...(speedState ? { speedState } : {}),
            } as Project;
          }
