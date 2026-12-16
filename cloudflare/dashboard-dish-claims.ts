/** Atomic per-dish contribution claims. A short lease covers processing and persistence. */
const activeStatuses = "'pending_review', 'approved', 'revoked'";
const defaultLeaseMs = 5 * 60 * 1000;

export async function claimDish(db: D1Database, universalName: string, assetId: string, nowMs = Date.now(), leaseMs = defaultLeaseMs): Promise<boolean> {
  const updatedAt = new Date(nowMs).toISOString();
  const leaseExpiresAt = nowMs + Math.max(30_000, leaseMs);
  const sql = `INSERT INTO dashboard_dish_claims (universal_name, asset_id, lease_expires_at, updated_at)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM dashboard_assets WHERE universal_name = ? AND deleting = 0 AND status IN (${activeStatuses}))
    ON CONFLICT(universal_name) DO UPDATE SET asset_id = excluded.asset_id,
      lease_expires_at = excluded.lease_expires_at, updated_at = excluded.updated_at
    WHERE (
      (dashboard_dish_claims.lease_expires_at IS NOT NULL AND dashboard_dish_claims.lease_expires_at <= ?)
      OR (dashboard_dish_claims.lease_expires_at IS NULL AND NOT EXISTS (SELECT 1 FROM dashboard_assets WHERE id = dashboard_dish_claims.asset_id AND deleting = 0 AND status IN (${activeStatuses})))
    )
    AND NOT EXISTS (SELECT 1 FROM dashboard_assets WHERE universal_name = ? AND deleting = 0 AND status IN (${activeStatuses}))`;
  const result = await db.prepare(sql).bind(universalName, assetId, leaseExpiresAt, updatedAt, universalName, nowMs, universalName).run();
  return result.meta.changes === 1;
}

export async function commitDishClaim(db: D1Database, universalName: string, assetId: string): Promise<boolean> {
  const result = await db.prepare(`UPDATE dashboard_dish_claims SET lease_expires_at = NULL, updated_at = ? WHERE universal_name = ? AND asset_id = ?`)
    .bind(new Date().toISOString(), universalName, assetId).run();
  return result.meta.changes === 1;
}

export async function releaseDishClaim(db: D1Database, universalName: string, assetId: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM dashboard_dish_claims WHERE universal_name = ? AND asset_id = ?').bind(universalName, assetId).run();
  return result.meta.changes === 1;
}