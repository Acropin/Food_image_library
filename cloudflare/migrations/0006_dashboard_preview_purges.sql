CREATE TABLE dashboard_preview_purges (
  version_url TEXT PRIMARY KEY,
  legacy_url TEXT NOT NULL,
  mirror_url TEXT,
  mirror_key TEXT
);
