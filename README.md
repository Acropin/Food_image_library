# Restaurant Menu Item Library

A shared library of reviewed food images for restaurant menus and food apps.

### How it works

<img width="1536" height="1024" alt="food_flowchart_q95" src="https://github.com/user-attachments/assets/5e562aa7-f316-4b0c-bb1d-ebbcd99e8c34" />

### Diagram description

A contributor submits a food image. The system optimizes it and checks for duplicates. A maintainer reviews the image and its rights. Once the pull request is approved and merged, apps can get the image from the npm package or API.

### Why this library exists

- Restaurants often struggle to find good images for their menu items.
- Contributors can help build one shared catalog of food images.
- Apps can reuse optimized images instead of each restaurant storing its own copies.
- Review and duplicate checks help keep the catalog useful and responsibly sourced.

### Using the library

- Install the package with `npm install acropin-food-images`.
- Or use the subscription-backed managed API described in [the SaaS API guide](docs/saas-subscriptions-api.md).
- Use only approved images from the shared library.

### Contributor recognition

> [!IMPORTANT]
> **Want to contribute? Help us grow the library by submitting a high-quality image for a dish that is missing. Open a GitHub pull request, and only contribute images you created or have permission to share.**

The monthly leaderboard recognizes the top three contributors:

1. **Gold Chef** — first place
2. **Silver Chef** — second place
3. **Bronze Chef** — third place

Approved images earn points. Pending, rejected, revoked, or duplicate submissions do not. These are recognition badges, not cash rewards.

> Dashboard uploads are reviewed separately. They do not automatically publish an image to the npm package or API; the shared-library publishing flow uses a reviewed GitHub pull request.

## Google restaurant sign-in

Create a **Web application** OAuth client in [Google Auth Platform](https://console.cloud.google.com/auth/clients). Register `https://food-img.acropin.com/api/auth/google/callback` as the authorized redirect URI. For local testing, register `http://localhost:3000/api/auth/google/callback` on the development client.

Add `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_CALLBACK_URL` as Cloudflare Worker secrets (`wrangler secret put`) and redeploy. The website uses Cloudflare D1, R2 (`FOOD_ASSETS`), and a session signing secret (`CONTRIBUTOR_SESSION_SECRET` or `GITHUB_SESSION_SECRET`). Keep the OAuth secret in server-side settings.

Contributors sign in with GitHub, restaurant owners sign in with Google, and visitors can browse the public approved catalog without signing in.

### Contributor approval

GitHub sign-in creates a pending application. The library owner opens **Contributors** and selects **Approve access** or **Block**. Existing GitHub contributors who received automatic access must be approved once after rollout. Their submission history remains intact. Contributors can check their access without signing in again. Each submission still requires owner review. Only library owners can change the shared inventory.

### Restaurant catalog and customer API

The customer API uses the current approved `dashboard_assets` library. Customers authenticate with a subscription-backed API key and can search approved public images or their own approved private images.

- First Razorpay authorization transaction: **₹199** (₹99 monthly plan + ₹100 one-time upfront setup add-on).
- Recurring subscription: **₹99/month**.
- Provisional defaults per billing cycle: **5,000 API requests** and **10 custom image submissions**. These values are not final customer commitments and can be changed by an administrator for new subscriptions.
- API-key ceilings: 120 requests/minute and 5,000 requests/day.
- Customer websites must be DNS-verified before clean signed image URLs are issued.
- Full API keys are shown once and must be stored server-side only.

Search approved images:

```sh
curl -fsS \
  -H "Authorization: Bearer $ACROPIN_API_KEY" \
  -H "X-Acropin-Domain: menu.example.com" \
  "https://food-img.acropin.com/api/v1/library?q=dal&limit=20"
```

Batch-match dish names:

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $ACROPIN_API_KEY" \
  -H "X-Acropin-Domain: menu.example.com" \
  -H "Content-Type: application/json" \
  -d '{"dishNames":["Veg Momos","Butter Chicken","Masala Dosa"]}' \
  "https://food-img.acropin.com/api/v1/library/match"
```

The API returns one-hour signed image URLs. Each image request rechecks the API key, active subscription, verified domain and current approval state. Fetch a fresh lookup when a URL expires. Do not expose the API key in browser JavaScript.

See [SaaS subscriptions and API integration](docs/saas-subscriptions-api.md) for the complete onboarding, webhook, secrets and API guide.

### Prebuilt previews and production rollout

The preview system uses the existing private R2 bucket `acropin-food-images` and the Worker cache. **No second public R2 bucket, public R2 endpoint, or new preview-origin hostname is required.** Keep source/master images private.

Follow the [production rollout runbook](docs/food-image-rollout.md) for the Worker deployment sequence, database backup, delivery probes, cache checks, and rollback. The image-delivery rollout itself does not add a D1 migration. The subscription API is a separate release gate: after verification, apply `0010_saas_subscriptions_api.sql` followed by `0011_subscription_refunds.sql` before deploying code that uses subscription billing.

### Contributor uploads and restaurant lookup

Contributors can submit original photos they created or have permission to redistribute. Uploads are optimized, deduplicated and reviewed before publication. Restaurant customer uploads are counted against the subscription's 10-image allowance per billing cycle and enter the same review queue; approved private uploads remain restricted to that customer account.

For public approved images, use the public menu catalog routes. For customer integrations, use the subscription-backed `/api/v1/library` and `/api/v1/library/match` routes documented above.
