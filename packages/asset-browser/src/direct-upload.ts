/**
 * DIRECT UPLOAD, browser side — a file goes straight to Google Cloud Storage.
 *
 * A drop-in for `fetch('/api/studio/upload-attachment' | 'upload-temp', multipart)`:
 * it answers with a `Response` carrying the same JSON (or the same error
 * status), so a caller swaps one line and keeps its own handling. Underneath:
 * `POST /api/studio/uploads/start` → one PUT of the bytes to the GCS session it
 * opened (resumed from where it got to if the connection drops) →
 * `POST /api/studio/uploads/finish`. Our server sees two small JSON calls; the
 * file itself never crosses it. See server/utils/direct-upload.ts.
 *
 * The SAME file lives in Voidspace-Website (main/utils/direct-upload-client.ts) and
 * openreel-video (packages/asset-browser/src/direct-upload.ts); keep the two identical.
 */

export type DirectUploadPurpose = 'attachment' | 'original' | 'temp';

export interface DirectUploadOptions {
  /** attachment: chat/editor attachment; original: a board original kept as-is; temp: scratch for a provider. */
  purpose: DirectUploadPurpose;
  /** Defaults to the File's own name. */
  name?: string;
  /** Which surface it came from, for the Library row ('chat', 'board', 'image' …). */
  surface?: string;
  /** temp only: 'look' = a picture only the agent reads (1 h link). */
  ttl?: 'look' | 'share';
  /**
   * Shrink a large picture (over 0.5 MB) to at most 1920 px JPEG before it is
   * sent — what the server used to do after receiving it. Default: on for
   * attachment and temp, never for an original.
   */
  compress?: boolean;
  /** '' = same origin. */
  apiBase?: string;
  /** Auth and any other headers, as the caller gave `fetch`. */
  headers?: Record<string, string>;
  onProgress?: (fraction: number) => void;
  /** Cancels the upload, as it would cancel a `fetch`. */
  signal?: AbortSignal;
}

const IMAGE_COMPRESSION_THRESHOLD = 0.5 * 1024 * 1024;
const IMAGE_TARGET_WIDTH = 1920;
const IMAGE_JPEG_QUALITY = 0.82;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function post(
  apiBase: string, path: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${apiBase}/api/studio/uploads/${path}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function abortError(): Error {
  return typeof DOMException === 'function' ? new DOMException('The upload was cancelled.', 'AbortError') : new Error('aborted');
}

/** A smaller JPEG of a large picture, or the original when that is not smaller (or not a picture). */
async function compressed(blob: Blob, name: string): Promise<{ blob: Blob; name: string }> {
  const type = blob.type.toLowerCase();
  if (!type.startsWith('image/') || /gif|svg/.test(type) || blob.size <= IMAGE_COMPRESSION_THRESHOLD) return { blob, name };
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, IMAGE_TARGET_WIDTH / bitmap.width);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { blob, name };
    // JPEG has no alpha: paint on white rather than black.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', IMAGE_JPEG_QUALITY));
    if (!out || out.size >= blob.size) return { blob, name };
    return { blob: out, name: name.replace(/\.(png|jpe?g|webp|bmp|tiff?|heic|avif)$/i, '') + '.jpg' };
  } catch {
    return { blob, name }; // a type this browser cannot decode: send it as it is
  }
}

/** Above this, an original is not hashed: the browser would hold all of it in memory to do so. */
const HASH_LIMIT_BYTES = 100 * 1024 * 1024;

