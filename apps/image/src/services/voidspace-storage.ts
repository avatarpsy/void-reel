// voidspace-storage.ts
// -----------------------------------------------------------------------------
// Save images produced in the editor into the SAME storage that video
// generations use, so they show up in the shared Studio Library and can be
// reused in other flows (e.g. as references in video generation).
//
// The image editor is served same-origin with the Voidspace site (/image/),
// so it shares the site's persisted Firebase auth session. Rather than bundle
// the whole Firebase SDK, we read the already-persisted ID token out of the
// origin's `firebaseLocalStorageDb` IndexedDB and refresh it via the public
// secure-token endpoint when stale. Then we hit the same two server routes the
// video/agent image flow uses:
//
//   1. POST /api/studio/upload-temp   (multipart) -> public URL
//   2. POST /api/studio/mirror-asset  (kind:'image', skipCloud) -> Library
//
// Both are auth-gated (Bearer <idToken>) and same-origin. mirror-asset writes
// the file under the project's `frames/` dir + manifest, so it appears in
// GET /api/studio/library (type=image) exactly like a generated video frame.
// -----------------------------------------------------------------------------

// `EditSource` is a TYPE only, so this import is erased at build time and the
// image-handoff -> voidspace-storage dependency stays one-way at runtime.
import type { EditSource } from './image-handoff';
import { directUpload } from '@openreel/asset-browser';

const FB_DB = 'firebaseLocalStorageDb';
const FB_STORE = 'firebaseLocalStorage';
// Firebase persists the signed-in user under a key shaped like
// `firebase:authUser:<WEB_API_KEY>:[DEFAULT]`. We discover that record — and the
// project's public web API key embedded in its name — at RUNTIME from the
// same-origin site's IndexedDB, so no Firebase key is hardcoded in this bundle.
const FB_AUTH_PREFIX = 'firebase:authUser:';
const FB_AUTH_SUFFIX = ':[DEFAULT]';


export class NotSignedInError extends Error {
  constructor() {
    super('Not signed in to Voidspace');
    this.name = 'NotSignedInError';
  }
}

interface StsTokenManager {
  accessToken?: string;
  refreshToken?: string;
  expirationTime?: number;
}

function readPersistedUser(): Promise<{ sts: StsTokenManager; apiKey: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: { sts: StsTokenManager; apiKey: string } | null) => { if (!settled) { settled = true; resolve(v); } };
    try {
      // Open without a version so we never trigger an upgrade on Firebase's DB.
      const req = indexedDB.open(FB_DB);
      req.onerror = () => done(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          if (!db.objectStoreNames.contains(FB_STORE)) { done(null); return; }
          const store = db.transaction(FB_STORE, 'readonly').objectStore(FB_STORE);
          // Find the persisted-auth record by shape rather than by a hardcoded
          // key, and recover the project's public web API key from its name.
          const keysReq = store.getAllKeys();
          keysReq.onerror = () => done(null);
          keysReq.onsuccess = () => {
            const authKey = (keysReq.result || [])
              .map((k) => String(k))
              .find((k) => k.startsWith(FB_AUTH_PREFIX) && k.endsWith(FB_AUTH_SUFFIX));
            if (!authKey) { done(null); return; }
            const apiKey = authKey.slice(FB_AUTH_PREFIX.length, authKey.length - FB_AUTH_SUFFIX.length);
            const getReq = store.get(authKey); // same tx — still open in this success handler
            getReq.onerror = () => done(null);
            getReq.onsuccess = () => {
              // Firebase stores records as { fbase_key, value: <user> }.
              const rec = getReq.result as { value?: { stsTokenManager?: StsTokenManager } } | undefined;
              const sts = rec?.value?.stsTokenManager;
              done(sts && apiKey ? { sts, apiKey } : null);
            };
          };
        } catch {
          done(null);
        }
      };
    } catch {
      done(null);
    }
  });
}

async function refreshIdToken(refreshToken: string, apiKey: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
      },
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json.access_token ?? json.id_token ?? null;
  } catch {
    return null;
  }
}

