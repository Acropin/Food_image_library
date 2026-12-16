CREATE TABLE dashboard_dish_claims (
  universal_name TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  lease_expires_at INTEGER,
  updated_at TEXT NOT NULL
);
CREATE INDEX dashboard_dish_claim_asset ON dashboard_dish_claims(asset_id);

-- Preserve active dish identities without rewriting existing catalog rows.
-- Legacy duplicate slugs remain intact; one claim protects each slug.
INSERT OR IGNORE INTO dashboard_dish_claims(universal_name, asset_id, lease_expires_at, updated_at)
SELECT universal_name, id, NULL, updated_at
FROM dashboard_assets
WHERE deleting = 0
  AND status IN ('pending_review', 'approved', 'revoked')
  AND universal_name IS NOT NULL
  AND universal_name <> ''
ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'pending_review' THEN 1 ELSE 2 END,
  updated_at DESC;
