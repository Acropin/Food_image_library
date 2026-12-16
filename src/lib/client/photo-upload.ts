import { apiFetch } from './api';

import { PHOTO_LIMIT_BYTES, PHOTO_LIMIT_MESSAGE } from '../images/photo-limit';

export function photoError(file: File): string | undefined {
  if (file.size > PHOTO_LIMIT_BYTES) return PHOTO_LIMIT_MESSAGE;
  if (!file.size) return 'Choose a non-empty photo.';
  if (!file.type.startsWith('image/')) return 'Choose a supported image file.';
}

// Do not automatically retry a POST. A lost response may still mean the photo was saved.
export async function submitPhoto(path: '/api/images/upload' | '/api/images/process-url', init: RequestInit) {
  if (init.body instanceof FormData) {
    const image = init.body.get('image');
    if (!(image instanceof File)) throw new Error('Choose a photo first.');
    const error = photoError(image);
    if (error) throw new Error(error);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await apiFetch(path, { ...init, signal: controller.signal });
    const result = await response.json().catch(() => null);
    if (controller.signal.aborted) throw new Error();
    if (!response.ok) {
      const message = response.status === 401 ? 'Sign in again to submit your photo.'
        : response.status === 413 ? PHOTO_LIMIT_MESSAGE
        : result?.error || 'Upload failed (HTTP ' + response.status + ').';
      throw new Error(message);
    }
    if (!result?.asset?.id) throw new Error('Upload was not confirmed. Check your library before retrying.');
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Upload timed out. Check your library before retrying.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
