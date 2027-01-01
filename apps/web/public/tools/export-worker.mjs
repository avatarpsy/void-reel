#!/usr/bin/env node
/**
 * VOIDSPACE BACKGROUND EXPORT — the video editor's own export, with no window.
 *
 *   node export-worker.mjs --project <projectId> [--project <id> ...] --out <dir>
 *   node export-worker.mjs --project-file <project.json> --out <dir>
 *
 * WHAT IT IS
 * The same `ExportEngine` the Export button runs, in the same editor build,
 * driven in a headless Chrome on THIS machine. Nothing renders on a server:
 * the person's computer decodes, composites and encodes, and the file lands on
 * their disk (the desktop app then files it in their library). That is the
 * device rule — see the website's on-device loop design.
 *
 * WHY HEADLESS NOW WORKS
 * Headless Chrome used to crash a few seconds into an export because the
 * harness forced SwiftShader (software GL). With the GPU flags below
 * (`--use-angle=d3d11` on Windows) WebCodecs decode and encode run on the real
 * GPU in headless mode: measured 2.4 ms/frame decode, 4.5 ms/frame encode at
 * 1080p, both in system Chrome and Playwright's Chromium.
 *
 * HOW IT WORKS (one Chrome per job, so one crash costs one job)
 *  1. A local server on 127.0.0.1 serves the editor (`--studio-dir`, or the
 *     live build from `--site`), a host page, a media proxy that fetches the
 *     allow-listed storage hosts directly (no bytes through our website), and
 *     a sink the editor streams the finished MP4 into. Requests need a cookie
 *     only the headless page holds.
 *  2. The project is the editor's own save — `/api/studio/projects/<id>/
 *     timeline-state?raw=1`, read with the owner's credentials (an ID token or
 *     a `vsk_` API key in the env var named by `--token-env`) — or a JSON file.
 *     A project no editor has opened yet (made only as data: the agent's
 *     server tools, the n8n pipeline) has no save; then its documents are read
 *     the same way (`/api/studio/projects/<id>/scene-tree`) and the editor's
 *     own loader builds the cut from them, exactly as the visible editor does
 *     the first time it opens such a project.
 *  3. The page opens `/studio/#/new` render-only (`render=1`: no autosave, no
 *     model download), `voidspace:load-project` (or `voidspace:load-scene-list`),
 *     then `voidspace:export` with `sink`, and the bytes are written to disk as
 *     they are muxed. A 25-minute master never sits in memory.
 *
 * MEDIA, ONCE
 *  Files are downloaded whole into a disk cache (`--cache-dir`, default the
 *  temp dir; bounded to 20 GB / 14 days) and reused while storage reports the
 *  same ETag, so a re-export after a small edit downloads nothing.
 *  `--max-download-mbps N` paces downloads on a machine that shares its line.
 *
 * PARALLEL, LOW PRIORITY
 * `--concurrency auto` (default) runs up to min(4, cores/6, free GB/3) jobs at
 * once. The worker lowers its own priority before launching Chrome, so every
 * Chrome process inherits "below normal" (Windows) / nice 10 (POSIX).
 *
 * OUTPUT: one JSON object per line on stdout —
 *   {"event":"job","job":..,"project":..}  {"event":"progress","job":..,"phase":..,"fraction":..}
 *   {"event":"done","job":..,"file":..,"bytes":..,"seconds":..,"durationSec":..,"width":..,"height":..}
 *   {"event":"error","job":..,"error":..}
 *   {"event":"summary","ok":n,"failed":n,"seconds":..}
 * Exit code 0 only when every job produced a file.
 *
 * Zero dependencies: Node >= 18 and an installed Chrome or Edge (H.264 needs a
 * branded build). Chrome is driven over --remote-debugging-pipe.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';

// ── arguments ───────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (k) => argv.includes(`--${k}`);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const opts = (k) => argv.flatMap((a, i) => (a === `--${k}` && argv[i + 1] ? [argv[i + 1]] : []));

if (flag('help') || flag('h')) {
  const lines = fs.readFileSync(new URL(import.meta.url)).toString().split('\n');
  console.error(lines.slice(1, lines.findIndex((l) => l.trim() === '*/')).join('\n'));
  process.exit(0);
}

