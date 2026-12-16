import { createHash } from 'node:crypto';
import type { DashboardAsset } from './dashboard-assets';
import type { ImageRequestAccess } from '../src/lib/server/image-authorization';

export interface ImageCacheEnv {
  DB: D1Database;
  FOOD_ASSETS: R2Bucket;
}

export const LEGACY_CACHE = 'public, max-age=300, stale-while-revalidate=60';
export const BROWSER_CACHE = 'public, max-age=300, stale-while-revalidate=60';
const EDGE_CACHE = 'public, max-age=31536000';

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
export type PreviewAssetIdentity = Pick<DashboardAsset,
  'id' | 'sha256Hash' | 'preview480Key' | 'updatedAt' | 'approvalStatus' | 'visibility'>;

export function previewVersion(asset: PreviewAssetIdentity) {
  return createHash('sha256').update(JSON.stringify([
    asset.sha256Hash, asset.preview480Key, asset.updatedAt, asset.approvalStatus, asset.visibility,
  ])).digest('hex').slice(0, 20);
}
export function versionPath(asset: DashboardAsset) {
  return '/api/images/preview/' + previewVersion(asset) + '/' + encodeURIComponent(asset.id) + '.webp';
}
export function previewCacheTag(assetId: string) {
  return 'food-image-' + encodeURIComponent(assetId);
}

type WorkerCachePurger = {
  purge(options: { tags: string[] }): Promise<{ success: boolean; errors?: unknown[] }>;
};

/**
 * Purges every cached public preview response for one image. Workers Cache
 * invalidation is global and does not require a zone API token or a separate
 * R2 bucket.
 */
export async function purgePreviewCache(ctx: ExecutionContext | undefined, asset: Pick<DashboardAsset, 'id'>) {
  const cache = (ctx as (ExecutionContext & { cache?: WorkerCachePurger }) | undefined)?.cache;
  if (!cache) return;
  const result = await cache.purge({ tags: [previewCacheTag(asset.id)] });
  if (!result.success) {
    throw new Error('Cloudflare Worker image cache purge failed: ' + JSON.stringify(result.errors ?? []));
  }
}

export function previewHeaders(asset: DashboardAsset, versioned: boolean, anonymous: boolean) {
  const headers = new Headers({
    'Content-Type': 'image/webp',
    'X-Acropin-Watermarked': '1',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': anonymous ? versioned ? BROWSER_CACHE : LEGACY_CACHE : 'private, no-store',
    ETag: '"' + previewVersion(asset) + '"',
    Vary: 'Cookie, Authorization',
  });
  if (anonymous) {
    headers.set('Cache-Tag', previewCacheTag(asset.id));
    if (versioned) headers.set('Cloudflare-CDN-Cache-Control', EDGE_CACHE);
  }
  return headers;
}

export function previewResponse(request: Request, response: Response) {
  const headers = new Headers(response.headers);
  const etags = request.headers.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  const notModified = etags?.some((tag) => tag === '*' || tag === headers.get('ETag'));
  return new Response(notModified || request.method === 'HEAD' ? null : response.body, {
    status: notModified ? 304 : response.status,
    headers,
  });
}
