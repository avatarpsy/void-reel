/**
 * WHAT THE AGENT CAN DO IN THE EDITOR, AND WHAT IT CANNOT AND WHY.
 *
 * One row for every panel, store action, engine and message a person or a page
 * can reach. `coverage.test.ts` fails when one appears without a row, so a new
 * feature is either given to the agent or its absence is written down.
 *
 * A value is one of
 *   "surface:<name>"   an entry of list_inspector_tools
 *   "tool:<name>"      a website tool that does the same thing
 *   "view"             only what the person sees or how they work, no edit
 *   "plumbing"         used by the others, not a feature
 *   "none: <reason>"   the agent does not have it
 * Several are joined with " + ". Reasons were found by running the feature
 * through the preview, the export and a save on 30 Dec 2026.
 */

const NOT_MOUNTED = "none: no screen opens this panel";
const DEAD_MASK = "none: no renderer reads the mask engine, and it is not saved";
const UNDO = "none: the website takes back a whole request with voidspace:restore-snapshot";
const PAID = "none: makes new media with paid models, which the website's own tools do";

/** components/editor/inspector/*.tsx */
export const PANELS: Record<string, string> = {
  AdjustmentLayerSection: "none: no renderer reads adjustment layers",
  AlignmentSection: "surface:transform",
  AudioDuckingSection: "surface:auto-duck",
  AudioEffectsSection: "surface:audio-effects + surface:audio-mix",
  AudioResult: PAID,
  AudioTextSyncPanel: "none: moves words to detected beats inside the panel only, surface beat-sync does cuts",
  AutoCaptionPanel: "tool:caption_clip",
  AutoCutSilenceSection: "surface:auto-cut-silence",
  AutoReframeSection: "tool:set_project_aspect",
  BackgroundRemovalSection: "none: preview only, not in the export and not saved",
  BeatSyncSection: "surface:beat-sync",
  BlendingSection: "surface:blending + surface:transform",
  CaptionStylePanel: "surface:caption-style",
  ClipToClipTransitionSection: "surface:clip-transitions",
  ClipTransitionSection: "surface:entry-exit-transitions",
  ColorGradingSection: "surface:color-grading + surface:color-advanced",
  ColorWheelsControl: "surface:color-advanced",
  CropSection: "surface:transform",
  CurvesEditor: "surface:color-advanced",
  EmphasisAnimationSection: "surface:emphasis-animation",
  EnhancedTextPreview: PAID,
  FilterPresetsPanel: "surface:filter-preset",
  GraphicSection: "tool:add_overlay",
  GreenScreenSection: "surface:video-effects",
  HSLControls: "surface:color-advanced",
  HistoryPanel: UNDO,
  KeyframesSection: "surface:keyframes",
  LUTLoader: "surface:color-advanced",
  MarkersPanel: "surface:markers",
  MaskSection: DEAD_MASK,
  ModelSelector: PAID,
  MotionPathSection: "none: no renderer reads the path, surface keyframes moves a clip along points",
  MotionPresetsPanel: "surface:keyframes + surface:entry-exit-transitions + surface:emphasis-animation",
  MotionTrackingSection: "none: the tracker makes positions up, it never looks at the picture",
  MultiCameraPanel: "none: no renderer reads the multicam engine",
  MusicLibraryPanel: "tool:add_library_media",
  NestedSequenceSection: "surface:sequences",
  NoiseReductionSection: "none: measured, it makes noise and voice alike about 8x louder. Not mounted either",
  ParticleEffectsSection: "none: preview only, not in the export",
  PhotoLayersSection: NOT_MOUNTED,
  PiPSection: "surface:transform",
  RetouchingSection: NOT_MOUNTED,
  SVGImporter: "surface:graphics",
  SVGSection: "surface:graphics",
  SceneNavigatorPanel: NOT_MOUNTED,
  ScopesPanel: NOT_MOUNTED,
  ShapeSection: "surface:graphics",
  SpeedRampSection: "surface:speed",
  SpeedSection: "surface:speed",
  StickerPicker: "surface:graphics",
  StickerPickerPanel: "surface:graphics",
  SunoAudioPanel: PAID,
  TemplateVariablesPanel: "none: part of the template browser",
  TemplatesBrowserPanel: "none: a template replaces the whole project",
  TextAnimationSection: "surface:text-animation",
  TextSection: "surface:text-content + surface:text-style",
  TextToSpeechPanel: PAID,
  Transform3DSection: "none: neither the paused preview nor the export draws it",
  VideoEffectsSection: "surface:video-effects",
  VoiceBrowser: PAID,
};

