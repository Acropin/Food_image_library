import { toUniversalFoodName } from '../src/lib/images/universal-naming';
import type { DashboardAsset as ImageAsset } from './dashboard-assets';
import { versionPath, type ImageCacheEnv } from './dashboard-image-cache';
import { publicAssetSql, readRows } from './dashboard-catalog';

export interface DashboardLibraryAccess {
  ownerId?: string;
  createImageUrl: (asset: ImageAsset) => Promise<string>;
}

export async function lookupDashboardImages(
  request: Request,
  env: ImageCacheEnv,
  access?: DashboardLibraryAccess,
) {
  const db = env.DB;
  const url = new URL(request.url);
  const cc0 = url.searchParams.get('license') === 'cc0';
  const licenseFilter = cc0 ? " AND lower(json_extract(data, '$.licenseType')) IN ('cc0', 'cc0-1.0') AND coalesce(json_extract(data, '$.requiredAttribution'), '') = ''" : '';
  const ownerAssets = access?.ownerId
    ? " OR (json_extract(data, '$.approvalStatus') = 'approved' AND json_extract(data, '$.visibility') = 'private' AND json_extract(data, '$.contributorId') = ?)"
    : '';
  const publicAssets = `deleting = 0 AND ((${publicAssetSql})${ownerAssets})${licenseFilter}`;
  const ownershipBindings = access?.ownerId ? [access.ownerId] : [];
  const width = Number(url.searchParams.get('w') ?? '480');
  const format = url.searchParams.get('format') ?? 'webp';
  if (width !== 480 || format !== 'webp') {
    return Response.json({ error: 'Choose w=480 and format=webp.' }, { status: 400 });
  }
  const present = async (asset: ImageAsset) => {
    const imageUrl = access
      ? await access.createImageUrl(asset)
      : new URL(asset.preview480Key ? versionPath(asset) : '/api/images/' + asset.storageKey, url.origin).href;
    return {
      id: asset.id, dishName: asset.dishName, slug: asset.universalName, canonicalDishId: asset.canonicalDishId ?? null,
      imageUrl, width, format, license: asset.licenseType, attribution: asset.requiredAttribution ?? null,
    };
  };
  if (request.method === 'POST' && url.pathname.endsWith('/match')) {
    const body = await request.json().catch(() => null) as { dishNames?: unknown[] } | null;
    if (!Array.isArray(body?.dishNames) || !body.dishNames.length || body.dishNames.length > 100 ||
        body.dishNames.some((name) => typeof name !== 'string' || !name.trim() || name.length > 160)) {
      return Response.json({ error: 'Supply 1–100 dish names of up to 160 characters.' }, { status: 400 });
    }
    const names = body.dishNames as string[];
    const slugs = names.map((name) => toUniversalFoodName(name).universalName);
    const assets = await readRows<ImageAsset>(db, `SELECT data FROM (
      SELECT data, row_number() OVER (PARTITION BY universal_name ORDER BY json_extract(data, '$.createdAt') DESC, id) AS rank
      FROM dashboard_assets WHERE ${publicAssets} AND universal_name IN (SELECT value FROM json_each(?))
    ) WHERE rank = 1`, ...ownershipBindings, JSON.stringify(slugs));
    const presented = await Promise.all(assets.map(async (asset) => [asset.universalName, await present(asset)] as const));
    const matches = new Map(presented);
    return Response.json({ matches: names.map((name, i) => ({ dishName: name, asset: matches.get(slugs[i]) ?? null })) });
  }
  if (request.method !== 'GET' || url.pathname.endsWith('/match')) {
    return Response.json({ error: 'Method not allowed.' }, { status: 405 });
  }
  const search = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 160);
  const slug = (url.searchParams.get('slug') ?? '').trim().toLowerCase().slice(0, 160);
  const canonical = (url.searchParams.get('dishId') ?? '').trim().slice(0, 160);
  const offset = Math.min(100_000, Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0)));
  const limit = Math.min(50, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 20)));
  const assets = await readRows<ImageAsset>(db, `SELECT data FROM dashboard_assets WHERE ${publicAssets}
    AND (? = '' OR universal_name = ?) AND (? = '' OR json_extract(data, '$.canonicalDishId') = ?)
    AND (? = '' OR instr(lower(json_extract(data, '$.dishName')), ?) > 0 OR instr(universal_name, ?) > 0)
    ORDER BY json_extract(data, '$.createdAt') DESC, id LIMIT ? OFFSET ?`, ...ownershipBindings, slug, slug, canonical, canonical, search, search, search, limit + 1, offset);
  const presented = await Promise.all(assets.slice(0, limit).map(present));
  return Response.json({ assets: presented, nextOffset: assets.length > limit ? offset + limit : null });
}
