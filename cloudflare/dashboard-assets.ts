import type { ImageAsset, AssetApprovalStatus } from '../src/lib/images/types';

export type DashboardAsset = ImageAsset & { visibility?: 'public' | 'private' };
const catalogKey = 'app-data/catalog.json';
const decode = (row: { data: string } | null) => row ? JSON.parse(row.data) as DashboardAsset : undefined;

async function oldCatalog(db: D1Database) {
  const row = await db.prepare('SELECT value_json FROM app_kv WHERE key = ?').bind(catalogKey).first<{ value_json: string }>();
  return row ? JSON.parse(row.value_json) as DashboardAsset[] : [];
}
function missingTable(error: unknown) { return String(error).includes('no such table'); }

export async function listAssets(db: D1Database): Promise<DashboardAsset[]> {
  try {
    const { results } = await db.prepare(`SELECT data FROM dashboard_assets
      WHERE deleting = 0 ORDER BY json_extract(data, '$.createdAt') DESC, rowid DESC`).all<{ data: string }>();
    return results.map((row) => decode(row)!);
  } catch (error) {
    if (!missingTable(error)) throw error;
    return oldCatalog(db);
  }
}

export async function findAsset(db: D1Database, key: string, pathname: string): Promise<DashboardAsset | undefined> {
  try {
    return decode(await db.prepare(`SELECT data FROM dashboard_assets
      WHERE deleting = 0 AND (storage_key = ? OR public_url = ?) LIMIT 1`).bind(key, pathname).first<{ data: string }>());
  } catch (error) {
    if (!missingTable(error)) throw error;
    return (await oldCatalog(db)).find((asset) => asset.storageKey === key || asset.publicUrl === pathname);
  }
}

export async function assetById(db: D1Database, id: string) {
  return decode(await db.prepare('SELECT data FROM dashboard_assets WHERE id = ? AND deleting = 0')
    .bind(id).first<{ data: string }>());
}

export async function changeAssetStatus(db: D1Database, id: string, status: AssetApprovalStatus, reason?: string,
  visibility?: 'public' | 'private', beforeChange?: (asset: DashboardAsset) => Promise<unknown>) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const previous = await assetById(db, id);
    if (!previous) return undefined;
    await beforeChange?.(previous);
    const oldTime = Date.parse(previous.updatedAt);
    const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(oldTime) ? oldTime + 1 : 0)).toISOString();
    const current = decode(await db.prepare(`UPDATE dashboard_assets
      SET data = json_patch(data, ?), ever_published = max(ever_published, ?)
      WHERE id = ? AND updated_at IS ? AND deleting = 0 RETURNING data`).bind(JSON.stringify({
      approvalStatus: status, rejectionReason: reason ?? null, visibility, updatedAt,
    }), Number(status === 'approved'), id, previous.updatedAt ?? null).first<{ data: string }>());
    if (current) return { previous, current };
  }
  throw new Error('The image status changed concurrently. Retry the review decision.');
}

export async function setAssetPreview(db: D1Database, id: string, source: string, key: string, size: number) {
  const result = await db.prepare(`UPDATE dashboard_assets SET data = json_set(data,
     '$.preview480Key', ?, '$.preview480ByteSize', ?) WHERE id = ? AND storage_key = ? AND deleting = 0`)
    .bind(key, size, id, source).run();
  return result.meta.changes === 1;
}

export async function saveAsset(db: D1Database, asset: DashboardAsset) {
  const result = await db.prepare(`INSERT INTO dashboard_assets(id, data, hash_claim, ever_published)
     VALUES (?, ?, ?, ?) ON CONFLICT(hash_claim) DO NOTHING`)
    .bind(asset.id, JSON.stringify(asset), asset.sha256Hash, Number(asset.approvalStatus === 'approved')).run();
  return result.meta.changes === 1;
}

const unreferenced = `NOT EXISTS (SELECT 1 FROM app_kv, json_each(value_json) menu,
  json_each(menu.value, '$.items') item WHERE app_kv.key = 'app-data/restaurants.json'
  AND json_extract(item.value, '$.imageAssignment.imageAssetId') = dashboard_assets.id)`;

export async function claimAssetDeletion(db: D1Database, id: string, retention?: { status: string; updatedAt: string }) {
  const condition = retention
    ? ` AND ever_published = 0 AND status = ? AND updated_at = ? AND ${unreferenced}` : '';
  return decode(await db.prepare(`UPDATE dashboard_assets SET deleting = 1 WHERE id = ?${condition} RETURNING data`)
    .bind(id, ...(retention ? [retention.status, retention.updatedAt] : [])).first<{ data: string }>());
}

export async function finishAssetDeletion(db: D1Database, bucket: R2Bucket, asset: DashboardAsset) {
  await bucket.delete([asset.storageKey, ...(asset.preview480Key ? [asset.preview480Key] : [])]);
  await db.prepare('DELETE FROM dashboard_assets WHERE id = ? AND deleting = 1').bind(asset.id).run();
}

export async function protectMenuAsset(db: D1Database, id: string) {
  const result = await db.prepare('UPDATE dashboard_assets SET ever_published = 1 WHERE id = ? AND deleting = 0').bind(id).run();
  return result.meta.changes === 1;
}

export async function expiredAssets(db: D1Database, rejectedDays: number, pendingDays: number) {
  const cutoff = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  return (await db.prepare(`SELECT id, status, updated_at AS updatedAt FROM dashboard_assets
    WHERE ever_published = 0 AND ${unreferenced} AND (
      (status = 'rejected' AND updated_at < ?) OR (status = 'pending_review' AND updated_at < ?)) LIMIT 50`)
    .bind(cutoff(rejectedDays), cutoff(pendingDays)).all<{ id: string; status: string; updatedAt: string }>()).results;
}
