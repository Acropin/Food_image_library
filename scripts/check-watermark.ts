import sharp from 'sharp';

// The control is solid gray. Require contrasting lettering in the stamp region
// and an unchanged area outside it. A header alone cannot confirm compositing.
export async function hasWatermark(buffer: ArrayBuffer) {
  if (buffer.byteLength > 65 * 1024) return false;
  const image = sharp(buffer, { limitInputPixels: 480 * 160 });
  const meta = await image.metadata();
  if (meta.format !== 'webp' || meta.width !== 480 || meta.height !== 160) return false;
  const pixels = await image.greyscale().raw().toBuffer();
  let light = 0, dark = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (i >= 480 * 100 && Math.abs(pixels[i] - 128) > 12) return false;
    if (i < 480 * 80 && i % 480 < 340) {
      if (pixels[i] > 170) light++;
      if (pixels[i] < 90) dark++;
    }
  }
  return light > 100 && dark > 100;
}
