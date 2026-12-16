# Food Image Library production deployment

This deployment reuses the Cloudflare resources already configured for the Worker:

- Worker: `acropin-food-api`
- D1: `acropin-food-catalog`
- Private R2 bucket: `acropin-food-images`
- Existing Cloudflare Images binding: `IMAGES`

There is no second R2 bucket, public R2 domain, new secret, or D1 migration required for this release. Keep the existing R2 bucket private. Approved preview images remain in `acropin-food-images` and are served through versioned Worker URLs.

## 1. Update and check the code

Run in the existing local checkout:

```bash
cd "$HOME/Desktop/Food_image_library"
git fetch origin
git switch main
git pull --ff-only origin main
npm ci
npm run build:food-images
npm test
npm run lint
npm run cloudflare:lint
npm run build
```

## 2. Deploy the existing Worker

Back up D1 before deployment. This release does not add a D1 migration.

```bash
BACKUP="$HOME/food-catalog-$(date +%Y%m%d-%H%M%S).sql"
npx wrangler d1 export acropin-food-catalog --remote --output="$BACKUP"
test -s "$BACKUP" && ls -lh "$BACKUP"

npx wrangler deploy --dry-run --keep-vars
npx wrangler deploy --keep-vars
```

Do not run `wrangler d1 migrations apply` for this release. No migration is required.

## 3. Verify image delivery and cache

```bash
curl -fsS https://food-img.acropin.com/api/v1/health
```

Get a versioned approved image URL from the catalog API and request it twice:

```bash
curl -I "https://food-img.acropin.com/api/images/preview/VERSION/ASSET_ID.webp"
curl -I "https://food-img.acropin.com/api/images/preview/VERSION/ASSET_ID.webp"
```

Expect Cloudflare's cache status to move from `MISS` on the first request to `HIT` on a later request at the same edge location. The browser receives a 5-minute cache policy; Cloudflare's edge cache receives a one-year policy for versioned previews. This keeps browser-held copies short-lived while allowing Cloudflare to reuse the image for a long period.

Cloudflare Workers Caching checks its cache before running the Worker. A cache hit avoids Worker CPU and the D1/R2 reads in the image handler, but the request is still counted as a Worker request. See [Workers Cache](https://developers.cloudflare.com/workers/cache/) and [cache configuration](https://developers.cloudflare.com/workers/cache/configuration/).

## 4. Security and revocation

- Keep `acropin-food-images` private. Do not enable a public `r2.dev` URL or attach a public R2 custom domain to it.
- Only approved, public images are served anonymously.
- Source masters and private images remain protected by the existing Worker authorization checks.
- Anonymous image responses carry a per-asset cache tag. When an image is rejected, revoked, made private, or deleted, the Worker purges that tag from its own cache.
- Versioned preview paths change when the underlying image, approval status, visibility, or updated timestamp changes.
- Browser caching is deliberately short so a visitor's local cache does not retain a revoked image for a year.

## Current limits

This change improves repeated image delivery, but it does not mean every request or API endpoint is cached. Catalog and authenticated API endpoints continue to execute the Worker. The first request for a new image URL also executes the Worker and reads its preview from the existing R2 bucket.

Monitor Worker requests, Worker CPU, D1 reads/writes, R2 operations, and Cloudflare Images transformations in the Cloudflare dashboard after deployment.
