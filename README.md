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

### Restaurant image lookup API

Use an approved Food Images API key as a Bearer token. The library lookup shares
the existing API key rate limit. These endpoints return public, watermarked menu photos.

```bash
curl -H "Authorization: Bearer $FOOD_API_KEY" \
  'https://food-img.acropin.com/api/v1/library?q=dal&license=cc0&w=320&format=webp'
curl -H "Authorization: Bearer $FOOD_API_KEY" \
  'https://food-img.acropin.com/api/v1/library?slug=dal-fry'
curl -H "Authorization: Bearer $FOOD_API_KEY" \
  'https://food-img.acropin.com/api/v1/library?dishId=your-canonical-dish-id'
curl -X POST -H "Authorization: Bearer $FOOD_API_KEY" -H 'Content-Type: application/json' \
  -d '{"dishNames":["Dal Fry","Paneer Tikka"]}' \
  'https://food-img.acropin.com/api/v1/library/match?license=cc0'
```

Search returns `{ assets, nextOffset }`. Batch matching accepts up to 100 exact
dish names and returns `{ matches: [{ dishName, asset }] }`, with `null` for no
match. Each asset has `id`, `dishName`, `slug`, `canonicalDishId`, `imageUrl`,
`width`, `format`, `license`, and `attribution`. Widths are 160, 320 and 480.
Formats are WebP, AVIF and JPEG. The existing dashboard and signed catalog URLs
remain available. Legacy dashboard catalog reads without paging still return the
full result. Callers can request `limit` and `offset` for paged reads.

Apply D1 migration `0005_dashboard_rows.sql` before deploying this Worker.
It backfills the existing catalog, contributor and target JSON records while
preserving image IDs and object keys. Do not resume writes with an old Worker
against the retired JSON catalog after the cutover without reconciling row data.
A Cloudflare cron trigger is needed for automatic retention. Pending submissions
default to 90 days (`PENDING_RETENTION_DAYS`), rejected submissions to 30 days.
Published or historically imported assets are protected because external QR
snapshots may still reference them. Public preview bytes are cached internally
while callers revalidate access on each image request.
