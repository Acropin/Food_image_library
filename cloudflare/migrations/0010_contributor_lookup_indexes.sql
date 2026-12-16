-- Add indexed ownership columns so auth status and contributor views do not
-- deserialize and scan the entire image catalog on every request.
ALTER TABLE dashboard_assets
  ADD COLUMN contributor_id TEXT
  GENERATED ALWAYS AS (json_extract(data, '$.contributorId')) VIRTUAL;

ALTER TABLE dashboard_assets
  ADD COLUMN contributor_github TEXT
  GENERATED ALWAYS AS (json_extract(data, '$.contributorGitHub')) VIRTUAL;

CREATE INDEX dashboard_asset_contributor_id
  ON dashboard_assets(contributor_id);

CREATE INDEX dashboard_asset_contributor_github
  ON dashboard_assets(contributor_github);
