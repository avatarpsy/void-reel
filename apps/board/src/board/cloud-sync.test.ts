/**
 * Cloud sync must never drop work quietly (22 Oct 2026 data-loss fix).
 *
 * Each test drives `installCloudSync` against a stubbed `fetch` with fake
 * timers: a failed save retries on its own, a failed first read recovers and
 * saves the merged board, and closing the page sends the last save with
 * `keepalive` from the cached token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

vi.mock('./parent-auth', () => ({
  getParentToken: async () => 'TOKEN',
  cachedToken: () => 'TOKEN',
  onParentToken: () => () => {},
}));

import { installCloudSync, KEEPALIVE_MAX_BYTES, type CloudSync } from './cloud-sync';

type Call = { url: string; init: RequestInit };

function docWith(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getMap('blocks').set(text, text);
  return doc;
}

function bodyOf(call: Call): Uint8Array {
  return call.init.body as Uint8Array;
}

/** What the server would hold after merging every POSTed body. */
function decode(bodies: Uint8Array[]): Y.Map<unknown> {
  const doc = new Y.Doc();
  for (const b of bodies) Y.applyUpdate(doc, b);
  return doc.getMap('blocks');
}

let calls: Call[];
let respond: (call: Call) => Response | Promise<Response>;
let sync: CloudSync | null;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  sync = null;
  respond = () => new Response(null, { status: 204 });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }));
});

afterEach(() => {
  sync?.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const posts = () => calls.filter(c => c.init.method === 'POST');
const gets = () => calls.filter(c => c.init.method === 'GET');

function install(doc: Y.Doc): CloudSync {
  sync = installCloudSync({ boardId: 'b1', doc, apiBase: 'https://voidspace.ai', shotCount: () => 3 });
  return sync;
}

describe('a failed save', () => {
  it('is retried with backoff even when nobody edits again', async () => {
    const doc = new Y.Doc();
    const cloud = install(doc);
    expect(await cloud.pull()).toBe('empty');

    let fail = true;
    respond = c => c.init.method === 'POST'
      ? new Response(null, { status: fail ? 503 : 200 })
      : new Response(null, { status: 204 });

    doc.getMap('blocks').set('note', 'big note');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts()).toHaveLength(1);
    expect(cloud.status!().state).toBe('error');
    expect(cloud.status!().pending).toBe(true);

    // No new edit. The retry fires on its own after 1 s.
    fail = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posts()).toHaveLength(2);
    expect(decode([bodyOf(posts()[1]!)]).get('note')).toBe('big note');
    expect(cloud.status!().state).toBe('saved');
    expect(cloud.status!().lastSavedAt).not.toBeNull();
  });

  it('keeps backing off (1 s, 2 s, 4 s) while the server stays down', async () => {
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    respond = c => new Response(null, { status: c.init.method === 'POST' ? 500 : 204 });
    doc.getMap('blocks').set('x', 1);
    await vi.advanceTimersByTimeAsync(2_000); // first attempt
    await vi.advanceTimersByTimeAsync(1_000); // retry 1
    await vi.advanceTimersByTimeAsync(2_000); // retry 2
    await vi.advanceTimersByTimeAsync(3_999);
    expect(posts()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1); // retry 3 at 4 s
    expect(posts()).toHaveLength(4);
  });
});

describe('a failed first read', () => {
  it('keeps local edits, retries, merges the cloud in and saves the union', async () => {
    const doc = docWith('local-note'); // what IndexedDB restored
    const remote = docWith('remote-note');
    let online = false;
    respond = c => {
      if (!online) throw new TypeError('offline');
      if (c.init.method === 'GET') return new Response(Y.encodeStateAsUpdate(remote) as unknown as BodyInit, { status: 200 });
      return new Response('{}', { status: 200 });
    };
    const cloud = install(doc);

    expect(await cloud.pull()).toBe('failed');
    expect(cloud.status!().state).toBe('error');
    expect(cloud.status!().problem).toBe('offline');

    // An edit while unsynced is kept, not dropped and not pushed blind.
    doc.getMap('blocks').set('agent-note', 'written while offline');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts()).toHaveLength(0);
    expect(cloud.status!().pending).toBe(true);

    online = true;
    await vi.advanceTimersByTimeAsync(4_000); // pull retries at 1 s, 2 s …
    expect(gets().length).toBeGreaterThanOrEqual(2);
    // Merged into the local doc, nothing local lost.
    const blocks = doc.getMap('blocks');
    expect(blocks.get('remote-note')).toBe('remote-note');
    expect(blocks.get('local-note')).toBe('local-note');
    expect(blocks.get('agent-note')).toBe('written while offline');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts().length).toBeGreaterThanOrEqual(1);
    const saved = decode(posts().map(bodyOf));
    expect(saved.get('local-note')).toBe('local-note');
    expect(saved.get('agent-note')).toBe('written while offline');
    expect(saved.get('remote-note')).toBe('remote-note');
    expect(cloud.status!().state).toBe('saved');
  });

  it('saves local-only content found at boot without waiting for an edit', async () => {
    const doc = docWith('only-here');
    respond = c => c.init.method === 'GET'
      ? new Response(null, { status: 204 })
      : new Response('{}', { status: 200 });
    const cloud = install(doc);
    expect(await cloud.pull()).toBe('empty');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts()).toHaveLength(1);
    expect(decode([bodyOf(posts()[0]!)]).get('only-here')).toBe('only-here');
  });
});

