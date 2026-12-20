// Only this route always returns a public, watermarked WebP. Legacy URLs
// can return an owner's master and must retain normal session handling.
export function publicPreviewPath(src: string) {
  const path = src.split('?', 1)[0];
  return /^\/api\/images\/preview\/[a-f0-9]{20}\/[a-zA-Z0-9_-]+\.webp$/.test(path) ? path : undefined;
}

// Share a concurrent grid/modal read. Leave expiry and revalidation to the
// HTTP cache so no JS cache can extend the lifetime of a withdrawn image.
const loading = new Map<string, Promise<Blob>>();
export function loadPreview(path: string): Promise<Blob> {
  const existing = loading.get(path);
  if (existing) return existing;
  const request = fetch(path, { credentials: 'omit', mode: 'same-origin', redirect: 'error' })
    .then(response => {
      if (!response.ok || response.headers.get('X-Acropin-Watermarked') !== '1' ||
          response.headers.get('Content-Type')?.split(';')[0] !== 'image/webp') {
        throw new Error('Preview unavailable');
      }
      return response.blob();
    }).finally(() => loading.delete(path));
  loading.set(path, request);
  return request;
}
