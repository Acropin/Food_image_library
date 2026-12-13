CREATE TABLE dashboard_assets (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL CHECK (json_valid(data)),
  storage_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.storageKey')) VIRTUAL,
  thumbnail_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.thumbnailStorageKey')) VIRTUAL,
  retina_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.retinaStorageKey')) VIRTUAL,
  hi_res_key TEXT GENERATED ALWAYS AS (json_extract(data, '$.hiResStorageKey')) VIRTUAL,
  status TEXT GENERATED ALWAYS AS (json_extract(data, '$.approvalStatus')) VIRTUAL,
  visibility TEXT GENERATED ALWAYS AS (json_extract(data, '$.visibility')) VIRTUAL,
  universal_name TEXT GENERATED ALWAYS AS (json_extract(data, '$.universalName')) VIRTUAL,
  contributor_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.contributorId')) VIRTUAL,
  sha256 TEXT GENERATED ALWAYS AS (json_extract(data, '$.sha256Hash')) VIRTUAL,
  canonical_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.canonicalDishId')) VIRTUAL,
  created_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.createdAt')) VIRTUAL,
  updated_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.updatedAt')) VIRTUAL,
  dedupe_key TEXT UNIQUE,
  ever_approved INTEGER NOT NULL DEFAULT 0,
  deleting INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX dashboard_assets_storage ON dashboard_assets(storage_key);
CREATE INDEX dashboard_assets_thumbnail ON dashboard_assets(thumbnail_key);
CREATE INDEX dashboard_assets_retina ON dashboard_assets(retina_key);
CREATE INDEX dashboard_assets_hi_res ON dashboard_assets(hi_res_key);
CREATE INDEX dashboard_assets_public ON dashboard_assets(status, visibility, created_at);
CREATE INDEX dashboard_assets_name ON dashboard_assets(universal_name);
CREATE INDEX dashboard_assets_hash ON dashboard_assets(sha256, universal_name);
CREATE INDEX dashboard_assets_contributor ON dashboard_assets(contributor_id, created_at);
CREATE INDEX dashboard_assets_canonical ON dashboard_assets(canonical_id);
CREATE INDEX dashboard_assets_retention ON dashboard_assets(status, ever_approved, updated_at);
-- Historical assets may have appeared in a QR snapshot before a later status change.
INSERT INTO dashboard_assets (id, data, ever_approved)
SELECT json_extract(j.value, '$.id'),
  CASE WHEN json_type(j.value, '$.visibility') IS NULL THEN json_set(j.value, '$.visibility', 'public') ELSE j.value END,
  1
FROM app_kv, json_each(app_kv.value_json) j
WHERE app_kv.key = 'app-data/catalog.json';

CREATE TABLE dashboard_contributors (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)));
INSERT INTO dashboard_contributors SELECT json_extract(j.value, '$.id'), j.value
FROM app_kv, json_each(app_kv.value_json) j WHERE app_kv.key = 'app-data/contributors.json';

CREATE TABLE dashboard_targets (id TEXT PRIMARY KEY, slug TEXT NOT NULL, data TEXT NOT NULL CHECK (json_valid(data)));
CREATE INDEX dashboard_targets_slug ON dashboard_targets(slug);
INSERT INTO dashboard_targets SELECT json_extract(j.value, '$.id'), json_extract(j.value, '$.universalSlug'), j.value
FROM app_kv, json_each(app_kv.value_json) j WHERE app_kv.key = 'app-data/dataset-targets.json';

CREATE TABLE dashboard_upload_limits (
  subject TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (subject, day)
);
