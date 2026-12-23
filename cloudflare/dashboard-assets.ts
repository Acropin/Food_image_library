import { inventoryKey, proposedTarget } from '../src/lib/images/inventory-match';
import type { ImageAsset, AssetApprovalStatus } from '../src/lib/images/types';

export type DashboardAsset = ImageAsset & {
  /** Version marker is written only after the immutable public R2 mirror exists. */
  publicPreviewVersion?: string;
  previousBadgeVersion?: string;
};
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

export async function listAssetsByStatus(db: D1Database, status: AssetApprovalStatus): Promise<DashboardAsset[]> {
  try {
    const { results } = await db.prepare(`SELECT data FROM dashboard_assets
      WHERE deleting = 0 AND status = ?
      ORDER BY updated_at DESC, id DESC`).bind(status).all<{ data: string }>();
    return results.map((row) => decode(row)!);
  } catch (error) {
    if (!missingTable(error)) throw error;
    return (await oldCatalog(db))
      .filter((asset) => asset.approvalStatus === status)
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt)
        || b.id.localeCompare(a.id));
  }
}

export async function menuPhotos(db: D1Database, search: string, assetId = '') {
  // SQLite lower() is ASCII only. Preserve the full Unicode search semantics
  // below when the query includes non-ASCII letters.
  const simple = /^[\x00-\x7f]*$/.test(search);
  try {
    const { results } = await db.prepare(`SELECT id,
      json_extract(data, '$.dishName') AS dishName,
      universal_name AS universalName, public_url AS publicUrl, status AS approvalStatus,
      coalesce(visibility, 'public') AS visibility, json_extract(data, '$.licenseType') AS licenseType,
      sha256 AS sha256Hash, json_extract(data, '$.preview480Key') AS preview480Key,
      updated_at AS updatedAt, json_extract(data, '$.publicPreviewVersion') AS publicPreviewVersion
      FROM dashboard_assets WHERE deleting = 0 AND status = 'approved'
        ${assetId ? 'AND id = ?' : ''}
        AND coalesce(visibility, 'public') = 'public'
        AND json_extract(data, '$.licenseType') IN ('CC0', 'CC0-1.0')
        AND coalesce(trim(json_extract(data, '$.requiredAttribution')), '') = ''
        AND (? = '' OR instr(lower(json_extract(data, '$.dishName')), ?) > 0 OR instr(lower(universal_name), ?) > 0)
      ORDER BY updated_at DESC, id LIMIT ?`)
      .bind(...(assetId ? [assetId] : []), simple ? search : '', search, search, search && simple ? 20 : -1)
      .all<{
        id: string; dishName: string; universalName: string; publicUrl: string;
        approvalStatus: string; visibility: string; licenseType: string; sha256Hash: string;
        preview480Key?: string; updatedAt: string; publicPreviewVersion?: string;
      }>();
    return simple ? results : results.filter((row) => row.dishName?.toLowerCase().includes(search) ||
      row.universalName?.toLowerCase().includes(search)).slice(0, 20);
  } catch (error) {
    if (!missingTable(error)) throw error;
    const matches = (await oldCatalog(db)).filter((asset) => (!assetId || asset.id === assetId) && asset.approvalStatus === 'approved' &&
      (asset.visibility ?? 'public') === 'public' && ['CC0', 'CC0-1.0'].includes(asset.licenseType) &&
      !asset.requiredAttribution?.trim() && (!search || asset.dishName?.toLowerCase().includes(search) ||
        asset.universalName?.toLowerCase().includes(search)));
    return (search ? matches.slice(0, 20) : matches).map((asset) => ({
      id: asset.id, dishName: asset.dishName, universalName: asset.universalName, publicUrl: asset.publicUrl,
      approvalStatus: asset.approvalStatus, visibility: asset.visibility ?? 'public', licenseType: asset.licenseType,
      sha256Hash: asset.sha256Hash, preview480Key: asset.preview480Key, updatedAt: asset.updatedAt,
      publicPreviewVersion: asset.publicPreviewVersion,
    }));
  }
}

