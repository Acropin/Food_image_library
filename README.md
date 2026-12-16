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
- Or contact the owner to request an API key for the food image API.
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

## Google contributor sign-in

Create a **Web application** OAuth client in [Google Auth Platform](https://console.cloud.google.com/auth/clients). Register `https://food-img.acropin.com/api/auth/google/callback` as the authorized redirect URI. For local testing, register `http://localhost:3000/api/auth/google/callback` on the development client.

Add `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_CALLBACK_URL` as Cloudflare Worker secrets (`wrangler secret put`) and redeploy. The website uses Cloudflare D1, R2 (`FOOD_ASSETS`), and a session signing secret (`CONTRIBUTOR_SESSION_SECRET` or `GITHUB_SESSION_SECRET`). Keep the OAuth secret in server-side settings.

Contributors sign in with GitHub, restaurant owners sign in with Google, and visitors can browse the public approved catalog without signing in.

### Restaurant catalog and approved menu previews

```sh
# Use an approved key. The existing API response supplies the signed image URLs.
curl -fsS -H "Authorization: Bearer $FOOD_LIBRARY_API_KEY" \
  'https://food-img.acropin.com/api/v1/catalog?search=dal'

# Use an approved dashboard asset's existing publicUrl, with its full HTTPS origin.
curl -fsSL "$FOOD_LIBRARY_PREVIEW_URL" -o dish.webp
```

Free and premium API keys have tier ceilings of 120/5,000 and 240/20,000
requests per minute/day respectively. Existing per-key settings still apply
below the tier ceiling. Admin key creation accepts `tier: "premium"`.
Existing subscription expiry continues to govern access to clean signed
downloads independently of the quota tier. Public menu previews are watermarked
and need no API key or catalog request once the URL is known.

### Prebuilt previews rollout

1. Use the existing Cloudflare Images binding named `IMAGES` for the master
   and watermarked preview. No processor server or processor secret is used.
   Follow the [production rollout](docs/food-image-rollout.md) for the existing
   Worker, D1 and R2. Verify the actual watermark before reopening writes.
2. Apply migrations 0005–0008 to D1 ahead of the Worker cutover. Pause legacy
   dashboard writes during migration and cutover. The old JSON value is kept
   for compatibility reads before the new table exists.
3. Run `npx tsx scripts/backfill-dashboard-previews.ts` with
   `FOOD_LIBRARY_ORIGIN` and `FOOD_LIBRARY_OWNER_KEY` in the operator's
   environment. Reruns resume from catalog metadata. Older URLs use live
   watermarking until their prebuilt preview exists. To retry publication to
   an optional CDN mirror, rerun with `PUBLISH_ALL=1`.
4. For the Worker bypass, create a **separate** R2 bucket for public previews.
   Keep the original bucket private. Bind the new bucket to the Worker as
   `PUBLIC_PREVIEWS` and connect a custom hostname such as
   `preview-images.acropin.com` under the same Cloudflare zone. Disable its
   r2.dev URL. Add **no Worker route** for that hostname. Set
   `PUBLIC_PREVIEW_ORIGIN=https://preview-images.acropin.com`.
5. In that zone, add a Cache Rule for the preview hostname and paths starting
   with `/previews/`. Mark those requests eligible for cache, set edge TTL
   to one day for successful image responses only, bypass caching for 4xx/5xx,
   and respect origin browser TTL (five minutes). Restrict the
   hostname to preview traffic. Set `IMAGE_PUBLIC_ORIGIN=https://food-img.acropin.com`,
   `IMAGE_CACHE_ZONE_ID`, and the Worker secret `IMAGE_CACHE_PURGE_TOKEN`
   with **Zone → Cache Purge → Purge** scoped to that zone. The mirror stays
   disabled until the purge configuration is present. Do not cache the
   authenticated dashboard or the original-image URLs with a blanket Cache Rule.
6. Add an hourly Cron Trigger to this Worker for purge retries and retention.
   `REJECTED_RETENTION_DAYS` defaults to 30, `PENDING_RETENTION_DAYS` to 90.
   Previously published and migrated assets are protected from automatic deletion.
   The public mirror contains only separately stored, watermarked previews.

Versioned Worker previews use a five-minute browser TTL and one-day CDN TTL.
The separate R2 hostname serves mirror hits without entering this Worker.
Cache API hits on the Worker route still count as Worker requests. Legacy URLs
still enter the Worker when a browser has to resolve them. Revocation removes
the mirror object and requests an exact-URL, zone-wide purge; already cached
browser copies may remain readable for up to the browser TTL.

For ordered production steps, verification probes, rollback commands, and
revocation timing, see the [food image rollout runbook](docs/food-image-rollout.md).

### Contributor uploads and restaurant lookup

Select or drop photos up to 2.2 MB (2,200,000 bytes) each. The form excludes oversized files locally.
For URL submissions the server checks the download length and stops oversized streams.
The internal processor and legacy backfill keep separate limits. Apply migrations through
0008 before switching the Worker. See [production rollout](docs/food-image-rollout.md).

Approved API keys can search approved public images with GET `/api/v1/library?q=dal&license=cc0`
or POST `/api/v1/library/match` with a JSON object containing a `dishNames` array of 1–100 names.
The batch retains input order and returns null for unmatched assets. Both use the key's
existing rate limits. The preview is a watermarked WebP up to 480 pixels wide.
