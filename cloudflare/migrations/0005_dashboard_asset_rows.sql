CREATE TABLE dashboard_assets (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL CHECK(json_valid(data)),
  storage_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.storageKey')) VIRTUAL,
  public_url TEXT GENERATED ALWAYS AS (json_extract(data, '$.publicUrl')) VIRTUAL,
  status TEXT GENERATED ALWAYS AS (json_extract(data, '$.approvalStatus')) VIRTUAL,
  visibility TEXT GENERATED ALWAYS AS (json_extract(data, '$.visibility')) VIRTUAL,
  universal_name TEXT GENERATED ALWAYS AS (json_extract(data, '$.universalName')) VIRTUAL,
  sha256 TEXT GENERATED ALWAYS AS (json_extract(data, '$.sha256Hash')) VIRTUAL,
  updated_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.updatedAt')) VIRTUAL,
  hash_claim TEXT UNIQUE,
  ever_published INTEGER NOT NULL DEFAULT 0,
  deleting INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX dashboard_asset_storage ON dashboard_assets (storage_key);
CREATE INDEX dashboard_asset_url ON dashboard_assets (public_url);
CREATE INDEX dashboard_asset_status ON dashboard_assets (status, visibility, updated_at);
CREATE INDEX dashboard_asset_name ON dashboard_assets (universal_name);
CREATE INDEX dashboard_asset_hash ON dashboard_assets (sha256);
-- Keep historical duplicates and their URLs. Assign one claim per historical hash.
-- Conservatively protect all migrated assets from automatic deletion.
INSERT INTO dashboard_assets(id, data, ever_published, hash_claim)
SELECT id, data, 1, CASE WHEN hash_rank = 1 THEN hash ELSE NULL END
FROM (
  SELECT json_extract(item.value, '$.id') AS id, item.value AS data,
    nullif(json_extract(item.value, '$.sha256Hash'), '') AS hash,
    row_number() OVER (PARTITION BY json_extract(item.value, '$.sha256Hash') ORDER BY item.key) AS hash_rank
  FROM app_kv, json_each(value_json) item WHERE app_kv.key = 'app-data/catalog.json'
);