export async function contributionStats(
  db: D1Database,
  profiles: Array<{ id: string; login: string; githubId?: string }>,
  day = new Date().toISOString().slice(0, 10),
) {
  const stats = new Map<string, {
    contributionCount: number; todayCount: number; contributionDay: string; lastSubmissionAt: string | null;
  }>();
  if (!profiles.length) return stats;
  // Group once by stable identity, falling back to login only for legacy GitHub uploads.
  // A review changes updatedAt, never the day credited for the submission.
  const { results } = await db.prepare(`WITH uploads AS (
    SELECT coalesce('id:' || json_extract(data, '$.contributorId'),
                    'github:' || json_extract(data, '$.contributorGitHub')) AS identity,
           json_extract(data, '$.createdAt') AS submitted
    FROM dashboard_assets WHERE deleting = 0
  ), totals AS (
    SELECT identity, COUNT(*) AS total, COUNT(CASE WHEN date(submitted) = ? THEN 1 END) AS today,
           MAX(strftime('%Y-%m-%dT%H:%M:%fZ', submitted)) AS latest
    FROM uploads WHERE identity IN (SELECT value FROM json_each(?)) GROUP BY identity
  )
  SELECT * FROM totals`).bind(day, JSON.stringify(profiles.flatMap(p =>
    p.githubId ? ['id:' + p.id, 'github:' + p.login] : ['id:' + p.id]
  ))).all<{ identity: string; total: number; today: number; latest: string | null }>();
  const totals = new Map(results.map(row => [row.identity, row]));
  for (const profile of profiles) {
    const current = totals.get('id:' + profile.id);
    const legacy = profile.githubId ? totals.get('github:' + profile.login) : undefined;
    stats.set(profile.id, {
      contributionCount: (current?.total ?? 0) + (legacy?.total ?? 0),
      todayCount: (current?.today ?? 0) + (legacy?.today ?? 0),
      contributionDay: day,
      lastSubmissionAt: [current?.latest, legacy?.latest].filter(Boolean).sort().pop() ?? null,
    });
  }
  return stats;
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

export const TARGETS_KV_KEY = 'app-data/dataset-targets.json';

// Both statements execute in the same D1 transaction. changes() guards the
// append when a concurrent review wins or a duplicate upload is ignored.
function proposalInsert(db: D1Database, asset: DashboardAsset) {
  const target = proposedTarget(asset);
  if (!target) return;
  return db.prepare(`INSERT INTO app_kv(key, value_json, updated_at)
    SELECT ?, json_array(json(?)), ? WHERE changes() = 1
    ON CONFLICT(key) DO UPDATE SET
      value_json = json_insert(app_kv.value_json, '$[#]', json(?)),
      updated_at = excluded.updated_at
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(app_kv.value_json) t
      WHERE lower(replace(replace(trim(t.value ->> '$.universalSlug'), '_', '-'), ' ', '-')) = ?
         OR lower(trim(t.value ->> '$.name')) = lower(?)
         OR t.value ->> '$.id' = ?
    )`).bind(TARGETS_KV_KEY, JSON.stringify(target), target.createdAt, JSON.stringify(target),
      inventoryKey(target.universalSlug), target.name, asset.canonicalDishId ?? null);
}

export async function changeAssetStatus(db: D1Database, id: string, status: AssetApprovalStatus, reason?: string,
  visibility?: 'public' | 'private', beforeChange?: (asset: DashboardAsset) => Promise<unknown>,
  expectedStatus?: AssetApprovalStatus) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const previous = await assetById(db, id);
    if (!previous || (expectedStatus && previous.approvalStatus !== expectedStatus)) return undefined;
    await beforeChange?.(previous);
    const oldTime = Date.parse(previous.updatedAt);
    const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(oldTime) ? oldTime + 1 : 0)).toISOString();
    const update = db.prepare(`UPDATE dashboard_assets
      SET data = json_patch(data, ?), ever_published = max(ever_published, ?)
      WHERE id = ? AND updated_at IS ? AND deleting = 0 AND (? IS NULL OR status = ?)
      AND (? <> 'approved' OR coalesce(json_extract(data, '$.preview480Key'), '') <> ''
        OR NOT EXISTS (SELECT 1 FROM app_kv WHERE key = 'app-data/preview-rollout' AND value_json = 'true'))
      RETURNING data`).bind(JSON.stringify({
      approvalStatus: status, rejectionReason: reason ?? null, visibility, updatedAt, previousBadgeVersion: null,
    }), Number(status === 'approved'), id, previous.updatedAt ?? null, expectedStatus ?? null,
      expectedStatus ?? null, status);
    const proposal = previous.approvalStatus === 'pending_review' && proposalInsert(db, {
      ...previous, approvalStatus: status, visibility: visibility ?? previous.visibility,
    });
    const current = proposal
      ? decode((await db.batch<{ data: string }>([update, proposal]))[0].results[0] ?? null)
      : decode(await update.first<{ data: string }>());
    if (current) return { previous, current };
    if (status === 'approved' && !previous.preview480Key) {
      const mode = await db.prepare("SELECT value_json FROM app_kv WHERE key = 'app-data/preview-rollout'").first<string>('value_json');
      if (mode === 'true') return undefined;
    }
  }
  throw new Error('The image status changed concurrently. Retry the review decision.');
}

