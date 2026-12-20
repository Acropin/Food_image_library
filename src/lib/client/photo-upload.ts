import { apiFetch } from './api';

import { PHOTO_LIMIT_BYTES, PHOTO_LIMIT_MESSAGE } from '../images/photo-limit';

export type ContributionLicense = '' | 'CC0' | 'CC-BY-4.0' | 'CUSTOMER_PRIVATE';

// The library administrator can open the restaurant screen, but the Worker
// only accepts private licenses for a restaurant customer session.
export function uploadRights(
  admin: boolean, provider: 'google' | 'github' | undefined, allowPublicUse: boolean, selected: ContributionLicense,
) {
  const customer = !admin && provider === 'google';
  const privatePhoto = customer && !allowPublicUse;
  const license: ContributionLicense = privatePhoto ? 'CUSTOMER_PRIVATE'
    : selected === 'CUSTOMER_PRIVATE' ? '' : selected;
  return { customer, privatePhoto, license };
}

export class PhotoSignInRequired extends Error {}

export function photoError(file: File): string | undefined {
  if (file.size > PHOTO_LIMIT_BYTES) return PHOTO_LIMIT_MESSAGE;
  if (!file.size) return 'Choose a non-empty photo.';
  if (!file.type.startsWith('image/')) return 'Choose a supported image file.';
}

// Detach the upload from the OS file handle. A replaced or unavailable file
// can otherwise fail during multipart streaming with only "Failed to fetch".
async function readPhoto(file: File): Promise<File> {
  const error = photoError(file);
  if (error) throw new Error(error);
  try {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size) throw new Error();
    return new File([bytes], file.name, { type: file.type, lastModified: file.lastModified });
  } catch {
    throw new Error('Could not read this photo. Move it from Downloads to Pictures, then select it again.');
  }
}

// Do not automatically retry a POST. A lost response may still mean the photo was saved.
export async function submitPhoto(path: '/api/images/upload' | '/api/images/process-url', init: RequestInit) {
  if (init.body instanceof FormData) {
    const image = init.body.get('image');
    if (!(image instanceof File)) throw new Error('Choose a photo first.');
    const form = new FormData();
    for (const [key, value] of init.body) {
      if (key !== 'image') form.append(key, value);
    }
    form.set('image', await readPhoto(image));
    const headers = new Headers(init.headers);
    headers.delete('Content-Type'); // The browser must supply the multipart boundary.
    init = { ...init, body: form, headers };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await apiFetch(path, { ...init, signal: controller.signal });
    const result = await response.json().catch(() => null);
    if (controller.signal.aborted) throw new Error();
    if (!response.ok) {
      if (response.status === 401) throw new PhotoSignInRequired('Your session expired. Sign in again, then reselect your photo.');
      const message = response.status === 413 ? PHOTO_LIMIT_MESSAGE
        : result?.error || (response.status === 403
          ? 'Upload blocked (HTTP 403). Contact the library owner to check upload access.'
          : 'Upload failed (HTTP ' + response.status + ').');
      throw new Error(message);
    }
    if (!result?.asset?.id) throw new Error('Upload was not confirmed. Check your library before retrying.');
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Upload timed out. Check your library before retrying.');
    if (error instanceof TypeError) {
      throw new Error('The upload connection was interrupted. Check your connection and library before retrying.');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
