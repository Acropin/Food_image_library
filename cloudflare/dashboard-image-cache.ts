import { createHash } from 'node:crypto';
import type { DashboardAsset } from './dashboard-assets';
import type { ImageRequestAccess } from '../src/lib/server/image-authorization';

export interface ImageCacheEnv {
  DB: D1Database;
  FOOD_ASSETS: R2Bucket;
  PUBLIC_PREVIEWS?: R2Bucket;
  PUBLIC_PREVIEW_ORIGIN?: string;
  IMAGE_PUBLIC_ORIGIN?: string;
  IMAGE_CACHE_ZONE_ID?: string;
  IMAGE_CACHE_PURGE_TOKEN?: string;
}

export const LEGACY_CACHE = 'public, max-age=300, stale-while-revalidate=60';
// Public previews use content-versioned immutable R2 keys. Long browser and
// edge caching removes repeat Worker/D1/Images work; revocation purges the URL.
export const BROWSER_CACHE = 'public, max-age=31536000, immutable';
const CDN_CACHE = 'public, max-age=86400';

export function isPublicImage(asset: Pick<DashboardAsset, 'approvalStatus' | 'visibility'>) {
  return asset.approvalStatus === 'approved' && (asset.visibility ?? 'public') === 'public';
}
export function canReadImage(asset: DashboardAsset, access?: ImageRequestAccess) {
  return isPublicImage(asset) || access?.role === 'admin' ||
    (access?.role === 'contributor' && asset.contributorId === access.profile.id);
}
export function isAnonymousImageRequest(request: Request) {
  return !request.headers.has('Cookie') && !request.headers.has('Authorization');
}
export function edgeCache(): Cache | undefined {
  return (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
}
export type PreviewAssetIdentity = Pick<DashboardAsset,
  'id' | 'sha256Hash' | 'preview480Key' | 'updatedAt' | 'approvalStatus' | 'visibility' | 'publicPreviewVersion'>;

export function previewVersion(asset: PreviewAssetIdentity) {
  return createHash('sha256').update(JSON.stringify([
    asset.sha256Hash, asset.preview480Key, asset.updatedAt, asset.approvalStatus, asset.visibility,
  ])).digest('hex').slice(0, 20);
}
export function versionPath(asset: DashboardAsset) {
  return '/api/images/preview/' + previewVersion(asset) + '/' + encodeURIComponent(asset.id) + '.webp';
}

function mirrorSettings(env: ImageCacheEnv) {
  if (!env.PUBLIC_PREVIEWS || !env.PUBLIC_PREVIEW_ORIGIN || !env.IMAGE_CACHE_ZONE_ID || !env.IMAGE_CACHE_PURGE_TOKEN) return undefined;
  const origin = new URL(env.PUBLIC_PREVIEW_ORIGIN);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('PUBLIC_PREVIEW_ORIGIN must be an HTTPS origin.');
  }
  return { bucket: env.PUBLIC_PREVIEWS, origin: origin.origin };
}
function mirrorKey(asset: PreviewAssetIdentity) {
  return 'previews/' + previewVersion(asset) + '/' + encodeURIComponent(asset.id) + '.webp';
}
export function mirrorUrl(env: ImageCacheEnv, asset: PreviewAssetIdentity) {
  const mirror = mirrorSettings(env);
  if (!mirror || !isPublicImage(asset) || asset.publicPreviewVersion !== previewVersion(asset)) return undefined;
  return new URL('/' + mirrorKey(asset), mirror.origin).href;
}

export async function publishPreview(env: ImageCacheEnv, asset: DashboardAsset, getCurrent: () => Promise<DashboardAsset | undefined>) {
  const mirror = mirrorSettings(env);
  if (!mirror || !asset.preview480Key || !isPublicImage(asset)) return;
  if (asset.publicPreviewVersion === previewVersion(asset)) return;
  const key = mirrorKey(asset);
  const stillCurrent = async () => {
    const current = await getCurrent();
    return current && isPublicImage(current) && previewVersion(current) === previewVersion(asset);
  };
  const preview = await env.FOOD_ASSETS.get(asset.preview480Key);
  if (!preview || !await stillCurrent()) return;
  await mirror.bucket.put(key, preview.body, { httpMetadata: { contentType: 'image/webp', cacheControl: BROWSER_CACHE } });
  if (!await stillCurrent()) {
    await mirror.bucket.delete(key);
    return;
  }

  // Mark the immutable CDN copy only after the R2 write succeeds and the
  // D1 record is still the same approved/public version. Readers can then
  // return the R2 URL directly without an R2 HEAD or a Worker redirect.
  const marked = await env.DB.prepare(`UPDATE dashboard_assets
    SET data = json_set(data, '$.publicPreviewVersion', ?)
    WHERE id = ? AND deleting = 0 AND status = 'approved'
      AND coalesce(visibility, 'public') = 'public' AND updated_at = ?`)
    .bind(previewVersion(asset), asset.id, asset.updatedAt).run();
  if (marked.meta.changes !== 1) await mirror.bucket.delete(key);
}