describe('closing the page', () => {
  it('sends the last save synchronously with keepalive and the cached token', async () => {
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    respond = () => new Response('{}', { status: 200 });

    doc.getMap('blocks').set('last', 'edit before reload');
    window.dispatchEvent(new Event('pagehide'));

    // No awaiting: the request must already be on its way.
    expect(posts()).toHaveLength(1);
    const post = posts()[0]!;
    expect(post.init.keepalive).toBe(true);
    expect((post.init.headers as Record<string, string>).Authorization).toBe('Bearer TOKEN');
    expect(decode([bodyOf(post)]).get('last')).toBe('edit before reload');

    // Sent once, even though `visibilitychange` follows `pagehide`.
    window.dispatchEvent(new Event('pagehide'));
    expect(posts()).toHaveLength(1);
  });

  it('sends only what the server lacks when the whole board is over 64 KB', async () => {
    const remote = new Y.Doc();
    remote.getMap('blocks').set('huge', 'x'.repeat(KEEPALIVE_MAX_BYTES + 10_000));
    respond = c => c.init.method === 'GET'
      ? new Response(Y.encodeStateAsUpdate(remote) as unknown as BodyInit, { status: 200 })
      : new Response('{}', { status: 200 });
    const doc = new Y.Doc();
    const cloud = install(doc);
    expect(await cloud.pull()).toBe('merged');

    doc.getMap('blocks').set('small', 'new note');
    window.dispatchEvent(new Event('pagehide'));

    expect(posts()).toHaveLength(1);
    const post = posts()[0]!;
    expect(post.init.keepalive).toBe(true);
    expect(bodyOf(post).byteLength).toBeLessThan(KEEPALIVE_MAX_BYTES);
    // Applied on top of what the server already has, it carries the new note.
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(remote));
    Y.applyUpdate(server, bodyOf(post));
    expect(server.getMap('blocks').get('small')).toBe('new note');
  });
});

describe('settle', () => {
  it('saves now and reports whether the cloud has it', async () => {
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    respond = () => new Response('{}', { status: 200 });
    doc.getMap('blocks').set('a', 1);
    expect(await cloud.settle!(8_000)).toBe(true);
    expect(posts()).toHaveLength(1);

    respond = () => new Response(null, { status: 500 });
    doc.getMap('blocks').set('b', 2);
    expect(await cloud.settle!(8_000)).toBe(false);
  });
});

describe('two open tabs', () => {
  it('re-reads the cloud every 15 s and merges what another tab saved', async () => {
    const remote = new Y.Doc();
    respond = c => c.init.method === 'GET'
      ? new Response(Y.encodeStateAsUpdate(remote) as unknown as BodyInit, { status: 200 })
      : new Response('{}', { status: 200 });
    remote.getMap('blocks').set('first', 1);
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();

    remote.getMap('blocks').set('from-other-tab', 'hello');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(doc.getMap('blocks').get('from-other-tab')).toBe('hello');
    // A merge FROM the cloud is not posted back.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(posts()).toHaveLength(0);
  });
});

/**
 * A server that behaves like /api/board/doc: merges saves, bumps a generation,
 * answers `known=<current>` with a bodiless 304.
 */
function fakeServer() {
  const stored = new Y.Doc();
  let generation = 1;
  let downloads = 0;
  const handle = (c: Call): Response => {
    const url = new URL(c.url);
    if (c.init.method === 'GET') {
      if (url.searchParams.get('known') === String(generation)) {
        return new Response(null, { status: 304, headers: { 'X-Board-Generation': String(generation) } });
      }
      downloads++;
      return new Response(Y.encodeStateAsUpdate(stored) as unknown as BodyInit, {
        status: 200, headers: { 'X-Board-Generation': String(generation) },
      });
    }
    const incoming = bodyOf(c);
    const before = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(incoming));
    Y.applyUpdate(stored, incoming);
    generation++;
    let serverAhead = false;
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(stored))) {
      if ((before.get(client) ?? 0) < clock) serverAhead = true;
    }
    return new Response(JSON.stringify({ ok: true, generation: String(generation), serverAhead }), { status: 200 });
  };
  return {
    stored,
    handle,
    get downloads() { return downloads; },
    /** Another device saves. */
    externalWrite(key: string) { stored.getMap('blocks').set(key, key); generation++; },
  };
}

