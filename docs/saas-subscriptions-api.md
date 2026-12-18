# Acropin Food Image Library — SaaS API and Billing

This document describes the customer subscription flow implemented in the Worker. Do not configure live Razorpay credentials or deploy the billing migration until the verification phase has passed.

## Pricing and included usage

- First authorization transaction: **₹199**.
  - ₹99 monthly subscription plan.
  - ₹100 one-time upfront onboarding/image setup add-on collected during subscription authorization.
- Renewal: **₹99 per month**.
- Provisional defaults per Razorpay billing cycle (not yet finalized as a customer commitment):
  - 5,000 API requests.
  - 10 custom image submissions for review.
- Administrators can change the defaults for new subscriptions in the dashboard or through `GET/PUT /api/admin/subscription-limits`.
  Existing subscriptions retain the limits stored when they were created.
- The API key also has a 120 requests/minute and 5,000 requests/day ceiling. The per-cycle quota is an additional hard limit.
- Every accepted signed image delivery counts once toward the monthly API request allowance and is also shown in a separate image-delivery counter. Invalid links, unverified domains, unavailable assets and requests rejected by the quota are not counted as image deliveries.
- Customer-generated image links are signed for one hour. Revoked keys, expired subscriptions, removed domain verification or withdrawn asset approval are rechecked at delivery time.
- API usage includes both library lookup calls and signed image-delivery requests.
- Usage resets using Razorpay's current billing-cycle timestamps.

The upfront amount is configured as a Razorpay subscription `addons` item. Razorpay describes this as an amount collected during the authorization transaction. The recurring plan itself remains ₹99/month.

## Required Worker secrets

Set these only after the implementation and verification phases are complete. Use Razorpay **Test Mode** first.

```sh
npx wrangler secret put RAZORPAY_KEY_ID
npx wrangler secret put RAZORPAY_KEY_SECRET
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET
npx wrangler secret put IMAGE_URL_SECRET
```

- `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`: Razorpay API credentials for the selected mode.
- `RAZORPAY_WEBHOOK_SECRET`: the webhook secret configured in Razorpay Dashboard. It is separate from the API key secret.
- `IMAGE_URL_SECRET`: long random secret used to sign short-lived image URLs. Keep the existing production value if already configured; do not rotate it casually because it invalidates outstanding links.
- `RAZORPAY_SUBSCRIPTION_PLAN_ID` is optional. If configured, the Worker fetches and verifies that it is a monthly INR ₹99 plan. If omitted, Acropin creates and stores a separate plan ID in D1 `app_kv` for Test Mode and Live Mode.

Test and Live subscriptions, API-key authorization, plan IDs and usage meters are explicitly separated by the Razorpay key mode. A Test Mode subscription never authorizes Live Mode traffic. When an account first creates a Live Mode key, an existing Test Mode key is revoked automatically.

Never commit secret values, paste them into source code, or expose the API key in browser JavaScript.

## Razorpay webhook

Configure this webhook URL in Razorpay Dashboard:

```
https://food-img.acropin.com/api/webhooks/razorpay
```

Use the same value for the Worker secret `RAZORPAY_WEBHOOK_SECRET`. Subscribe to:

- `subscription.authenticated`
- `subscription.activated`
- `subscription.charged`
- `subscription.updated`
- `subscription.pending`
- `subscription.halted`
- `subscription.paused`
- `subscription.resumed`
- `subscription.cancelled`
- `subscription.completed`
- `refund.created`
- `refund.processed`
- `refund.failed`
- `refund.speed_changed`

The endpoint verifies Razorpay's HMAC signature over the exact raw request body and deduplicates event IDs. Subscription lifecycle events re-fetch the current subscription from Razorpay before changing entitlement. Refund events are linked to an Acropin subscription payment by Razorpay payment ID; processed refunds are recorded separately and update the payment's partial/full refund total. Refund notifications for payments not belonging to this subscription product are ignored. Razorpay can also emit automatic-refund webhooks for payments that were never captured; those are retained in the refund audit ledger but excluded from customer refunded totals. Refund recording does not itself cancel the recurring subscription; cancellation remains a separate subscription lifecycle action. Razorpay should retry a webhook when the endpoint returns a 5xx response.