/** The blob's bytes (FileReader where `Blob.arrayBuffer` is missing, as in older engines). */
function readBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(await readBytes(blob)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A PUT that GCS answered: `status` says whether trying again can help. */
class PutError extends Error {
  status: number;
  constructor(status: number) {
    super(status ? `upload ${status}` : 'network');
    this.status = status;
  }
}

/** A wait that a cancel cuts short. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** One PUT from `offset` to the end, with upload progress. */
function putFrom(url: string, blob: Blob, offset: number, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener('abort', onAbort);
    xhr.onabort = () => reject(abortError());
    xhr.open('PUT', url);
    if (offset > 0) xhr.setRequestHeader('Content-Range', `bytes ${offset}-${blob.size - 1}/${blob.size}`);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress?.(Math.min(0.999, (offset + ev.loaded) / blob.size));
    };
    xhr.onload = () => (xhr.status === 200 || xhr.status === 201 ? resolve() : reject(new PutError(xhr.status)));
    xhr.onerror = () => reject(new PutError(0));
    xhr.send(offset > 0 ? blob.slice(offset) : blob);
  });
}

/**
 * Send the bytes to a GCS resumable session, resuming from where GCS got to
 * after a dropped connection (asked through `/api/studio/uploads/status`).
 * A refusal (a 4xx other than 408/429) is final: sending again cannot help.
 */
export async function sendToUploadSession(
  apiBase: string, headers: Record<string, string>, uploadUrl: string, blob: Blob,
  onProgress?: (f: number) => void, signal?: AbortSignal,
): Promise<void> {
  let offset = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await putFrom(uploadUrl, blob, offset, onProgress, signal);
      return;
    } catch (e) {
      const status = e instanceof PutError ? e.status : 0;
      const final = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (signal?.aborted || final || attempt === 5) throw e;
      await sleep(Math.min(1000 * 2 ** attempt, 15_000), signal);
      const s = await post(apiBase, 'status', headers, { uploadUrl, total: blob.size }, signal)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null) as { complete?: boolean; offset?: number; expired?: boolean } | null;
      if (s?.complete) return;
      if (s?.expired) throw new Error('The upload expired. Add the file again.');
      // No answer: keep the last offset GCS told us rather than starting over.
      if (s) offset = s.offset || 0;
    }
  }
}

/**
 * Upload `blob` directly to storage. Resolves with a `Response` whose JSON is
 * what `upload-attachment` / `upload-temp` answered; rejects only when the
 * network fails, as `fetch` does.
 */
export async function directUpload(file: Blob, opts: DirectUploadOptions): Promise<Response> {
  const apiBase = opts.apiBase ?? '';
  const headers = { ...(opts.headers || {}) };
  let blob = file;
  let name = opts.name || (file as File).name || 'file';
  if (opts.compress ?? opts.purpose !== 'original') ({ blob, name } = await compressed(blob, name));

  const start = await post(apiBase, 'start', headers, {
    purpose: opts.purpose,
    name,
    contentType: blob.type || 'application/octet-stream',
    bytes: blob.size,
    // The content address that lets the same file be stored once.
    ...(opts.purpose === 'original' && blob.size <= HASH_LIMIT_BYTES ? { sha256: await sha256Hex(blob) } : {}),
    ...(opts.ttl ? { ttl: opts.ttl } : {}),
    ...(opts.surface ? { surface: opts.surface } : {}),
  }, opts.signal);
  if (!start.ok) return start;
  const s = await start.json();
  // Already stored (the same original again), or refused before any upload.
  if (s?.done) {
    opts.onProgress?.(1);
    return json(s.done);
  }
  if (!s?.ok || !s.uploadUrl) return json(s);

  try {
    await sendToUploadSession(apiBase, headers, s.uploadUrl, blob, opts.onProgress, opts.signal);
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    // The fetch-shaped failure callers already handle.
    throw new TypeError(e?.message || 'network');
  }
  // Finishing is safe to repeat, so a lost answer is asked for again rather
  // than the file being added (and billed) a second time.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const done = await post(apiBase, 'finish', headers, { ticket: s.ticket }, opts.signal);
      if ([502, 503, 504].includes(done.status) && attempt < 2) {
        await sleep(1000 * (attempt + 1), opts.signal);
        continue;
      }
      if (done.ok) opts.onProgress?.(1);
      return done;
    } catch (e: any) {
      if (e?.name === 'AbortError' || attempt >= 2) throw e;
      await sleep(1000 * (attempt + 1), opts.signal);
    }
  }
}
