/**
 * Remove a layer's background — the shared implementation.
 *
 * This logic used to live inline in `BackgroundRemovalSection.tsx`, which meant
 * the agent had no way to reach it without writing a second copy. A second copy
 * is how the button and the assistant end up producing subtly different results
 * from the same request, so it moved here and the section calls it too.
 *
 * Runs ON DEVICE (package `cutout`, the same model as the video editor). No
 * credits, no upload — the pixels never leave the browser.
 */

import { useProjectStore } from '../stores/project-store';
import { removeBackground, type BackgroundMode } from './background-removal-service';
import type { CutoutArea, ImageLayer, Project } from '../types/project';
import type { Selection } from '../types/selection';

export interface RemoveBackgroundOptions {
  mode?: BackgroundMode;
  backgroundColor?: string;
  blurAmount?: number;
  /** One more area to bring back or take away. The earlier ones stay. */
  area?: CutoutArea;
  onProgress?: (pct: number) => void;
}

export interface RemoveBackgroundResult {
  ok: boolean;
  reason?: string;
  message?: string;
  layerId?: string;
  assetId?: string;
  /** What was kept, and what to look at. */
  found?: string;
  /** What a person should check, in their words; empty when all is well. */
  advice?: string;
}

/** A selection as an area of the layer's own picture, or null when it has none or is inverted. */
export function areaOf(layer: ImageLayer, project: Project, selection: Selection | null, keep: boolean): CutoutArea | null {
  const asset = project.assets[layer.sourceId];
  if (!asset || !selection || selection.inverted || selection.path.length < 3) return null;
  const { x, y, width, height, rotation, scaleX, scaleY } = layer.transform;
  const crop = layer.cropRect ?? { x: 0, y: 0, width: asset.width, height: asset.height };
  const turn = (-rotation * Math.PI) / 180;
  const points = selection.path.map((p) => {
    const dx = p.x - (x + width / 2), dy = p.y - (y + height / 2);
    const u = (dx * Math.cos(turn) - dy * Math.sin(turn)) / (width * scaleX * (layer.flipHorizontal ? -1 : 1)) + 0.5;
    const v = (dx * Math.sin(turn) + dy * Math.cos(turn)) / (height * scaleY * (layer.flipVertical ? -1 : 1)) + 0.5;
    return { x: (crop.x + u * crop.width) / asset.width, y: (crop.y + v * crop.height) / asset.height };
  });
  return { keep, points, feather: selection.feather / Math.min(width, height) };
}

/**
 * Replace `layerId`'s image with a background-removed copy.
 *
 * The new pixels land as a NEW asset and the layer is repointed at it, so the
 * original bytes survive in the project and undo is a plain layer patch rather
 * than an attempt to reverse a destructive pixel edit. A second run on the same
 * layer starts from those original bytes again.
 *
 * Registration + repoint happen in ONE transaction: undo must not leave the
 * cut-out asset orphaned in the Assets panel.
 */
export async function removeLayerBackground(
  layerId: string,
  opts: RemoveBackgroundOptions = {},
): Promise<RemoveBackgroundResult> {
  const project = useProjectStore.getState().project;
  if (!project) return { ok: false, reason: 'no_project', message: 'No image project is open.' };

  const layer = project.layers[layerId] as ImageLayer | undefined;
  if (!layer) return { ok: false, reason: 'layer_not_found', message: `No layer with id ${layerId}` };
  if (layer.type !== 'image') {
    return {
      ok: false,
      reason: 'wrong_layer_type',
      message: `Background removal needs an IMAGE layer; "${layer.name}" is a ${layer.type} layer.`,
    };
  }

  const shown = project.assets[layer.sourceId];
  const before = shown?.cutout && project.assets[shown.cutout.of]?.dataUrl ? shown.cutout : undefined;
  if (opts.area && !before) {
    return { ok: false, reason: 'no_cutout', message: 'Remove the background first, then choose an area to keep or remove.' };
  }
  const asset = before ? project.assets[before.of] : shown;
  const look = {
    mode: opts.mode ?? before?.mode ?? 'transparent',
    backgroundColor: opts.backgroundColor ?? before?.backgroundColor,
    blurAmount: opts.blurAmount ?? before?.blurAmount,
    // The same area again takes the earlier one's place.
    areas: [...(before?.areas ?? []).filter((a) => JSON.stringify(a.points) !== JSON.stringify(opts.area?.points)), ...(opts.area ? [opts.area] : [])],
  };
  const source = asset?.dataUrl || asset?.thumbnailUrl;
  if (!source) {
    return { ok: false, reason: 'no_pixels', message: 'That layer has no image data to process.' };
  }

  let resultDataUrl: string, found: string, advice: string;
  try {
    // The heavy part, deliberately OUTSIDE the transaction: a transaction must
    // stay synchronous to commit as one atomic step, and model inference has no
    // business inside an undo entry.
    ({ png: resultDataUrl, found, advice } = await removeBackground(source, look, opts.onProgress));
  } catch (e: any) {
    return {
      ok: false,
      reason: 'processing_failed',
      message: e?.message ? `Background removal failed: ${e.message}` : 'Background removal failed.',
    };
  }

  const newAssetId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  useProjectStore.getState().runTransaction(`Remove background — ${layer.name}`, () => {
    useProjectStore.getState().addAsset({
      id: newAssetId,
      name: `${asset.name} (no bg)`,
      type: 'image',
      mimeType: 'image/png',
      size: resultDataUrl.length,
      width: asset.width,
      height: asset.height,
      thumbnailUrl: resultDataUrl,
      dataUrl: resultDataUrl,
      cutout: { of: asset.id, ...look },
    });
    useProjectStore.getState().updateLayer<ImageLayer>(layerId, { sourceId: newAssetId });
  });

  return { ok: true, layerId, assetId: newAssetId, found, advice };
}
