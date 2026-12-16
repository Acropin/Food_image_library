import sharp from 'sharp';
import { previewWatermark, previewWatermarkWidth } from './preview-watermark';

const sharpInput = { failOn: 'error' as const, limitInputPixels: 50_000_000 };

async function encode(frame: Buffer, limit: number, target: number, overlay?: Buffer) {
  let best: { bytes: Buffer; quality: number } | undefined;
  // Probe full quality first, then bisect the remaining quality levels.
  let low = 0, high = 7, index = 0;
  while (low <= high) {
    const quality = 82 - index * 6;
    const output = sharp(frame);
    if (overlay) output.composite([{ input: overlay, top: 0, left: 0 }]);
    const bytes = await output.webp({ quality, effort: 4 }).toBuffer();
    if (bytes.length <= limit && (!best || (bytes.length <= target
      ? best.bytes.length > target || quality > best.quality
      : bytes.length < best.bytes.length))) best = { bytes, quality };
    if (bytes.length <= target) high = index - 1;
    else low = index + 1;
    index = Math.floor((low + high) / 2);
  }
  if (!best) throw new Error(`Image cannot fit the ${limit / 1024} KiB budget. Try a less detailed photo.`);
  const meta = await sharp(best.bytes).metadata();
  if (meta.exif || meta.xmp || meta.iptc || meta.icc) throw new Error('Unable to strip image metadata.');
  return { ...best, width: meta.width, height: meta.height };
}

export async function buildDashboardPreview(input: Uint8Array) {
  const frame = await sharp(input, sharpInput).rotate().resize(480, 1200, {
    fit: 'inside', withoutEnlargement: true,
  }).png({ compressionLevel: 1 }).toBuffer();
  const { width, height } = await sharp(frame).metadata();
  const stamp = await sharp(previewWatermark()).resize({
    width: previewWatermarkWidth(width, height), height, fit: 'inside',
  }).png({ compressionLevel: 1 }).toBuffer();
  return encode(frame, 65 * 1024, 58 * 1024, stamp);
}

export async function processDashboardImage(input: Uint8Array) {
  const frame = await sharp(input, sharpInput).rotate()
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 1 }).toBuffer();
  const [master, preview] = await Promise.all([
    encode(frame, 200 * 1024, 150 * 1024),
    buildDashboardPreview(frame),
  ]);
  return { master, preview, cleanExif: true };
}
