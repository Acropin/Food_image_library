const rolloutKey = 'app-data/preview-rollout';
const receiptPrefix = 'preview-cutover-check:';

export async function isPrebuiltOnly(db: D1Database) {
  const enabled = await db.prepare('SELECT value_json FROM app_kv WHERE key = ?')
    .bind(rolloutKey).first<string>('value_json');
  return enabled === 'true';
}

export async function approvedMissingMetadata(db: D1Database) {
  return await db.prepare(`SELECT count(*) AS total FROM dashboard_assets
    WHERE deleting = 0 AND status = 'approved'
      AND coalesce(json_extract(data, '$.preview480Key'), '') = ''`).first<number>('total') ?? 0;
}

export async function setDeliveryMode(db: D1Database, prebuilt: boolean) {
  // Keep the metadata check and the cutover in one SQLite statement.
  const result = await db.prepare(`INSERT INTO app_kv (key, value_json, updated_at)
    SELECT ?, ?, ? WHERE ? = 0 OR NOT EXISTS (
      SELECT 1 FROM dashboard_assets WHERE deleting = 0 AND status = 'approved'
        AND (coalesce(json_extract(data, '$.preview480Key'), '') = '' OR NOT EXISTS (
          SELECT 1 FROM app_kv receipt
          WHERE receipt.key = ? || dashboard_assets.id
            AND json_extract(receipt.value_json, '$.previewKey') = json_extract(dashboard_assets.data, '$.preview480Key')
            AND receipt.updated_at >= ?
      ))
    ) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .bind(rolloutKey, String(prebuilt), new Date().toISOString(), Number(prebuilt), receiptPrefix, new Date(Date.now() - 15 * 60_000).toISOString()).run();
  return result.meta.changes === 1;
}

export async function previewExists(bucket: R2Bucket, key?: string) {
  if (!key) return false;
  const object = await bucket.head(key);
  return Boolean(object && object.size > 0 && object.size <= 65 * 1024 &&
    object.httpMetadata?.contentType === 'image/webp');
}

export async function recordPreviewCheck(db: D1Database, id: string, previewKey: string) {
  await db.prepare(`INSERT INTO app_kv(key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
    .bind(receiptPrefix + id, JSON.stringify({ previewKey }), new Date().toISOString()).run();
}
