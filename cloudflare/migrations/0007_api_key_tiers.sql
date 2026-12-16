ALTER TABLE api_keys ADD COLUMN tier TEXT NOT NULL DEFAULT 'free' CHECK(tier IN ('free', 'premium'));
UPDATE api_keys SET tier = 'premium' WHERE subscription_expires_at > unixepoch() * 1000;
