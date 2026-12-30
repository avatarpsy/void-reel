import { MODEL, cutOutPicture, cutoutIsHere, holeInWords, partsInWords, type Cutout } from '@openreel/cutout';
import { paintCutout } from '@openreel/core/video/cutout-paint';
import { MASK_DEFAULTS, type MaskParams } from '@openreel/core/video/picture-effects';
import type { CutoutArea } from '../types/project';

export type BackgroundMode = 'transparent' | 'color' | 'blur';

export interface BackgroundRemovalOptions {
  mode: BackgroundMode;
  backgroundColor?: string;
  /** Pixels at a picture whose shorter side is 1080. */
  blurAmount?: number;
  areas?: CutoutArea[];
}

export const DEFAULT_OPTIONS: BackgroundRemovalOptions = {
  mode: 'transparent',
  backgroundColor: '#ffffff',
  blurAmount: 15,
};

/** The model is served once, with the video editor. */
const MODEL_BASE = '/studio/';

/** What the first run costs this device, or nothing once it has the model. */
export const firstUse = async (): Promise<string> =>
  (await cutoutIsHere(MODEL_BASE)) ? '' : `The first use downloads ${MODEL.firstUse}, once per device.`;

/** The last few, so changing an area does not run the model again. */
const cuts = new Map<string, Cutout>();

const maskOf = ({ keep, points, feather }: CutoutArea): MaskParams =>
  ({ ...MASK_DEFAULTS, shape: 'polygon', width: 1, height: 1, points, feather, keep, inverted: !keep });

const within = (p: { x: number; y: number }, points: CutoutArea['points']) => {
  let inside = false;
  points.forEach((a, i) => {
    const b = points[(i || points.length) - 1];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  });
  return inside;
};

/** The picture without its background, as a PNG data URL, and what was kept in words. */
export async function removeBackground(
  source: string,
  { mode, backgroundColor, blurAmount, areas = [] }: BackgroundRemovalOptions,
  onProgress?: (progress: number) => void,
): Promise<{ png: string; found: string; advice: string }> {
  const picture = await createImageBitmap(await (await fetch(source)).blob());
  const cut = cuts.get(source) ?? await cutOutPicture(MODEL_BASE, await createImageBitmap(picture), {
    onProgress: (step, done) => onProgress?.(step === 'download' ? done * 10 : step === 'prepare' ? 12 : 15 + done * 75),
  });
  cuts.set(source, cut);
  if (cuts.size > 4) cuts.delete(cuts.keys().next().value!);
  const mask = await createImageBitmap(cut.matte);
  onProgress?.(90);
  const canvas = paintCutout(picture, mask, {
    mode,
    backgroundColor: backgroundColor ?? DEFAULT_OPTIONS.backgroundColor,
    blurAmount: blurAmount ?? DEFAULT_OPTIONS.blurAmount,
  }, areas.map(maskOf));
  picture.close();
  mask.close();
  const png = await canvas.convertToBlob({ type: 'image/png' });
  onProgress?.(100);
  const [sight] = cut.seen;
  const hole = sight.holes.find((h) => !areas.some((a) => within(h, a.points)));
  const advice = hole ? 'There is a see-through gap inside the subject. If it should be solid, draw around it and press Keep selected area.' : '';
  const found = [`Kept: ${Math.round(cut.kept * 100)}% of the picture, ${partsInWords(sight)}.`, ...(areas.length ? [`Areas changed by hand after that: ${areas.length}.`] : []), ...(hole ? [holeInWords(hole)] : [])].join(' ');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ png: reader.result as string, found, advice });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(png);
  });
}