## Customer onboarding

1. Customer signs into the Acropin dashboard using Google.
2. Customer starts the monthly plan and completes Razorpay subscription authorization.
3. The API key becomes available only after the subscription is active.
4. Customer adds their website hostname, for example `menu.example.com`.
5. Acropin displays a TXT record. The customer publishes it in DNS and clicks **Verify**.
6. Customer stores the API key on their own backend and sends the verified hostname in `X-Acropin-Domain`.
7. The library returns short-lived signed image URLs. The customer backend passes those URLs to the menu frontend.

## API

Base URL:

```
https://food-img.acropin.com
```

Search approved images:

```sh
curl -fsS \
  -H "Authorization: Bearer $ACROPIN_API_KEY" \
  -H "X-Acropin-Domain: menu.example.com" \
  "https://food-img.acropin.com/api/v1/library?q=pizza&limit=20"
```

Match a batch of dish names:

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $ACROPIN_API_KEY" \
  -H "X-Acropin-Domain: menu.example.com" \
  -H "Content-Type: application/json" \
  -d '{"dishNames":["Veg Momos","Butter Chicken","Masala Dosa"]}' \
  "https://food-img.acropin.com/api/v1/library/match"
```

The response includes `imageUrl` values signed for the API key, image asset and verified domain. These URLs expire after one hour; request a fresh lookup when one expires. Every image request still rechecks the API key, subscription, verified domain and current asset approval. A customer can access approved public images and their own approved private images.

### Domain enforcement limitations

The domain is verified through DNS ownership and checked against the request's browser Origin/Referer when the signed image is loaded. This is a hotlink-control and tenant-separation measure, not a replacement for keeping the API key secret: non-browser HTTP clients can forge Referer headers. Do not treat signed URLs as DRM or publish customer API keys.

## Dashboard routes

- `GET /api/restaurant/billing`: subscription, key prefix, domain list, usage, and payment/refund history.
- `GET /api/admin/subscription-limits`: read the provisional or administrator-configured defaults.
- `PUT /api/admin/subscription-limits`: set monthly API request and custom upload defaults for new subscriptions only.
- `POST /api/restaurant/subscription/create`: create or reuse the pending Razorpay subscription.
- `POST /api/restaurant/subscription/verify`: verify the Razorpay Checkout callback signature.
- `POST /api/restaurant/subscription/cancel`: schedule renewal cancellation at the end of the paid cycle.
- `POST /api/restaurant/subscription/resume`: resume a paused Razorpay subscription.
- `POST /api/restaurant/api-key`: create an API key; `{"rotate":true}` revokes the previous key and returns a new one once.
- `POST /api/restaurant/domains`: register a hostname and receive its TXT record.
- `POST /api/restaurant/domains/:id/verify`: verify the DNS TXT record.
- `DELETE /api/restaurant/domains/:id`: remove a hostname.

## Database migration

Migration `0010_saas_subscriptions_api.sql` adds subscription, webhook, usage and domain tables plus API-key ownership fields. Migration `0011_subscription_refunds.sql` adds the refund ledger and payment refund totals. Apply both in order to the production D1 database only after the phase-2 verification gate, and before deploying code that uses these tables:

```sh
npx wrangler d1 migrations apply acropin-food-catalog --remote
```

Do not re-run SQL manually if Wrangler reports the migration as already applied. Take a D1 backup/export before applying the migration.

## Operational notes

- API keys are stored as SHA-256 hashes. The full key is returned only once at creation/rotation.
- Keys created under the previous free or one-time-payment model are not grandfathered into this recurring plan. After rollout, customers must activate a Razorpay subscription and generate a new subscription-linked key.
- Revoking, halting, pausing or expiring a subscription blocks API access even if the API key remains in D1.
- The Worker keeps the existing private R2 bucket `acropin-food-images`; no separate public R2 bucket is required.
- Never expose original/master R2 object URLs. Customer API responses use signed Worker URLs.
