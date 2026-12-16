import { PHOTO_LIMIT_BYTES, PHOTO_LIMIT_MESSAGE } from '../src/lib/images/photo-limit';
import { isIP } from 'node:net';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export class ImageInputError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<ArrayBuffer> {
  if (!stream) throw new ImageInputError('Image data is required.', 400);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ImageInputError('Image request exceeds the upload limit.', 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.buffer;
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
      if (Number(response.headers.get('Content-Length')) > PHOTO_LIMIT_BYTES) {
        await reader.cancel();
        throw new ImageInputError(PHOTO_LIMIT_MESSAGE, 413);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > PHOTO_LIMIT_BYTES) {
          await reader.cancel();
          throw new ImageInputError(PHOTO_LIMIT_MESSAGE, 413);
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
