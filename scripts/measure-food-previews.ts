import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { processDashboardImage } from '../src/lib/images/dashboard-preview';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: npx tsx scripts/measure-food-previews.ts PHOTO_DIRECTORY');
const files = (await readdir(directory)).filter((name) => /\.(?:jpe?g|png|webp|avif|tiff?)$/i.test(name)).sort();
let accepted = 0;
let large = 0;
const masters: number[] = [];
const previews: number[] = [];
const rejected: { file: string; reason: string }[] = [];
for (const file of files) {
  const filename = path.join(directory, file);
  const { size } = await stat(filename);
  if (size >= 5 * 1024 * 1024) large++;
  try {
    if (!size || size > 20 * 1024 * 1024) throw new Error('Invalid input size, maximum 20 MiB.');
    const result = await processDashboardImage(await readFile(filename));
    const metadata = await Promise.all([sharp(result.master.bytes).metadata(), sharp(result.preview.bytes).metadata()]);
    if (metadata.some((image) => image.format !== 'webp' || image.exif || image.xmp || image.iptc || image.icc)) {
      throw new Error('Output format or metadata check failed.');
    }
    if (result.master.bytes.length > 200 * 1024 || result.preview.bytes.length > 65 * 1024) {
      throw new Error('Output exceeded the storage cap.');
    }
    accepted++;
    masters.push(result.master.bytes.length);
    previews.push(result.preview.bytes.length);
    console.log(JSON.stringify({ file, inputBytes: size, masterBytes: result.master.bytes.length, previewBytes: result.preview.bytes.length }));
  } catch (error) {
    rejected.push({ file, reason: error instanceof Error ? error.message : String(error) });
  }
}
const stats = (bytes: number[]) => ({
  averageKiB: bytes.length ? Number((bytes.reduce((sum, count) => sum + count, 0) / bytes.length / 1024).toFixed(2)) : null,
  maxKiB: bytes.length ? Number((Math.max(...bytes) / 1024).toFixed(2)) : null,
});
console.log(JSON.stringify({ attempted: files.length, accepted, atLeast5MiB: large,
  master: stats(masters), preview: stats(previews), rejected }, null, 2));
if (files.length < 20 || large < 2 || !accepted) process.exitCode = 1;
