import type { DashboardEnv } from './dashboard';
import { readLimited } from './dashboard-image-input';
import { restaurantMaster } from './dashboard-processor';

const limit = 2_200_000;
const error = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });

export async function portalProxy(request: Request, env: DashboardEnv, subject: string) {
  const url = new URL(request.url);
  if (!env.PHOTO_PORTAL_SECRET || !env.RESTRO_ORIGIN || !/^https:\/\/[a-z0-9.-]+$/.test(env.RESTRO_ORIGIN))
    return error(503, 'Restaurant service unavailable.');
  if (
    !/^\/api\/owner\/photos(?:\/[a-z0-9_-]+(?:\/(requests|checkout|verify|assign|jobs\/[a-f0-9-]+))?)?$/.test(
      url.pathname,
    )
  )
    return error(404, 'Unknown photo operation.');
  if (request.method !== 'GET' && (request.method !== 'POST' || request.headers.get('origin') !== url.origin))
    return error(403, 'Open this page in the Food Library.');
  const headers = new Headers({
    Authorization: 'Bearer ' + env.PHOTO_PORTAL_SECRET,
    'X-Portal-Subject': subject,
  });
  if (request.method === 'POST') headers.set('Content-Type', request.headers.get('content-type') || '');
  const body =
    request.method === 'POST'
      ? await readLimited(request.body, url.pathname.includes('/jobs/') ? limit : 4096)
      : undefined;
  const response = await fetch(env.RESTRO_ORIGIN + url.pathname + url.search, {
    method: request.method,
    headers,
    body,
    redirect: 'error',
  });
  return new Response(response.body, {
    status: response.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
  });
}

// Only send a resized sample to Workers AI.
export async function processRestaurantPhoto(request: Request, env: DashboardEnv) {
  if (!env.PHOTO_AI) return error(503, 'Enhancement is unavailable.');
  try {
    const input = new Blob([await readLimited(request.body, limit)]);
    const info = await env.IMAGES.info(input.stream());
    if (!('width' in info) || !info.width || !info.height || info.width * info.height > 50_000_000)
      return error(422, 'Invalid photo.');
    const result = await restaurantMaster(env.IMAGES, env.PHOTO_AI, input);
    if (result.width !== 960 || result.height !== 960) return error(422, 'Quality check failed.');
    return new Response(result.bytes, {
      headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store' },
    });
  } catch {
    return error(422, 'Could not process this photo.');
  }
}
