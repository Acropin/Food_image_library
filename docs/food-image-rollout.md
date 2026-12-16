# Food Image Library production rollout

Run from the Food Image Library checkout on `main`.
Commands here are for the production operator. Stop on any failed check.
Use Node 24, an authenticated Wrangler session, and these shell variables.

```bash
set -euo pipefail
umask 077
git branch --show-current
npm ci
export FOOD_LIBRARY_ORIGIN=https://food-img.acropin.com
export FOOD_PREVIEW_ORIGIN=https://YOUR_PREVIEW_HOST
export FOOD_PREVIEW_BUCKET=acropin-food-public-previews
export FOOD_ZONE_ID=YOUR_ACROPIN_COM_ZONE_ID
export FOOD_OLD_MENU_URLS='https://food-img.acropin.com/api/images/food-assets/YOUR_SAVED_ASSET/v1/480.webp'
```

Use the existing Worker owner key as `FOOD_LIBRARY_OWNER_KEY` for verification.
The preview hostname and bucket are optional until step 4. The zone ID and
`IMAGE_CACHE_PURGE_TOKEN` are for step 5. Keep all secrets out of Git.

## 1. Verify the existing Cloudflare project

```bash
export CLOUDFLARE_ACCOUNT_ID=277e9a5ff18c63bed6e324cf7aa313e5
npx wrangler whoami
npm test
npm run cloudflare:lint
npm run build
node scripts/prepare-food-rollout-config.mjs 3
npx wrangler deploy --dry-run --config .food-rollout-3.json
```