const SITE = (opt('site', 'https://voidspace.ai')).replace(/\/+$/, '');
const STUDIO_DIR = opt('studio-dir', null);
const OUT_DIR = path.resolve(opt('out', '.'));
const TOKEN = process.env[opt('token-env', 'VOIDSPACE_TOKEN')] || '';
/** Which of the person's avatars the project is in; without it the site looks in their current one. */
const AVATAR = String(process.env.VOIDSPACE_AVATAR || '').trim();
const AUTH = { authorization: `Bearer ${TOKEN}`, ...(AVATAR ? { 'x-vs-avatar': AVATAR } : {}) };
const HEADED = flag('headed');
const RES = (() => { const m = /^(\d+)x(\d+)$/.exec(opt('res', '') || ''); return m ? { width: +m[1], height: +m[2] } : null; })();
const STALL_MS = Number(opt('stall-minutes', '5')) * 60_000;
/**
 * Media is cached on disk by URL (storage URLs here are content-addressed, so
 * a URL never changes its bytes): re-exporting after a small edit, or several
 * cuts of one project at once, downloads each file once. `--cache-dir off`
 * disables it.
 */
const CACHE_DIR = (() => {
  const v = opt('cache-dir', path.join(os.tmpdir(), 'voidspace-export-cache'));
  return v === 'off' ? null : path.resolve(v);
})();
/**
 * Optional ceiling on download speed, shared by every job. A machine that
 * also serves something over the same line (our own production box) keeps
 * its latency; a person's laptop needs no limit.
 */
const MAX_BYTES_PER_SEC = (() => {
  const mbps = Number(opt('max-download-mbps', '0'));
  return mbps > 0 ? (mbps * 1e6) / 8 : 0;
})();
const jobsIn = [
  ...opts('project').map((id) => ({ kind: 'id', id })),
  ...opts('project-file').map((file) => ({ kind: 'file', file: path.resolve(file) })),
];
if (!jobsIn.length) {
  console.error('nothing to export: pass --project <id> or --project-file <json> (see --help)');
  process.exit(2);
}

const autoConcurrency = () => Math.max(1, Math.min(4,
  Math.floor(os.cpus().length / 6),
  Math.floor(os.freemem() / (3 * 2 ** 30))));
