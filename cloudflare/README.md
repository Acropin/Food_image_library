# Cloudflare Worker operations

The `acropin-food-api` Worker is the production entry point for the Acropin food-image dashboard and managed API at `food-img.acropin.com`. It handles authentication callbacks, dashboard routes, customer API requests, signed image delivery, and scheduled maintenance.

## Runtime resources

The bindings are defined in the root `wrangler.jsonc`:

| Binding | Resource | Purpose |
| --- | --- | --- |
| `DB` | D1: `acropin-food-catalog` | Catalog metadata, customer subscriptions, API-key hashes, domain verification, usage, and webhook records |
| `FOOD_ASSETS` | Private R2: `acropin-food-images` | Source images and approved image assets |
| `IMAGES` | Cloudflare Images binding | Image inspection and dashboard watermark transformations |
| `API_RATE_LIMITER` | Durable Object | Shared API-key request limiting |
| `ASSETS` | Worker static assets | Compiled dashboard frontend |

Keep the R2 bucket private. Do not enable a public R2 URL or expose source/master object keys to customer applications. The Worker returns signed URLs and checks current authorization, subscription, domain, and approval state when the image is requested.

## Identity and access model

- **Visitors** can browse the public approved catalog without signing in.
- **Contributors** sign in with GitHub and use the contribution/review workflow permitted to their account.
- **Restaurant customers** sign in with Google. Customer sessions are isolated from contributor and administrator write routes.
- **Managed API keys** are subscription-backed, stored as SHA-256 hashes, and displayed in full only once at creation or rotation. Customer keys are read-only.
- **Customer image URLs** expire after one hour. Applications should request fresh links through the API rather than persist expired URLs.

The API has per-key rate limits of 120 requests per minute and 5,000 requests per UTC day by default. Subscription-cycle API and custom-upload quotas are separately configurable by an administrator for new subscriptions. The current provisional defaults and billing behavior are documented in the [SaaS API guide](../docs/saas-subscriptions-api.md).

Keep customer API keys on a trusted server. A browser application cannot keep a bearer key secret; use a backend proxy and pass only signed image URLs to the browser.

## Operational runbooks

Use the dedicated runbooks as the source of truth:

- [Image delivery deployment and rollback](../docs/food-image-rollout.md) — Worker release checks, D1 backup, cache verification, and rollback.
- [SaaS subscriptions and API integration](../docs/saas-subscriptions-api.md) — Razorpay setup, webhook events, migrations, customer onboarding, routes, and quotas.

The subscription schema migrations are release gates. After the implementation has passed verification, apply `0010_saas_subscriptions_api.sql` and then `0011_subscription_refunds.sql` before deploying Worker code that uses those tables. Back up D1 first and do not manually re-run migrations Wrangler reports as applied.

## Local development

Install the locked dependency tree and authenticate Wrangler:

```sh
npm ci
npx wrangler login
npx wrangler d1 info acropin-food-catalog
npx wrangler r2 bucket info acropin-food-images
```

Run the Worker locally:

```sh
npm run cloudflare:dev
```

Run both TypeScript checks and the test suite before opening a production release:

```sh
npm run lint
npm run cloudflare:lint
npm test
npm run build
```

Deploy only through the approved release runbook. The repository's `cloudflare:deploy` script invokes Wrangler but does not apply database migrations or provision secrets.

## Catalog synchronization

Approved community images enter through reviewed pull requests under `packages/food-images/contributions/`. The GitHub Actions workflow `.github/workflows/sync-cloudflare-food-images.yml` builds the package and synchronizes approved catalog entries to the Worker when its repository secrets are configured:

- `CLOUDFLARE_FOOD_API_URL`
- `CLOUDFLARE_OWNER_API_KEY`

The workflow skips the remote sync when either secret is absent. Do not place the owner key in the repository, package, browser app, or contribution metadata.
