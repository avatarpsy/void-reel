import type { Timeline } from "./timeline";
import type { TextClip } from "../text/types";
import type { ShapeClip, SVGClip, StickerClip } from "../graphics/types";
import type {
  CompoundClip,
  CompoundClipInstance,
} from "../timeline/nested-sequence-engine";

export interface ProjectSettings {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly sampleRate: number;
  readonly channels: number;
  /** Master fader, linear, 1 = unchanged. */
  readonly masterVolume?: number | null;
  /** Loudness the finished file is brought to, LUFS. Absent: left as mixed. */
  readonly loudness?: number | null;
  /** How this video's captions look, as agreed (`caption-look.ts` in the editor reads it). Absent: the usual look. */
  readonly captions?: Readonly<Record<string, unknown>> | null;
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly settings: ProjectSettings;
  readonly mediaLibrary: MediaLibrary;
  readonly timeline: Timeline;
  readonly textClips?: TextClip[];
  readonly shapeClips?: ShapeClip[];
  readonly svgClips?: SVGClip[];
  readonly stickerClips?: StickerClip[];
  /**
   * Deletion tombstones. Voidspace re-derives timeline tracks from the
   * scene_lists tree on load and additively merges them into the live
   * project ("only add what's new"). A user's track DELETION is only an
   * ABSENCE in the saved blob — which a purely-additive union cannot
   * express — so without a tombstone the re-derivation resurrects deleted
   * tracks on every reload. `track/remove` records one; `track/restore`
   * (undo) clears it; the merge + scene rebuild skip tombstoned tracks and
   * their clip ids. Rides the project JSON like every other field.
   */
  readonly deletedTracks?: ReadonlyArray<{
    id: string;
    clipIds: readonly string[];
    at: number;
  }>;
  /**
   * NESTED SEQUENCES — the content, stored ONCE.
   *
   * A compound clip is a timeline in its own right: its own tracks, its own
   * clips, its own duration. It lives here, on the project, and the timeline
   * holds INSTANCES of it — ordinary clips carrying
   * `metadata.compoundClipId`.
   *
   * ── THAT SPLIT IS WHY AN EDIT PROPAGATES ────────────────────────────────
   * The content exists in exactly one place, so opening a sequence, trimming a
   * clip inside it and closing again changes every instance of it on every
   * timeline — because they were never copies, only references. Storing the
   * content on each instance would make "edit the sequence" mean "edit this
   * one copy of it", which is not what a sequence is.
   *
   * Nesting needs no extra machinery: a compound's own tracks may contain a
   * clip that is itself an instance of another compound. The renderer recurses
   * and guards against a cycle.
   *
   * Name and shape are upstream's, so the eventual merge converges rather than
   * conflicts.
   */
  readonly compoundClips?: CompoundClip[];
  /**
   * Instances, for anything that needs them without walking every track.
   *
   * The timeline is still the source of truth for WHERE an instance sits — it
   * is a clip like any other. This is the index, and it is optional.
   */
  readonly nestedInstances?: CompoundClipInstance[];
  /**
   * SIDE-CAR ENGINE STATE — the two things a clip does not carry itself.
   *
   * ── WHY THESE ARE DECLARED RATHER THAN RIDING AS UNTYPED EXTRAS ────────────
   * Some per-clip state lives in a singleton engine's Map, not on the Clip:
   * the effects chain and colour grading in the EffectsBridge, retiming in the
   * SpeedEngine. Nothing about that is wrong — the engines are what the
   * renderer reads — but it means the autosave has to go and FETCH them, and a
   * fetch nobody wrote is a silent loss rather than a compile error.
   *
   * `effectsState` was added that way, as an untyped extra on a `as Project`
   * cast, and the identical gap for retiming then went unnoticed for months:
   * the Inspector wrote the speed to the engine AND the shortened duration to
   * the clip, so a reload restored the short window without the speed and the
   * tail of the shot vanished. Declaring them here is what makes the next
   * engine-backed feature answer the question "and who saves this?".
   *
   * Shapes are deliberately loose — each engine owns its own payload and both
   * restore paths are defensive. Anything added here needs a serialize on the
   * autosave callback AND a restore in BOTH `loadProject` and
   * `recoverFromAutoSave`; local recovery is the common reopen path and skips
   * `loadProject` entirely.
   */
  readonly effectsState?: Record<string, unknown>;
  readonly speedState?: Record<string, unknown>;
}

