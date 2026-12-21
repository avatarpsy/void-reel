/**
 * Cloud persistence for a board.
 *
 * WHAT IT IS FOR
 * IndexedDB alone makes a board a per-browser artefact: open Voidspace on
 * another machine and the canvas you spent an afternoon on is simply not there,
 * with nothing to say it ever existed. That is not a synced product, and it is
 * the difference between "a feature of Voidspace" and "a page that happens to
 * remember things on this laptop".
 *
 * HOW IT MERGES, AND WHY THAT IS SAFE
 * A Yjs document is a CRDT: `applyUpdate` of a remote state onto a local one
 * converges regardless of order, so pulling the cloud snapshot INTO the
 * already-hydrated local doc is a merge, never an overwrite. Edits made offline
 * on this device and edits made on another survive together. The alternative —
 * "whichever save was last wins" — would silently destroy work, and it is
 * exactly what a naive `if (cloud) replace(local)` does.
 *
 * WHEN IT SAVES
 * 2 s after the user stops, 30 s at the latest while they keep going, and always
 * on the way out (`pagehide`, not `unload` — Safari and mobile Chrome never fire
 * `unload`, so a board closed on a phone would lose its last edits). The same
 * cadence the timeline auto-save uses.
 *
 * NOTHING HERE MAY FAIL QUIETLY (the 22 Oct 2026 data-loss fix)
 * A board lost a large note an agent had written: the edit lived only in one
 * tab. Every silent path that allowed that is closed here:
 *   - A failed first read of the cloud is RETRIED (1 s, 2 s, 4 s … 30 s, for as
 *     long as the tab is open). Edits made meanwhile stay in IndexedDB, and the
 *     first good read merges the cloud in and saves the result.
 *   - A failed save is retried on the same backoff, with or without new edits.
 *   - Leaving the page sends the last save with `keepalive`, from a token that is
 *     already cached, so the browser cannot cancel it mid-flight.
 *   - Open tabs converge. Tabs in the SAME browser relay every Yjs update over a
 *     BroadcastChannel (free, instant). Across browsers/devices a visible tab
 *     asks the server every 15 s while someone is active (60 s otherwise, never
 *     while hidden, at once on focus) — sending the Storage generation it already
 *     holds, so an unchanged board is a bodiless 304 decided without touching
 *     Storage. Only a real change is downloaded.
 *   - The state is exposed (`status`/`onStatus`) and shown in a banner
 *     (ui/save-status.ts), and `settle` lets the agent dispatcher wait for a save.
 */
import * as Y from 'yjs';

import { repairBoardRoots } from '../blocksuite/repair-roots';
import { BOARD_BYTES_CAP, checkBoardBytes } from '../ui/board-capacity';

import { cachedToken, getParentToken, onParentToken } from './parent-auth';

const IDLE_MS = 2_000;
const MAX_MS = 30_000;
const RETRY_BASE_MS = 1_000;
const RETRY_CAP_MS = 30_000;
/** How often a visible tab checks for other devices' edits while someone works… */
export const POLL_ACTIVE_MS = 15_000;
/** …and when nobody has touched the board for `ACTIVE_WINDOW_MS`. */
export const POLL_IDLE_MS = 60_000;
export const ACTIVE_WINDOW_MS = 120_000;
/** Focus and "tab visible again" both fire on one return; one read is enough. */
const FOCUS_PULL_GAP_MS = 2_000;
/** A `keepalive` request body may not exceed 64 KB; stay clear of it. */
export const KEEPALIVE_MAX_BYTES = 60_000;
/** Origin of updates that came FROM the cloud — they never need saving back. */
const REMOTE = 'cloud';
/** Origin of updates relayed from another tab of this board in this browser.
 *  That tab saves them; here they are neither re-broadcast nor marked dirty. */
const RELAY = 'tab-relay';
/** How long a relayed edit is left to the tab that made it before this tab saves it too. */
const RELAY_GRACE_MS = 35_000;

/** 1 s, 2 s, 4 s … capped at 30 s. */
export function retryDelay(attempt: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt));
}

