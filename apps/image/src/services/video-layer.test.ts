import { describe, it, expect } from 'vitest';
import { layerVideo, isDurableVideoUrl, videoBox, formatClock, isVideoFile } from './video-layer';
import type { Layer } from '../types/project';

const picture = (video?: unknown): Layer => ({
  id: 'L', type: 'image', name: 'x', visible: true, sourceId: 'a', cropRect: null,
  transform: { x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1 },
  ...(video !== undefined ? { video } : {}),
} as unknown as Layer);

describe('layerVideo', () => {
  it('returns the video of a picture that has one', () => {
    expect(layerVideo(picture({ url: 'https://x/v.mp4' }))?.url).toBe('https://x/v.mp4');
  });
  it('is null for a plain picture, an empty url, and other layer types', () => {
    expect(layerVideo(picture())).toBeNull();
    expect(layerVideo(picture({ url: '' }))).toBeNull();
    expect(layerVideo({ id: 'T', type: 'text' } as unknown as Layer)).toBeNull();
    expect(layerVideo(null)).toBeNull();
  });
});

describe('isDurableVideoUrl', () => {
  it('keeps https links and refuses links that die with the tab', () => {
    expect(isDurableVideoUrl('https://storage.googleapis.com/b/v.mp4')).toBe(true);
    expect(isDurableVideoUrl('blob:https://voidspace.ai/1')).toBe(false);
    expect(isDurableVideoUrl('data:video/mp4;base64,AAAA')).toBe(false);
    expect(isDurableVideoUrl('http://insecure/v.mp4')).toBe(false);
  });
});

describe('videoBox', () => {
  const page = { size: { width: 1920, height: 1080 } };
  it('fits a portrait video inside a landscape page, aspect kept, centred', () => {
    const b = videoBox(page, { width: 1080, height: 1920 });
    expect(b.height).toBeLessThanOrEqual(1080 * 0.8 + 1);
    expect(b.width / b.height).toBeCloseTo(1080 / 1920, 2);
    expect(b.x + b.width / 2).toBeCloseTo(960, 0);
  });
  it('never enlarges a small video', () => {
    expect(videoBox(page, { width: 320, height: 180 })).toMatchObject({ width: 320, height: 180 });
  });
  it('centres on the drop point when given one', () => {
    const b = videoBox(page, { width: 320, height: 180 }, { x: 400, y: 300 });
    expect(b).toMatchObject({ x: 240, y: 210 });
  });
});

describe('formatClock', () => {
  it('reads as minutes and seconds', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(7.9)).toBe('0:07');
    expect(formatClock(30.04)).toBe('0:30');
    expect(formatClock(125)).toBe('2:05');
    expect(formatClock(Number.NaN)).toBe('0:00');
  });
});

describe('isVideoFile', () => {
  it('knows a video by its type or, when the type is missing, its name', () => {
    expect(isVideoFile(new File([''], 'a.mp4', { type: 'video/mp4' }))).toBe(true);
    expect(isVideoFile(new File([''], 'clip.MOV', { type: '' }))).toBe(true);
    expect(isVideoFile(new File([''], 'photo.jpg', { type: 'image/jpeg' }))).toBe(false);
  });
});