/** Current Firebase ID token for the signed-in Voidspace user, or null. */
export async function getVoidspaceIdToken(): Promise<string | null> {
  const persisted = await readPersistedUser();
  if (!persisted) return null;
  const { accessToken, refreshToken, expirationTime } = persisted.sts;
  const fresh = typeof expirationTime === 'number' && expirationTime - Date.now() > 5 * 60 * 1000;
  if (accessToken && fresh) return accessToken;
  if (refreshToken) {
    const refreshed = await refreshIdToken(refreshToken, persisted.apiKey);
    if (refreshed) return refreshed;
  }
  return accessToken ?? null; // stale but better than nothing; server re-validates
}

export async function isSignedInToVoidspace(): Promise<boolean> {
  return (await getVoidspaceIdToken()) !== null;
}

/**
 * A per-request idempotency key for a generation call.
 *
 * ── WHY THE IMAGE EDITOR NEEDED THIS ────────────────────────────────────────
 * Every other Voidspace surface sends one; this app sent none. Two things
 * followed, and both cost the user money:
 *
 *   1. DOUBLE CHARGES. `withReceipt` on the server opts OUT of caching when
 *      the key is absent (`if (!key || !uid) return fn()`), so a double-click,
 *      a refresh mid-generation, or the Cloudflare edge cutting a long request
 *      fired a second paid generation. Every other surface coalesces onto the
 *      first.
 *   2. NO LIBRARY ENTRY. `gen-frame` gated its ledger write on the key being
 *      present, so images made here were charged for and written down
 *      nowhere — gone with the tab unless the project happened to be saved.
 *      (That gate is now removed server-side as well; the key still matters
 *      because it is what makes a RETRY merge into one Library row instead of
 *      creating a second.)
 *
 * Mirrors `mintIdempotencyKey` in the website's `studio-pipeline-helpers.ts`.
 * Kept as a small local copy rather than an import because this app is built
 * as a separate bundle and does not depend on the Nuxt workspace.
 */