const CONCURRENCY = (() => {
  const v = opt('concurrency', 'auto');
  return v === 'auto' ? autoConcurrency() : Math.max(1, parseInt(v, 10) || 1);
})();

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const T0 = Date.now();
const log = (...a) => { if (flag('verbose')) console.error(`[export-worker +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a); };

// ── media hosts the proxy may fetch (mirror of the website's
//    server/utils/studio-media-hosts.ts — keep the two in step) ──────────────
// `tempfile.redpandaai.co` is LEGACY read-only (Kie temp storage, which we
// stopped uploading to on 25 Oct 2026; its copies are gone by 28 Oct).
const MEDIA_HOSTS = new Set([
  'tempfile.redpandaai.co', 'tempfile.aiquickdraw.com', 'aiquickdraw.com',
  'firebasestorage.googleapis.com', 'storage.googleapis.com', 'cdn.kie.ai', 'apiboxfiles.erweima.ai',
  'voidspace-media.r2.cloudflarestorage.com',
]);
const MEDIA_SUFFIXES = ['.r2.cloudflarestorage.com', '.firebasestorage.app', '.aiquickdraw.com',
  '.storage.googleapis.com', '.kie.ai', '.suno.ai'];
const siteHost = new URL(SITE).hostname;
const mediaHostAllowed = (h) => h === siteHost || MEDIA_HOSTS.has(h) || MEDIA_SUFFIXES.some((s) => h.endsWith(s));

// ── Chrome ──────────────────────────────────────────────────────────────────
function findChrome() {
  const env = opt('chrome', process.env.CHROME_PATH || process.env.CHROME);
  if (env && fs.existsSync(env)) return env;
  const c = [];
  if (process.platform === 'win32') {
    for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!base) continue;
      c.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      c.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    for (const n of ['google-chrome-stable', 'google-chrome', 'microsoft-edge', 'chromium', 'chromium-browser']) {
      try { c.push(execFileSync('which', [n], { encoding: 'utf8' }).trim()); } catch { /* not installed */ }
    }
  }
  return c.find((p) => p && fs.existsSync(p)) || null;
}

function chromeArgs(userDataDir) {
  const a = [
    `--user-data-dir=${userDataDir}`, '--remote-debugging-pipe', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    // A background job must not be throttled as a "background" page.
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    // A throwaway profile: no sync, updates, keychain prompts or crash uploads.
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--disable-breakpad', '--no-service-autorun', '--password-store=basic', '--metrics-recording-only',
    // Colours exactly as authored, whatever the monitor profile.
    '--force-color-profile=srgb',
    // The real GPU, never SwiftShader: software GL is what used to crash.
    '--ignore-gpu-blocklist', '--enable-gpu-rasterization',
  ];
  if (process.platform === 'win32') {
    a.push('--use-angle=d3d11');
    // Launched from an elevated process, Chrome relaunches itself un-elevated
    // and the launcher exits 0 — taking the debugging pipe with it.
    a.push('--do-not-de-elevate');
  }
  if (!HEADED) a.push('--headless=new', '--window-size=1280,800');
  a.push('about:blank');
  return a;
}

/** CDP over the pipe Chrome opens on fds 3 (in) and 4 (out). */
class Cdp {
  constructor(proc) {
    this.w = proc.stdio[3];
    this.n = 0;
    this.pending = new Map();
    this.listeners = new Set();
    const dec = new StringDecoder('utf8');
    let buf = '';
    proc.stdio[4].on('data', (d) => {
      buf += dec.write(d);
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(raw); } catch { continue; }
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.rej(new Error(`${p.method}: ${m.error.message}`));
          else p.res(m.result);
        } else if (m.method) {
          for (const l of this.listeners) l(m);
        }
      }
    });
    proc.on('exit', () => {
      for (const p of this.pending.values()) p.rej(new Error('browser exited'));
      this.pending.clear();
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.n;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej, method });
      this.w.write(JSON.stringify(msg) + '\0');
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

// ── the local server ────────────────────────────────────────────────────────
const SECRET = crypto.randomBytes(18).toString('hex');
const jobs = new Map(); // jobId -> { projectJson, fd, tmp, final, bytes, done }
const studioCache = new Map();

const HOST_HTML = `<!doctype html><meta charset="utf-8"><title>Voidspace export</title>
<body style="margin:0;background:#000"><script>
const f = document.createElement('iframe');
// render=1: a render-only copy (no autosave, no recovery, no speech-model download).
f.src = '/studio/index.html?embed=1&render=1#/new';
f.style.cssText = 'width:1280px;height:800px;border:0';
document.body.appendChild(f);
const pending = new Map(); let n = 0;
window.__prog = null; window.__done = null;
addEventListener('message', (e) => {
  const m = e.data; if (!m || !m.requestId || !pending.has(m.requestId)) return;
  if (typeof m.type === 'string' && m.type.endsWith('-progress')) {
    window.__prog = { phase: m.phase, fraction: m.fraction, at: Date.now() }; return;
  }
  pending.get(m.requestId)(m); pending.delete(m.requestId);
});
window.__rpc = (p, t = 60000) => new Promise((res) => {
  const id = 'w' + Date.now().toString(36) + '_' + (n++);
  pending.set(id, res);
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); res({ __timeout: true }); } }, t);
  f.contentWindow.postMessage({ ...p, requestId: id }, location.origin);
});
window.__ready = async () => { const r = await window.__rpc({ type: 'voidspace:get-state' }, 2500); return !!(r && r.state); };
window.__load = async (job, kind, sceneListId, updates) => {
  const json = await (await fetch('/__export/job/' + job + '/project.json')).text();
  // A project no editor has opened: the editor builds the cut from its scenes
  // (and downloads their media while it does), so it gets longer.
  if (kind === 'scene-list') return window.__rpc({ type: 'voidspace:load-scene-list', sceneListId, tree: json }, 600000);
  return window.__rpc({ type: 'voidspace:load-project', project: json, updates }, updates.length ? 600000 : 120000);
};
window.__export = (job, settings) => {
  window.__done = null;
  window.__rpc({ type: 'voidspace:export', format: 'mp4', sink: { url: '/__export/sink/' + job },
    ...(settings ? { settings } : {}) }, 24 * 3600 * 1000)
    .then((r) => { window.__done = r || { __empty: true }; });
};
</script></body>`;

function hasCookie(req) {
  return (req.headers.cookie || '').split(/;\s*/).includes(`vsx=${SECRET}`);
}

/** One token bucket for every download in this process (see --max-download-mbps). */
let bucketAt = Date.now();
let bucketBytes = 0;
async function throttle(n) {
  if (!MAX_BYTES_PER_SEC) return;
  const now = Date.now();
  bucketBytes = Math.max(0, bucketBytes - ((now - bucketAt) / 1000) * MAX_BYTES_PER_SEC);
  bucketAt = now;
  bucketBytes += n;
  const waitMs = (bucketBytes / MAX_BYTES_PER_SEC) * 1000 - 250; // allow a 250 ms burst
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
}

/** Upstream body → Node stream, paced by the shared bucket. */
function paced(body) {
  const src = Readable.fromWeb(body);
  return Readable.from((async function* () {
    for await (const chunk of src) { await throttle(chunk.length); yield chunk; }
  })());
}

async function proxyTo(url, req, res, headers = {}) {
  const h = { ...headers };
  if (req.headers.range) h.range = req.headers.range;
  const up = await fetch(url, { headers: h, redirect: 'follow' });
  const out = {};
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    const v = up.headers.get(k); if (v) out[k] = v;
  }
  res.writeHead(up.status, out);
  if (!up.body) return res.end();
  const t0 = Date.now();
  paced(up.body).on('error', () => res.destroy()).pipe(res)
    .on('finish', () => log(`proxied ${up.status} ${out['content-length'] ?? '?'}B in ${Date.now() - t0}ms ${url.slice(0, 90)}`));
}

// ── the media cache ─────────────────────────────────────────────────────────
const inflight = new Map(); // key -> Promise<{ file, type } | null>
const cacheKey = (url) => crypto.createHash('sha256').update(url).digest('hex').slice(0, 40);

/** URLs already checked against storage during this run. */
const validated = new Map(); // key -> { file, type }

/**
 * Download `url` whole into the cache once, however many requests ask.
 *
 * A cached copy is used only while storage still reports the same ETag
 * (one HEAD per file per run): some media is overwritten in place at the same
 * URL, and an export must never ship yesterday's picture.
 */
function fillCache(url) {
  const key = cacheKey(url);
  if (validated.has(key)) return Promise.resolve(validated.get(key));
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const file = path.join(CACHE_DIR, key);
    const metaFile = `${file}.json`;
    const meta = await fsp.readFile(metaFile, 'utf8').then(JSON.parse).catch(() => null);
    if (meta?.etag) {
      const head = await fetch(url, { method: 'HEAD', redirect: 'follow' }).catch(() => null);
      if (head?.ok && head.headers.get('etag') === meta.etag && await fsp.access(file).then(() => true, () => false)) {
        const now = new Date();
        await fsp.utimes(file, now, now).catch(() => {});
        const hit = { file, type: meta.type || 'application/octet-stream' };
        validated.set(key, hit);
        return hit;
      }
    }
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const up = await fetch(url, { redirect: 'follow' });
    if (!up.ok || !up.body) return null;
    const etag = up.headers.get('etag');
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.part`;
    const t0 = Date.now();
    await new Promise((ok, bad) => {
      const w = fs.createWriteStream(tmp);
      paced(up.body).on('error', bad).pipe(w).on('finish', ok).on('error', bad);
    });
    const type = up.headers.get('content-type') || 'application/octet-stream';
    await fsp.rm(file, { force: true }).catch(() => {});
    await fsp.rename(tmp, file);
    // No ETag, no reuse next run (it is still served whole for this one).
    if (etag) await fsp.writeFile(metaFile, JSON.stringify({ etag, type, url: url.slice(0, 300) }));
    else await fsp.rm(metaFile, { force: true }).catch(() => {});
    log(`downloaded ${(await fsp.stat(file)).size}B in ${Date.now() - t0}ms ${url.slice(0, 90)}`);
    const entry = { file, type };
    validated.set(key, entry);
    return entry;
  })().catch((e) => { log('cache fill failed', e?.message); return null; })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Keep the cache bounded: drop files unused for 14 days, then oldest past 20 GB. */
