import type { ImageAsset } from '../src/lib/images/types';

const publicStatus = 'approved';
const publicVisibility = 'public';
export const publicAssetSql = `status = '${publicStatus}' AND visibility = '${publicVisibility}'`;
export const isPublicAsset = (asset: ImageAsset) =>
  asset.approvalStatus === publicStatus && asset.visibility === publicVisibility;

export async function readRows<T>(db: D1Database, sql: string, ...params: (string | number)[]): Promise<T[]> {
  const rows = await db.prepare(sql).bind(...params).all<{ data: string }>();
  return rows.results.map(({ data }) => JSON.parse(data) as T);
}

export async function readAsset(db: D1Database, id: string): Promise<ImageAsset | undefined> {
  return (await readRows<ImageAsset>(db, 'SELECT data FROM dashboard_assets WHERE id = ? AND deleting = 0', id))[0];
}

export async function changeAssetStatus(db: D1Database, id: string, status: string, reason?: string) {
  const row = await db.prepare(`UPDATE dashboard_assets
    SET data = json_set(data, '$.approvalStatus', ?, '$.rejectionReason', ?, '$.updatedAt', ?),
        ever_approved = max(ever_approved, ?)
    WHERE id = ? AND deleting = 0 RETURNING data`)
    .bind(status, reason || null, new Date().toISOString(), Number(status === 'approved'), id).first<{ data: string }>();
  return row ? JSON.parse(row.data) as ImageAsset : undefined;
}

export async function storeAsset(db: D1Database, bucket: R2Bucket, asset: ImageAsset, bytes: Uint8Array<ArrayBuffer>) {
  const dedupeKey = JSON.stringify([asset.contributorId ?? '', asset.sha256Hash, asset.universalName]);
  const duplicateQuery = `SELECT data FROM dashboard_assets WHERE sha256 = ? AND universal_name = ?
    AND coalesce(contributor_id, '') = ? AND deleting = 0 LIMIT 1`;
  const findDuplicate = async () => (await readRows<ImageAsset>(db, duplicateQuery,
    asset.sha256Hash, asset.universalName, asset.contributorId ?? ''))[0];
  const duplicate = await findDuplicate();
  if (duplicate) return { asset: duplicate, duplicate: true };
  await bucket.put(asset.storageKey, bytes, { httpMetadata: { contentType: 'image/webp' } });
  try {
    const inserted = await db.prepare(`INSERT INTO dashboard_assets(id, data, dedupe_key, ever_approved)
      VALUES (?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`)
      .bind(asset.id, JSON.stringify(asset), dedupeKey, Number(asset.approvalStatus === 'approved')).run();
    if (inserted.meta.changes) {
      console.info(JSON.stringify({ event: 'food-image-stored', assetId: asset.id, storedBytes: bytes.byteLength }));
      return { asset, duplicate: false };
    }
  } catch (error) {
    // If the insert committed despite a transport failure, keep its image.
    if (await readAsset(db, asset.id)) return { asset, duplicate: false };
    await bucket.delete(asset.storageKey);
    throw error;
  }
  await bucket.delete(asset.storageKey);
  const winner = await findDuplicate();
  if (!winner) throw new Error('Duplicate asset is no longer available');
  return { asset: winner, duplicate: true };
}

const noMenuReference = `NOT EXISTS (
  SELECT 1 FROM app_kv, json_each(app_kv.value_json) menu, json_each(menu.value, '$.items') item
  WHERE app_kv.key = 'app-data/restaurants.json'
    AND json_extract(item.value, '$.imageAssignment.imageAssetId') = dashboard_assets.id
)`;

export async function removeUnpublishedAsset(db: D1Database, bucket: R2Bucket, id: string, updatedAt?: string) {
  const row = await db.prepare(`UPDATE dashboard_assets SET deleting = 1
    WHERE id = ? AND ever_approved = 0 AND (? IS NULL OR updated_at = ?) AND ${noMenuReference}
    RETURNING storage_key`).bind(id, updatedAt ?? null, updatedAt ?? null).first<{ storage_key: string }>();
  if (!row) return false;
  // Keep the row hidden and retryable if R2 or the final D1 operation fails.
  await bucket.delete(row.storage_key);
  await db.prepare('DELETE FROM dashboard_assets WHERE id = ? AND deleting = 1').bind(id).run();
  return true;
}

export async function reserveUpload(db: D1Database, subject: string, limit: number) {
  const day = new Date().toISOString().slice(0, 10);
  const result = await db.prepare(`INSERT INTO dashboard_upload_limits(subject, day, count) VALUES (?, ?, 1)
    ON CONFLICT(subject, day) DO UPDATE SET count = count + 1 WHERE count < ?`).bind(subject, day, limit).run();
  return result.meta.changes === 1;
}

export async function cleanDashboardImages(env: { DB: D1Database; FOOD_ASSETS: R2Bucket; PENDING_RETENTION_DAYS?: string }) {
  const pendingDays = Math.max(1, Math.min(365, Number(env.PENDING_RETENTION_DAYS) || 90));
  const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = await env.DB.prepare(`SELECT id, updated_at FROM dashboard_assets WHERE ever_approved = 0
    AND ${noMenuReference} AND (deleting = 1 OR (status = 'rejected' AND updated_at < ?)
    OR (status = 'pending_review' AND updated_at < ?)) LIMIT 50`)
    .bind(before(30), before(pendingDays)).all<{ id: string; updated_at: string }>();
  for (const row of rows.results) {
    try { await removeUnpublishedAsset(env.DB, env.FOOD_ASSETS, row.id, row.updated_at); }
    catch { console.error('Image cleanup deferred', row.id); }
  }
  await env.DB.prepare('DELETE FROM dashboard_upload_limits WHERE day < ?').bind(before(2).slice(0, 10)).run();
}