export interface MediaLibrary {
  readonly items: MediaItem[];
}

export interface MediaItem {
  readonly id: string;
  readonly name: string;
  readonly type: "video" | "audio" | "image";
  readonly fileHandle: FileSystemFileHandle | null;
  readonly blob: Blob | null;
  readonly metadata: MediaMetadata;
  readonly thumbnailUrl: string | null;
  readonly waveformData: Float32Array | null;
  readonly filmstripThumbnails?: FilmstripThumbnail[];
  readonly isPlaceholder?: boolean;
  readonly originalUrl?: string;
  /** File hint stored in JSON for cross-session/cross-machine asset matching */
  readonly sourceFile?: { name: string; size: number; lastModified: number; folder?: string };
  /** True while a background KieAI generation task is in progress */
  readonly isPending?: boolean;
  /** True when polling exhausted all retries — shows manual retry button */
  readonly kieaiError?: boolean;
  /** KieAI task ID used to poll for completion */
  readonly kieaiTaskId?: string;
  /**
   * Suno (Kie) generation lineage — stamped on audio produced by the
   * inspector's AI audio ops. Together `sunoTaskId` + `sunoAudioId`
   * identify the source track for Suno-native follow-ups (separate
   * stems, WAV export, timestamped lyrics, native extend). Persisted in
   * project JSON so the chain survives save/reload.
   */
  readonly sunoTaskId?: string;
  readonly sunoAudioId?: string;
  /**
   * Category tag used by the AssetsPanel to group items into named
   * sections — e.g. "Scene Videos", "Narrations", "Frames", "Music".
   * When unset, the panel falls back to the flat list keyed off
   * `type`. Voidspace-loader stamps this so chat-generated assets
   * land in tidy buckets the moment they appear.
   */
  readonly category?: string;
  /**
   * When the item was added to this project (ms since epoch). Set on the
   * person's own recordings (web takes and takes sent from the phone) so the
   * "Recordings" section lists the newest take first. Persisted in project JSON.
   */
  readonly addedAt?: number;
  /** Scene number this asset belongs to (1-indexed). Voidspace only. */
  readonly sceneNumber?: number;
  /**
   * The BOARD SHOT this asset was made for — `source_shot_id` on the scene.
   *
   * `sceneNumber` is a position and positions move: reorder the storyboard and
   * scene 3 is a different shot, while the asset is still the same asset. So a
   * question as basic as "which shot is this clip from?" was unanswerable from
   * the timeline, and anything that wanted to know had to infer it from an index
   * that had already changed underneath.
   *
   * Stable for the life of the shot, so it is also what lets several takes of
   * one shot be recognised as siblings rather than as unrelated files.
   */
  readonly shotId?: string;
  /** Sub-role within the scene: 'primary'|'first_frame'|'narration'|'music'|… */
  readonly role?: string;
  /**
   * Generation metadata so the AGENT can understand what an asset is without
   * re-deriving it — the prompt it was generated from, its mood/genre, and a
   * human title. Stamped by the loader / Cloud tab / Library from the durable
   * generation record. Persisted in project JSON.
   */
  readonly prompt?: string;
  readonly mood?: string;
  readonly title?: string;
}

/** Thumbnail for filmstrip display in timeline */
export interface FilmstripThumbnail {
  readonly timestamp: number;
  readonly url: string;
}

