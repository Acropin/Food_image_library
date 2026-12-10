# Cloudflare food image API

This is the controlled-access API for restaurant apps. The current Vercel website remains live as the contributor/admin interface; this Worker is a separate API service and does not replace the current site.

## Access policy

- The owner issues API keys for approved integrations. Unknown and revoked keys cannot use the catalog or retrieve images.
- New keys and keys carried over by migration start with watermarked preview access. The owner can grant clean downloads until a specified UTC time. Expiry or manual downgrade returns the same key to preview access.
- This controls hosted delivery. Previously published open-license images and copies already downloaded remain subject to their existing licenses.
- Customer keys are read-only. They are stored as SHA-256 hashes in D1 and are shown once when created.
- New contributors submit images through reviewed GitHub pull requests. Do not give contributors the owner key or direct database access.
- The owner key bypasses the application rate limiter. Cloudflare's account and free-plan request quotas still apply.
- Each customer key gets a strict, globally consistent Durable Object limit of 120 requests per minute and 5,000 requests per UTC day by default. The owner can lower limits for individual keys when issuing them.
- Image links expire after 15 minutes. Each request checks the current key and subscription. The internal cache separates clean and watermarked bytes, and client responses are marked private and no-store.
- Dashboard images are watermarked for viewers without owner access. The website and Worker deploy separately.

The contact link is the owner's email from the supplied account screenshot. It is displayed by the app and returned on unauthenticated API responses. Change it in `wrangler.jsonc` if the public contact route changes.

## Create the Cloudflare resources

Install Wrangler in the repository and sign in:

```sh
npm install
npx wrangler login
```

The production Worker uses the existing `acropin-food-images` R2 bucket in the `acropin` account. Before deploying, verify that Wrangler can see that bucket and the D1 database configured in `wrangler.jsonc`:

```sh
npx wrangler r2 bucket info acropin-food-images
npx wrangler d1 info acropin-food-catalog
```

Confirm the D1 ID matches `wrangler.jsonc`, apply pending migrations, and deploy the Worker:

```sh
npm run cloudflare:migrate
npm run cloudflare:deploy
```

The first deploy publishes the API at its `workers.dev` URL. It does not replace the Vercel website. Then create two long random secrets (use a password manager; never commit them or put them in Vite variables):

```sh
npx wrangler secret put OWNER_API_KEY
npx wrangler secret put IMAGE_URL_SECRET
```

Wrangler deploys the new secret versions when each command completes. Confirm with `curl https://YOUR_WORKER_DOMAIN/api/v1/health`.

## Inspect uploaded folders

The owner can check the bucket and catalog together without writing any data:

```sh
curl --fail-with-body --get 'https://YOUR_WORKER_DOMAIN/api/v1/admin/storage' \
  -H "Authorization: Bearer $OWNER_API_KEY"
```

The response lists folder prefixes and object keys at the current level, catalog counts by approval status, and whether image signing is configured. To open a folder, pass `--data-urlencode 'prefix=FOLDER/'`. When `nextCursor` is present, pass it as `cursor` with the same prefix for the next page. This endpoint requires the owner key. Files in the bucket need reviewed metadata and a matching D1 catalog record before the customer API can serve them.

Replacing a source or variant leaves older stored objects in place. These versions continue to count toward R2 storage.

## Issue and revoke customer keys

Use the owner key only from a trusted terminal or server. This returns a key once; give it only to the approved restaurant developer:

```sh
curl -X POST 'https://YOUR_WORKER_DOMAIN/api/v1/admin/keys' \
  -H "Authorization: Bearer $OWNER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"label":"Restaurant name / production","requestsPerMinute":120,"requestsPerDay":5000}'
```

After payment or manual approval, grant clean delivery through the owner-only subscription route. Set `expiresAt` to a future UTC ISO timestamp or `null` to restore preview access immediately. Payment collection and automatic renewals are separate from this entitlement.

```sh
curl -X PUT 'https://YOUR_WORKER_DOMAIN/api/v1/admin/keys/KEY_ID/subscription' \
  -H "Authorization: Bearer $OWNER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"expiresAt":"2027-01-01T00:00:00Z"}'
```

Revoke a leaked or retired key:

```sh
curl -X DELETE 'https://YOUR_WORKER_DOMAIN/api/v1/admin/keys/KEY_ID' \
  -H "Authorization: Bearer $OWNER_API_KEY"
```

List key labels, limits, and status (never the raw API keys):

```sh
curl 'https://YOUR_WORKER_DOMAIN/api/v1/admin/keys' \
  -H "Authorization: Bearer $OWNER_API_KEY"
```

## Customer API

```sh
curl 'https://YOUR_WORKER_DOMAIN/api/v1/catalog?search=pizza&limit=20' \
  -H 'Authorization: Bearer YOUR_APPROVED_API_KEY'
```

