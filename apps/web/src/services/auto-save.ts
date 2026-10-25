import type { Project } from "@openreel/core";
import { slimForSave } from "./project-slim";

export interface AutoSaveConfig {
  interval: number;
  maxSlots: number;
  enabled: boolean;
  debounceTime: number;
}

export interface AutoSaveMetadata {
  id: string;
  projectId: string;
  projectName: string;
  timestamp: number;
  slot: number;
  isRecovery: boolean;
}

interface AutoSaveRecord {
  id: string;
  projectId: string;
  projectName: string;
  timestamp: number;
  slot: number;
  data: string;
  /**
   * Serialised ActionHistory (undoStack + redoStack + snapshots).
   * Optional so old autosaves still load. Persisted alongside the
   * project doc so chat per-message rewind bookmarks and the editor's
   * native undo/redo survive a page reload.
   */
  historyData?: string;
}

const DEFAULT_CONFIG: AutoSaveConfig = {
  interval: 30000, // 30 seconds
  maxSlots: 3,
  enabled: true,
  debounceTime: 2000, // 2 seconds
};

const AUTO_SAVE_DB_NAME = "openreel-autosave";
const AUTO_SAVE_DB_VERSION = 1;
const AUTO_SAVE_STORE = "autosaves";

type AutoSaveEventType = "saved" | "restored" | "error" | "recoveryAvailable";
type AutoSaveEventCallback = (data?: unknown) => void;

class AutoSaveManager {
  /** Sharing requires a positive server acknowledgement, including errors
   * which normal background autosave reports through its status events. */
  async prepareSharing(): Promise<void> {
    if (!this.getProjectFn || !this.remoteSync) throw new Error('Open this video from your saved projects before sharing.');
    if (this.remoteSyncInFlight) await this.remoteSyncInFlight;
    await this.remoteSync(this.getProjectFn(), this.getHistoryData?.() ?? null);
  }
  private config: AutoSaveConfig;
  private db: IDBDatabase | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private debounceTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private lastSavedHash: string = "";
  private currentSlot: number = 0;
  private listeners: Map<AutoSaveEventType, Set<AutoSaveEventCallback>> =
    new Map();

  private pendingProject: Project | null = null;
  private isDirty: boolean = false;

  /** Public read of the dirty flag — lets the unload/visibility handlers
   *  flush a final save ONLY when there are actually unsaved edits, instead
   *  of writing to Firestore on every tab switch. */
  get hasUnsavedChanges(): boolean {
    return this.isDirty;
  }
  /**
   * Live getter for the latest project state. Captured from `start()`'s
   * argument so `markDirty()` and `saveIfDirty()` can refresh
   * `pendingProject` on demand, instead of only seeing the 30-second
   * interval-tick snapshot.
   *
   * Previously the debounced save path read `pendingProject` verbatim,
   * which was only assigned (1) at start(), and (2) inside the 30s
   * setInterval. If the user edited a caption between interval ticks
   * and then refreshed before the next tick, the debounce save
   * computed a hash from the STALE snapshot, decided "no changes",
   * and silently skipped the write — losing the edit. Stashing the
   * getter and pulling fresh state at save time closes that window.
   */
  private getProjectFn: (() => Project) | null = null;

  constructor(config: Partial<AutoSaveConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async initialize(): Promise<void> {
    try {
      this.db = await this.openDatabase();
    } catch (error) {
      console.error("[AutoSave] Failed to initialize:", error);
      this.emit("error", { error, message: "Failed to initialize auto-save" });
    }
  }

  private openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB not supported"));
        return;
      }

      const request = indexedDB.open(AUTO_SAVE_DB_NAME, AUTO_SAVE_DB_VERSION);