async function pruneCache() {
  if (!CACHE_DIR) return;
  let names;
  try { names = await fsp.readdir(CACHE_DIR); } catch { return; }
  const files = [];
  for (const n of names) {
    if (n.endsWith('.json')) continue;
    const f = path.join(CACHE_DIR, n);
    try { const s = await fsp.stat(f); files.push({ f, size: s.size, at: s.mtimeMs }); } catch { /* raced */ }
  }
  files.sort((a, b) => b.at - a.at);
  let total = 0;
  const cutoff = Date.now() - 14 * 86400_000;
  for (const x of files) {
    total += x.size;
    const stalePart = x.f.endsWith('.part') && x.at < Date.now() - 86400_000;
    if (x.at < cutoff || total > 20 * 2 ** 30 || stalePart) {
      await fsp.rm(x.f, { force: true }).catch(() => {});
      await fsp.rm(`${x.f}.json`, { force: true }).catch(() => {});
    }
  }
}

/** Serve a cached file, honouring a single `bytes=a-b` range. */
async function serveFile(entry, req, res) {
  const { size } = await fsp.stat(entry.file);
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start < 0) start = 0;
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end();
    }
    res.writeHead(206, { 'content-type': entry.type, 'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' });
    return fs.createReadStream(entry.file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'content-type': entry.type, 'content-length': size, 'accept-ranges': 'bytes' });
  fs.createReadStream(entry.file).pipe(res);
}

