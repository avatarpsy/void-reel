import type {
  Action,
  ActionResult,
  TimelineAction,
  TrackAction,
  ClipAction,
  EffectAction,
  TransformAction,
  KeyframeAction,
  TransitionAction,
  AudioAction,
  SubtitleAction,
  TextClipAction,
  MediaAction,
  ProjectAction,
  ClipEngineState,
} from "../types/actions";
import type {
  Project,
  Track,
  Clip,
  Effect,
  Keyframe,
  EasingType,
  Transition,
  Subtitle,
  SubtitleStyle,
  MediaItem,
  TransitionType,
} from "../types";
import type {
  MutableTimeline,
  MutableTrack,
  MutableClip,
} from "../utils/immutable-updates";
import type { TextClip } from "../text/types";
import type { UpdateTextClipOptions } from "../text/title-engine";
import { getSpeedEngine } from "../video/speed-engine";
import { withVolume } from "../audio/clip-levels";
import { exactTiming, installExactTiming, isCut } from "./exact-timing";
import type { ExactTiming } from "./exact-timing";
import { ActionValidator } from "./action-validator";
import { ActionHistory } from "./action-history";
import { InverseActionGenerator } from "./inverse-action-generator";
import { createIdGenerator, type IdGenerator } from "./id-generator";
import { createSerialQueue, type EnqueueFn } from "../utils/serial-queue";
import { TRANSITION_VERSION } from "../video/transition-looks";
import { particlesAfter } from "../effects/particles";

/**
 * A DELETED CLIP IS AN ABSENCE — AND AN ADDITIVE MERGE CANNOT SEE ABSENCES.
 *
 * Episode 2 (29 Sep): the founder deleted agent-placed SFX clips and they
 * "kept coming back". Voidspace's live subscription re-reads the saved blob
 * (or rebuilds from scene_lists) on every Firestore tick and merges it in
 * additively: any clip id the live project lacks is ADDED. A tick that lands
 * before the delete's autosave, or a second editor window (the unattended
 * production window) that still holds the clip and re-saves it, hands the
 * deleted id straight back. Tracks already had tombstones for exactly this;
 * clips did not.
 *
 * So a clip delete rides the SAME list (`Project.deletedTracks`) as a
 * one-clip entry keyed `clip:<id>`. Every consumer already flattens
 * `clipIds` into its skip-set — the App's additive merge, the loader's
 * rebuild filter — so they honour it with no further change, and undo
 * (`clip/restore`, `clip/rippleRestore`) removes the entry. Clip entries get
 * their own cap so a busy edit can never push a TRACK tombstone out.
 */
const CLIP_TOMB_PREFIX = "clip:";
const CLIP_TOMB_CAP = 500;
type TombProject = { deletedTracks?: Project["deletedTracks"] };

function tombstoneClip(project: Project, clipId: string): void {
  const p = project as TombProject;
  const key = CLIP_TOMB_PREFIX + clipId;
  const prev = (p.deletedTracks ?? []).filter((d) => d.id !== key);
  const tracks = prev.filter((d) => !d.id.startsWith(CLIP_TOMB_PREFIX));
  const clips = prev.filter((d) => d.id.startsWith(CLIP_TOMB_PREFIX));
  p.deletedTracks = [
    ...tracks,
    ...[...clips, { id: key, clipIds: [clipId], at: Date.now() }].slice(-CLIP_TOMB_CAP),
  ];
}

function untombstoneClip(project: Project, clipId: string): void {
  const p = project as TombProject;
  const key = CLIP_TOMB_PREFIX + clipId;
  if (p.deletedTracks?.some((d) => d.id === key)) {
    p.deletedTracks = p.deletedTracks.filter((d) => d.id !== key);
  }
}

/**
 * Minimal interface the executor needs to apply text/* actions. The
 * editor app's engine-store provides this — keeping it as an
 * interface (rather than importing TitleEngine directly) means core
 * stays decoupled from the engine's runtime instance lifecycle.
 */
export interface TitleEngineAdapter {
  getTextClip(id: string): TextClip | undefined;
  getAllTextClips(): TextClip[];
  loadTextClips(clips: TextClip[]): void;
  // Use TitleEngine's exact UpdateTextClipOptions so the editor's
  // engine instance satisfies this adapter under strict structural
  // typing — function params are contravariant, so a wider declared
  // shape would reject TitleEngine's narrower implementation.
  updateTextClip(
    id: string,
    updates: UpdateTextClipOptions,
  ): TextClip | undefined;
  deleteTextClip(id: string): boolean;
  // Optional. The editor app may wire this to engine.loadTextClips
  // with the existing list + the restored clip if a strict insert
  // path is needed for text/add inverses.
  insertTextClip?(clip: TextClip): void;
}

export interface ActionExecutorOptions {
  /** Lazily resolved so the engine can be (re-)mounted after the
   *  executor is constructed — common in the editor where the engine
   *  initialises after the project store. */
  getTitleEngine?: () => TitleEngineAdapter | null;
  /** Puts back the engine half of a clip (effects, retiming) on undo/redo of
   *  a `clip/applyState`. */
  applyEngineState?: (clipId: string, state: ClipEngineState) => void;
  /** Injectable id source (F1/F6). Omit for the collision-free runtime
   *  default; tests pass a seeded generator for determinism. */
  idGenerator?: IdGenerator;
}

export class ActionExecutor {
  private validator: ActionValidator;
  private history: ActionHistory;
  private inverseGenerator: InverseActionGenerator;
  private lastAddedIds: Map<string, string> = new Map();
  private getTitleEngine: () => TitleEngineAdapter | null;
  private applyEngineState: ActionExecutorOptions["applyEngineState"];
  private ids: IdGenerator;
  // FOUNDATION FIX (F5): serialize execute/undo/redo so concurrent callers (the
  // agent issues edits in parallel) can't interleave — each mutation completes
  // and commits to history before the next reads state. One queue per executor
  // instance; the editor store holds a single instance for the live project.
  private queue: EnqueueFn = createSerialQueue();

  constructor(history?: ActionHistory, options?: ActionExecutorOptions) {
    this.validator = new ActionValidator();
    this.history = history || new ActionHistory();
    this.inverseGenerator = new InverseActionGenerator();
    this.getTitleEngine = options?.getTitleEngine ?? (() => null);
    this.applyEngineState = options?.applyEngineState;
    this.ids = options?.idGenerator ?? createIdGenerator();
  }

  /** Mint (or reuse) the id for an add action and record it so (a) the inverse
   *  resolves to THIS action's real id — not a single-slot "last added" — and
   *  (b) a redo re-applies with the SAME id. `params.__addedId` persists on the
   *  action (and in serialized history), so re-apply is stable. */
  private mintAddId(
    domain: string,
    params: Record<string, unknown>,
    preferredKey?: string,
  ): string {
    const preset =
      (preferredKey && typeof params[preferredKey] === "string"
        ? (params[preferredKey] as string)
        : undefined) ??
      (typeof params.__addedId === "string" ? (params.__addedId as string) : undefined);
    const id = preset ?? this.ids(domain);
    params.__addedId = id;
    this.lastAddedIds.set(domain, id);
    return id;
  }