The catalog response includes signed `variants` for the available `128`, `480`, `960`, and `1600` pixel maximum-edge tiers, plus attribution and license details. Uploads are checked against the actual WebP dimensions. Image delivery preserves the aspect ratio and omits tiers larger than the source. Compression quality varies by tier. Each image has one lossless WebP master in R2; the Worker creates a requested tier in WebP, AVIF, JPEG, or PNG on demand. The transformed response can be cached briefly at the edge, but no new size or format object is written to R2 or D1. Choose a supported output by adding `format=webp`, `format=avif`, `format=jpeg`, or `format=png` to the signed URL; `format=auto` negotiates AVIF/WebP/JPEG using the request's `Accept` header. A query returns no images until reviewed contributions have been synchronized.

The supported way to add public catalog entries is a reviewed GitHub contribution under `packages/food-images/contributions/`. The release workflow validates source metadata, generates package WebP tiers, then syncs each catalog entry and its original contribution as one lossless WebP master, resized to a maximum edge of 1600 px, to D1/R2. The owner-only manual catalog routes are for controlled maintenance; use actual source and image-specific license evidence URLs and actual WebP bytes. Never use placeholder metadata or upload unreviewed files.

## Current limits and remaining setup

Use the Worker health endpoint for liveness and the owner storage endpoint to verify the R2 and D1 bindings. The Vercel contributor site is deployed separately. A new D1 catalog starts empty and needs approved entries with image objects before restaurants can fetch them.

After deploying the Worker, add the GitHub repository secrets `CLOUDFLARE_FOOD_API_URL` (the Worker base URL) and `CLOUDFLARE_OWNER_API_KEY`. Then each approved contribution merged to `main` is processed into WebP variants and synchronized to D1/R2 by `.github/workflows/sync-cloudflare-food-images.yml`. The workflow skips safely when these secrets are absent. Contributors only submit pull requests; they never receive the owner key or database credentials.

Cloudflare free-plan quotas remain a platform-level cap, including for the owner. Application rate-limit bypass does not make a free account unlimited. The API defaults to 120 requests per minute and 5,000 per UTC day per approved customer key; the owner may issue lower limits. Browser app keys can be extracted by end users, so use a backend proxy to keep the restaurant API key private and send only short-lived signed image URLs to the browser. Use a Worker custom domain or route to benefit from edge caching.

### Free-tier capacity at current documented limits

| Service used here | Free allowance | What it means for Acropin |
| --- | --- | --- |
| Workers | 100,000 incoming requests per day; 10 ms CPU per request ([limits](https://developers.cloudflare.com/workers/platform/limits/)) | Shared account-wide cap for the API; owner keys are still subject to it. |
| Durable Objects (SQLite) | 100,000 requests and 13,000 GB-s per day ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)) | The strict shared per-key limiter uses one Durable Object request for each catalog or image API request. |
| D1 | 5 million rows read and 100,000 rows written per day; 5 GB total SQL storage ([pricing](https://developers.cloudflare.com/d1/platform/pricing/)) | Stores API key hashes and approved image metadata; image bytes are not stored in D1. |
| R2 Standard | 10 GB-month storage, 1 million Class A and 10 million Class B operations per month; internet egress is free ([pricing](https://developers.cloudflare.com/r2/pricing/)) | Stores one lossless WebP master per image; requested outputs are generated on demand. |
| Cloudflare Images transformations | 5,000 unique transformations per month on the free plan ([pricing](https://developers.cloudflare.com/images/pricing/)) | A size for an image counts once per month; output format and quality do not create additional unique transformations. Past the free limit, cached transformations keep working, but new ones return an error. |

These are service quotas, not guaranteed usage counts for each customer. Heavy usage by any one app can consume the shared free allowance; when free limits are reached, requests or storage operations may stop until reset or require a paid plan. The per-key application limits are 120 requests per minute and 5,000 per UTC day by default and can be lowered when a key is issued.

## GitHub automation settings

The npm release workflow uses the repository `GITHUB_TOKEN` to open release pull requests. In GitHub, open **Settings → Actions → General → Workflow permissions**, select **Read and write permissions**, and enable **Allow GitHub Actions to create and approve pull requests**. The Actions permissions radio (“Allow all actions and reusable workflows”) does not grant this separate pull-request permission. Store `CLOUDFLARE_FOOD_API_URL` and `CLOUDFLARE_OWNER_API_KEY` as repository Actions secrets after the Worker is deployed.

For npm releases, configure [trusted publishing](https://docs.npmjs.com/trusted-publishers/) in the `acropin-food-images` package settings on npmjs.com: GitHub organization/user `Acropin`, repository `Acropin-SharpVips`, and workflow filename `release-food-images.yml`. The publishing job already has OIDC `id-token: write` permission and uses Node 24/npm 12; trusted publishing avoids storing a long-lived npm publish token.