      request.onerror = () => {
        reject(
          new Error(
            `Failed to open auto-save database: ${request.error?.message}`,
          ),
        );
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;

        if (!db.objectStoreNames.contains(AUTO_SAVE_STORE)) {
          const store = db.createObjectStore(AUTO_SAVE_STORE, {
            keyPath: "id",
          });
          store.createIndex("projectId", "projectId", { unique: false });
          store.createIndex("timestamp", "timestamp", { unique: false });
          store.createIndex("slot", "slot", { unique: false });
        }
      };
    });
  }

  /**
   * Optional accessor for the live ActionHistory's serialised state.
   * The project store wires this so every autosave snapshot also
   * captures undo/redo + named snapshots — without it, a page reload
   * orphans every chat-side rewind bookmark.
   */
  private getHistoryData: (() => string | null) | null = null;

  /**
   * Optional remote-sync hook. When set, `save()` invokes this callback
   * with the project AFTER the IndexedDB write succeeds. Voidspace uses
   * this to mirror the serialized project to a Firestore blob so the
   * editor's native save shape survives page reloads — replacing the
   * old per-field translation layer with a single round-trip.
   *
   * Failures are non-fatal: a remote-sync error logs but doesn't block
   * the local save (which is already durable via IndexedDB).
   *
   * Concurrency: only one remote sync runs at a time, but newer saves
   * that land during an in-flight sync are NOT dropped — they set
   * `remoteSyncDirty`, and when the in-flight call resolves the runner
   * fires another sync with the latest `pendingProject`. Without this,
   * a manual save during a debounced auto-save could leave Firestore
   * stuck on the older state until the next mutation triggers another
   * sync.
   */
  private remoteSync: ((project: Project, historyData: string | null) => Promise<void>) | null = null;
  private remoteSyncInFlight: Promise<void> | null = null;
  private remoteSyncDirty: boolean = false;

  setRemoteSync(syncer: ((project: Project, historyData: string | null) => Promise<void>) | null): void {
    this.remoteSync = syncer;
  }

  setHistoryProvider(getter: (() => string | null) | null): void {
    this.getHistoryData = getter;
  }

  start(getProject: () => Project, getHistoryData?: () => string | null): void {
    if (!this.config.enabled) {
      return;
    }

    this.stop(); // Stop any existing auto-save
    if (getHistoryData) this.getHistoryData = getHistoryData;
    this.getProjectFn = getProject;

    // Initial save
    this.pendingProject = getProject();
    this.saveIfDirty();

    // Set up periodic saves
    this.intervalId = setInterval(() => {
      this.pendingProject = getProject();
      this.saveIfDirty();
    }, this.config.interval);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.debounceTimeoutId) {
      clearTimeout(this.debounceTimeoutId);
      this.debounceTimeoutId = null;
    }
    // Drop the live getter so a subsequent markDirty() (e.g. from a
    // late-firing subscription that hasn't been torn down yet) can't
    // pull a stale closure from a previous session.
    this.getProjectFn = null;
  }

  markDirty(): void {
    this.isDirty = true;
    // Refresh the pending snapshot NOW so the debounced save below
    // hashes against the latest project state — not against the
    // pre-edit snapshot from the last 30s interval tick. Without
    // this, edits whose only effect is a content-equivalent reference
    // change (caption text, transform tweaks, anything the hash
    // detects via `modifiedAt`) were silently coalesced as "no
    // changes" and lost on refresh until the next interval tick.
    if (this.getProjectFn) {
      try { this.pendingProject = this.getProjectFn(); }
      catch { /* fall back to last-known snapshot */ }
    }

    // Debounce the save
    if (this.debounceTimeoutId) {
      clearTimeout(this.debounceTimeoutId);
    }

    this.debounceTimeoutId = setTimeout(() => {
      this.saveIfDirty();
    }, this.config.debounceTime);
  }

  private async saveIfDirty(): Promise<void> {
    if (!this.pendingProject || !this.isDirty) {
      return;
    }

    const project = this.pendingProject;
    const hash = this.computeHash(project);

    if (hash === this.lastSavedHash) {
      return; // No changes
    }

    try {
      await this.save(project);
      this.lastSavedHash = hash;
      this.isDirty = false;
    } catch (error) {
      console.error("[AutoSave] Save failed:", error);
      this.emit("error", { error, message: "Auto-save failed" });
    }
  }

  private async save(project: Project): Promise<void> {
    if (!this.db) {
      throw new Error("Auto-save database not initialized");
    }

    const historyData = (() => {
      try { return this.getHistoryData?.() ?? null; } catch { return null; }
    })();
    const record: AutoSaveRecord = {
      id: `${project.id}-slot-${this.currentSlot}`,
      projectId: project.id,
      projectName: project.name,
      timestamp: Date.now(),
      slot: this.currentSlot,
      // Without the waveform peaks the editor regenerates (project-slim.ts).
      data: JSON.stringify(slimForSave(project)),
      ...(historyData ? { historyData } : {}),
    };

    await this.saveRecord(record);

    this.currentSlot = (this.currentSlot + 1) % this.config.maxSlots;
    await this.cleanupOldSaves(project.id);

    this.emit("saved", {
      projectId: project.id,
      timestamp: record.timestamp,
      slot: record.slot,
    });

    // Remote sync (Voidspace Firestore blob). Single in-flight at a
    // time, but never drop newer saves: if a sync is already running,
    // mark `remoteSyncDirty` so the runner fires another sync with the
    // latest `pendingProject` after the current one resolves. Without
    // this, a save that lands during in-flight (e.g. manual Ctrl+S
    // right after a debounced auto-save) wouldn't reach Firestore
    // until the next mutation kicked off another sync — leaving the
    // remote stale relative to local IndexedDB.
    if (this.remoteSync) {
      if (this.remoteSyncInFlight) {
        this.remoteSyncDirty = true;
      } else {
        const runner = async () => {
          try {
            // Loop until no further saves landed during the in-flight
            // call. Each iteration syncs `pendingProject` + the latest
            // ActionHistory snapshot. Bound at 8 iterations as a
            // safety net so pathological dirty-flag oscillation can't
            // pin the runner.
            let iter = 0;
            do {
              this.remoteSyncDirty = false;
              const target = this.pendingProject ?? project;
              // History data is captured at sync time, not record-build
              // time, so the latest undo/redo state goes with the
              // latest project. Otherwise the blob's history could lag
              // its project by one mutation — a rapid undo right after
              // a save would land in Firestore with the post-mutation
              // project but the pre-mutation history.
              let historyData: string | null = null;
              try { historyData = this.getHistoryData?.() ?? null; }
              catch { /* ignore */ }
              try {
                await this.remoteSync!(target, historyData);
              } catch (error) {
                console.warn("[AutoSave] Remote sync failed:", error);
                this.emit("error", { error, message: "Remote sync failed", remote: true });
              }
              iter++;
            } while (this.remoteSyncDirty && iter < 8);
          } finally {
            this.remoteSyncInFlight = null;
          }
        };
        this.remoteSyncInFlight = runner();
      }
    }
  }

  /**
   * Force a save NOW, bypassing the dirty-hash short-circuit. Used by
   * the manual Save button — the user clicked Save, they expect a
   * write to happen even when our hash thinks nothing changed (the
   * hash is best-effort and can miss edge cases like late TextEngine
   * mutations that haven't propagated to project.textClips yet).
   *
   * Awaits the remote sync too, so when this resolves the user can
   * reload and the blob is guaranteed in Firestore. Without that
   * extra await, the runner started by save() runs async and a quick
   * reload after Ctrl+S could miss the most recent state.
   */
  async forceSave(project: Project): Promise<void> {
    // Prefer the registered getter over the caller's argument: the getter
    // is the ONE place that merges engine state into the project (text /
    // graphics clips AND the EffectsBridge's effectsState). Callers pass
    // `useProjectStore.getState().project`, which lacks those merges — a
    // manual Save used to OVERWRITE the blob without the video effects the
    // debounced autosave had just persisted. The argument remains the
    // fallback for detached/test usage without a registered getter.
    let effective = project;
    if (this.getProjectFn) {
      try { effective = this.getProjectFn(); } catch { /* fall back to arg */ }
    }
    this.pendingProject = effective;
    await this.save(effective);
    if (this.remoteSyncInFlight) {
      try { await this.remoteSyncInFlight; } catch { /* logged inside the runner */ }
    }
    this.lastSavedHash = this.computeHash(effective);
    this.isDirty = false;
  }

  private saveRecord(record: AutoSaveRecord): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error("Database not initialized"));
        return;
      }

      const tx = this.db.transaction(AUTO_SAVE_STORE, "readwrite");
      const store = tx.objectStore(AUTO_SAVE_STORE);
      const request = store.put(record);

      request.onsuccess = () => resolve();
      request.onerror = () =>
        reject(new Error(`Failed to save: ${request.error?.message}`));
    });
  }

  private async cleanupOldSaves(currentProjectId: string): Promise<void> {
    if (!this.db) return;

    const allSaves = await this.getAllSaves();
    const projectSaves = allSaves.filter(
      (s) => s.projectId === currentProjectId,
    );

    if (projectSaves.length > this.config.maxSlots) {
      const toDelete = projectSaves
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(this.config.maxSlots);

      for (const save of toDelete) {
        await this.deleteRecord(save.id);
      }
    }
  }

  private deleteRecord(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error("Database not initialized"));
        return;
      }

      const tx = this.db.transaction(AUTO_SAVE_STORE, "readwrite");
      const store = tx.objectStore(AUTO_SAVE_STORE);
      const request = store.delete(id);

      request.onsuccess = () => resolve();
      request.onerror = () =>
        reject(new Error(`Failed to delete: ${request.error?.message}`));
    });
  }

  private getAllSaves(): Promise<AutoSaveRecord[]> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error("Database not initialized"));
        return;
      }

      const tx = this.db.transaction(AUTO_SAVE_STORE, "readonly");
      const store = tx.objectStore(AUTO_SAVE_STORE);
      const request = store.getAll();

      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(new Error(`Failed to get saves: ${request.error?.message}`));
    });
  }

  async checkForRecovery(projectId?: string): Promise<AutoSaveMetadata[]> {
    if (!this.db) {
      await this.initialize();
    }

    try {
      const allSaves = await this.getAllSaves();

      let saves = allSaves;
      if (projectId) {
        saves = allSaves.filter((s) => s.projectId === projectId);
      }

      const metadata: AutoSaveMetadata[] = saves
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((s) => ({
          id: s.id,
          projectId: s.projectId,
          projectName: s.projectName,
          timestamp: s.timestamp,
          slot: s.slot,
          isRecovery: true,
        }));

      if (metadata.length > 0) {
        this.emit("recoveryAvailable", { saves: metadata });
      }

      return metadata;
    } catch (error) {
      console.error("[AutoSave] Failed to check for recovery:", error);
      return [];
    }
  }

  /**
   * Like {@link recover} but also returns the persisted ActionHistory
   * snapshot so callers can rehydrate undo/redo + named snapshots.
   * Falls back to project-only when this autosave was written by an
   * older client that didn't persist history.
   */
  async recoverWithHistory(saveId: string): Promise<{
    project: Project;
    historyData: string | null;
  } | null> {
    const project = await this.recover(saveId);
    if (!project) return null;
    try {
      const record = await this.getRecord(saveId);
      return { project, historyData: record?.historyData ?? null };
    } catch {
      return { project, historyData: null };
    }
  }

  async recover(saveId: string): Promise<Project | null> {
    if (!this.db) {
      await this.initialize();
    }

    try {
      const record = await this.getRecord(saveId);
      if (!record) {
        console.warn(`[AutoSave] No save found with id: ${saveId}`);
        return null;
      }

      const project = JSON.parse(record.data) as Project;

      // Sanitize media items: Blob objects become {} after JSON round-trip.
      // Anything that isn't a real Blob must be nulled so the editor
      // falls back to re-fetching from originalUrl instead of crashing
      // in URL.createObjectURL.
      //
      // Also: any field that holds a `blob:http://localhost:.../<uuid>`
      // reference is dead the moment the previous Document tears down.
      // Loading those into a <video> / <img> produces
      // `net::ERR_FILE_NOT_FOUND` and the user sees a black canvas
      // until they hard-refresh. Strip ALL blob: URLs at recovery time
      // and let the renderer hydrate from `originalUrl` instead.
      const isDeadBlobUrl = (v: unknown): v is string =>
        typeof v === "string" && v.startsWith("blob:");
      if (project.mediaLibrary?.items) {
        const sanitizedItems = project.mediaLibrary.items.map((item) => {
          const needsBlobFix = item.blob && !(item.blob instanceof Blob);
          const needsThumbFix = isDeadBlobUrl(item.thumbnailUrl);
          // filmstripThumbnails is an array of { timestamp, url }; any
          // url that's a blob: from a prior session also needs to die.
          const filmstrip = item.filmstripThumbnails;
          const needsFilmFix =
            Array.isArray(filmstrip) &&
            filmstrip.some((f: any) => isDeadBlobUrl(f?.url));

          if (!needsBlobFix && !needsThumbFix && !needsFilmFix) return item;

          return {
            ...item,
            blob: needsBlobFix ? null : item.blob,
            thumbnailUrl: needsThumbFix
              ? (item.type === "video" ? null : item.originalUrl ?? null)
              : item.thumbnailUrl,
            // Drop the entire filmstrip rather than partial-strip — the
            // editor regenerates it lazily from the source asset.
            filmstripThumbnails: needsFilmFix ? undefined : filmstrip,
          };
        });

        (project as unknown as Record<string, unknown>).mediaLibrary = {
          ...project.mediaLibrary,
          items: sanitizedItems,
        };
      }

      this.emit("restored", { project, timestamp: record.timestamp });
      return project;
    } catch (error) {
      console.error("[AutoSave] Recovery failed:", error);
      this.emit("error", { error, message: "Failed to recover project" });
      return null;
    }
  }

  private getRecord(id: string): Promise<AutoSaveRecord | null> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        reject(new Error("Database not initialized"));
        return;
      }

      const tx = this.db.transaction(AUTO_SAVE_STORE, "readonly");
      const store = tx.objectStore(AUTO_SAVE_STORE);
      const request = store.get(id);

      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () =>
        reject(new Error(`Failed to get record: ${request.error?.message}`));
    });
  }

  async getMostRecentSave(projectId: string): Promise<AutoSaveMetadata | null> {
    const saves = await this.checkForRecovery(projectId);
    return saves.length > 0 ? saves[0] : null;
  }

  async clearProjectSaves(projectId: string): Promise<void> {
    if (!this.db) return;

    const allSaves = await this.getAllSaves();
    const projectSaves = allSaves.filter((s) => s.projectId === projectId);

    for (const save of projectSaves) {
      await this.deleteRecord(save.id);
    }
  }

  async clearAllSaves(): Promise<void> {
    if (!this.db) return;

    return new Promise((resolve, reject) => {
      const tx = this.db!.transaction(AUTO_SAVE_STORE, "readwrite");
      const store = tx.objectStore(AUTO_SAVE_STORE);
      const request = store.clear();

      request.onsuccess = () => {
        resolve();
      };
      request.onerror = () =>
        reject(new Error(`Failed to clear: ${request.error?.message}`));
    });
  }

  private computeHash(project: Project): string {
    const key = JSON.stringify({
      id: project.id,
      modifiedAt: project.modifiedAt,
      trackCount: project.timeline.tracks.length,
      clipCount: project.timeline.tracks.reduce(
        (sum, t) => sum + t.clips.length,
        0,
      ),
      mediaCount: project.mediaLibrary.items.length,
    });

    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      const char = key.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    return hash.toString(36);
  }

  updateConfig(config: Partial<AutoSaveConfig>): void {
    this.config = { ...this.config, ...config };
  }

  getConfig(): AutoSaveConfig {
    return { ...this.config };
  }

  on(event: AutoSaveEventType, callback: AutoSaveEventCallback): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback);
  }

  off(event: AutoSaveEventType, callback: AutoSaveEventCallback): void {
    this.listeners.get(event)?.delete(callback);
  }

  private emit(event: AutoSaveEventType, data?: unknown): void {
    this.listeners.get(event)?.forEach((callback) => {
      try {
        callback(data);
      } catch (error) {
        console.error("[AutoSave] Event callback error:", error);
      }
    });
  }

  destroy(): void {
    this.stop();
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.listeners.clear();
  }
}

export const autoSaveManager = new AutoSaveManager();

export async function initializeAutoSave(): Promise<void> {
  await autoSaveManager.initialize();
}

export function startAutoSave(getProject: () => Project): void {
  autoSaveManager.start(getProject);
}

export function stopAutoSave(): void {
  autoSaveManager.stop();
}

export function markProjectDirty(): void {
  autoSaveManager.markDirty();
}

export async function checkForRecovery(
  projectId?: string,
): Promise<AutoSaveMetadata[]> {
  return autoSaveManager.checkForRecovery(projectId);
}

export async function recoverProject(saveId: string): Promise<Project | null> {
  return autoSaveManager.recover(saveId);
}
