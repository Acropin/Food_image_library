import sharp from 'sharp';
import { previewWatermark, previewWatermarkWidth } from './preview-watermark';

const sharpInput = { failOn: 'error' as const, limitInputPixels: 50_000_000 };

async function encode(frame: Buffer, limit: number, target: number, overlay?: Buffer) {
  let best: { bytes: Buffer; quality: number } | undefined;
  for (const quality of [82, 76, 70, 64, 58, 52, 46, 40]) {
    const output = sharp(frame);
    if (overlay) output.composite([{ input: overlay, top: 0, left: 0 }]);
    const bytes = await output.webp({ quality, effort: 4 }).toBuffer();
    if (bytes.length <= limit && (!best || bytes.length < best.bytes.length)) best = { bytes, quality };
    if (bytes.length <= target) break;
  }
  if (!best) throw new Error(`Image cannot fit the ${limit / 1024} KiB budget. Try a less detailed photo.`);
  const meta = await sharp(best.bytes).metadata();
  if (meta.exif || meta.xmp || meta.iptc || meta.icc) throw new Error('Unable to strip image metadata.');
  return { ...best, width: meta.width, height: meta.height };
}

export async function buildDashboardPreview(input: Uint8Array) {
  const frame = await sharp(input, sharpInput).rotate().resize(480, 1200, {
    fit: 'inside', withoutEnlargement: true,
  }).png().toBuffer();
  const { width, height } = await sharp(frame).metadata();
  const stamp = await sharp(previewWatermark()).resize({
    width: previewWatermarkWidth(width, height), height, fit: 'inside',
  }).png().toBuffer();
  return encode(frame, 65 * 1024, 58 * 1024, stamp);
}

export async function processDashboardImage(input: Uint8Array) {
  const frame = await sharp(input, sharpInput).rotate()
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  const master = await encode(frame, 200 * 1024, 150 * 1024);
  const preview = await buildDashboardPreview(input);
  return { master, preview, cleanExif: true };
}
