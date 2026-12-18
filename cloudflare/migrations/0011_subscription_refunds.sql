-- Track full and partial refunds for Razorpay subscription payments.
-- Additive only: existing subscription and payment records remain intact.
-- Preserve whether each subscription inherited provisional or administrator-configured quotas.
ALTER TABLE acropin_subscriptions
  ADD COLUMN quota_source TEXT NOT NULL DEFAULT 'provisional-default'
  CHECK (quota_source IN ('provisional-default', 'admin-configured'));

ALTER TABLE acropin_subscription_payments
  ADD COLUMN amount_refunded_paise INTEGER NOT NULL DEFAULT 0 CHECK (amount_refunded_paise >= 0);

ALTER TABLE acropin_subscription_payments
  ADD COLUMN refund_status TEXT CHECK (refund_status IS NULL OR refund_status IN ('partial', 'full'));

ALTER TABLE customer_usage
  ADD COLUMN image_delivery_count INTEGER NOT NULL DEFAULT 0 CHECK (image_delivery_count >= 0);

CREATE TABLE acropin_subscription_refunds (
  razorpay_refund_id TEXT PRIMARY KEY,
  razorpay_payment_id TEXT NOT NULL,
  razorpay_subscription_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL CHECK (status IN ('created', 'pending', 'processed', 'failed')),
  is_auto_refund INTEGER NOT NULL DEFAULT 0 CHECK (is_auto_refund IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX acropin_subscription_refunds_payment
  ON acropin_subscription_refunds(razorpay_payment_id, status);

CREATE INDEX acropin_subscription_refunds_owner
  ON acropin_subscription_refunds(owner_id, razorpay_subscription_id, created_at);