export function mintIdempotencyKey(prefix: string): string {
  try {
    const c: any = (typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined);
    if (c?.randomUUID) return `${prefix}-${c.randomUUID()}`;
  } catch { /* fall through to the time+random form */ }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ─────────────────────── Reading the shared Library ───────────────────────
// The same store video generations land in. GET /api/studio/library scans the
// per-project disk manifests (zero Firebase) and returns every asset the user
// has made. We filter type=image so the image editor's Assets panel shows the
// same images the video editor's Library tab does.

export interface VoidspaceLibraryItem {
  id: string;
  type: string;        // 'image' | 'video' | ...
  kind: string;
  label: string;
  url: string;         // /api/studio/local-asset?... (auth-gated)
  thumbnailUrl?: string;
  bytes: number;
  createdAt: string;
  projectId: string;
}

export interface LibraryResult {
  items: VoidspaceLibraryItem[];
  total: number;
  /** Token to stamp on <img src> (local-asset is auth-gated; element src
   *  can't send an Authorization header). null when signed out. */
  token: string | null;
}

export async function fetchVoidspaceLibrary(
  opts: { type?: string; q?: string; limit?: number } = {},
): Promise<LibraryResult> {
  const token = await getVoidspaceIdToken();
  if (!token) return { items: [], total: 0, token: null };
  const qs = new URLSearchParams({
    type: opts.type ?? 'image',
    q: opts.q ?? '',
    limit: String(opts.limit ?? 120),
  });
  const res = await fetch(`/api/studio/library?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`library ${res.status}`);
  const j = await res.json();
  return {
    items: Array.isArray(j.items) ? j.items : [],
    total: typeof j.total === 'number' ? j.total : 0,
    token,
  };
}

/** Append the auth token to a local-asset URL so an <img>/<canvas> can load it.
 *  Absolute cloud URLs (Firestore-sourced Library items on Firebase Storage /
 *  GCS) are public + durable — returned unchanged, never token-stamped. */
export function withMediaToken(url: string, token: string | null): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (!token || /[?&]t=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;
}

/**
 * Fetch a Library image's bytes and turn it into an image-editor MediaAsset
 * (base64 dataUrl + dimensions), ready for addAsset()/addImageLayer().
 */
export async function libraryImageToAsset(
  item: VoidspaceLibraryItem,
  token: string | null,
): Promise<{
  id: string; name: string; type: 'image'; mimeType: string; size: number;
  width: number; height: number; thumbnailUrl: string; dataUrl: string;
}> {
  const absolute = /^https?:\/\//i.test(item.url);
  let res: Response | null = null;
  try {
    res = await fetch(withMediaToken(item.url, token));
  } catch (e) {
    if (!absolute) throw e; // relative local-asset — nothing else to try
  }
  if ((!res || !res.ok) && absolute) {
    // Cloud item whose bucket lacks CORS headers — route through our proxy.
    res = await fetch(`/api/studio/media-proxy?url=${encodeURIComponent(item.url)}`);
  }
  if (!res || !res.ok) throw new Error(`fetch image ${res ? res.status : 'failed'}`);
  const blob = await res.blob();
  const dataUrl: string = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as string);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
  const { width, height } = await new Promise<{ width: number; height: number }>((resolve) => {
    const img = new window.Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: 0, height: 0 });
    img.src = dataUrl;
  });
  return {
    id: `lib-${item.id}-${Math.floor(performance.now())}`,
    name: item.label || 'Library image',
    type: 'image',
    mimeType: blob.type || 'image/png',
    size: blob.size,
    width,
    height,
    thumbnailUrl: dataUrl,
    dataUrl,
  };
}

export interface SavedLibraryImage {
  /** Auth-gated URL that serves the stored image (same as Library items). */
  url: string;
  /** The durable public URL the file was uploaded to. */
  permanentUrl: string;
}

/**
 * Save a PNG/JPEG/WebP blob LOSSLESSLY into the shared Studio Library, the same
 * way finished video renders are saved (POST /api/studio/save-render): the raw
 * bytes stream straight to the user's `frames/` folder + manifest — NO
 * upload-temp recompression (which downscales to 1920px JPEG and drops PNG
 * transparency) and NO 3-day Kie temp URL. Throws NotSignedInError if there's
 * no Voidspace session on this origin.
 *
 * `overwrite: true` reuses a stable filename keyed on the name, so re-saving
 * updates the SAME Library entry. Otherwise each save is a new copy.
 */
export async function saveImageToVoidspaceLibrary(
  blob: Blob,
  name: string,
  format: 'png' | 'jpg' | 'webp' = 'png',
  opts: { overwrite?: boolean } = {},
): Promise<SavedLibraryImage> {
  const token = await getVoidspaceIdToken();
  if (!token) throw new NotSignedInError();

  /**
   * THE MEDIA LIBRARY UPLOAD, the one every editor uses (dedupe, ownership,
   * storage quota). This posted the raw bytes to `/api/studio/save-render`,
   * which since the cloud-save change only takes `phase=reserve|commit`, so
   * every "Save to Voidspace" and every agent `img_save` copy answered 400
   * (live carousel, 3 Nov 2026). Saving the same bytes twice is one asset, so
   * a re-save needs no stable file name.
   */
  void opts;
  const ext = format === 'jpg' ? 'jpg' : format;
  const safeName = (name || 'image').replace(/[^\w.-]+/g, '-').slice(0, 60) || 'image';
  const file = new File([blob], `${safeName}.${ext}`, { type: blob.type || `image/${ext === 'jpg' ? 'jpeg' : ext}` });
  // Cloud first, straight to storage (never through our server): one
  // content-addressed copy in the Library. A server with no cloud storage (the
  // desktop app's own) answers 503, or 404 if older: its disk library then.
  let res = await directUpload(file, { purpose: 'original', name: file.name, surface: 'image', headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 503 || res.status === 404) {
    const body = new FormData();
    body.append('file', file);
    res = await fetch('/api/media-library/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }, // the browser sets the multipart boundary
      body,
    });
  }
  if (!res.ok) {
    // The server says why (storage full, unsupported type); "400" alone does not.
    const why = await res.json().then((j) => j?.statusMessage || j?.message).catch(() => '');
    throw new Error(why ? String(why) : `save failed (${res.status})`);
  }
  const j = await res.json();
  // Storage full: kept nowhere, and the server says so in the person's words.
  if (j?.ok === false) throw new Error(j?.note || 'Your storage is full, so this was not saved.');
  if (!j?.url) throw new Error('save returned no url');
  return { url: j.url, permanentUrl: j.url };
}

/**
 * Overwrite an EXISTING studio image file on the studio machine's disk.
 *
 * We write the new bytes to the SAME projectId/kind/filename via save-render,
 * so the source URL serves the updated image. save-render and local-asset both
 * resolve safeSlug(projectId)/<dir>/safeSlug(stem).<ext>, and frame names are
 * already slug-stable, so this lands on the same file.
 */
async function overwriteLocalAsset(blob: Blob, target: EditSource, token: string): Promise<void> {
  const stem = target.filename.replace(/\.[^.]+$/, '');
  const ext = (target.ext || 'png').toLowerCase();
  const qs = new URLSearchParams({
    // save-render's stable-filename (overwrite) path is gated on kind==='image';
    // studio frames are kind 'image', which is what we target here.
    kind: target.kind || 'image',
    ext,
    projectId: target.projectId,
    title: stem,
    filename: stem, // stable name → save-render overwrites the same file
  });
  const res = await fetch(`/api/studio/save-render?${qs.toString()}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
  if (!res.ok) throw new Error(`overwrite failed (${res.status})`);
}

/**
 * Overwrite an EXISTING object in our storage bucket — a mirrored generation,
 * a project cover, a chat image.
 *
 * Multipart rather than a raw body because the url has to travel with the
 * bytes: the server does NOT take a path, it re-derives one from the url and
 * refuses anything that is not the caller's own image. A 403 here means exactly
 * that, and the caller turns it into "save a copy instead" rather than an error
 * the user cannot act on.
 */
async function overwriteCloudImage(blob: Blob, target: EditSource, token: string): Promise<void> {
  const body = new FormData();
  body.append('url', target.url);
  body.append('file', blob, target.filename || `image.${target.ext || 'png'}`);
  const res = await fetch('/api/studio/overwrite-image', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }, // no Content-Type: the browser sets the boundary
    body,
  });
  if (res.ok) return;
  throw new Error(
    res.status === 403
      ? 'that image is not one this account can replace'
      : `overwrite failed (${res.status})`,
  );
}

