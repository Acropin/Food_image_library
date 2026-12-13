import { isIP } from 'node:net';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const TARGET_BYTES = 150 * 1024;
const MAX_STORED_BYTES = 200 * 1024;

export class ImageInputError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export async function normalizeDashboardImage(images: ImagesBinding, input: ArrayBuffer) {
  if (!input.byteLength || input.byteLength > MAX_UPLOAD_BYTES) {
    throw new ImageInputError('Choose a non-empty image no larger than 20 MiB.', 413);
  }
  const source = new Blob([input]);
  try {
    const info = await images.info(source.stream());
    if (!('width' in info) || info.width < 1 || info.height < 1) throw new Error('Invalid image dimensions');
    let result;
    for (const quality of [80, 72, 64, 56]) {
      const output = await images.input(source.stream()).transform({ width: 1200, height: 1200, fit: 'scale-down' })
        .output({ format: 'image/webp', quality, anim: false });
      const bytes = stripWebpMetadata(await output.response().arrayBuffer());
      if (bytes.byteLength <= MAX_STORED_BYTES && (!result || bytes.byteLength < result.bytes.byteLength)) {
        result = { bytes, quality };
      }
      if (bytes.byteLength <= TARGET_BYTES) break;
    }
    if (!result) throw new ImageInputError('The optimized photo exceeds 200 KiB. Try a less detailed photo.');
    const outputInfo = await images.info(new Blob([result.bytes]).stream());
    if (!('width' in outputInfo) || outputInfo.format !== 'image/webp' ||
        Math.min(outputInfo.width, outputInfo.height) < 1 || Math.max(outputInfo.width, outputInfo.height) > 1200) {
      throw new Error('Invalid encoded image');
    }
    return { ...result, width: outputInfo.width, height: outputInfo.height, metadataStripped: true };
  } catch (error) {
    if (error instanceof ImageInputError) throw error;
    throw new ImageInputError('The image could not be decoded or converted to WebP. Try a valid JPEG, PNG, or WebP.');
  }
}

function stripWebpMetadata(buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const input = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const tag = (offset: number) => String.fromCharCode(...input.subarray(offset, offset + 4));
  if (input.length < 20 || tag(0) !== 'RIFF' || tag(8) !== 'WEBP' || view.getUint32(4, true) !== input.length - 8) {
    throw new Error('Invalid WebP container');
  }
  const clean = new Uint8Array(input.length);
  clean.set(input.subarray(0, 12));
  let written = 12;
  for (let offset = 12; offset < input.length;) {
    if (offset + 8 > input.length) throw new Error('Invalid WebP chunk');
    const size = view.getUint32(offset + 4, true);
    const end = offset + 8 + size + (size % 2);
    if (end > input.length) throw new Error('Invalid WebP chunk length');
    const kind = tag(offset);
    if (!['EXIF', 'XMP ', 'ICCP'].includes(kind)) {
      clean.set(input.subarray(offset, end), written);
      if (kind === 'VP8X' && size === 10) clean[written + 8] &= ~0x2c;
      written += end - offset;
    }
    offset = end;
  }
  new DataView(clean.buffer).setUint32(4, written - 8, true);
  return clean.slice(0, written);
}

function publicImageUrl(input: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(input, base); } catch {
    throw new ImageInputError('Enter a valid public HTTPS image URL.', 400);
  }
  const host = url.hostname.replace(/\.$/u, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      isIP(host.replace(/^\[|\]$/gu, '')) !== 0 || !host.includes('.') ||
      /\.(?:localhost|local|internal|lan|home\.arpa)$/u.test(host)) {
    throw new ImageInputError('Only public HTTPS image hosts are allowed.', 400);
  }
  return url;
}

export async function downloadDashboardImage(input: string, fetchImage: typeof fetch = fetch) {
  const signal = AbortSignal.timeout(12_000);
  let url = publicImageUrl(input);
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await fetchImage(url, { redirect: 'manual', signal, headers: { Accept: 'image/*' } });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get('Location');
        if (!location || hop === 3) throw new ImageInputError('Image URL redirected too many times.', 400);
        url = publicImageUrl(location, url);
        continue;
      }
      const reader = response.body?.getReader();
      if (!reader || !response.ok || !/^image\//i.test(response.headers.get('Content-Type') || '')) {
        await reader?.cancel();
        throw new ImageInputError('The URL did not return an image.', 400);
      }
      if (Number(response.headers.get('Content-Length')) > MAX_UPLOAD_BYTES) {
        await reader.cancel();
        throw new ImageInputError('Remote image exceeds 20 MiB.', 413);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_UPLOAD_BYTES) {
          await reader.cancel();
          throw new ImageInputError('Remote image exceeds 20 MiB.', 413);
        }
        chunks.push(value);
      }
      const result = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result.buffer;
    }
  } catch (error) {
    if (error instanceof ImageInputError) throw error;
    throw new ImageInputError(signal.aborted ? 'Image download timed out.' : 'The image could not be downloaded.', 400);
  }
  throw new ImageInputError('The image could not be downloaded.', 400);
}
