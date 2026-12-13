-- Apply with: npx wrangler d1 execute acropin-food-catalog --remote --file=cloudflare/schema.sql

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  requests_per_minute INTEGER NOT NULL DEFAULT 120,
  requests_per_day INTEGER NOT NULL DEFAULT 5000,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS api_keys_active_hash
  ON api_keys (key_hash, revoked_at);

CREATE TABLE IF NOT EXISTS food_images (
  slug TEXT PRIMARY KEY,
  dish_name TEXT NOT NULL,
  canonical_dish_id TEXT,
  category TEXT NOT NULL,
  creator TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  license TEXT NOT NULL,
  attribution TEXT,
  source_url TEXT,
  license_evidence_url TEXT,
  variants_json TEXT NOT NULL DEFAULT '{}',
  approval_status TEXT NOT NULL DEFAULT 'approved'
    CHECK (approval_status IN ('pending_review', 'approved', 'rejected', 'revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS food_images_approved_category_name
  ON food_images (approval_status, category, dish_name);

CREATE INDEX IF NOT EXISTS food_images_approved_dish_id
  ON food_images (approval_status, canonical_dish_id);

CREATE TABLE IF NOT EXISTS app_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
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

CREATE TABLE dashboard_contributors (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)));
CREATE TABLE dashboard_targets (id TEXT PRIMARY KEY, slug TEXT NOT NULL, data TEXT NOT NULL CHECK (json_valid(data)));
CREATE INDEX dashboard_targets_slug ON dashboard_targets(slug);
CREATE TABLE dashboard_upload_limits (
  subject TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (subject, day)
);