export interface CloudSyncOptions {
  boardId: string;
  doc: Y.Doc;
  /** Read at save time so the index row's shot count is never stale. */
  shotCount: () => number;
  /** Voidspace origin — these apps are iframed, so a relative URL is wrong. */
  apiBase: string;
  /**
   * The board was SHARED (from this tab, another tab or another device): its
   * live copy is now the shared project at `projectUrl`, and this tab can no
   * longer save. Told once, after any edits this tab held were sent (the
   * server commits them into the project), so the page can move there.
   * `leftBehind`: edits this tab holds that did NOT reach the project (they
   * stay in this browser), so the page asks rather than switching on its own.
   */
  onMoved?: (projectUrl: string, leftBehind: boolean) => void;
}

/**
 * Fetch with the parent's token, refreshing ONCE on a 401.
 *
 * The retry is for a session left open past the token's ~1 h life. It is
 * deliberately skipped when there was no token to begin with: asking again
 * cannot produce one for a signed-out user, and each ask costs the full startup
 * backoff — so the naive loop doubled the wait on exactly the path that was
 * already the slowest.
 */
async function authFetch(url: string, init: RequestInit): Promise<Response | null> {
  let last: Response | null = null;
  for (const force of [false, true]) {
    const token = await getParentToken(force).catch(() => null);
    try {
      const res = await fetch(url, {
        ...init,
        headers: { ...(init.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      last = res;
      if (res.status !== 401 && res.status !== 403) return res;
      if (!token) return res;
    } catch {
      // NULL MEANS "the request never happened" — a network error. Everything
      // else, including a rejected credential, comes back as a response so the
      // caller can tell "no access" apart from "no answer". Collapsing the two
      // made a rejected token look like an outage, and the board refused to
      // open rather than running locally.
      return null;
    }
  }
  return last;
}

/**
 * `signedOut` is separate from `failed` ON PURPOSE, and the distinction is the
 * difference between a usable board and a broken one.
 *
 *   merged / empty — we know what the cloud holds. Safe to open, safe to save.
 *   signedOut      — there IS no cloud board for this user. Safe to open; the
 *                    canvas works from IndexedDB alone, and saving stays off so
 *                    a later sign-in cannot push a blank doc over a real one.
 *   failed         — the board may exist and we could not read it. Opening would
 *                    show an empty canvas that looks legitimate, and the next
 *                    autosave would destroy the real one. Refuse.
 *
 * Collapsing the first two into `failed` was the original bug: a signed-out
 * visitor, or the board served standalone, could not open a board at all.
 *
 * Either of the last two now also starts a background retry: the board keeps
 * every edit locally and saves the merged result the moment a read succeeds.
 */
export type PullResult = 'merged' | 'empty' | 'unchanged' | 'signedOut' | 'failed';

export type SaveState = 'saved' | 'saving' | 'unsaved' | 'error';
export type SaveProblem = 'offline' | 'signedOut' | 'full' | 'moved';

export interface SaveStatus {
  state: SaveState;
  /** Why `state` is `error`. */
  problem?: SaveProblem;
  /** True while this tab holds edits the cloud does not have yet. */
  pending: boolean;
  /** Epoch ms of the last save the server accepted, or null. */
  lastSavedAt: number | null;
  /** How long past its due time the next save is (0 when none is late). */
  overdueMs: number;
  /** With problem `moved`: where the board is edited now. */
  projectUrl?: string;
}

export interface CloudSync {
  /** Merge the cloud snapshot into the local document. Called once, at boot;
   *  retries in the background on its own if that read fails. */
  pull(): Promise<PullResult>;
  /** Save now, ignoring the debounce. Used by compile, which must not race it. */
  flush(): Promise<void>;
  /**
   * Save whatever is pending and say whether the cloud now holds everything.
   * Bounded by `timeoutMs`; never throws. Used after every agent edit.
   */
  settle?(timeoutMs?: number): Promise<boolean>;
  status?(): SaveStatus;
  onStatus?(fn: (status: SaveStatus) => void): () => void;
  /** The shared project this board moved to, or null. Edits here cannot save once set. */
  movedTo?(): string | null;
  stop(): void;
}

export function installCloudSync(opts: CloudSyncOptions): CloudSync {
  const { boardId, doc, apiBase } = opts;
  const docUrl = () => `${apiBase}/api/board/doc?board=${encodeURIComponent(boardId)}`;
  const saveUrl = () => {
    // No count while the board is still mounting: an omitted `shots` leaves the
    // index row alone, where a 0 would overwrite the real count.
    try { return `${docUrl()}&shots=${encodeURIComponent(String(opts.shotCount()))}`; }
    catch { return docUrl(); }
  };

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let saveRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pullRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let saving: Promise<void> | null = null;
  let pulling: Promise<PullResult> | null = null;
  let dirty = false;
  /** The board moved to its shared project: nothing here saves any more. */
  let locked = false;
  let movedTo: string | null = null;
  let stopped = false;
  let full = false;
  /** True once we have read the cloud state — the licence to write it. */
  let pulled = false;
  let lastPull: PullResult | null = null;
  let saveFailed = false;
  let saveAttempts = 0;
  let pullAttempts = 0;
  /** Counts local edits, so an answer can tell whether newer ones arrived. */
  let edits = 0;
  let dirtySince: number | null = null;
  let lastEditAt = 0;
  let lastSavedAt: number | null = null;
  /** Saves the server accepted, counted — `settle` uses it to tell progress from a stall. */
  let landed = 0;
  let lastFocusPull = 0;
  /** `edits` as of the last keepalive sent, so pagehide after hidden sends once. */
  let keepaliveEdits = -1;
  /** A lower bound of what the server holds: merged from every read and save. */
  let serverSV: Map<number, number> | null = null;
  /** Storage generation whose content this tab is known to hold — sent as
   *  `known` so an unchanged board costs a 304. Null = download next time. */
  let knownGen: string | null = null;
  let lastActivity = Date.now();
  let lastRelayAt = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollDueAt = 0;
  const tabId = Math.random().toString(36).slice(2);
  let channel: BroadcastChannel | null = null;
  try {
    channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`voidspace-board:${boardId}`) : null;
  } catch { channel = null; }

  const genOf = (value: unknown): string | null =>
    typeof value === 'string' && /^[0-9]+$/.test(value) ? value : null;

  /** Does this tab hold every insert covered by `sv`? */
  function holdsAll(sv: Map<number, number>): boolean {
    const local = Y.decodeStateVector(Y.encodeStateVector(doc));
    for (const [client, clock] of sv) if ((local.get(client) ?? 0) < clock) return false;
    return true;
  }

  /**
   * A save the server accepted at `generation`. When the stored board is exactly
   * what we sent (`serverAhead` false) we hold it, so the next poll is a 304 —
   * and other tabs in this browser that hold it too are told the same.
   */
  function adoptSave(sentSV: Uint8Array, answer: { generation?: unknown; serverAhead?: unknown } | null): void {
    const generation = genOf(answer?.generation);
    if (!generation || answer?.serverAhead !== false) { knownGen = null; return; }
    knownGen = generation;
    try { channel?.postMessage({ type: 'saved', from: tabId, generation, sv: sentSV }); } catch { /* best effort */ }
  }
  const listeners = new Set<(status: SaveStatus) => void>();

  function noteServerHas(sv: Uint8Array): void {
    const next = Y.decodeStateVector(sv);
    if (!serverSV) { serverSV = next; return; }
    for (const [client, clock] of next) {
      if ((serverSV.get(client) ?? 0) < clock) serverSV.set(client, clock);
    }
  }

  /** Does this tab hold inserts the server has never seen? */
  function localAheadOfServer(): boolean {
    const local = Y.decodeStateVector(Y.encodeStateVector(doc));
    for (const [client, clock] of local) {
      if ((serverSV?.get(client) ?? 0) < clock) return true;
    }
    return false;
  }

  function status(): SaveStatus {
    const due = dirty && dirtySince !== null
      ? Math.min(lastEditAt + IDLE_MS, dirtySince + MAX_MS)
      : null;
    const overdueMs = due === null ? 0 : Math.max(0, Date.now() - due);
    let problem: SaveProblem | undefined;
    if (locked) problem = 'moved';
    else if (full) problem = 'full';
    else if (!pulled && lastPull === 'signedOut') problem = 'signedOut';
    else if (!pulled && lastPull === 'failed') problem = 'offline';
    else if (saveFailed && dirty) problem = 'offline';
    const state: SaveState = problem ? 'error'
      : saving ? 'saving'
      : dirty || !pulled ? 'unsaved'
      : 'saved';
    return { state, ...(problem ? { problem } : {}), ...(movedTo ? { projectUrl: movedTo } : {}), pending: dirty || !!saving, lastSavedAt, overdueMs };
  }

  function emit(): void {
    if (!listeners.size) return;
    const s = status();
    for (const fn of [...listeners]) {
      try { fn(s); } catch { /* one bad listener must not stop the rest */ }
    }
  }

  function markDirty(countAsEdit: boolean): void {
    const now = Date.now();
    if (!dirty || dirtySince === null) dirtySince = now;
    dirty = true;
    lastEditAt = now;
    if (countAsEdit) edits++;
  }

  /**
   * ── THE BOARD WAS SHARED: ONE PATH OUT ─────────────────────────────────────
   * Edits this tab holds that the shared copy lacks are sent once (the server
   * commits them into the project and answers with its URL, which lands in
   * `moveTo`); with nothing to send, the tab moves at once. Either way every
   * timer stops: nothing here saves or polls again.
   */
  function leaveFor(projectUrl: string): void {
    if (locked || stopped) return;
    if (dirty || localAheadOfServer()) {
      if (!dirty) markDirty(false);
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      void save().then(() => { if (!locked) moveTo(projectUrl); });
      return;
    }
    moveTo(projectUrl);
  }

  function moveTo(projectUrl: string): void {
    if (locked || stopped) return;
    locked = true;
    movedTo = projectUrl;
    for (const t of [idleTimer, maxTimer, saveRetryTimer, pullRetryTimer, pollTimer]) if (t) clearTimeout(t);
    idleTimer = maxTimer = saveRetryTimer = pullRetryTimer = pollTimer = null;
    emit();
    // `dirty`, not `status().pending`: this runs inside the save that carried
    // the edits to the project, while `saving` is still set.
    try { opts.onMoved?.(projectUrl, dirty); } catch { /* the UI's problem, not the sync's */ }
  }

  function scheduleSaveRetry(): void {
    if (stopped || locked || full || saveRetryTimer) return;
    saveRetryTimer = setTimeout(() => { saveRetryTimer = null; void save(); }, retryDelay(saveAttempts++));
  }

  async function save(): Promise<void> {
    if (stopped || locked || !dirty) return;
    // NEVER WRITE TO A BOARD WE FAILED TO READ. Without this a signed-out
    // session (or one whose pull errored) would seed a blank canvas locally and
    // then push it over whatever is really in Storage the moment auth returned.
    // The edit is NOT dropped: `dirty` stays set, IndexedDB holds it, and the
    // pull retry saves the merged board the moment it can read the cloud.
    if (!pulled) { emit(); return; }
    // Coalesce: a save triggered while one is in flight waits for it rather than
    // racing, so the newest state is always the last thing written.
    while (saving) await saving;
    if (stopped || locked || !dirty || !pulled) return;
    const bytes = Y.encodeStateAsUpdate(doc);
    // Over the server's limit the upload can only be refused: keep it on this
    // device, say so (ui/board-capacity.ts), and try again after the next change.
    if (checkBoardBytes(bytes.byteLength) === 'full') { full = true; emit(); return; }
    full = false;
    const sentSV = Y.encodeStateVector(doc);
    const sentSince = dirtySince;
    dirty = false;
    dirtySince = null;
    if (saveRetryTimer) { clearTimeout(saveRetryTimer); saveRetryTimer = null; }
    saving = (async () => {
      emit();
      const res = await authFetch(saveUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes as unknown as BodyInit,
      });
      if (res?.status === 409) {
        // The board is shared and this save could not be merged into the
        // project (see forwardLegacyBoardSave). The edits stay in this browser
        // (dirty, IndexedDB); the board moves to the project. A 409 WITHOUT a
        // project is sharing still being prepared: an ordinary failed save,
        // retried below.
        const projectUrl = sharedProjectOf(await res.json().catch(() => null));
        if (projectUrl) {
          const since = sentSince ?? Date.now();
          dirtySince = dirtySince === null ? since : Math.min(dirtySince, since);
          dirty = true;
          moveTo(projectUrl);
          return;
        }
      }
      if (res?.status === 413) { checkBoardBytes(BOARD_BYTES_CAP + 1); full = true; }
      if (!res || !res.ok) {
        // Losing a snapshot to a flaky network must not lose the work: the board
        // is dirty again (oldest edit time kept) and a retry is SCHEDULED, so it
        // goes up even if nobody touches the board again.
        const since = sentSince ?? Date.now();
        dirtySince = dirtySince === null ? since : Math.min(dirtySince, since);
        dirty = true;
        saveFailed = true;
        scheduleSaveRetry();
        return;
      }
      saveFailed = false;
      saveAttempts = 0;
      lastSavedAt = Date.now();
      landed += 1;
      noteServerHas(sentSV);
      const answer = await res.json().catch(() => null);
      adoptSave(sentSV, answer);
      // Shared: this save went into the project; the board continues there.
      const projectUrl = sharedProjectOf(answer);
      if (projectUrl) moveTo(projectUrl);
    })().finally(() => { saving = null; emit(); });
    await saving;
  }

  function schedule(): void {
    if (stopped || locked) return;
    markDirty(true);
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idleTimer = null; void save(); }, IDLE_MS);
    // The ceiling matters for the person who never pauses: without it a long
    // uninterrupted working session would never reach the idle branch at all.
    if (!maxTimer) {
      maxTimer = setTimeout(() => { maxTimer = null; void save(); }, MAX_MS);
    }
    emit();
  }

  /** One read of the cloud, MERGED into the local doc. Concurrent callers share it. */
  function pullOnce(): Promise<PullResult> {
    if (pulling) return pulling;
    const attempt = (async (): Promise<PullResult> => {
      const known = pulled && knownGen ? `&known=${encodeURIComponent(knownGen)}` : '';
      const res = await authFetch(`${docUrl()}${known}`, { method: 'GET', cache: 'no-store' });
      if (stopped || !res) return 'failed';
      // `authFetch` already retried with a fresh token, so a 401 here means
      // genuinely signed out — not a stale credential.
      if (res.status === 401 || res.status === 403) return 'signedOut';
      // Nothing new: no body, no merge, no Storage read on the server.
      if (res.status === 304) {
        if (!pulled) return 'failed';
        saveIfAhead();
        return 'unchanged';
      }
      const generation = genOf(res.headers?.get?.('X-Board-Generation'));
      const sharedTo = sharedProjectOf({ sharedProject: res.headers?.get?.('X-Board-Shared-Project') });
      let buf = new Uint8Array(0);
      if (res.status !== 204) {
        if (!res.ok) return 'failed';
        try { buf = new Uint8Array(await res.arrayBuffer()); } catch { return 'failed'; }
      }
      const late = pulled || lastPull !== null;
      if (buf.length) {
        // MERGE. See the header — this is what makes two devices safe.
        try { Y.applyUpdate(doc, buf, REMOTE); } catch { return 'failed'; }
        noteServerHas(Y.encodeStateVectorFromUpdate(buf));
      } else if (!serverSV) {
        serverSV = new Map();
      }
      pulled = true;
      knownGen = generation;
      // A merge AFTER boot (recovery, or another tab's edits) can bring a second
      // page/surface; boot repairs before mounting, later merges repair here.
      if (late && buf.length) { try { repairBoardRoots(doc); } catch { /* data is kept either way */ } }
      if (sharedTo) leaveFor(sharedTo);
      else saveIfAhead();
      return buf.length ? 'merged' : 'empty';
    })();
    pulling = attempt
      .then(result => {
        // Once pulled, a later failed poll does not turn the board "offline":
        // saves decide that. Before, the latest answer is the status.
        if (!pulled || (result !== 'failed' && result !== 'signedOut')) lastPull = result;
        return result;
      })
      .finally(() => { pulling = null; emit(); });
    return pulling;
  }

  /**
   * LOCAL WORK THE CLOUD LACKS GOES UP NOW, not "after the next edit": edits
   * made while offline, left in IndexedDB by a tab that closed before its save
   * landed, or relayed from a sibling tab that never saved them. A fresh relay
   * is given time for its own tab to save it first, so the usual case is one
   * POST, not two.
   */
  function saveIfAhead(): void {
    if (idleTimer || saving) return;
    if (dirty) { schedule(); return; }
    if (Date.now() - lastRelayAt < RELAY_GRACE_MS) return;
    if (localAheadOfServer()) schedule();
  }

  function startPullRetry(): void {
    if (stopped || pulled || pullRetryTimer) return;
    pullRetryTimer = setTimeout(async () => {
      pullRetryTimer = null;
      await pullOnce();
      if (pulled) pullAttempts = 0;
      else startPullRetry();
    }, retryDelay(pullAttempts++));
  }

  function pullSoon(): void {
    if (stopped || locked || !pulled) return;
    const now = Date.now();
    if (now - lastFocusPull < FOCUS_PULL_GAP_MS) return;
    lastFocusPull = now;
    void pullOnce();
  }

  /**
   * The LAST save, on the way out — sent so the browser cannot cancel it.
   *
   * A normal fetch started from `pagehide` is killed when the page goes (the
   * router logged 499s on POST /api/board/doc right before reloads), and asking
   * the parent for a token first made it later still. So: the token is the one
   * already cached (parent-auth keeps it fresh), and the request is `keepalive`.
   * keepalive bodies are capped at 64 KB, so a big board sends only what the
   * server has not seen (the server MERGES, so an incremental update is valid).
   * If even that is too big, a normal save is attempted and IndexedDB carries
   * the rest to the next boot, which saves it (see `pullOnce`).
   */
  function flushOnExit(): void {
    if (stopped || locked || !pulled) return;
    if (!dirty && !saving) return;
    if (keepaliveEdits === edits) return;
    const token = cachedToken();
    if (!token) { void save(); return; }
    let body = Y.encodeStateAsUpdate(doc);
    if (body.byteLength > KEEPALIVE_MAX_BYTES && serverSV) {
      body = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(serverSV));
    }
    if (body.byteLength > KEEPALIVE_MAX_BYTES) { void save(); return; }
    const sentSV = Y.encodeStateVector(doc);
    const sentEdits = edits;
    keepaliveEdits = edits;
    try {
      fetch(saveUrl(), {
        method: 'POST',
        keepalive: true,
        headers: { 'content-type': 'application/octet-stream', Authorization: `Bearer ${token}` },
        body: body as unknown as BodyInit,
      }).then(res => {
        if (!res.ok) {
          keepaliveEdits = -1;
          if (!stopped) { markDirty(false); saveFailed = true; scheduleSaveRetry(); emit(); }
          return;
        }
        noteServerHas(sentSV);
        lastSavedAt = Date.now();
        saveFailed = false;
        saveAttempts = 0;
        if (edits === sentEdits && !saving) { dirty = false; dirtySince = null; }
        emit();
        void res.json().then(answer => adoptSave(sentSV, answer), () => { knownGen = null; });
      }, () => { keepaliveEdits = -1; });
    } catch {
      keepaliveEdits = -1;
      void save();
    }
  }

  const onUpdate = (update: Uint8Array, origin: unknown) => {
    // What came from the cloud is already there; saving it back is a wasted POST.
    if (origin === REMOTE) return;
    noteActivity();
    // Another tab's edit: that tab saves it. Not marked dirty here (that would
    // be a second POST of the same work) — but not at risk either: it is in
    // this tab's doc and IndexedDB, and if the other tab never saves it, the
    // next poll finds this tab ahead of the server and saves it (`pullOnce`).
    if (origin === RELAY) return;
    try { channel?.postMessage({ type: 'update', from: tabId, update }); } catch { /* best effort */ }
    schedule();
  };
  doc.on('update', onUpdate);

  if (channel) {
    channel.onmessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; from?: string; update?: Uint8Array; generation?: string; sv?: Uint8Array } | null;
      if (stopped || !d || d.from === tabId) return;
      // Before the first pull the doc may not be mounted yet; the pull brings it all.
      if (!pulled) return;
      if (d.type === 'update' && d.update instanceof Uint8Array) {
        lastRelayAt = Date.now();
        try { Y.applyUpdate(doc, d.update, RELAY); } catch { /* the next pull carries it */ }
      } else if (d.type === 'saved' && d.sv instanceof Uint8Array && genOf(d.generation)) {
        // Another tab here saved state we already hold: no need to download it.
        const sv = Y.decodeStateVector(d.sv);
        if (holdsAll(sv)) { noteServerHas(d.sv); knownGen = d.generation!; emit(); }
      }
    };
  }

  /** Someone (person or agent) is working on this board, here or in a sibling tab. */
  function noteActivity(): void {
    lastActivity = Date.now();
    // Coming back from idle: do not leave the next check 60 s away.
    if (pollTimer && pollDueAt - Date.now() > POLL_ACTIVE_MS) schedulePoll();
  }

  function pollDelay(): number {
    return Date.now() - lastActivity < ACTIVE_WINDOW_MS ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  function schedulePoll(): void {
    if (pollTimer) clearTimeout(pollTimer);
    if (stopped || locked) { pollTimer = null; return; }
    const delay = pollDelay();
    pollDueAt = Date.now() + delay;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      // Never while hidden: coming back triggers an immediate check instead.
      if (pulled && !stopped && document.visibilityState !== 'hidden') await pullOnce().catch(() => 'failed');
      schedulePoll();
    }, delay);
  }

  // `pagehide`, NOT `unload`. Safari and mobile Chrome do not fire `unload` at
  // all, so a board closed there would lose everything since the last autosave.
  const onHide = () => flushOnExit();
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flushOnExit();
    else pullSoon();
  };
  const onFocus = () => { noteActivity(); pullSoon(); };
  const onInput = () => noteActivity();
  window.addEventListener('pagehide', onHide);
  window.addEventListener('focus', onFocus);
  window.addEventListener('pointerdown', onInput, { passive: true });
  window.addEventListener('keydown', onInput);
  document.addEventListener('visibilitychange', onVisibility);
  schedulePoll();
  // A token arriving is the moment a signed-out or failed read can succeed.
  const offToken = onParentToken(() => {
    if (stopped) return;
    if (!pulled) {
      if (pullRetryTimer) { clearTimeout(pullRetryTimer); pullRetryTimer = null; }
      pullAttempts = 0;
      void pullOnce().then(() => { if (!pulled) startPullRetry(); });
    } else if (saveFailed && dirty) {
      void save();
    }
  });

  return {
    async pull(): Promise<PullResult> {
      const result = await pullOnce();
      if (!pulled) startPullRetry();
      return result;
    },
    async flush() {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (!stopped && !locked) markDirty(false);
      await save();
      while (saving) await saving;
      if (movedTo) throw new Error('This board is already shared. Open the shared board to continue.');
      if (dirty || !pulled || stopped || locked) throw new Error('The board could not finish saving. Reopen it and try again before sharing.');
    },
    async settle(timeoutMs = 6_000): Promise<boolean> {
      if (stopped || locked || !pulled) return false;
      /**
       * UNTIL IT IS CLEAN, not "one save". A large edit keeps writing after the
       * handler returns — the note re-measures its height, pictures size
       * themselves — so the first save often lands with the board ALREADY dirty
       * again, and this answered `saved: false` for an edit the cloud held
       * (22 Oct: a no-op edit seconds later said `saved: true`). So it saves
       * again while there is something new and time left. It stops early on a
       * failed save: the retry is scheduled, and hammering would not help.
       */
      const deadline = Date.now() + timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<'expired'>(r => { timer = setTimeout(() => r('expired'), timeoutMs); });
      while ((dirty || saving) && !stopped && !locked && Date.now() < deadline) {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (saveRetryTimer) { clearTimeout(saveRetryTimer); saveRetryTimer = null; }
        const landedBefore = landed;
        const work = (async () => { await save(); while (saving) await saving; })();
        if (await Promise.race([work.then(() => 'done' as const), expired]) === 'expired') break;
        // Failed, full, or nothing was sent: never spin on a save that cannot land.
        if (saveFailed || full || landed === landedBefore) break;
      }
      clearTimeout(timer);
      return pulled && !dirty && !saving && !locked && !stopped;
    },
    status,
    movedTo: () => movedTo,
    onStatus(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    stop() {
      stopped = true;
      doc.off('update', onUpdate);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pointerdown', onInput);
      window.removeEventListener('keydown', onInput);
      document.removeEventListener('visibilitychange', onVisibility);
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
      try { channel?.close(); } catch { /* already closed */ }
      channel = null;
      offToken();
      for (const t of [idleTimer, maxTimer, saveRetryTimer, pullRetryTimer]) if (t) clearTimeout(t);
      idleTimer = maxTimer = saveRetryTimer = pullRetryTimer = null;
      listeners.clear();
    },
  };
}

/** `/project/<id>/<slug>` from a doc answer (`sharedProject`) or a 409 (`data.projectUrl`). */
export function sharedProjectOf(answer: unknown): string | null {
  const a = answer as { sharedProject?: unknown; data?: { projectUrl?: unknown } } | null;
  const url = a?.sharedProject ?? a?.data?.projectUrl;
  return typeof url === 'string' && /^\/project\/[A-Za-z0-9_-]{1,200}(\/[A-Za-z0-9_-]*)?$/.test(url) ? url : null;
}
