import { ImageInputError, readLimited } from './dashboard-image-input';

export interface ImageProcessorEnv {
  IMAGE_PROCESSOR_URL?: string;
  IMAGE_PROCESSOR_TOKEN?: string;
}

interface Encoded { bytes: Uint8Array<ArrayBuffer>; width: number; height: number; quality: number }

function decodeOutput(input: unknown, cap: number, edge: number, maxHeight = edge): Encoded {
  const row = input as { base64?: string; width: number; height: number; quality: number } | undefined;
  if (!row?.base64 || !Number.isInteger(row.width) || !Number.isInteger(row.height) ||
      row.width < 1 || row.width > edge || row.height < 1 || row.height > maxHeight ||
      !Number.isInteger(row.quality) || row.quality < 1 || row.quality > 100) {
    throw new ImageInputError('Processor returned invalid image metadata.', 502);
  }
  const bytes = Uint8Array.from(atob(row.base64), (c) => c.charCodeAt(0));
  const marker = new TextDecoder().decode(bytes.subarray(0, 12));
  if (!marker.startsWith('RIFF') || !marker.endsWith('WEBP') || bytes.length > cap) {
    throw new ImageInputError('Processor output failed the WebP size checks.', 502);
  }
  return { bytes, width: row.width, height: row.height, quality: row.quality };
}

export async function requestImageProcessing(env: ImageProcessorEnv, bytes: ArrayBuffer, previewOnly = false) {
  if (!env.IMAGE_PROCESSOR_URL || !env.IMAGE_PROCESSOR_TOKEN) throw new ImageInputError('Image processing is unavailable.', 503);
  try {
    const endpoint = new URL(env.IMAGE_PROCESSOR_URL);
    if (endpoint.protocol !== 'https:') throw new Error('Processor must use HTTPS');
    if (previewOnly) endpoint.searchParams.set('preview', '1');
    const response = await fetch(endpoint, {
      method: 'POST', body: bytes, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + env.IMAGE_PROCESSOR_TOKEN, 'Content-Type': 'application/octet-stream' },
    });
    const data = JSON.parse(new TextDecoder().decode(await readLimited(response.body, 400 * 1024)));
    if (!response.ok) throw new ImageInputError(
      response.status === 422 && typeof data.error === 'string' ? data.error : 'Image processing failed.',
      response.status === 422 ? 422 : 502,
    );
    if (data.cleanExif !== true) throw new Error('Processor did not verify metadata stripping');
    return {
      master: previewOnly ? undefined : decodeOutput(data.master, 200 * 1024, 1200),
      preview: decodeOutput(data.preview, 65 * 1024, 480, 1200),
      cleanExif: true,
    };
  } catch (error) {
    if (error instanceof ImageInputError) throw error;
    throw new ImageInputError('Image processing failed. Please try again.', 502);
  }
}