async function serveMedia(url, req, res, headers) {
  if (CACHE_DIR && !headers.authorization) {
    // A range read of a file not yet cached starts the whole download and
    // waits for it: the editor reads files in 512 KB ranges, and range by
    // range over the network is what made "Loading media" take minutes.
    const entry = await fillCache(url);
    if (entry) return serveFile(entry, req, res);
  }
  return proxyTo(url, req, res, headers);
}

async function serveStudio(p, req, res) {
  // p is the path under /studio/, e.g. "index.html" or "assets/x.js"
  const rel = p.split('?')[0] || 'index.html';
  if (STUDIO_DIR) {
    const file = path.join(STUDIO_DIR, decodeURIComponent(rel));
    if (!file.startsWith(path.resolve(STUDIO_DIR))) { res.writeHead(403); return res.end(); }
    let data;
    try { data = await fsp.readFile(file); } catch { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': mime(file), 'cache-control': 'no-store' });
    return res.end(data);
  }
  const key = rel;
  let hit = studioCache.get(key);
  if (!hit) {
    const up = await fetch(`${SITE}/studio/${rel}`);
    if (!up.ok) { res.writeHead(up.status); return res.end(); }
    hit = { type: up.headers.get('content-type') || mime(rel), body: Buffer.from(await up.arrayBuffer()) };
    studioCache.set(key, hit);
  }
  res.writeHead(200, { 'content-type': hit.type });
  res.end(hit.body);
}

function mime(f) {
  const ext = path.extname(f).toLowerCase();
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
    '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2',
    '.mp4': 'video/mp4', '.webm': 'video/webm' })[ext] || 'application/octet-stream';
}