/** components/editor/*.tsx and its timeline, preview and dialogs folders */
export const SCREENS: Record<string, string> = {
  AIGenTab: "view",
  AIMusicSection: PAID,
  AssetsPanel: "tool:add_clip + tool:add_text + tool:add_library_media + surface:graphics",
  EditMonitorOverlay: "view",
  EditorInterface: "view",
  ExportDialog: "none: the person exports, the page asks with voidspace:export",
  InlineRecordingPreview: "view",
  InspectorPanel: "view",
  KeyboardShortcutsOverlay: "view",
  KeyframeEditorPanel: "surface:keyframes",
  LibraryPanel: "tool:add_library_media",
  MediaPreviewOverlay: "view",
  PanelResizer: "view",
  Preview: "surface:transform",
  ProcessingOverlay: "view",
  ProjectSwitcher: "none: the website opens projects",
  ProjectsTab: "none: the website opens projects",
  PublishDialog: "none: publishing has its own approved flow",
  RecordingControls: "view",
  RecordingCountdown: "view",
  SaveTemplateDialog: "none: a template replaces the whole project",
  ScreenRecorder: "tool:record_on_phone",
  ScriptViewDialog: "tool:cut_by_transcript",
  SearchModal: "view",
  Teleprompter: "view",
  Timeline: "tool:edit_clip + tool:split_clip + surface:clip-edits + surface:tracks",
  Toolbar: "view",
  Transport: "view",
  "dialogs/AspectRatioMatchDialog": "tool:set_project_aspect",
  "preview/CropModeView": "surface:transform",
  "preview/LiveGraphicLayer": "view",
  "preview/MotionPathHandles": "none: no renderer reads the path",
  "preview/MotionPathOverlay": "none: no renderer reads the path",
  "preview/ParticleRenderer": "none: preview only, not in the export",
  "settings/ApiKeysPanel": "none: the person's keys are theirs to enter",
  "settings/GeneralPanel": "view",
  "settings/MasterPasswordDialog": "none: the person's password is theirs to enter",
  "settings/SettingsDialog": "view",
  "timeline/BeatMarkerOverlay": "surface:beat-sync",
  "timeline/ClipComponent": "tool:edit_clip",
  "timeline/ClipContextMenu": "surface:clip-edits + surface:sequences + tool:split_clip + tool:remove_clip",
  "timeline/EasingCurve": "surface:keyframes",
  "timeline/GraphicsClipContextMenu": "surface:graphics + tool:remove_clip",
  "timeline/KeyframeMarker": "surface:keyframes",
  "timeline/KeyframeTrack": "surface:keyframes",
  "timeline/MarkerIndicator": "surface:markers",
  "timeline/NestFilmstrip": "view",
  "timeline/Playhead": "view",
  "timeline/RollSeam": "surface:clip-edits",
  "timeline/SequenceTabs": "surface:sequences",
  "timeline/ShapeClipComponent": "surface:graphics",
  "timeline/TextClipComponent": "tool:edit_clip",
  "timeline/TimeRuler": "view",
  "timeline/TrackHeader": "surface:tracks",
  "timeline/TrackLane": "view",
  "timeline/VolumeAutomationOverlay": "surface:volume-automation",
  "timeline/WaveformCanvas": "view",
};

const rows = (value: string, names: string): Record<string, string> =>
  Object.fromEntries(names.trim().split(/\s+/).map((n) => [n, value]));

/** Every function on the project store. */
export const STORE_ACTIONS: Record<string, string> = {
  ...rows("plumbing", `
    setMediaWaveform setMediaFilmstrip setMediaBlob healClipDurationFromMedia healSceneSlots addPlaceholderMedia
    replacePlaceholderMedia setKieAIItemState executeAction initializeAutoSave checkForRecovery recoverFromAutoSave
    forceSave serializeHistory restoreHistory getCanonicalProject getExportProject updateCaptionFields
    getMediaItem getTrack getClip getTextClip getAllTextClips getAvailableAnimationPresets getSubtitle
    getSubtitleStylePresets getMarker getMarkers getShapeClip getSVGClip getSVGClipById getStickerClip getPhotoProject getFullProject
    getVideoEffects getVideoEffect getColorGrading getAudioEffects getTimelineDuration canUndo canRedo`),
  ...rows("tool:edit_clip", "moveClip trimClip trimToPlayhead"),
  ...rows("tool:add_clip", "addClip addClipToNewTrack"),
  ...rows("tool:remove_clip", "removeClip removeTextClip deleteTextClip"),
  ...rows("tool:add_text", "addTextClip createTextClip"),
  ...rows(UNDO, "undo redo createSnapshot restoreToSnapshot"),
  ...rows("tool:add_library_media", "importMedia"),
  ...rows("tool:replace_clip_media", "replaceMediaAsset"),
  splitClip: "tool:split_clip",
  updateSettings: "tool:set_project_aspect",
  ...rows("surface:tracks", "addTrack removeTrack reorderTrack lockTrack hideTrack muteTrack soloTrack renameTrack setTrackVolume setTrackPan"),
  ...rows("surface:clip-edits", "rippleDeleteClip slipClip rollEdit separateAudio duplicateClip copyClips pasteClips copyEffects pasteEffects"),
  ...rows("surface:transform", "updateClipTransform updateTextTransform"),
  ...rows("surface:text-animation", "updateTextAnimation applyTextAnimationPreset"),
  ...rows("surface:keyframes", "updateClipKeyframes updateTextClipKeyframes"),
  ...rows("surface:captions-file", "addSubtitle"),
  ...rows("surface:markers", "addMarker removeMarker updateMarker"),
  ...rows("surface:graphics", `createShapeClip updateShapeStyle updateShapeTransform deleteShapeClip importSVG updateSVGClip
    deleteSVGClip createStickerClip deleteStickerClip`),
  ...rows("surface:video-effects", "addVideoEffect updateVideoEffect removeVideoEffect reorderVideoEffects toggleVideoEffect"),
  ...rows("surface:color-advanced", "updateColorGrading resetColorGrading"),
  ...rows("surface:audio-effects", "addAudioEffect updateAudioEffect removeAudioEffect toggleAudioEffect"),
  ...rows("surface:sequences", "nestClipsAsSequence renameSequence"),
  updateClipBlendMode: "surface:blending",
  updateClipBlendOpacity: "none: the export never reads it, surface transform has the opacity that works",
  updateClipEmphasisAnimation: "surface:emphasis-animation",
  updateTextContent: "surface:text-content",
  updateTextStyle: "surface:text-style",
  updateTextClip: "tool:edit_clip",
  setBeatGrid: "surface:beat-sync",
  ...rows("view", "openSequence closeSequenceTab"),
  slideClip: "none: no screen offers it, and it leaves the neighbours wrong",
  ...rows("none: neither the paused preview nor the export draws it", "updateClipPerspective updateClipTransformStyle updateClipRotate3D"),
  ...rows("none: writes timeline.subtitles, which nothing draws. captions-file does it with real captions",
    "removeSubtitle updateSubtitle importSRT exportSRT applySubtitleStylePreset"),
  ...rows("none: no screen opens the photo editor", `createPhotoProject importPhotoForEditing addPhotoLayer removePhotoLayer
    reorderPhotoLayers setPhotoLayerVisibility setPhotoLayerOpacity setPhotoLayerBlendMode`),
  ...rows("none: the website opens, names and makes projects", "createNewProject loadProject renameProject"),
  ...rows("none: the person's media library is theirs to tidy", "deleteMedia renameMedia"),
  insertProjectAsSequence: "none: the website sends it from its own project list (voidspace:insert-project-sequence)",
};