interface Purge { version_url: string; legacy_url: string; mirror_url: string | null; mirror_key: string | null }

export async function queuePreviewPurge(env: ImageCacheEnv, sourceOrigin: string, asset: DashboardAsset) {
  if (!isPublicImage(asset)) return;
  const origin = env.IMAGE_PUBLIC_ORIGIN || sourceOrigin;
  const versionUrl = new URL(versionPath(asset), origin).href;
  const legacyUrl = new URL('/api/images/' + asset.storageKey.split('/').map(encodeURIComponent).join('/'), origin).href;
  const mirror = mirrorUrl(env, asset) ?? null;
  const task = { version_url: versionUrl, legacy_url: legacyUrl, mirror_url: mirror, mirror_key: mirror ? mirrorKey(asset) : null };
  if (env.IMAGE_CACHE_ZONE_ID && env.IMAGE_CACHE_PURGE_TOKEN) {
    await env.DB.prepare(`INSERT OR REPLACE INTO dashboard_preview_purges VALUES (?, ?, ?, ?)`)
      .bind(versionUrl, legacyUrl, mirror, task.mirror_key).run();
  }
  return task;
}

export async function purgePreview(env: ImageCacheEnv, task?: Purge) {
  if (!task) return;
  await edgeCache()?.delete(new Request(task.version_url)).catch(() => undefined);
  if (task.mirror_key) {
    if (!env.PUBLIC_PREVIEWS) throw new Error('Public preview bucket is unavailable.');
    await env.PUBLIC_PREVIEWS.delete(task.mirror_key);
  }
  if (!env.IMAGE_CACHE_ZONE_ID || !env.IMAGE_CACHE_PURGE_TOKEN) return;
  const endpoint = 'https://api.cloudflare.com/client/v4/zones/' + encodeURIComponent(env.IMAGE_CACHE_ZONE_ID) + '/purge_cache';
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { Authorization: 'Bearer ' + env.IMAGE_CACHE_PURGE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [task.version_url, task.legacy_url, ...(task.mirror_url ? [task.mirror_url] : [])] }),
  });
  const result = await response.json().catch(() => null) as { success?: boolean } | null;
  if (!response.ok || !result?.success) throw new Error('Global image cache purge failed; queued for retry.');
  await env.DB.prepare('DELETE FROM dashboard_preview_purges WHERE version_url = ?').bind(task.version_url).run();
}

export async function retryPreviewPurges(env: ImageCacheEnv) {
  if (!env.IMAGE_CACHE_ZONE_ID || !env.IMAGE_CACHE_PURGE_TOKEN) return;
  const { results } = await env.DB.prepare('SELECT * FROM dashboard_preview_purges LIMIT 25').all<Purge>();
  for (const task of results) {
    try { await purgePreview(env, task); } catch { console.error('Global preview purge deferred'); }
  }
}

export function previewHeaders(asset: DashboardAsset, versioned: boolean, anonymous: boolean) {
  const headers = new Headers({
    'Content-Type': 'image/webp', 'X-Acropin-Watermarked': '1', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': anonymous ? versioned ? BROWSER_CACHE : LEGACY_CACHE : 'private, no-store',
    ETag: '"' + previewVersion(asset) + '"', Vary: 'Cookie, Authorization',
  });
  if (versioned && anonymous) headers.set('CDN-Cache-Control', CDN_CACHE);
  return headers;
}
export function previewResponse(request: Request, response: Response, hit: boolean) {
  const headers = new Headers(response.headers);
  headers.set('X-Cache', hit ? 'HIT' : 'MISS');
  if (hit) headers.set('Cache-Control', BROWSER_CACHE);
  const etags = request.headers.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  const notModified = etags?.some((tag) => tag === '*' || tag === headers.get('ETag'));
  return new Response(notModified || request.method === 'HEAD' ? null : response.body, {
    status: notModified ? 304 : 200, headers,
  });
}