/**
 * A MEDIA FILE THAT IS A RENDERED HYPERFRAMES BLOCK.
 *
 * ── WHY THE MEDIA CARRIES IT, NOT JUST THE CLIP ──────────────────────────────
 * A rendered graphic is an ordinary video file and must stay one: it trims,
 * moves, splits and exports through every path the timeline already has, and
 * nothing about playback reads this. What the file cannot say on its own is
 * what it is a render OF — which block, filled with which words — and without
 * that a user who drops a lower third can never change the name in it, and the
 * agent cannot answer "make that title say something else" except by starting
 * over.
 *
 * It lives on the MEDIA rather than only on the clip because the identity
 * belongs to the file. Copy the clip, split it, place a second instance: all of
 * them are the same render of the same block. The clip carries a copy for the
 * surfaces that only hold a clip (see `ClipMetadata.graphic`), minted from this
 * one at `clip/add`.
 *
 * `mode` is how it was MADE, and the two are genuinely different files: an
 * overlay is alpha (transparent background, composited over the picture) and a
 * bake already has the footage inside it.
 */
export interface GraphicRef {
  /** Block name in the library, e.g. `lt-clean-bar`. */
  readonly block: string;
  /** The values that were put in its slots — key → text/colour/url. */
  readonly slots?: Readonly<Record<string, string>>;
  readonly mode?: "overlay" | "bake";
  /** What it was rendered at, so a re-render matches ("16:9", "9:16", "1:1"). */
  readonly aspect?: string;
  /**
   * Where the block comes from. Absent = the user's own block library.
   * `hyperframes` = HyperFrames' registry catalog, installed on the desktop by
   * their own installer and rendered by name; its `slots` keys are variable
   * ids, or selectors ("#lt-name") for words the block hard-codes.
   */
  readonly source?: "hyperframes";
  /**
   * The render carries a REAL alpha channel (VP9 with alpha), decoded as such.
   * Such a clip composites normally — no `screen` blend, which was only ever a
   * stand-in for transparency that the decoder used to drop.
   */
  readonly alpha?: boolean;
  /**
   * Per-LAYER timing inside the composition: `{ "#lt-card": { delay, speed } }`
   * shifts (seconds) and time-scales the tweens it runs on that element.
   * Applied by one shared script in the live preview and in the render.
   */
  readonly timing?: Readonly<Record<string, { readonly delay?: number; readonly speed?: number }>>;
}

export interface MediaMetadata {
  readonly duration: number; // In seconds
  readonly width: number; // For video/image
  readonly height: number; // For video/image
  readonly frameRate: number; // For video
  readonly codec: string;
  readonly sampleRate: number; // For audio
  readonly channels: number; // For audio
  readonly fileSize: number;
  /** Number of audio tracks in the file (may be > 1 for multi-track video/audio files) */
  readonly audioTrackCount?: number;
  /** Set when this file is a rendered HyperFrames block. See `GraphicRef`. */
  readonly graphic?: GraphicRef;
  /** Set when this file is the matte of a background removal. */
  readonly cutout?: CutoutRecord;
}

/** A part of the picture, 0..1, `x` and `y` its centre: what a mask takes. */
export interface CutoutBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What a cutout keeps at one moment of the source. */
export interface CutoutSight {
  readonly time: number;
  /** Its separate parts, largest first. */
  readonly parts: readonly CutoutBox[];
  /** Large closed holes in them: see-through gaps, or a mistake such as a dark screen. */
  readonly holes: readonly CutoutBox[];
}

/** What a background removal was made of and what it found. Seconds are the source's. */
export interface CutoutRecord {
  /** The media item that was cut out. */
  readonly of: string;
  readonly from: number;
  readonly to: number;
  /** Share of the picture that is kept, 0..1. */
  readonly kept: number;
  /** Where the subject changed at once. */
  readonly jumps: readonly number[];
  /** Where no subject was found. */
  readonly empty: readonly number[];
  /** What is kept, once a second. Older cutouts have none. */
  readonly seen?: readonly CutoutSight[];
  /** The masks that chose the subject. */
  readonly masks: string;
}