/** packages/core/src/** /*-engine.ts, and the other files that are a feature. */
export const ENGINES: Record<string, string> = {
  ...rows("plumbing", `export-engine mediabunny-engine photo-engine playback-engine composite-engine video-engine audio-engine
    storage-engine speech-to-text-engine sound-library-engine expression-engine gsap-engine animation-engine`),
  "audio-effects-engine": "surface:audio-effects",
  "beat-detection-engine": "surface:beat-sync",
  "graphics-engine": "surface:graphics",
  "audio-text-sync-engine": "none: used by the text sync panel only",
  "subtitle-engine": "surface:captions-file",
  "title-engine": "surface:text-style + surface:text-animation",
  "nested-sequence-engine": "surface:sequences",
  "chroma-key-engine": "surface:video-effects",
  "video-effects-engine": "surface:video-effects",
  "color-grading-engine": "surface:color-advanced",
  "keyframe-engine": "surface:keyframes",
  "speed-engine": "surface:speed",
  "transition-engine": "surface:clip-transitions",
  "adjustment-layer-engine": PANELS.AdjustmentLayerSection,
  "auto-reframe-engine": "none: the panel uses it for the frame size only, the crop it finds is not applied",
  "background-removal-engine": PANELS.BackgroundRemovalSection,
  "mask-engine": DEAD_MASK,
  "motion-tracking-engine": PANELS.MotionTrackingSection,
  "multicam-engine": PANELS.MultiCameraPanel,
  "particle-engine": PANELS.ParticleEffectsSection,
  "retouching-engine": NOT_MOUNTED,
  "template-engine": PANELS.TemplatesBrowserPanel,
};

/** Every message the editor answers, voidspace:<name>. */
export const MESSAGES: Record<string, string> = {
  ...rows("plumbing", `list-inspector-tools get-inspector-tool-schema apply-inspector-tool read-inspector-tool get-state
    list-media materialize-media load-project load-scene-list apply-board-update force-save reload export export-audio`),
  ...rows("view", "play pause seek"),
  ...rows("tool:edit_clip", "patch-clip move-clip"),
  "add-clip": "tool:add_clip",
  "add-media-from-url": "tool:add_library_media",
  ...rows("tool:mix_audio", "add-bgm-clip add-sfx-clip"),
  "add-slide": "tool:add_slide",
  "add-text-clip": "tool:add_text",
  "cut-ranges": "tool:cut_by_transcript",
  "remove-range": "tool:remove_range",
  "remove-clip": "tool:remove_clip",
  "replace-clip-media": "tool:replace_clip_media",
  "split-clip": "tool:split_clip",
  "set-aspect": "tool:set_project_aspect",
  "insert-project-sequence": STORE_ACTIONS.insertProjectAsSequence,
  "measure-audio": "tool:inspect_media",
  "render-frame": "tool:look_at_timeline",
  ...rows("plumbing", "snapshot restore-snapshot"),
};
