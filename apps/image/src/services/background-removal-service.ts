import { cutOutPicture } from '@openreel/cutout';
import { paintCutout } from '@openreel/core/video/cutout-paint';

export type BackgroundMode = 'transparent' | 'color' | 'blur';

export interface BackgroundRemovalOptions {
  mode: BackgroundMode;
  backgroundColor?: string;
  /** Pixels at a picture whose shorter side is 1080. */
  blurAmount?: number;
}

export const DEFAULT_OPTIONS: BackgroundRemovalOptions = {
  mode: 'transparent',
  backgroundColor: '#ffffff',
  blurAmount: 15,
};

/** The model is served once, with the video editor. */
const MODEL_BASE = '/studio/';

/** The picture without its background, as a PNG data URL. */
export async function removeBackground(
  source: string,
  { mode, backgroundColor, blurAmount }: BackgroundRemovalOptions,
  onProgress?: (progress: number) => void,
): Promise<string> {
  const picture = await createImageBitmap(await (await fetch(source)).blob());
  const { matte } = await cutOutPicture(MODEL_BASE, await createImageBitmap(picture), {
    onProgress: (step, done) => onProgress?.(step === 'download' ? done * 10 : step === 'prepare' ? 12 : 15 + done * 75),
  });
  const mask = await createImageBitmap(matte);
  onProgress?.(90);
  const canvas = paintCutout(picture, mask, {
    mode,
    backgroundColor: backgroundColor ?? DEFAULT_OPTIONS.backgroundColor,
    blurAmount: blurAmount ?? DEFAULT_OPTIONS.blurAmount,
  });
  picture.close();
  mask.close();
  const png = await canvas.convertToBlob({ type: 'image/png' });
  onProgress?.(100);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(png);
  });
}