Expect the acropin account, passing tests and bindings for IMAGES, DB
(acropin-food-catalog), FOOD_ASSETS (acropin-food-images) and ASSETS.
No remote change needs rollback at this step. Use only the Cloudflare
Images binding for uploads and backfill. No external Sharp server is required.
Each new upload requests two outputs, with at most two additional attempts
per output if oversized. Backfill requests only the preview. Monitor the
[Images allowance](https://developers.cloudflare.com/images/pricing/).

## 2. Freeze legacy writes

In Cloudflare Security → WAF → Custom rules, add a temporary Block rule on the
production zone with this expression.

```text
(http.host eq "food-img.acropin.com" and starts_with(http.request.uri.path, "/api/") and http.request.method in {"POST" "PUT" "PATCH" "DELETE"})
```

Disable this Worker's workers.dev and preview endpoints during the freeze.
Pause other writers and sync jobs. Restrict the rollout to the canonical host.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$FOOD_LIBRARY_ORIGIN/api/images/upload"
npx --no-install tsx scripts/verify-food-rollout.ts --legacy
```

**Expect** HTTP 403 and a corresponding WAF Block event in Security → Events.
The status alone cannot distinguish a WAF block from application auth. Saved
menu URLs should all pass. **Rollback before migration** disable the freeze
rule and restore prior hostname settings.

## 3. Back up D1, apply migrations 0005–0009, and switch the Worker

With writes frozen, record the current Worker version ID from the first
command. Keep the backup restricted and outside Git.

```bash
npx wrangler deployments list
npx wrangler d1 export acropin-food-catalog --remote --output="$HOME/food-catalog-$(date +%Y%m%d-%H%M%S).sql"
npx wrangler d1 migrations list acropin-food-catalog --remote
npx wrangler d1 migrations apply acropin-food-catalog --remote
node scripts/prepare-food-rollout-config.mjs 3
npm run build
npx wrangler deploy --keep-vars --config .food-rollout-3.json
npx --no-install tsx scripts/verify-food-rollout.ts --watermark
FOOD_ROLLOUT_STAGE=3 npx --no-install tsx scripts/verify-food-rollout.ts --status
npx --no-install tsx scripts/verify-food-rollout.ts --legacy
npx wrangler d1 execute acropin-food-catalog --remote --command \
  "SELECT (SELECT coalesce(json_array_length(value_json),0) FROM app_kv WHERE key='app-data/catalog.json') AS legacy_rows, (SELECT count(*) FROM dashboard_assets) AS new_rows;"
```

**Expect** 0005 dashboard rows, 0006 purge queue, 0007 API key tiers, 0008 upload limits,
and 0009 atomic dish claims to be pending initially. All five should then show as applied.
The 0009 migration creates a claim table and backfills active dish slugs without deleting
or rewriting existing image rows. The Worker should
report mode `legacy`, processor configured, and matching catalog counts
before post-cutover writes. Keep legacy alternate hosts disabled during the
rollout. Disable the freeze after checks pass and verify one authorized test
upload before inviting contributors back.

The owner-only watermark probe processes a gray control and checks actual
lettering contrast. It writes no R2 or D1 records. Expect both probe checks
to pass. A failure means keep writes paused and roll back. Local Wrangler
may silently skip draw operations, so never publish simulator output.

**Rollback while writes are still frozen** use
`npx wrangler rollback YOUR_PREVIOUS_WORKER_VERSION_ID` and verify old menu
URLs. Leave the additive tables in place. **After writes resume**, freeze
writes before any rollback. The old Worker writes JSON and cannot see new
catalog rows. Fix forward with the row-based Worker, or reconcile/export
post-cutover writes before returning to a legacy release.

## 4. Attach the separate, public-preview R2 bucket

```bash
npx wrangler r2 bucket create "$FOOD_PREVIEW_BUCKET"
node scripts/prepare-food-rollout-config.mjs 4
npx wrangler deploy --keep-vars --config .food-rollout-4.json
FOOD_ROLLOUT_STAGE=4 npx --no-install tsx scripts/verify-food-rollout.ts --status
```

In R2 → new preview bucket → Settings → Custom Domains, attach the hostname
in `FOOD_PREVIEW_ORIGIN`. Keep the preview bucket's r2.dev endpoint disabled.
In Workers & Pages → Domains & Routes, confirm no Worker route or wildcard
matches that hostname. Verify all public access is disabled on the *separate*
private master bucket.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$FOOD_PREVIEW_ORIGIN/previews/rollout-probe-missing.webp"
```

**Expect** mirror binding configured and HTTP 404 from the empty bucket.
Publication is disabled until purge settings are configured. **Rollback**
disconnect the preview custom domain and deploy `.food-rollout-3.json`.
Keep both buckets and their data.

## 5. Add cache policy, watermark header, and purge credentials

In Cloudflare Cache Rules, match the exact preview hostname and paths starting
with `/previews/`. Make successful images cache eligible for one day at the
CDN. Bypass caching for 4xx/5xx. Set browser TTL to respect origin (300 seconds).
Keep blanket cache rules off the Worker/API hostname.

Add a response header transform rule for the same host/path and successful
responses only (`http.response.code eq 200`). Set
`X-Acropin-Watermarked: 1` and `CDN-Cache-Control: public, max-age=86400`.
Only the application should write pre-watermarked previews to that path. The
Cache Rule independently controls actual edge caching.

Create a token with **Zone → Cache Purge → Purge** limited to the zone containing
both hostnames, and verify `FOOD_ZONE_ID` is that zone's ID.

```bash
printf '%s' "$IMAGE_CACHE_PURGE_TOKEN" | npx wrangler secret put IMAGE_CACHE_PURGE_TOKEN
node scripts/prepare-food-rollout-config.mjs 5
npx wrangler deploy --keep-vars --config .food-rollout-5.json
FOOD_ROLLOUT_STAGE=5 npx --no-install tsx scripts/verify-food-rollout.ts --status
```

**Expect** processor, mirror, and purge settings present. This does not check
token privileges. The revocation test below exercises them. **Rollback**
disable the preview rules, disconnect the preview hostname, and deploy
`.food-rollout-4.json`. Purge affected cached preview URLs before reopening it.

## 6. Turn on retention and purge retries

```bash
node scripts/prepare-food-rollout-config.mjs 6
npx wrangler deploy --keep-vars --config .food-rollout-6.json
FOOD_ROLLOUT_STAGE=6 npx --no-install tsx scripts/verify-food-rollout.ts --status
```

**Expect** an every-five-minute cron trigger in Worker settings. Check one
scheduled invocation in Workers Logs after the next five-minute boundary.
The status check prints queued purges. Defaults are 30 days for rejected and
90 for abandoned pending submissions. Migrated and previously published images
are protected. **Rollback** deploy `.food-rollout-5.json` to remove the
trigger. Investigate any queued purge failures before reopening a disabled CDN.

## 7. Backfill and verify

```bash
npx --no-install tsx scripts/backfill-dashboard-previews.ts
npx --no-install tsx scripts/backfill-dashboard-previews.ts --apply --publish-all
npx --no-install tsx scripts/backfill-dashboard-previews.ts --require-ready
FOOD_ROLLOUT_STAGE=7 npx --no-install tsx scripts/verify-food-rollout.ts --status
npx --no-install tsx scripts/verify-food-rollout.ts --legacy
```

**Expect** counts for legacy total, legacy ready, legacy missing, all ready
and missing, and approved missing. The default is GET/HEAD only. A ready
record must have a physical, bounded WebP object. Rerun after any failures.
Ready images are skipped unless you use `--publish-all` to retry publishing
to the CDN mirror. Cutover requires `approvedMissing: 0`. Record any
non-approved submissions that still need a preview before approval.

**Rollback** stop the backfill and leave delivery in legacy mode. Partial work
is safe to resume. No existing master needs to be deleted or replaced.

## 8. Enable prebuilt-only delivery

```bash
npx --no-install tsx scripts/backfill-dashboard-previews.ts --enable-prebuilt
FOOD_ROLLOUT_STAGE=8 npx --no-install tsx scripts/verify-food-rollout.ts --status
export FOOD_PUBLIC_PREVIEW_URL='https://YOUR_PREVIEW_HOST/previews/YOUR_VERSION/YOUR_ASSET.webp'
export FOOD_MASTER_PROBE_URL='https://YOUR_PREVIEW_HOST/food-assets/YOUR_ASSET/v1/master.webp'
npx --no-install tsx scripts/verify-food-rollout.ts --media
```

Get the CDN URL from the Location header of an approved saved menu URL.
**Expect** `prebuilt` mode, zero missing approved previews, and PASS for the
WebP and byte budget, watermark header, cache policy, repeat hit, denied
direct master probe, and saved menu URL tests. The master probe checks one
candidate URL. The private R2 bucket settings are the separate access check.

Cutover records fresh R2 checks in bounded batches and refuses approved
assets without matching receipts. If a preview disappears after cutover,
the Worker fails closed. **Rollback** run
`npx --no-install tsx scripts/backfill-dashboard-previews.ts --legacy`, then
`FOOD_ROLLOUT_STAGE=7 npx --no-install tsx scripts/verify-food-rollout.ts --status`.
This restores the live-watermark fallback for legacy assets only.

## Revocation timing check

Upload and approve one test photo that no active menu uses. Record
`FOOD_TEST_ASSET_ID`, its exact saved Worker URL in `FOOD_TEST_LEGACY_URL`, and
the exact CDN redirect destination in `FOOD_TEST_CDN_URL`. Warm the CDN URL
and confirm a repeat hit. Use the same URLs with no cache-busting query.

```bash
curl -fsS -o /dev/null -D - "$FOOD_TEST_CDN_URL"
curl -fsS -o /dev/null -D - "$FOOD_TEST_CDN_URL"
export FOOD_REVOKED_AT_MS="$(node -p 'Date.now()')"
curl -fsS -X PATCH -H "Authorization: Bearer $FOOD_LIBRARY_OWNER_KEY" \
  -H 'Content-Type: application/json' --data '{"status":"revoked"}' \
  "$FOOD_LIBRARY_ORIGIN/api/images/catalog/$FOOD_TEST_ASSET_ID/status" | jq -e '.asset.approvalStatus == "revoked"'
export FOOD_REVOKE_URLS="$FOOD_TEST_CDN_URL $FOOD_TEST_LEGACY_URL"
npx --no-install tsx scripts/verify-food-rollout.ts --watch-revocation
FOOD_ROLLOUT_STAGE=8 npx --no-install tsx scripts/verify-food-rollout.ts --status
```

The PATCH removes the mirror object and triggers a zone-wide purge. If it
reports a purge failure, the status may already be revoked. Check queued purges
and watch the next cron retry. Record the seconds to denial for each URL, probe
location, and pending queue size. One probe does not prove global propagation.
Browsers that have already cached the response may keep it for up to their
short browser TTL. Never use a cache-buster or a forced revalidation to
declare this test passed.

## First-day free-tier checklist

- **Workers:** monitor the UTC day against 100,000 requests. A Worker Cache
  API hit still counts. Check that repeat traffic uses the direct R2 CDN
  hostname instead of resolving the legacy Worker URL on every view.
- **D1:** monitor 5 million rows read and 100,000 rows written per day.
  Track migration and backfill bursts separately. Watch moderation writes
  and the purge queue.
- **R2 Standard:** monitor the monthly 1 million Class A and 10 million
  Class B free allowances, along with storage for both buckets. Check that
  CDN hits do not repeatedly fetch from R2.
- **Images:** public dashboard views should cause zero transforms after
  cutover. Separate signed API and other workloads from dashboard traffic.
  Uploads, the watermark probe and backfill still use transformations.

[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) ·
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) ·
[R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Local rollout preparation report

This historical Sharp benchmark does not measure the Cloudflare binding. The local tool ran on 22 original real food photographs. Six
Wikimedia Commons originals carried Apple iPhone 15 Pro Max EXIF and were
5.67–7.96 MiB. Two additional Unsplash originals were above 5 MiB, with no
camera model in their metadata. Five 48.77 MP iPhone files were rejected by
the previous 48 MP decode guard. The rollout build raises that guard to
50 MP without increasing either stored byte cap. All 22 passed on rerun.

| Output | Average | Maximum | Over-cap rejections |
| --- | ---: | ---: | ---: |
| WebP master | 120.20 KiB | 145.89 KiB | 0 |
| Watermarked WebP preview | 35.52 KiB | 52.93 KiB | 0 |

Repeat with your own files using
`npx --no-install tsx scripts/measure-food-previews.ts /path/to/photos`.
Use the camera originals for this check. The script does not upload or save
the photos or their converted outputs. Sample phone sources include
[Mazurek cake](https://commons.wikimedia.org/wiki/File:Mazurek_cake,_Polish_Easter_food_in_Brisbane,_2025.jpg)
and [Taipa char siu rice](https://commons.wikimedia.org/wiki/File:Taipa_Ferry_Terminal_food_court_char_siu_rice_13-03-2025.jpg).

Local checks exercised the cutover refusal with a missing R2 object, the
approved-metadata gate, mode rollback, and mocked revocation. The operator
must still measure CDN revocation time and verify Cloudflare settings, quotas,
bindings, live redirects, header policy, and purge privileges.

## Free-tier CDN-first delivery

Public, approved image previews are copied from the private `acropin-food-images`
bucket to the separate public `acropin-food-public-previews` bucket. Only
versioned 480px WebP derivatives are mirrored; source masters and private or
pending uploads remain in the private bucket.

The Worker returns a direct URL on `https://images.acropin.com` only after the
public object write succeeds and the D1 `publicPreviewVersion` marker matches
the current asset version. Public preview URLs are immutable and cached for one
year. Approval/revocation changes use the queued Cloudflare cache purge path.

### One-time Cloudflare setup

1. Create the R2 bucket `acropin-food-public-previews` in Standard storage.
2. In that bucket's Settings, connect the custom domain `images.acropin.com`.
   Do not enable the `r2.dev` development URL for production.
3. Configure a zone-scoped API token with Cache Purge permission for the
   `acropin.com` zone. Store the token as the Worker secret
   `IMAGE_CACHE_PURGE_TOKEN`; store the zone ID as `IMAGE_CACHE_ZONE_ID`.
4. Deploy with the `PUBLIC_PREVIEWS` R2 binding and
   `PUBLIC_PREVIEW_ORIGIN=https://images.acropin.com`.
5. Apply migration `0010_contributor_lookup_indexes.sql` before deploying
   the Worker version that uses the new contributor lookup columns.

The scheduled Worker trigger retries queued invalidations and mirrors up to five
older approved previews per run. Newly approved images are mirrored immediately
in the review background task. The public bucket must contain only approved
public derivatives; never copy masters, private assets, or pending submissions.

If the public-preview bucket or purge credentials are not configured, the
application safely falls back to its existing Worker image route. This fallback
preserves functionality but does not provide the Worker-request savings of the
CDN path.