/**
 * Replace an image IN PLACE, wherever it lives, and tell the other tabs.
 *
 * One entry point for both origins so every caller — the export dialog, the
 * agent's save tool — gets the same behaviour, including the broadcast. The
 * blob MUST be encoded in the target's own format (the caller's job), because
 * the url and its extension do not change and bytes that disagree with the
 * extension would serve as a broken image at an address nothing can correct.
 */
export async function overwriteEditSource(blob: Blob, target: EditSource): Promise<{ url: string }> {
  const token = await getVoidspaceIdToken();
  if (!token) throw new NotSignedInError();

  if (target.origin === 'cloud') await overwriteCloudImage(blob, target, token);
  else await overwriteLocalAsset(blob, target, token);

  /**
   * THE URL DID NOT CHANGE, WHICH IS THE WHOLE POINT AND ALSO THE PROBLEM.
   *
   * Nothing downstream has any way to notice — and mirrored objects are served
   * `immutable`, so a browser holding one will not even revalidate. Every
   * surface showing this image listens on this channel and re-requests with a
   * fresh cache-buster when it hears. Without the nudge the user saves an edit
   * and keeps looking at the old picture, which reads as "Save did nothing".
   */
  try {
    new BroadcastChannel('voidspace-image-edit').postMessage({ type: 'image-updated', url: target.url });
  } catch { /* BroadcastChannel unavailable — the file is still updated */ }
  return { url: target.url };
}
