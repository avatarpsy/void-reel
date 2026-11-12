/**
 * img_place_video: the three things it does, and the one link it must refuse.
 *
 * The frame grab needs a real video decoder, so `probeVideo` is stubbed: what
 * is under test is what lands in the project, that it is ONE undo step, and
 * that it survives a save and a reopen — zod strips unknown keys, so a field
 * that loads wrongly disappears without an error.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../services/video-layer', async (orig) => ({
  ...(await orig<typeof import('../services/video-layer')>()),
  probeVideo: vi.fn(async () => ({
    poster: 'data:image/jpeg;base64,AAAA', width: 1080, height: 1920, durationSec: 30.04, framed: true,
  })),
}));

import './mutation-rpc';
import { handleImageRpc } from './rpc';
import { useProjectStore } from '../stores/project-store';
import { useHistoryStore } from '../stores/history-store';
import { useUIStore } from '../stores/ui-store';
import type { ImageLayer } from '../types/project';

const URL_OK = 'https://storage.googleapis.com/voidspace-v1.appspot.com/studio-mirrors/u/by-hash/abc.mp4';

function reset() {
  useHistoryStore.setState({
    undoStack: [], redoStack: [], baseProject: null, maxSize: 50,
    snapshots: [], mergeBarrierAt: 0, evictedCount: 0,
  });
  useProjectStore.setState({
    project: null, selectedLayerIds: [], selectedArtboardId: null,
    copiedLayers: [], copiedStyle: null, isDirty: false,
  });
  useUIStore.setState({ flattenedProjectId: null, editSource: null });
}

async function rpc(msg: Record<string, unknown>): Promise<any> {
  let reply: any = null;
  await handleImageRpc({ requestId: 'r', ...msg }, (p) => { reply = p; });
  return reply;
}

const project = () => useProjectStore.getState().project!;
const depth = () => useHistoryStore.getState().getUndoDepth();

async function deck() {
  await rpc({ type: 'voidspace:img-new-project', width: 1920, height: 1080 });
}

/** A plain picture on the page, the way a still of a film sits on a slide. */
function addPicture(): string {
  const s = useProjectStore.getState();
  s.addAsset({
    id: 'still', name: 'still.jpg', type: 'image', mimeType: 'image/jpeg', size: 10,
    width: 1080, height: 1920, thumbnailUrl: 'data:image/jpeg;base64,BBBB', dataUrl: 'data:image/jpeg;base64,BBBB',
  });
  return useProjectStore.getState().addImageLayer('still', { x: 120, y: 122, width: 470, height: 836 });
}

describe('img-place-video', () => {
  beforeEach(reset);

  it('places a new video with its own frame as the poster, as ONE undo step', async () => {
    await deck();
    const before = depth();
    const r = await rpc({ type: 'voidspace:img-place-video', url: URL_OK, name: 'film.mp4' });
    expect(r.ok).toBe(true);

    const layer = project().layers[r.layerId] as ImageLayer;
    expect(layer.type).toBe('image');
    expect(layer.video).toMatchObject({ url: URL_OK, name: 'film.mp4', autoplay: true, loop: false, muted: false, durationSec: 30.04 });
    expect(project().assets[layer.sourceId]?.dataUrl).toBe('data:image/jpeg;base64,AAAA');
    // Portrait video on a landscape page: fitted inside, aspect kept.
    expect(layer.transform.height).toBeLessThanOrEqual(1080);
    expect(layer.transform.width / layer.transform.height).toBeCloseTo(1080 / 1920, 2);
    expect(depth()).toBe(before + 1);
  });

  it('survives a save and a reopen', async () => {
    await deck();
    const r = await rpc({ type: 'voidspace:img-place-video', url: URL_OK, loop: true });
    const saved = JSON.parse(JSON.stringify(project()));
    reset();
    expect(useProjectStore.getState().loadProject(saved)).toBeTruthy();
    expect((project().layers[r.layerId] as ImageLayer).video).toMatchObject({ url: URL_OK, loop: true });
  });

  it('turns an existing picture into the video, keeping the picture as its poster', async () => {
    await deck();
    const id = addPicture();
    const r = await rpc({ type: 'voidspace:img-place-video', layerId: id, url: URL_OK, name: 'SVM film' });
    expect(r.ok).toBe(true);
    const layer = project().layers[id] as ImageLayer;
    expect(layer.sourceId).toBe('still');
    expect(layer.transform).toMatchObject({ x: 120, y: 122, width: 470, height: 836 });
    expect(layer.video).toMatchObject({ url: URL_OK, name: 'SVM film', autoplay: true, width: 1080, height: 1920 });
  });

  it('changes settings without a url, and remove turns it back into a picture', async () => {
    await deck();
    const id = addPicture();
    await rpc({ type: 'voidspace:img-place-video', layerId: id, url: URL_OK });
    const muted = await rpc({ type: 'voidspace:img-place-video', layerId: id, muted: true, autoplay: false });
    expect(muted.ok).toBe(true);
    expect((project().layers[id] as ImageLayer).video).toMatchObject({ url: URL_OK, muted: true, autoplay: false });

    const gone = await rpc({ type: 'voidspace:img-place-video', layerId: id, remove: true });
    expect(gone.ok).toBe(true);
    const layer = project().layers[id] as ImageLayer;
    expect(layer.video).toBeUndefined();
    expect(layer.sourceId).toBe('still');
  });

  it('refuses a link that only plays in the tab that made it', async () => {
    await deck();
    const r = await rpc({ type: 'voidspace:img-place-video', url: 'blob:https://voidspace.ai/1234' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('bad_url');
  });

  it('refuses to put a video on a layer that is not a picture', async () => {
    await deck();
    const t = await rpc({ type: 'voidspace:img-add-text', text: 'Hello' });
    const r = await rpc({ type: 'voidspace:img-place-video', layerId: t.layerId, url: URL_OK });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_an_image');
  });
});