export async function setAssetPreview(
  db: D1Database,
  id: string,
  source: string,
  key: string,
  size: number,
  expectedUpdatedAt: string,
  previousBadgeVersion?: string,
) {
  // Bump the asset version whenever its preview bytes are repaired or replaced.
  // The expected timestamp makes concurrent backfills compare-and-swap safe.
  const previousTime = Date.parse(expectedUpdatedAt);
  const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)).toISOString();
  const result = await db.prepare(`UPDATE dashboard_assets SET data = json_set(data,
     '$.preview480Key', ?, '$.preview480ByteSize', ?, '$.updatedAt', ?, '$.previousBadgeVersion', ?)
     WHERE id = ? AND storage_key = ? AND updated_at = ? AND deleting = 0`)
    .bind(key, size, updatedAt, previousBadgeVersion ?? null, id, source, expectedUpdatedAt).run();
  return result.meta.changes === 1;
}

export async function saveAsset(db: D1Database, asset: DashboardAsset) {
  const insert = db.prepare(`INSERT INTO dashboard_assets(id, data, hash_claim, ever_published)
     VALUES (?, ?, ?, ?) ON CONFLICT(hash_claim) DO NOTHING`)
    .bind(asset.id, JSON.stringify(asset), asset.sha256Hash, Number(asset.approvalStatus === 'approved'));
  const proposal = proposalInsert(db, asset);
  const result = proposal ? (await db.batch([insert, proposal]))[0] : await insert.run();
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
  // The live-asset check in claimDish still protects the slug if deletion later fails.
  await db.prepare('DELETE FROM dashboard_dish_claims WHERE asset_id = ?').bind(asset.id).run();
  await db.prepare('DELETE FROM customer_dish_claims WHERE asset_id = ?').bind(asset.id).run();
  await db.prepare('DELETE FROM dashboard_assets WHERE id = ? AND deleting = 1').bind(asset.id).run();
}

export async function expiredAssets(db: D1Database, rejectedDays: number, pendingDays: number) {
  const cutoff = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  return (await db.prepare(`SELECT id, status, updated_at AS updatedAt FROM dashboard_assets
    WHERE ever_published = 0 AND ${unreferenced} AND (
      (status = 'rejected' AND updated_at < ?) OR (status = 'pending_review' AND updated_at < ?)) LIMIT 50`)
    .bind(cutoff(rejectedDays), cutoff(pendingDays)).all<{ id: string; status: string; updatedAt: string }>()).results;
}