const knownOf = (c: Call) => new URL(c.url).searchParams.get('known');

describe('version-gated polling', () => {
  it('an unchanged board is a 304: no body, no merge', async () => {
    const server = fakeServer();
    server.externalWrite('seed');
    respond = server.handle;
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    expect(server.downloads).toBe(1);

    const updates = vi.fn();
    doc.on('update', updates);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(gets()).toHaveLength(2);
    expect(knownOf(gets()[1]!)).toBe('2');
    expect(server.downloads).toBe(1);
    expect(updates).not.toHaveBeenCalled();
  });

  it('downloads only when another device changed it', async () => {
    const server = fakeServer();
    respond = server.handle;
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    server.externalWrite('elsewhere');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(server.downloads).toBe(2);
    expect(doc.getMap('blocks').get('elsewhere')).toBe('elsewhere');
  });

  it('never re-downloads its own save', async () => {
    const server = fakeServer();
    respond = server.handle;
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    doc.getMap('blocks').set('mine', 1);
    await vi.advanceTimersByTimeAsync(2_000); // save
    expect(posts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(13_000); // poll
    expect(knownOf(gets().at(-1)!)).toBe('2');
    expect(server.downloads).toBe(1);
  });

  it('downloads after a save that merged another device’s work', async () => {
    const server = fakeServer();
    respond = server.handle;
    const doc = new Y.Doc();
    const cloud = install(doc);
    await cloud.pull();
    server.externalWrite('theirs');
    doc.getMap('blocks').set('mine', 1);
    await vi.advanceTimersByTimeAsync(2_000); // save, server was ahead
    await vi.advanceTimersByTimeAsync(13_000); // the poll must download
    expect(doc.getMap('blocks').get('theirs')).toBe('theirs');
  });

  it('polls every 15 s while active, every 60 s when idle, never while hidden', async () => {
    const server = fakeServer();
    respond = server.handle;
    const cloud = install(new Y.Doc());
    await cloud.pull();
    const at = () => gets().length;
    await vi.advanceTimersByTimeAsync(119_000); // inside the active window
    expect(at()).toBe(1 + 7);
    await vi.advanceTimersByTimeAsync(61_000); // the window closes on the way
    const before = at();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(at() - before).toBe(3); // one per minute

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    try {
      const hiddenFrom = at();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(at()).toBe(hiddenFrom);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(at()).toBe(hiddenFrom + 1); // at once on return
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });
});

describe('tabs in the same browser', () => {
  async function settleChannel() {
    // BroadcastChannel delivers on the real event loop, not on fake timers.
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  }
  const realLoop = () => vi.useRealTimers().useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

  it('relays edits instantly, and only the editing tab saves them', async () => {
    realLoop();
    const server = fakeServer();
    respond = server.handle;
    const a = new Y.Doc();
    const b = new Y.Doc();
    const syncA = installCloudSync({ boardId: 'relay-1', doc: a, apiBase: 'https://voidspace.ai', shotCount: () => 0 });
    const syncB = installCloudSync({ boardId: 'relay-1', doc: b, apiBase: 'https://voidspace.ai', shotCount: () => 0 });
    try {
      await syncA.pull();
      await syncB.pull();

      a.getMap('blocks').set('note', 'from tab A');
      await settleChannel();
      expect(b.getMap('blocks').get('note')).toBe('from tab A');

      await vi.advanceTimersByTimeAsync(2_000); // A saves
      await settleChannel(); // B hears "saved"
      expect(posts()).toHaveLength(1);
      const downloadsBefore = server.downloads;
      await vi.advanceTimersByTimeAsync(40_000); // both tabs poll
      expect(posts()).toHaveLength(1); // B never re-posted A's edit
      expect(server.downloads).toBe(downloadsBefore); // nor downloaded it
    } finally {
      syncA.stop();
      syncB.stop();
    }
  });

  it('saves a relayed edit whose own tab never saved it', async () => {
    realLoop();
    const server = fakeServer();
    respond = server.handle;
    const a = new Y.Doc();
    const b = new Y.Doc();
    const syncA = installCloudSync({ boardId: 'relay-2', doc: a, apiBase: 'https://voidspace.ai', shotCount: () => 0 });
    const syncB = installCloudSync({ boardId: 'relay-2', doc: b, apiBase: 'https://voidspace.ai', shotCount: () => 0 });
    try {
      await syncA.pull();
      await syncB.pull();
      a.getMap('blocks').set('note', 'A closed before saving');
      syncA.stop(); // the tab is gone; its save never ran
      await settleChannel();
      expect(b.getMap('blocks').get('note')).toBe('A closed before saving');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.stored.getMap('blocks').get('note')).toBe('A closed before saving');
    } finally {
      syncA.stop();
      syncB.stop();
    }
  });
});

/**
 * THE BOARD WAS SHARED WHILE THIS TAB WAS OPEN (18 Dec 2026). The server now
 * says so on a read (`X-Board-Shared-Project`) and on a save (`sharedProject`,
 * or a 409 with `data.projectUrl`). The tab sends what it holds once, then
 * stops saving and polling and reports where the board went.
 */
describe('a board that was shared elsewhere', () => {
  const PROJECT = '/project/oAveUzZAQPynGas1ID3VTw/plan';
  function installMoved(doc: Y.Doc, onMoved: (url: string) => void): CloudSync {
    sync = installCloudSync({ boardId: 'b1', doc, apiBase: 'https://voidspace.ai', shotCount: () => 3, onMoved });
    return sync;
  }

  it('moves at once on a read when it holds nothing new', async () => {
    const doc = new Y.Doc();
    const moved = vi.fn();
    const cloud = installMoved(doc, moved);
    const remote = docWith('shared-note');
    respond = () => new Response(Y.encodeStateAsUpdate(remote) as unknown as BodyInit, { status: 200, headers: { 'X-Board-Shared-Project': PROJECT } });
    await cloud.pull();
    expect(moved).toHaveBeenCalledWith(PROJECT, false);
    expect(cloud.movedTo!()).toBe(PROJECT);
    expect(posts()).toHaveLength(0);
    expect(cloud.status!()).toMatchObject({ state: 'error', problem: 'moved', projectUrl: PROJECT });
    // Nothing here saves or polls any more.
    doc.getMap('blocks').set('after', 'edit');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(posts()).toHaveLength(0);
    expect(gets()).toHaveLength(1);
  });

  it('sends its unsaved edit once (the server commits it to the project), then moves', async () => {
    const doc = new Y.Doc();
    const moved = vi.fn();
    const cloud = installMoved(doc, moved);
    await cloud.pull();
    doc.getMap('blocks').set('late', 'typed after sharing');
    respond = c => c.init.method === 'POST'
      ? new Response(JSON.stringify({ ok: true, sharedProject: PROJECT }), { status: 200 })
      : new Response(null, { status: 204 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts()).toHaveLength(1);
    expect(decode([bodyOf(posts()[0]!)]).get('late')).toBe('typed after sharing');
    // Nothing left behind: the page may switch on its own.
    expect(moved).toHaveBeenCalledWith(PROJECT, false);
    expect(cloud.status!().pending).toBe(false);
  });

  it('a refused save (409 with the project) keeps the edit on this device and moves', async () => {
    const doc = new Y.Doc();
    const moved = vi.fn();
    const cloud = installMoved(doc, moved);
    await cloud.pull();
    respond = c => c.init.method === 'POST'
      ? new Response(JSON.stringify({ statusCode: 409, data: { projectUrl: PROJECT } }), { status: 409 })
      : new Response(null, { status: 204 });
    doc.getMap('blocks').set('late', 'x');
    await vi.advanceTimersByTimeAsync(2_000);
    // Left behind, so the page asks instead of switching on its own.
    expect(moved).toHaveBeenCalledWith(PROJECT, true);
    expect(cloud.status!().pending).toBe(true);
    expect(await cloud.settle!(1_000)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts()).toHaveLength(1);
  });

  it('a 409 with no project (sharing still being prepared) is an ordinary failed save, retried', async () => {
    const doc = new Y.Doc();
    const moved = vi.fn();
    const cloud = installMoved(doc, moved);
    await cloud.pull();
    let refuse = true;
    respond = c => c.init.method === 'POST'
      ? new Response(refuse ? JSON.stringify({ statusCode: 409 }) : '{}', { status: refuse ? 409 : 200 })
      : new Response(null, { status: 204 });
    doc.getMap('blocks').set('x', 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(moved).not.toHaveBeenCalled();
    refuse = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posts()).toHaveLength(2);
    expect(cloud.status!().state).toBe('saved');
  });
});
