import { beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '../stores/project-store';
import type { ImageLayer } from '../types/project';
import type { Selection } from '../types/selection';
import { removeBackground } from './background-removal-service';
import { areaOf, removeLayerBackground } from './background-removal-apply';

vi.mock('./background-removal-service', () => ({ removeBackground: vi.fn(async () => ({ png: 'data:cut', found: 'Kept: 40%', advice: '' })) }));

const s = () => useProjectStore.getState();
const pick = (path: Array<{ x: number; y: number }>, extra: Partial<Selection> = {}) =>
  ({ path, feather: 0, ...extra }) as Selection;
let id: string;
const layer = () => s().project!.layers[id] as ImageLayer;

beforeEach(() => {
  vi.mocked(removeBackground).mockClear();
  s().createProject('p', { width: 1000, height: 1000 });
  s().addAsset({ id: 'whole', name: 'watch', type: 'image', mimeType: 'image/png', size: 1, width: 400, height: 200, thumbnailUrl: '', dataUrl: 'data:whole' });
  id = s().addImageLayer('whole');
  s().updateLayerTransform(id, { x: 100, y: 100, width: 400, height: 200, rotation: 0, scaleX: 1, scaleY: 1 });
});

it('finds the selected area in the picture when the layer is turned, flipped and cropped', () => {
  const at = (keep = true) => areaOf(layer(), s().project!, pick([{ x: 200, y: 150 }, { x: 300, y: 150 }, { x: 300, y: 250 }]), keep)!;
  expect(at().points[0]).toEqual({ x: 0.25, y: 0.25 });
  s().updateLayer<ImageLayer>(id, { flipHorizontal: true });
  expect(at().points[0].x).toBeCloseTo(0.75);
  s().updateLayer<ImageLayer>(id, { flipHorizontal: false, cropRect: { x: 200, y: 0, width: 200, height: 200 } });
  expect(at().points[0].x).toBeCloseTo(0.625);
  s().updateLayer<ImageLayer>(id, { cropRect: null });
  s().updateLayerTransform(id, { rotation: 180 });
  expect(at().points[0]).toEqual({ x: expect.closeTo(0.75), y: expect.closeTo(0.75) });
  expect(areaOf(layer(), s().project!, pick([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }], { inverted: true }), true)).toBeNull();
});

it('adds an area to the cutout, always from the whole picture, one undo step each', async () => {
  const area = { keep: true, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }], feather: 0 };
  expect((await removeLayerBackground(id, { area })).reason).toBe('no_cutout');
  expect((await removeLayerBackground(id, { mode: 'color', backgroundColor: '#fff000' })).ok).toBe(true);
  const first = layer().sourceId;
  expect((await removeLayerBackground(id, { area })).ok).toBe(true);
  expect(vi.mocked(removeBackground).mock.calls[1].slice(0, 2)).toEqual(['data:whole', { mode: 'color', backgroundColor: '#fff000', blurAmount: undefined, areas: [area] }]);
  expect((await removeLayerBackground(id, { area: { ...area, keep: false } })).ok).toBe(true);
  expect(vi.mocked(removeBackground).mock.calls[2][1].areas).toEqual([{ ...area, keep: false }]);
  s().undo();
  s().undo();
  expect(layer().sourceId).toBe(first);
  s().undo();
  expect(layer().sourceId).toBe('whole');
});

it('remembers the one picture a selection was drawn over, and forgets it when that is no longer clear', () => {
  s().selectLayer(id);
  s().deselectToDraw();
  expect([s().selectedLayerIds, s().drawnOver]).toEqual([[], id]);
  s().deselectToDraw();
  expect(s().drawnOver).toBe(id);
  s().deselectAllLayers();
  s().deselectToDraw();
  expect(s().drawnOver).toBeNull();
  const other = s().addImageLayer('whole');
  s().selectLayer(id);
  s().deselectToDraw();
  s().selectLayer(other);
  expect(s().drawnOver).toBeNull();
  s().selectLayers([id, other]);
  s().deselectToDraw();
  expect(s().drawnOver).toBeNull();
});