const readBody = (req) => new Promise((resolve, reject) => {
  const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => resolve(Buffer.concat(parts))); req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/__export/host.html') {
      if (u.searchParams.get('k') !== SECRET) { res.writeHead(403); return res.end(); }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `vsx=${SECRET}; Path=/; HttpOnly; SameSite=Strict`,
      });
      return res.end(HOST_HTML);
    }
    // Everything else is for the headless page only.
    if (!hasCookie(req)) { res.writeHead(403); return res.end(); }

    if (u.pathname.startsWith('/studio/')) return await serveStudio(u.pathname.slice('/studio/'.length), req, res);

    let m;
    if ((m = /^\/__export\/job\/([\w-]+)\/project\.json$/.exec(u.pathname))) {
      const job = jobs.get(m[1]);
      if (!job) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(job.projectJson);
    }
    if ((m = /^\/__export\/sink\/([\w-]+)$/.exec(u.pathname))) {
      const job = jobs.get(m[1]);
      if (!job || job.fd == null) { res.writeHead(410); return res.end(); }
      if (req.method === 'PUT') {
        const pos = Number(u.searchParams.get('pos'));
        const body = await readBody(req);
        if (!Number.isFinite(pos) || pos < 0) { res.writeHead(400); return res.end(); }
        await new Promise((ok, bad) => fs.write(job.fd, body, 0, body.length, pos, (e) => (e ? bad(e) : ok())));
        job.bytes = Math.max(job.bytes, pos + body.length);
        res.writeHead(204); return res.end();
      }
      if (req.method === 'POST' && u.searchParams.get('done')) {
        // The export may have started over and come out shorter than what was there.
        const size = Number(u.searchParams.get('size'));
        if (size > 0 && size < job.bytes) { fs.ftruncateSync(job.fd, size); job.bytes = size; }
        job.sinkClosed = true;
        res.writeHead(204); return res.end();
      }
      res.writeHead(405); return res.end();
    }
    if (u.pathname === '/api/studio/media-proxy') {
      const target = u.searchParams.get('url') || '';
      let t;
      try { t = new URL(target); } catch { res.writeHead(400); return res.end(); }
      if (t.protocol !== 'https:' || !mediaHostAllowed(t.hostname)) { res.writeHead(403); return res.end(); }
      const auth = t.hostname === siteHost && TOKEN ? AUTH : {};
      return await serveMedia(t.toString(), req, res, auth);
    }
    if (u.pathname.startsWith('/api/')) {
      // Reads only. A background export must never write to the account
      // (saves, credits, telemetry) — the person's open editor owns that.
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(204); return res.end(); }
      return await proxyTo(`${SITE}${u.pathname}${u.search}`, req, res, TOKEN ? AUTH : {});
    }
    res.writeHead(404); res.end();
  } catch (e) {
    log('server error', e?.message);
    try { res.writeHead(502); res.end(); } catch { /* already sent */ }
  }
});

// ── one job ─────────────────────────────────────────────────────────────────
async function loadProjectJson(spec) {
  if (spec.kind === 'file') {
    const text = await fsp.readFile(spec.file, 'utf8');
    const j = JSON.parse(text);
    // Accept either the bare project or the timeline-state reply.
    if (j && typeof j.json === 'string') return { json: j.json, name: path.basename(spec.file, '.json'), updates: Array.isArray(j.updates) ? j.updates : [] };
    return { json: text, name: j?.name || path.basename(spec.file, '.json') };
  }
  if (!TOKEN) throw new Error(`no credentials: set ${opt('token-env', 'VOIDSPACE_TOKEN')} to an ID token or a vsk_ API key`);
  const auth = AUTH;
  const id = encodeURIComponent(spec.id);
  const r = await fetch(`${SITE}/api/studio/projects/${id}/timeline-state?raw=1`, { headers: auth });
  if (!r.ok) throw new Error(`could not read project ${spec.id} (HTTP ${r.status})`);
  const body = await r.json();
  if (body?.hasBlob && typeof body.json === 'string') {
    let name = spec.id;
    try { name = JSON.parse(body.json)?.name || spec.id; } catch { /* keep id */ }
    // What the person changed on the shots page since: the editor puts it in before it renders.
    return { kind: 'project', json: body.json, name, updates: Array.isArray(body.updates) ? body.updates : [] };
  }
  // No editor has saved this project (it was made only as data). Its scenes,
  // read with the same credentials, are what the editor builds the cut from.
  const t = await fetch(`${SITE}/api/studio/projects/${id}/scene-tree`, { headers: auth });
  if (!t.ok) {
    throw new Error(t.status === 404
      ? `there is no video project ${spec.id} on this account`
      : `could not read the scenes of project ${spec.id} (HTTP ${t.status})`);
  }
  const json = await t.text();
  let tree;
  try { tree = JSON.parse(json); } catch { throw new Error(`the scenes of project ${spec.id} did not come back as data`); }
  if (!Array.isArray(tree?.scenes) || !tree.scenes.length) throw new Error(`project ${spec.id} has no scenes to render yet`);
  const sl = tree.sceneList || {};
  return { kind: 'scene-list', json, name: String(sl.name || sl.title || spec.id), sceneListId: spec.id };
}

