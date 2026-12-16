-- Acropin Food Image Library SaaS billing, API quotas and verified customer domains.
ALTER TABLE api_keys ADD COLUMN owner_id TEXT;
ALTER TABLE api_keys ADD COLUMN subscription_id TEXT;
ALTER TABLE api_keys ADD COLUMN monthly_requests_limit INTEGER NOT NULL DEFAULT 5000;
ALTER TABLE api_keys ADD COLUMN key_prefix TEXT;

CREATE INDEX api_keys_owner_active ON api_keys(owner_id, revoked_at);
CREATE INDEX api_keys_subscription ON api_keys(subscription_id);
CREATE UNIQUE INDEX api_keys_one_active_owner ON api_keys(owner_id) WHERE owner_id IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE acropin_subscriptions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  razorpay_subscription_id TEXT NOT NULL UNIQUE,
  razorpay_plan_id TEXT NOT NULL,
  razorpay_mode TEXT NOT NULL DEFAULT 'test' CHECK(razorpay_mode IN ('test', 'live')),
  status TEXT NOT NULL CHECK(status IN (
    'created', 'authenticated', 'active', 'pending', 'halted',
    'paused', 'resumed', 'cancelled', 'completed', 'expired'
  )),
  amount_paise INTEGER NOT NULL DEFAULT 9900,
  upfront_amount_paise INTEGER NOT NULL DEFAULT 10000,
  currency TEXT NOT NULL DEFAULT 'INR',
  current_start INTEGER,
  current_end INTEGER,
  charge_at INTEGER,
  start_at INTEGER,
  end_at INTEGER,
  paid_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 1200,
  cancel_at_cycle_end INTEGER NOT NULL DEFAULT 0,
  last_payment_id TEXT,
  monthly_requests_limit INTEGER NOT NULL DEFAULT 5000,
  monthly_image_upload_limit INTEGER NOT NULL DEFAULT 10,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX acropin_subscriptions_owner ON acropin_subscriptions(owner_id, razorpay_mode, status, updated_at);
CREATE INDEX acropin_subscriptions_status ON acropin_subscriptions(status, current_end);

CREATE TABLE acropin_subscription_payments (
  razorpay_payment_id TEXT PRIMARY KEY,
  razorpay_subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  paid_at INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX acropin_subscription_payments_owner ON acropin_subscription_payments(owner_id, paid_at);

CREATE TABLE acropin_razorpay_webhook_events (
  event_key TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  subscription_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('processing', 'processed', 'failed')),
  received_at TEXT NOT NULL,
  processed_at TEXT
);

CREATE TABLE customer_usage (
  owner_id TEXT NOT NULL,
  razorpay_mode TEXT NOT NULL DEFAULT 'test' CHECK(razorpay_mode IN ('test', 'live')),
  subscription_id TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  api_request_count INTEGER NOT NULL DEFAULT 0,
  custom_image_upload_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, razorpay_mode, period_start)
);

CREATE TABLE customer_domains (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  verification_token TEXT NOT NULL UNIQUE,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(owner_id, hostname)
);
CREATE INDEX customer_domains_owner ON customer_domains(owner_id, verified_at);

-- Private customer dishes are unique per restaurant, not across the shared library.
CREATE TABLE customer_dish_claims (
  owner_id TEXT NOT NULL,
  universal_name TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  lease_expires_at INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, universal_name)
);
CREATE INDEX customer_dish_claim_asset ON customer_dish_claims(asset_id);

INSERT OR IGNORE INTO customer_dish_claims(owner_id, universal_name, asset_id, lease_expires_at, updated_at)
SELECT json_extract(data, '$.contributorId'), universal_name, id, NULL, updated_at
FROM dashboard_assets
WHERE deleting = 0
  AND visibility = 'private'
  AND json_extract(data, '$.contributorId') GLOB 'google_*'
  AND status IN ('pending_review', 'approved', 'revoked');

-- Older releases used a single global claim table for private restaurant images.
-- Their claims have been copied to the owner-scoped table above; remove the
-- obsolete global reservations so one restaurant cannot block another.
DELETE FROM dashboard_dish_claims
WHERE asset_id IN (
  SELECT id FROM dashboard_assets
  WHERE visibility = 'private'
    AND json_extract(data, '$.contributorId') GLOB 'google_*'
);

-- Serialize API-key creation/rotation per customer so concurrent requests
-- cannot revoke a key another response has just returned.
CREATE TABLE api_key_rotation_locks (
  owner_id TEXT PRIMARY KEY,
  lock_token TEXT NOT NULL UNIQUE,
  locked_at INTEGER NOT NULL
);


-- Avoid duplicate billable Razorpay subscriptions from concurrent checkouts.
CREATE TABLE acropin_subscription_creation_locks (
  owner_id TEXT PRIMARY KEY,
  lock_token TEXT NOT NULL UNIQUE,
  locked_at INTEGER NOT NULL
);