  execute(action: Action, project: Project): Promise<ActionResult> {
    return this.queue(() => this.executeInternal(action, project));
  }

  private async executeInternal(
    action: Action,
    project: Project,
  ): Promise<ActionResult> {
    const validationResult = this.validator.validate(action, project);

    if (!validationResult.valid) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: validationResult.errors.map((e) => e.message).join("; "),
          details: { errors: validationResult.errors },
        },
      };
    }
    const projectSnapshot = JSON.parse(JSON.stringify(project));
    const inverseAction = this.inverseGenerator.generate(
      action,
      projectSnapshot,
    );
    try {
      await this.applyAction(action as TimelineAction, project);
      // FOUNDATION FIX (F2): resolve the inverse's add-sentinel NOW, using the
      // id applyAction just minted (available in lastAddedIds), so this history
      // entry carries its OWN real target id. Resolving lazily at undo time used
      // a single-slot map that returned the LAST added id for every inverse in a
      // group → undoing N adds removed the last clip N times, orphaning the rest.
      const resolvedInverse = inverseAction
        ? this.resolveSpecialMarkers(inverseAction)
        : null;
      this.history.push(action, resolvedInverse);

      return {
        success: true,
        actionId: action.id,
      };
    } catch (error) {
      // FOUNDATION FIX (F4): an apply that throws partway (e.g. the clip/applyState
      // loop mutates timeline clips, then a text-clip engine call fails) must not
      // leave a half-mutated project. Roll the JSON-safe mutable containers back
      // to the pre-apply snapshot. history.push() never ran (it is after apply in
      // the try), so the undo stack is already clean — only project state needs
      // restoring. Blob-safe: see rollbackFromSnapshot.
      this.rollbackFromSnapshot(project, projectSnapshot as Project);
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message:
            error instanceof Error ? error.message : "Unknown error occurred",
        },
      };
    }
  }

  /**
   * Restore the JSON-safe, in-place-mutated containers from a pre-apply snapshot
   * (F4 atomicity). `mediaLibrary` is intentionally NOT restored: media actions
   * are atomic single-array reassignments (never a partial state), and the
   * library holds runtime blobs a JSON snapshot cannot preserve — restoring it
   * would zero out playable media on any rollback.
   *
   * Edge: a text/* action that mutated the live TitleEngine before throwing
   * leaves the engine out of sync with the restored project.textClips; text
   * actions are single engine calls so this is rare, and the store re-hydrates
   * captions from project.textClips on the next load.
   */
  private rollbackFromSnapshot(project: Project, snapshot: Project): void {
    const p = project as unknown as Record<string, unknown>;
    const s = snapshot as unknown as Record<string, unknown>;
    p.timeline = s.timeline;
    p.textClips = s.textClips;
    p.settings = s.settings;
    p.name = s.name;
    p.deletedTracks = s.deletedTracks;
    p.modifiedAt = s.modifiedAt;
  }

  async executeMany(
    actions: Action[],
    project: Project,
  ): Promise<ActionResult[]> {
    const results: ActionResult[] = [];

    for (const action of actions) {
      const result = await this.execute(action, project);
      results.push(result);
      if (!result.success) {
        break;
      }
    }

    return results;
  }

  undo(project: Project): Promise<ActionResult> {
    return this.queue(() => this.undoInternal(project));
  }

  private async undoInternal(project: Project): Promise<ActionResult> {
    if (!this.history.canUndo()) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "Nothing to undo",
        },
      };
    }

    const inverseActions = this.history.undoGroup();
    if (inverseActions.length === 0) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "No inverse action available",
        },
      };
    }

    try {
      for (const inverseAction of inverseActions) {
        const redoing = this.history.redoEntryFor(inverseAction)?.action;
        if (redoing && isCut(redoing.type)) {
          redoing.params.exact = exactTiming(project, [redoing.params.clipId, redoing.params.__addedId]);
        }
        // A track renamed or given a role since comes back with both on redo.
        if (redoing?.type === "track/add") {
          const track = project.timeline.tracks.find((t) => t.id === (redoing.params.__addedId ?? redoing.params.trackId));
          if (track) {
            redoing.params.name = track.name;
            if (track.role) redoing.params.role = track.role;
          }
        }
        const resolvedAction = this.resolveSpecialMarkers(inverseAction);
        await this.applyAction(resolvedAction as TimelineAction, project);
      }
      return { success: true, actionId: inverseActions[0].id };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: error instanceof Error ? error.message : "Undo failed",
        },
      };
    }
  }

  redo(project: Project): Promise<ActionResult> {
    return this.queue(() => this.redoInternal(project));
  }

  private async redoInternal(project: Project): Promise<ActionResult> {
    if (!this.history.canRedo()) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "Nothing to redo",
        },
      };
    }

    const actions = this.history.redoGroup();
    if (actions.length === 0) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "No action to redo",
        },
      };
    }

    try {
      for (const action of actions) {
        await this.applyAction(action as TimelineAction, project);
      }
      return { success: true, actionId: actions[0].id };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: error instanceof Error ? error.message : "Redo failed",
        },
      };
    }
  }

  getHistory(): ActionHistory {
    return this.history;
  }

  private resolveSpecialMarkers(action: Action): Action {
    const params = { ...action.params } as Record<string, unknown>;

    for (const [key, value] of Object.entries(params)) {
      // `__LAST_ADDED__` (clip/track/effect/transition/subtitle) and
      // `__LAST_IMPORTED__` (media/import) both resolve to the id just minted
      // for this action's domain. The media sentinel was previously never
      // resolved here, so media/import undo silently no-op'd.
      if (value === "__LAST_ADDED__" || value === "__LAST_IMPORTED__") {
        const lastId = this.lastAddedIds.get(action.type.split("/")[0]);
        if (lastId) {
          params[key] = lastId;
        }
      }
    }

    return { ...action, params };
  }

  private async applyAction(
    action: TimelineAction,
    project: Project,
  ): Promise<void> {
    const type = action.type;

    // Generic state patch — must be intercepted BEFORE the `clip/` prefix
    // dispatch below (applyClipAction doesn't know this type).
    if (type === "clip/applyState") {
      this.applyClipStateAction(action as import("../types/actions").ClipStateAction, project);
      this.recalculateTimelineDuration(project);
      return;
    }

    /**
     * A whole-structure swap: the master's tracks and the sequence list, as
     * one undoable step. "Nest…" is the user — wrapping clips in a sequence
     * moves them off their tracks into a compound, which no clip-level action
     * can express. Pushed by the store with before/after as action/inverse.
     */
    if ((type as string) === "sequence/state") {
      const params = (action as unknown as { params: { tracks: unknown; compoundClips: unknown } }).params;
      const p = project as unknown as Record<string, unknown>;
      p.timeline = { ...(project.timeline as object), tracks: JSON.parse(JSON.stringify(params.tracks)) };
      p.compoundClips = JSON.parse(JSON.stringify(params.compoundClips ?? []));
      this.recalculateTimelineDuration(project);
      return;
    }

    if (type.startsWith("project/")) {
      this.applyProjectAction(action as ProjectAction, project);
    } else if (type.startsWith("media/")) {
      await this.applyMediaAction(action as MediaAction, project);
    } else if (type.startsWith("track/")) {
      this.applyTrackAction(action as TrackAction, project);
    } else if (type.startsWith("clip/")) {
      this.applyClipAction(action as ClipAction, project);
      const exact = (action.params as { exact?: ExactTiming[] }).exact;
      if (exact) installExactTiming(project, exact);
    } else if (type.startsWith("effect/")) {
      this.applyEffectAction(action as EffectAction, project);
    } else if (type.startsWith("transform/")) {
      this.applyTransformAction(action as TransformAction, project);
    } else if (type.startsWith("keyframe/")) {
      this.applyKeyframeAction(action as KeyframeAction, project);
    } else if (type.startsWith("transition/")) {
      this.applyTransitionAction(action as TransitionAction, project);
    } else if (type.startsWith("audio/")) {
      this.applyAudioAction(action as AudioAction, project);
    } else if (type.startsWith("subtitle/")) {
      this.applySubtitleAction(action as SubtitleAction, project);
    } else if (type.startsWith("text/")) {
      this.applyTextClipAction(action as TextClipAction, project);
    }

    // Recompute timeline duration from clips after any action that may affect it
    this.recalculateTimelineDuration(project);
  }

  /** Install full clip states (media clips by array replacement; text clips
   *  through the title engine so the render path sees them, mirrored onto
   *  project.textClips which is the load SSOT). Both the action and its
   *  inverse are this same type with before/after swapped, so undo and redo
   *  are symmetric replacements. */
  private applyClipStateAction(
    action: import("../types/actions").ClipStateAction,
    project: Project,
  ): void {
    for (const { clipId, state } of action.params.clips ?? []) {
      for (const track of project.timeline.tracks) {
        const clips = track.clips as unknown as Record<string, unknown>[];
        const idx = clips.findIndex((c) => (c as { id?: string }).id === clipId);
        if (idx >= 0) {
          clips[idx] = state;
          break;
        }
      }
    }
    const meta = action.params.timeline;
    if (meta) {
      const timeline = project.timeline as MutableTimeline;
      const names = new Map((meta.trackNames ?? []).map((n) => [n.trackId, n]));
      (project as { timeline: unknown }).timeline = {
        ...timeline,
        ...(meta.markers ? { markers: structuredClone(meta.markers) } : {}),
        ...(meta.beats ? { beatMarkers: meta.beats.beatMarkers, beatAnalysis: meta.beats.beatAnalysis } : {}),
        tracks: timeline.tracks.map((t: MutableTrack) => {
          const n = names.get(t.id);
          return n && (n.name !== t.name || n.role !== t.role) ? { ...t, name: n.name, role: n.role } : t;
        }),
      };
    }
    for (const { clipId, state } of action.params.engines ?? []) {
      this.applyEngineState?.(clipId, state);
    }
    const textStates = action.params.textClips ?? [];
    if (textStates.length > 0) {
      const engine = this.getTitleEngine();
      for (const { clipId, state, made } of textStates) {
        if (state === null) {
          // The title did not exist on this side of the edit.
          engine?.deleteTextClip(clipId);
          tombstoneClip(project, clipId);
          const p = project as unknown as { textClips?: Array<{ id?: string }> };
          if (p.textClips) p.textClips = p.textClips.filter((t) => t?.id !== clipId);
          continue;
        }
        if (engine && !engine.getAllTextClips().some((c) => c.id === clipId)) {
          if (!made) continue;
          engine.loadTextClips([...engine.getAllTextClips(), state as unknown as TextClip]);
          untombstoneClip(project, clipId);
          const p = project as unknown as { textClips?: unknown[] };
          p.textClips = [...(p.textClips ?? []), state];
          continue;
        }
        if (engine) {
          // Install the state whole. updateTextClip merges, so a field the
          // edit ADDED (word timing, an animation) would survive its undo.
          engine.loadTextClips(
            engine.getAllTextClips().map((c) =>
              c.id === clipId ? (state as unknown as TextClip) : c,
            ),
          );
        }
        const mirror = (project as unknown as { textClips?: Record<string, unknown>[] }).textClips;
        if (Array.isArray(mirror)) {
          const i = mirror.findIndex((t) => (t as { id?: string })?.id === clipId);
          if (i >= 0) mirror[i] = state;
        }
      }
    }
    (project as unknown as { modifiedAt: number }).modifiedAt = Date.now();
  }

  private recalculateTimelineDuration(project: Project): void {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    (project.timeline as MutableTimeline).duration = maxEnd;
  }

  private applyProjectAction(action: ProjectAction, project: Project): void {
    switch (action.type) {
      case "project/rename":
        (project as any).name = action.params.name;
        (project as any).modifiedAt = Date.now();
        break;

      case "project/updateSettings":
        (project as any).settings = {
          ...project.settings,
          ...action.params,
        };
        (project as any).modifiedAt = Date.now();
        break;

      case "project/create":
        (project as any).name = action.params.name;
        (project as any).settings = action.params.settings;
        (project as any).modifiedAt = Date.now();
        break;
    }
  }

  private async applyMediaAction(
    action: MediaAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): Promise<void> {
    const mediaLibrary = project.mediaLibrary as any;

    switch (action.type) {
      case "media/import": {
        const params = action.params as { file: File };
        const newMediaItem = {
          id: this.mintAddId("media", action.params as Record<string, unknown>),
          name: params.file.name,
          type: this.inferMediaType(params.file),
          fileHandle: null,
          blob: params.file,
          metadata: {
            duration: 0,
            width: 0,
            height: 0,
            frameRate: 0,
            codec: "",
            sampleRate: 0,
            channels: 0,
            fileSize: params.file.size,
          },
          thumbnailUrl: null,
          waveformData: null,
        };
        mediaLibrary.items = [...mediaLibrary.items, newMediaItem];
        break;
      }

      case "media/delete": {
        const params = action.params as { mediaId: string };
        mediaLibrary.items = mediaLibrary.items.filter(
          (item: MediaItem) => item.id !== params.mediaId,
        );
        break;
      }

      case "media/rename": {
        const params = action.params as { mediaId: string; name: string };
        mediaLibrary.items = mediaLibrary.items.map((item: MediaItem) =>
          item.id === params.mediaId ? { ...item, name: params.name } : item,
        );
        break;
      }

      case "media/restore": {
        const params = action.params as { mediaItem: MediaItem };
        mediaLibrary.items = [...mediaLibrary.items, params.mediaItem];
        break;
      }
    }
  }

  private inferMediaType(file: File): "video" | "audio" | "image" {
    if (file.type.startsWith("video/")) return "video";
    if (file.type.startsWith("audio/")) return "audio";
    if (file.type.startsWith("image/")) return "image";
    return "video";
  }

  private applyTrackAction(
    action: TrackAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "track/add": {
        const params = action.params as {
          trackType: string;
          position?: number;
          trackId?: string;
          /**
           * WHAT TO CALL IT, when "Video 3" would not tell the user anything.
           *
           * A track holding a lower third is a graphics layer, and a timeline
           * where the graphics are called Video 3 and Video 4 is one the user
           * has to decode every time they come back to it. The board already
           * names them "Graphic N" on the way in; a graphic added live had no
           * way to say the same thing.
           *
           * Naming only — the track is still an ordinary video track, and
           * everything that saves, loads, composites and exports one is
           * untouched. Nothing reads this except the label.
           */
          name?: string;
        };
        const trackNames: Record<string, string> = {
          video: "Video",
          audio: "Audio",
          image: "Image",
          text: "Text",
          graphics: "Graphics",
        };
        const trackCount =
          timeline.tracks.filter(
            (t: MutableTrack) => t.type === params.trackType,
          ).length + 1;
        const newTrack: MutableTrack = {
          id: this.mintAddId("track", action.params as Record<string, unknown>, "trackId"),
          type: params.trackType as Track["type"],
          name: params.name?.trim()
            || `${trackNames[params.trackType] || params.trackType} ${trackCount}`,
          clips: [],
          transitions: [],
          locked: false,
          hidden: false,
          muted: false,
          solo: false,
          ...((action.params as { role?: Track["role"] }).role ? { role: (action.params as { role?: Track["role"] }).role } : {}),
        };

        // Where a new track lands, when the caller didn't say.
        //
        // Track order is z-order: pixel tracks are painted by DESCENDING index,
        // so a LOWER index sits on TOP. Appending therefore put every new video
        // track at the BOTTOM of the stack — add an alpha overlay (a lower
        // third, a callout) to a new video track and it rendered BEHIND the
        // footage, invisible, with nothing to indicate why.
        //
        // So a new video/image track stacks ABOVE the existing ones of its
        // type, which is also what every NLE does (V2 sits over V1). Audio and
        // overlay-layer tracks (text/graphics) have no z-order to get wrong —
        // text/graphics always composite above pixels regardless of index — so
        // they keep appending.
        const stacksOnTop =
          params.trackType === "video" || params.trackType === "image";
        const firstOfType = timeline.tracks.findIndex(
          (t: MutableTrack) => t.type === params.trackType,
        );
        const position =
          params.position !== undefined
            ? params.position
            : stacksOnTop && firstOfType >= 0
              ? firstOfType
              : timeline.tracks.length;

        timeline.tracks = [
          ...timeline.tracks.slice(0, position),
          newTrack,
          ...timeline.tracks.slice(position),
        ];
        break;
      }

      case "track/remove": {
        const params = action.params as { trackId: string };
        // Tombstone the deletion BEFORE removing: Voidspace's additive
        // scene-list merge can only re-add, never remove, so an absence in
        // the saved project does not survive a re-derivation of tracks from
        // scene_lists. The tombstone (id + the clip ids that existed at
        // deletion time) lets the merge + rebuild skip exactly what the user
        // deleted while still letting genuinely-new clips stream in.
        const removed = timeline.tracks.find(
          (t: MutableTrack) => t.id === params.trackId,
        );
        if (removed) {
          const prev = (project as { deletedTracks?: Project["deletedTracks"] }).deletedTracks ?? [];
          const entry = {
            id: removed.id,
            clipIds: removed.clips.map((c) => c.id),
            at: Date.now(),
          };
          // The 100 cap counts TRACK entries only — single-clip tombstones
          // (`clip:<id>`, see tombstoneClip) share this list and must neither
          // push a track out nor be pushed out by one.
          const clipTombs = prev.filter((d) => d.id.startsWith(CLIP_TOMB_PREFIX));
          const trackTombs = prev.filter((d) => !d.id.startsWith(CLIP_TOMB_PREFIX) && d.id !== removed.id);
          (project as { deletedTracks?: Project["deletedTracks"] }).deletedTracks =
            [...[...trackTombs, entry].slice(-100), ...clipTombs];
        }
        timeline.tracks = timeline.tracks.filter(
          (t: MutableTrack) => t.id !== params.trackId,
        );
        break;
      }

      case "track/restore": {
        const params = action.params as { track: Track; position: number };
        timeline.tracks = [
          ...timeline.tracks.slice(0, params.position),
          params.track,
          ...timeline.tracks.slice(params.position),
        ];
        // The track is back (undo of track/remove) — its tombstone must go,
        // or the next full reload's scene rebuild would drop it again.
        const proj = project as { deletedTracks?: Project["deletedTracks"] };
        if (proj.deletedTracks?.some((d) => d.id === params.track.id)) {
          proj.deletedTracks = proj.deletedTracks.filter((d) => d.id !== params.track.id);
        }
        break;
      }

      case "track/reorder": {
        const params = action.params as {
          trackId: string;
          newPosition: number;
          overGraphics?: string[];
        };
        const trackIndex = timeline.tracks.findIndex(
          (t: MutableTrack) => t.id === params.trackId,
        );
        if (trackIndex !== -1) {
          const graphicsUnder = (at: number): string[] =>
            timeline.tracks.slice(at + 1).filter((t: MutableTrack) => t.type === "graphics").map((t: MutableTrack) => t.id);
          const before = new Map<string, string[]>(timeline.tracks.map((t: MutableTrack, i: number) => [t.id, graphicsUnder(i)]));
          const [track] = timeline.tracks.splice(trackIndex, 1);
          timeline.tracks.splice(params.newPosition, 0, track);
          // Moving a picture above graphics, or graphics under a picture, says which
          // covers which. So does asking for the place it already has.
          const stays = params.newPosition === trackIndex;
          timeline.tracks = timeline.tracks.map((t: MutableTrack, i: number) => {
            if (t.type !== "video" && t.type !== "image") return t;
            const under = graphicsUnder(i);
            const over = params.overGraphics
              ? params.overGraphics.includes(t.id)
              : !!t.overGraphics || (stays ? t === track && under.length > 0 : under.some((id) => !before.get(t.id)!.includes(id)));
            return !!t.overGraphics === over ? t : { ...t, overGraphics: over };
          });
        }
        break;
      }

      case "track/lock": {
        const params = action.params as { trackId: string; locked: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, locked: params.locked } : t,
        );
        break;
      }

      case "track/hide": {
        const params = action.params as { trackId: string; hidden: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, hidden: params.hidden } : t,
        );
        break;
      }

      case "track/mute": {
        const params = action.params as { trackId: string; muted: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, muted: params.muted } : t,
        );
        break;
      }

      case "track/solo": {
        const params = action.params as { trackId: string; solo: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, solo: params.solo } : t,
        );
        break;
      }

      case "track/volume": {
        const params = action.params as { trackId: string; volume: number };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, volume: params.volume } : t,
        );
        break;
      }

      case "track/pan": {
        const params = action.params as { trackId: string; pan: number };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, pan: params.pan } : t,
        );
        break;
      }
    }
  }

  private applyClipAction(
    action: ClipAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "clip/add": {
        const params = action.params as {
          trackId: string;
          mediaId: string;
          startTime: number;
          duration?: number;
          audioTrackIndex?: number;
          // Optional initial state so a clip can be placed WITH its transform,
          // keyframes and blend mode in a single (undoable) action — one undo
          // step instead of an add + separate transform/keyframe edits.
          transform?: Partial<Clip["transform"]>;
          keyframes?: Clip["keyframes"];
          blendMode?: Clip["blendMode"];
          /** A copy of another clip: its trim, speed, look and sound. */
          state?: Partial<Clip>;
        };
        const track = timeline.tracks.find(
          (t: MutableTrack) => t.id === params.trackId,
        );
        if (track) {
          const mediaItem = project.mediaLibrary.items.find(
            (item) => item.id === params.mediaId,
          );
          // Use provided duration, or fall back to media duration (if > 0), or default to 5
          // Images and graphics have duration: 0, so we use the 5-second default for them
          const clipDuration =
            params.duration ??
            (mediaItem?.metadata.duration && mediaItem.metadata.duration > 0
              ? mediaItem.metadata.duration
              : 5);
          const baseTransform = {
            position: { x: 0, y: 0 },
            scale: { x: 1, y: 1 },
            rotation: 0,
            anchor: { x: 0.5, y: 0.5 },
            opacity: 1,
          };
          const t = params.transform;
          const transform = t
            ? {
                ...baseTransform,
                ...t,
                position: { ...baseTransform.position, ...(t.position ?? {}) },
                scale: { ...baseTransform.scale, ...(t.scale ?? {}) },
                anchor: { ...baseTransform.anchor, ...(t.anchor ?? {}) },
              }
            : baseTransform;
          const newClip = {
            id: this.mintAddId("clip", action.params as Record<string, unknown>),
            mediaId: params.mediaId,
            trackId: params.trackId,
            startTime: params.startTime,
            duration: clipDuration,
            inPoint: 0,
            outPoint: clipDuration,
            effects: [],
            audioEffects: [],
            transform,
            volume: 1,
            keyframes: params.keyframes ? [...params.keyframes] : [],
            /**
             * A GRAPHIC ARRIVES ON `screen`, WHEREVER IT WAS PLACED FROM.
             *
             * ── WHY IT IS DECIDED HERE ───────────────────────────────────────
             * A HyperFrames render has a TRANSPARENT background, and every
             * transparent pixel reaches this compositor as BLACK — so under the
             * default blend the graphic does not sit on the picture, it replaces
             * it. `screen` makes black contribute nothing, which is the answer
             * `adobe-import` already ships for exactly this shape of asset.
             *
             * Every route that puts one on a timeline needs it: the board
             * handoff, the agent's `add_overlay`, a drag from the block library,
             * and a copy/paste or duplicate of a clip that is already there. Set
             * at each call site it would be four chances to forget, and forgetting
             * is invisible until someone plays the frame. This is the one place
             * a clip is born, so it is the one place the rule can be complete.
             *
             * An explicit `blendMode` still wins — the caller knows something
             * this rule does not, and the inspector must be able to set
             * `normal` on a graphic and have it stay.
             */
            // A render decoded WITH its alpha (`graphic.alpha`) needs none of
            // this: its transparent pixels arrive transparent, and `screen`
            // would only wash out its dark parts (a charcoal bar turns grey).
            ...(params.blendMode
              ? { blendMode: params.blendMode }
              : mediaItem?.metadata.graphic && !mediaItem.metadata.graphic.alpha
                ? { blendMode: "screen" as const }
                : {}),
            /**
             * WHAT BLOCK THIS IS A RENDER OF, copied from the media.
             *
             * Carried onto the clip so a surface holding only a clip — the
             * inspector, an agent reading the timeline — can name the block and
             * offer its slots without going to look the media item up.
             */
            ...(mediaItem?.metadata.graphic
              ? { metadata: { graphic: mediaItem.metadata.graphic } }
              : {}),
            ...(params.audioTrackIndex !== undefined
              ? { audioTrackIndex: params.audioTrackIndex }
              : {}),
            ...(params.state ? JSON.parse(JSON.stringify(params.state)) : {}),
          };
          track.clips = [...track.clips, newClip];
        }
        break;
      }

      case "clip/remove": {
        const params = action.params as { clipId: string };
        if (this.findClip(timeline, params.clipId)) tombstoneClip(project, params.clipId);
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.filter((c: MutableClip) => c.id !== params.clipId),
        }));
        break;
      }

      case "clip/restore": {
        const params = action.params as { clip: Clip };
        untombstoneClip(project, params.clip.id);
        timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
          track.id === params.clip.trackId
            ? { ...track, clips: [...track.clips, params.clip] }
            : track,
        );
        break;
      }

      case "clip/move": {
        const params = action.params as {
          clipId: string;
          startTime: number;
          trackId?: string;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.filter(
              (c: MutableClip) => c.id !== params.clipId,
            ),
          }));
          const targetTrackId = params.trackId || clip.trackId;
          timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
            track.id === targetTrackId
              ? {
                  ...track,
                  clips: [
                    ...track.clips,
                    {
                      ...clip,
                      startTime: params.startTime,
                      trackId: targetTrackId,
                    },
                  ],
                }
              : track,
          );
        }
        break;
      }

      case "clip/trim": {
        const params = action.params as {
          clipId: string;
          inPoint?: number;
          outPoint?: number;
          // A LEFT-edge trim moves the clip's timeline position too;
          // without this the undo restored the trim window but left the
          // clip at the dragged startTime.
          startTime?: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id === params.clipId) {
              const updates: Partial<MutableClip> = {};
              const nextIn = params.inPoint !== undefined ? params.inPoint : clip.inPoint;
              const nextOut = params.outPoint !== undefined ? params.outPoint : clip.outPoint;
              const speed = getSpeedEngine();
              if (params.inPoint !== undefined) updates.inPoint = params.inPoint;
              if (params.outPoint !== undefined) updates.outPoint = params.outPoint;
              if (params.inPoint !== undefined || params.outPoint !== undefined) {
                updates.duration = Math.max(0.05, nextOut - nextIn);
                // In and out are source seconds; a 2x clip shows them in half.
                if (speed.getClipSpeedData(clip.id)) {
                  const cutFromHead = speed.isReverse(clip.id) ? clip.outPoint - nextOut : nextIn - clip.inPoint;
                  speed.respan(clip.id, nextOut - nextIn, cutFromHead);
                  updates.duration = Math.max(0.05, speed.getEffectiveDuration(clip.id));
                }
              }
              if (params.startTime !== undefined) updates.startTime = params.startTime;
              return { ...clip, ...updates };
            }
            return clip;
          }),
        }));
        break;
      }

      case "clip/replaceMedia": {
        // Same clip (id, track, startTime, effects, transform…); only what it
        // plays changes. Undo restores the whole prior clip via clip/applyState.
        const params = action.params as {
          clipId: string;
          mediaId: string;
          inPoint: number;
          outPoint: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  mediaId: params.mediaId,
                  inPoint: params.inPoint,
                  outPoint: params.outPoint,
                  duration: Math.max(0.05, params.outPoint - params.inPoint),
                }
              : clip,
          ),
        }));
        break;
      }

      case "clip/split": {
        const params = action.params as { clipId: string; time: number };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          const splitTime = params.time;
          const splitOffset = splitTime - clip.startTime;

          const clip1 = {
            ...clip,
            duration: splitOffset,
            outPoint: clip.inPoint + splitOffset,
            // The cut itself is not a place to fade.
            ...(clip.fade ? { fade: { ...clip.fade, fadeOut: 0 } } : {}),
          };

          const clip2 = {
            ...clip,
            id: this.mintAddId("clip", action.params as Record<string, unknown>),
            startTime: splitTime,
            duration: clip.duration - splitOffset,
            inPoint: clip.inPoint + splitOffset,
            // Times inside a clip count from its start, which just moved: a
            // push-in carries on over the cut instead of starting again.
            keyframes: (clip.keyframes ?? []).map((k) => ({ ...k, time: k.time - splitOffset })),
            ...particlesAfter(clip, splitOffset),
            ...(clip.fade ? { fade: { ...clip.fade, fadeIn: 0 } } : {}),
          };

          // A retimed clip has used more, less or the other end of its source
          // by now, and its second half must keep the speed.
          const speed = getSpeedEngine();
          const retime = speed.getClipSpeedData(clip.id);
          if (retime && retime.freezeFrames.length === 0) {
            const span = clip.outPoint - clip.inPoint;
            speed.respan(clip.id, span);
            const at = speed.getSourceTimeAtPlaybackTime(clip.id, splitOffset);
            const played = retime.reverse ? span - at : at;
            const cut = clip.inPoint + at;
            if (retime.reverse) {
              clip1.inPoint = cut;
              clip1.outPoint = clip.outPoint;
              clip2.inPoint = clip.inPoint;
              clip2.outPoint = cut;
            } else {
              clip1.outPoint = cut;
              clip2.inPoint = cut;
            }
            speed.copyClip(clip.id, clip2.id);
            speed.respan(clip.id, played);
            speed.respan(clip2.id, span - played, played);
          }

          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.flatMap((c: MutableClip) =>
              c.id === params.clipId ? [clip1, clip2] : [c],
            ),
          }));
        }
        break;
      }

      case "clip/merge": {
        const params = action.params as { clipId: string; originalClip: Clip };
        const origStart = params.originalClip.startTime;
        const origEnd = origStart + params.originalClip.duration;
        const origMediaId = params.originalClip.mediaId;
        getSpeedEngine().respan(params.originalClip.id, params.originalClip.outPoint - params.originalClip.inPoint);
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
          if (track.id === params.originalClip.trackId) {
            const filteredClips = track.clips.filter((c: MutableClip) => {
              if (c.id === params.clipId) return false;
              if (c.mediaId === origMediaId) {
                const clipEnd = c.startTime + c.duration;
                if (c.startTime >= origStart && clipEnd <= origEnd) {
                  return false;
                }
              }
              return true;
            });
            return { ...track, clips: [...filteredClips, params.originalClip] };
          }
          return track;
        });
        break;
      }

      case "clip/rippleDelete": {
        const params = action.params as { clipId: string };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          tombstoneClip(project, params.clipId);
          const deletedDuration = clip.duration;
          const deletedStartTime = clip.startTime;

          timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
            if (track.id === clip.trackId) {
              return {
                ...track,
                clips: track.clips
                  .filter((c: MutableClip) => c.id !== params.clipId)
                  .map((c: MutableClip) =>
                    c.startTime > deletedStartTime
                      ? { ...c, startTime: c.startTime - deletedDuration }
                      : c,
                  ),
              };
            }
            return track;
          });
        }
        break;
      }

      case "clip/rippleRestore": {
        const params = action.params as {
          clip: Clip;
          affectedClips: Array<{ id: string; originalStartTime: number }>;
        };
        untombstoneClip(project, params.clip.id);
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
          if (track.id === params.clip.trackId) {
            const restoredClips = track.clips.map((c: MutableClip) => {
              const affected = params.affectedClips.find(
                (ac) => ac.id === c.id,
              );
              return affected
                ? { ...c, startTime: affected.originalStartTime }
                : c;
            });
            return { ...track, clips: [...restoredClips, params.clip] };
          }
          return track;
        });
        break;
      }

      case "clip/slip": {
        const params = action.params as {
          clipId: string;
          delta: number;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          const newInPoint = Math.max(0, clip.inPoint + params.delta);
          // Keep the SOURCE span (out - in), not the timeline duration: they
          // differ on a sped-up or slowed clip, and a slip must never change
          // how much of the source plays — only which part.
          const span = clip.outPoint > clip.inPoint ? clip.outPoint - clip.inPoint : clip.duration;
          const newOutPoint = newInPoint + span;
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.map((c: MutableClip) =>
              c.id === params.clipId
                ? { ...c, inPoint: newInPoint, outPoint: newOutPoint }
                : c,
            ),
          }));
        }
        break;
      }

      case "clip/slide": {
        const params = action.params as {
          clipId: string;
          delta: number;
          prevClipId?: string;
          nextClipId?: string;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((c: MutableClip) => {
            if (c.id === params.clipId) {
              return {
                ...c,
                startTime: Math.max(0, c.startTime + params.delta),
              };
            }
            if (c.id === params.prevClipId && params.delta > 0) {
              return { ...c, duration: c.duration + params.delta };
            }
            if (c.id === params.nextClipId && params.delta < 0) {
              return {
                ...c,
                startTime: c.startTime + params.delta,
                inPoint: c.inPoint - params.delta,
                duration: c.duration - params.delta,
              };
            }
            return c;
          }),
        }));
        break;
      }

      case "clip/roll": {
        const params = action.params as {
          leftClipId: string;
          rightClipId: string;
          delta: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((c: MutableClip) => {
            if (c.id === params.leftClipId) {
              return {
                ...c,
                duration: c.duration + params.delta,
                outPoint: c.outPoint + params.delta,
              };
            }
            if (c.id === params.rightClipId) {
              return {
                ...c,
                startTime: c.startTime + params.delta,
                inPoint: c.inPoint + params.delta,
                duration: c.duration - params.delta,
              };
            }
            return c;
          }),
        }));
        break;
      }

      case "clip/trimToPlayhead": {
        const params = action.params as {
          clipId: string;
          playheadTime: number;
          trimStart: boolean;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.map((c: MutableClip) => {
              if (c.id !== params.clipId) return c;
              if (params.trimStart) {
                const delta = params.playheadTime - c.startTime;
                return {
                  ...c,
                  startTime: params.playheadTime,
                  inPoint: c.inPoint + delta,
                  duration: c.duration - delta,
                };
              } else {
                return {
                  ...c,
                  duration: params.playheadTime - c.startTime,
                  outPoint: c.inPoint + (params.playheadTime - c.startTime),
                };
              }
            }),
          }));
        }
        break;
      }
    }
  }

  private applyEffectAction(
    action: EffectAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "effect/add": {
        const params = action.params as {
          clipId: string;
          effectType: string;
          params?: Record<string, unknown>;
        };
        const newEffect = {
          id: this.mintAddId("effect", action.params as Record<string, unknown>),
          type: params.effectType,
          params: params.params || {},
          enabled: true,
        };

        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, effects: [...clip.effects, newEffect] }
              : clip,
          ),
        }));
        break;
      }

      case "effect/remove": {
        const params = action.params as { clipId: string; effectId: string };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  effects: clip.effects.filter(
                    (e: Effect) => e.id !== params.effectId,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "effect/restore": {
        const params = action.params as {
          clipId: string;
          effect: Effect;
          index: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id === params.clipId) {
              const effects = [...clip.effects];
              effects.splice(params.index, 0, params.effect);
              return { ...clip, effects };
            }
            return clip;
          }),
        }));
        break;
      }

      case "effect/update": {
        const params = action.params as {
          clipId: string;
          effectId: string;
          params: Record<string, unknown>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  effects: clip.effects.map((e: Effect) =>
                    e.id === params.effectId
                      ? { ...e, params: { ...e.params, ...params.params } }
                      : e,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "effect/reorder": {
        const params = action.params as {
          clipId: string;
          effectId: string;
          newIndex: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id === params.clipId) {
              const effects = [...clip.effects];
              const effectIndex = effects.findIndex(
                (e: Effect) => e.id === params.effectId,
              );
              if (effectIndex !== -1) {
                const [effect] = effects.splice(effectIndex, 1);
                effects.splice(params.newIndex, 0, effect);
              }
              return { ...clip, effects };
            }
            return clip;
          }),
        }));
        break;
      }
    }
  }

  private applyTransformAction(
    action: TransformAction,
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
      ...track,
      clips: track.clips.map((clip: MutableClip) =>
        clip.id === action.params.clipId
          ? {
              ...clip,
              transform: { ...clip.transform, ...action.params.transform },
            }
          : clip,
      ),
    }));
  }

  private applyKeyframeAction(
    action: KeyframeAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "keyframe/add": {
        const params = action.params as {
          clipId: string;
          time: number;
          property: string;
          value: unknown;
          easing?: EasingType;
          curve?: Keyframe["curve"];
        };
        // Collision-free + deterministic id via the central factory (F1/F6);
        // this replaces the old Date.now()+Math.random() jitter that was added
        // to stop same-millisecond keyframe ids colliding.
        const newKeyframe = {
          id: this.mintAddId("keyframe", action.params as Record<string, unknown>),
          time: params.time,
          property: params.property,
          value: params.value,
          easing: params.easing ?? "linear",
          ...(params.curve && { curve: params.curve }),
        };

        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, keyframes: [...clip.keyframes, newKeyframe] }
              : clip,
          ),
        }));
        break;
      }

      case "keyframe/remove": {
        const params = action.params as {
          clipId: string;
          property: string;
          time: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  keyframes: clip.keyframes.filter(
                    (kf: Keyframe) =>
                      !(
                        kf.property === params.property &&
                        kf.time === params.time
                      ),
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "keyframe/update": {
        const params = action.params as {
          clipId: string;
          property: string;
          time: number;
          value?: unknown;
          easing?: EasingType;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  keyframes: clip.keyframes.map((kf: Keyframe) =>
                    kf.property === params.property && kf.time === params.time
                      ? {
                          ...kf,
                          ...(params.value !== undefined && {
                            value: params.value,
                          }),
                          ...(params.easing !== undefined && {
                            easing: params.easing,
                          }),
                        }
                      : kf,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }
    }
  }

  private applyTransitionAction(
    action:
      | TransitionAction
      | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "transition/add": {
        const params = action.params as {
          clipAId: string;
          clipBId: string;
          transitionType: TransitionType;
          duration: number;
          params?: Record<string, unknown>;
        };
        const clipA = this.findClip(timeline, params.clipAId);
        if (clipA) {
          const track = timeline.tracks.find(
            (t: MutableTrack) => t.id === clipA.trackId,
          );
          if (track) {
            // Collision-free + deterministic id via the central factory
            // (F1/F6). The old Date.now()+Math.random() jitter existed because
            // a tight loop of transition/add (agent adding crossfades to N
            // adjacent pairs in <1ms) collided on id → duplicate transition ids
            // corrupt the bridge's Map<id> and the whole preview goes black.
            // The factory's monotonic counter makes collisions impossible.
            const newTransition: Transition = {
              id: this.mintAddId("transition", action.params as Record<string, unknown>),
              clipAId: params.clipAId,
              clipBId: params.clipBId,
              type: params.transitionType,
              duration: params.duration,
              params: { ...params.params, v: TRANSITION_VERSION },
            };
            track.transitions = [...(track.transitions || []), newTransition];
          }
        }
        break;
      }

      case "transition/remove": {
        const params = action.params as { transitionId: string };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          transitions: (track.transitions || []).filter(
            (t: Transition) => t.id !== params.transitionId,
          ),
        }));
        break;
      }

      case "transition/restore": {
        const params = action.params as { transition: Transition };
        const clipA = this.findClip(timeline, params.transition.clipAId);
        if (clipA) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
            track.id === clipA.trackId
              ? {
                  ...track,
                  transitions: [
                    ...(track.transitions || []),
                    params.transition,
                  ],
                }
              : track,
          );
        }
        break;
      }

      case "transition/update": {
        const params = action.params as {
          transitionId: string;
          duration?: number;
          params?: Record<string, unknown>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          transitions: (track.transitions || []).map((t: Transition) =>
            t.id === params.transitionId
              ? {
                  ...t,
                  ...(params.duration !== undefined && {
                    duration: params.duration,
                  }),
                  ...(params.params !== undefined && {
                    params: { ...t.params, ...params.params },
                  }),
                }
              : t,
          ),
        }));
        break;
      }
    }
  }

  private applyAudioAction(
    action: AudioAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "audio/setVolume": {
        const params = action.params as { clipId: string; volume: number };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? withVolume(clip, params.volume)
              : clip,
          ),
        }));
        break;
      }

      case "audio/setMuted": {
        const params = action.params as { clipId: string; muted: boolean };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, muted: params.muted }
              : clip,
          ),
        }));
        break;
      }

      case "audio/setFade": {
        const params = action.params as {
          clipId: string;
          fadeIn?: number;
          fadeOut?: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  fade: {
                    fadeIn:
                      params.fadeIn !== undefined
                        ? params.fadeIn
                        : clip.fade?.fadeIn || 0,
                    fadeOut:
                      params.fadeOut !== undefined
                        ? params.fadeOut
                        : clip.fade?.fadeOut || 0,
                  },
                }
              : clip,
          ),
        }));
        break;
      }

      case "audio/addAutomation": {
        const params = action.params as {
          clipId: string;
          points: Array<{ time: number; value: number }>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  automation: {
                    ...clip.automation,
                    volume: params.points,
                  },
                }
              : clip,
          ),
        }));
        break;
      }
    }
  }

  private applySubtitleAction(
    action: SubtitleAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "subtitle/add": {
        const params = action.params as {
          text: string;
          startTime: number;
          endTime: number;
        };
        const newSubtitle = {
          id: this.mintAddId("subtitle", action.params as Record<string, unknown>),
          text: params.text,
          startTime: params.startTime,
          endTime: params.endTime,
        };
        timeline.subtitles = [...(timeline.subtitles || []), newSubtitle];
        break;
      }

      case "subtitle/remove": {
        const params = action.params as { subtitleId: string };
        timeline.subtitles = (timeline.subtitles || []).filter(
          (s: Subtitle) => s.id !== params.subtitleId,
        );
        break;
      }

      case "subtitle/restore": {
        const params = action.params as { subtitle: Subtitle };
        timeline.subtitles = [...(timeline.subtitles || []), params.subtitle];
        break;
      }

      case "subtitle/restoreAll": {
        const params = action.params as { subtitles: Subtitle[] };
        timeline.subtitles = params.subtitles;
        break;
      }

      case "subtitle/update": {
        const params = action.params as {
          subtitleId: string;
          text?: string;
          startTime?: number;
          endTime?: number;
        };
        timeline.subtitles = (timeline.subtitles || []).map((s: Subtitle) =>
          s.id === params.subtitleId
            ? {
                ...s,
                ...(params.text !== undefined && { text: params.text }),
                ...(params.startTime !== undefined && {
                  startTime: params.startTime,
                }),
                ...(params.endTime !== undefined && {
                  endTime: params.endTime,
                }),
              }
            : s,
        );
        break;
      }

      case "subtitle/setStyle": {
        const params = action.params as { style: SubtitleStyle };
        timeline.subtitles = (timeline.subtitles || []).map((s: Subtitle) => ({
          ...s,
          style: params.style,
        }));
        break;
      }

      case "subtitle/import": {
        const params = action.params as { srtContent: string };
        const srtRegex =
          /(\d+)\n(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})\n([\s\S]*?)(?=\n\n|\n*$)/g;
        let match;
        const newSubtitles = [];

        while ((match = srtRegex.exec(params.srtContent)) !== null) {
          const startTime = this.parseSrtTime(match[2]);
          const endTime = this.parseSrtTime(match[3]);
          const text = match[4].trim();

          newSubtitles.push({
            // Collision-free ids (F1); bulk import → factory per row.
            id: this.ids("subtitle"),
            text,
            startTime,
            endTime,
          });
        }

        if (newSubtitles.length > 0) {
          timeline.subtitles = [...(timeline.subtitles || []), ...newSubtitles];
        }
        break;
      }
    }
  }

  /**
   * Apply text-clip (caption / title) actions through the live
   * TitleEngine. The engine owns the canonical Map<id, TextClip>
   * — we mirror the change into project.textClips so saves carry
   * the latest state, but the engine instance is the source of
   * truth for renderers.
   *
   * Inverse: relies on `previous` being captured by the project-
   * store wrapper before calling execute() (see InverseActionGenerator
   * `text/*` cases). Without `previous` text/update has no
   * symmetric undo and the InverseActionGenerator returns null —
   * which means undo() will treat the entry as no-op.
   */
  private applyTextClipAction(action: TextClipAction, project: Project): void {
    const engine = this.getTitleEngine();
    if (!engine) {
      // No engine wired — silently no-op. The validator already
      // rejected the action when an engine was required, so we only
      // hit this in test environments / headless renders.
      return;
    }
    const type = action.type;
    // Project.textClips is `readonly` at the type level but mutated
    // in-place across the executor (same pattern as MutableTimeline).
    const mProject = project as unknown as { textClips?: TextClip[] };
    if (type === "text/add") {
      const params = action.params;
      if (engine.insertTextClip) {
        engine.insertTextClip(params.textClip);
      } else {
        engine.loadTextClips([...engine.getAllTextClips(), params.textClip]);
      }
      mProject.textClips = [
        ...(mProject.textClips ?? []).filter((c) => c.id !== params.textClip.id),
        params.textClip,
      ];
      this.lastAddedIds.set("text", params.textClip.id);
      untombstoneClip(project, params.textClip.id);
    } else if (type === "text/remove") {
      const params = action.params;
      engine.deleteTextClip(params.clipId);
      // Same tombstone a deleted media clip gets: captions are re-derived on
      // every rebuild, and the additive merge would hand this one straight back.
      tombstoneClip(project, params.clipId);
      mProject.textClips = (mProject.textClips ?? []).filter(
        (c) => c.id !== params.clipId,
      );
    } else if (type === "text/update") {
      const params = action.params;
      let updated = engine.updateTextClip(
        params.clipId,
        params.updates as UpdateTextClipOptions,
      );
      // `null` = this field was not set before the edit being undone. The
      // engine reads null as "keep", so take the field off here.
      const cleared = Object.entries(params.updates as Record<string, unknown>)
        .filter(([, v]) => v === null).map(([k]) => k);
      if (updated && cleared.length > 0) {
        const bare = { ...updated } as Record<string, unknown>;
        for (const k of cleared) delete bare[k];
        const next = bare as unknown as TextClip;
        updated = next;
        engine.loadTextClips(engine.getAllTextClips().map((c) => (c.id === next.id ? next : c)));
      }
      if (updated) {
        mProject.textClips = (mProject.textClips ?? []).map((c) =>
          c.id === params.clipId ? updated : c,
        );
      }
    }
  }

  private parseSrtTime(timeString: string): number {
    const [time, ms] = timeString.split(",");
    const [hours, minutes, seconds] = time.split(":").map(Number);
    return hours * 3600 + minutes * 60 + seconds + Number(ms) / 1000;
  }

  private findClip(
    timeline: MutableTimeline,
    clipId: string,
  ): MutableClip | null {
    for (const track of timeline.tracks) {
      const clip = track.clips.find((c: MutableClip) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }
}