const safeName = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'export';

async function runJob(spec, port, chrome) {
  const jobId = crypto.randomBytes(6).toString('hex');
  const t0 = Date.now();
  const label = spec.kind === 'id' ? spec.id : spec.file;
  emit({ event: 'job', job: jobId, project: label });
  let proc = null;
  let udd = null;
  const job = { projectJson: '', fd: null, tmp: '', final: '', bytes: 0, sinkClosed: false };
  jobs.set(jobId, job);
  try {
    const { json, name, kind = 'project', sceneListId = '', updates = [] } = await loadProjectJson(spec);
    job.projectJson = json;
    await fsp.mkdir(OUT_DIR, { recursive: true });
    job.final = path.join(OUT_DIR, `${safeName(opt('name', name))}${jobsIn.length > 1 ? ' ' + jobId : ''}.mp4`);
    job.tmp = `${job.final}.part`;
    job.fd = fs.openSync(job.tmp, 'w');

    udd = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-export-'));
    proc = spawn(chrome, chromeArgs(udd), { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    proc.stdio[2].on('data', (d) => log('chrome:', String(d).trim().slice(0, 300)));
    const cdp = new Cdp(proc);
    let crashed = null;
    proc.on('exit', (code) => { crashed = crashed || `browser exited (${code})`; });

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    cdp.on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Inspector.targetCrashed') crashed = 'the page crashed (renderer process died)';
      if (m.method === 'Runtime.exceptionThrown') log('page exception:', m.params?.exceptionDetails?.text);
      if (m.method === 'Runtime.consoleAPICalled' && flag('verbose')) {
        const t = (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (/error|fail|warn|\[voidspace:export\]|\[export-engine\]|\[ExportEngine\]/i.test(t)) log('console:', t.slice(0, 300));
      }
    });
    await cdp.send('Inspector.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    const ev = async (expression, awaitPromise = true) => {
      if (crashed) throw new Error(crashed);
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/__export/host.html?k=${SECRET}` }, sessionId);

    emit({ event: 'progress', job: jobId, phase: 'Opening the editor', fraction: 0 });
    const readyBy = Date.now() + 180_000;
    for (;;) {
      if (Date.now() > readyBy) throw new Error('the editor did not start within 3 minutes');
      await new Promise((r) => setTimeout(r, 1500));
      try { if (await ev('window.__ready ? window.__ready() : false')) break; } catch (e) { if (crashed) throw e; }
    }
    if (kind === 'scene-list') emit({ event: 'progress', job: jobId, phase: 'Building the cut from the project\'s scenes', fraction: 0 });
    const loaded = await ev(`window.__load(${JSON.stringify(jobId)}, ${JSON.stringify(kind)}, ${JSON.stringify(sceneListId)}, ${JSON.stringify(updates)})`);
    if (loaded?.__timeout) throw new Error(kind === 'scene-list' ? 'the editor did not finish building the cut within 10 minutes' : 'the editor did not open the project within 2 minutes');
    if (!loaded?.ok) throw new Error(`could not open the project: ${loaded?.error || JSON.stringify(loaded).slice(0, 200)}`);
    if (kind === 'scene-list' && !(loaded.clips > 0)) throw new Error('the project has no clips or pictures to render yet');
    emit({ event: 'progress', job: jobId, phase: 'Project open', fraction: 0,
      detail: { name: loaded.name, built: kind === 'scene-list', clips: loaded.clips, media: loaded.media, textClips: loaded.textClips, durationSec: loaded.durationSec } });

    await ev(`window.__export(${JSON.stringify(jobId)}, ${JSON.stringify(RES)})`, false);
    let lastTag = '';
    let lastChange = Date.now();
    let finished = null;
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      const s = await ev('({ done: window.__done, prog: window.__prog })');
      if (s.done) {
        if (s.done.__timeout || s.done.type === 'voidspace:error' || !s.done.sink) {
          throw new Error(s.done.error || (s.done.__timeout ? 'export timed out' : 'export returned no file'));
        }
        finished = s.done;
        break;
      }
      const tag = s.prog ? `${s.prog.phase}|${(s.prog.fraction ?? 0).toFixed(3)}` : '';
      if (tag !== lastTag) {
        lastTag = tag; lastChange = Date.now();
        if (s.prog) emit({ event: 'progress', job: jobId, phase: s.prog.phase, fraction: s.prog.fraction ?? 0,
          seconds: Math.round((Date.now() - t0) / 1000) });
      } else if (Date.now() - lastChange > STALL_MS) {
        throw new Error(`no progress for ${STALL_MS / 60000} minutes at "${s.prog?.phase ?? 'start'}"`);
      }
    }
    if (!job.sinkClosed) throw new Error('the editor finished but never closed the file');
    fs.closeSync(job.fd); job.fd = null;
    await fsp.rename(job.tmp, job.final);
    const seconds = Math.round((Date.now() - t0) / 100) / 10;
    emit({ event: 'done', job: jobId, project: label, file: job.final, bytes: job.bytes, seconds,
      durationSec: Number(finished?.durationSec) || 0, width: Number(finished?.width) || 0, height: Number(finished?.height) || 0 });
    return true;
  } catch (e) {
    emit({ event: 'error', job: jobId, project: label, error: String(e?.message ?? e).slice(0, 500),
      seconds: Math.round((Date.now() - t0) / 1000) });
    if (job.fd != null) { try { fs.closeSync(job.fd); } catch { /* closed */ } job.fd = null; }
    if (job.tmp) await fsp.rm(job.tmp, { force: true }).catch(() => {});
    return false;
  } finally {
    jobs.delete(jobId);
    if (proc && proc.exitCode == null) {
      try { proc.kill(); } catch { /* gone */ }
      await new Promise((r) => { proc.once('exit', r); setTimeout(r, 5000); });
    }
    if (udd) await fsp.rm(udd, { recursive: true, force: true }).catch(() => {});
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  const chrome = findChrome();
  if (!chrome) {
    emit({ event: 'error', error: 'Chrome or Edge was not found on this computer (pass --chrome <path>)' });
    process.exit(2);
  }
  // Below normal BEFORE launching Chrome: its processes inherit it, so a
  // background export never competes with what the person is doing.
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not permitted */ }

  await pruneCache();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  log(`serving on 127.0.0.1:${port}, chrome ${chrome}, concurrency ${CONCURRENCY}`);

  const t0 = Date.now();
  const queue = [...jobsIn];
  let ok = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const spec = queue.shift();
      if (await runJob(spec, port, chrome)) ok++; else failed++;
    }
  }));
  emit({ event: 'summary', ok, failed, concurrency: CONCURRENCY, seconds: Math.round((Date.now() - t0) / 1000) });
  server.close();
  process.exit(failed ? 1 : 0);
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
main().catch((e) => { emit({ event: 'error', error: String(e?.message ?? e) }); process.exit(2); });
