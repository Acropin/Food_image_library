# Food Image Library production deployment

This deployment reuses the existing Cloudflare resources:

- Worker: `acropin-food-api`
- D1: `acropin-food-catalog`
- Private R2 bucket: `acropin-food-images`
- Existing Cloudflare Images binding: `IMAGES`

There is no second R2 bucket, public R2 domain, new secret, or D1 migration required for the image-cache changes in this release. Keep the R2 bucket private: approved preview images remain in `acropin-food-images`, and the Worker returns them through versioned public URLs.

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

Back up D1 before deployment. This release does not add a D1 migration, but keeping a backup before any production rollout is sensible.

```bash
BACKUP="$HOME/food-catalog-$(date +%Y%m%d-%H%M%S).sql"
npx wrangler d1 export acropin-food-catalog --remote --output="$BACKUP"
test -s "$BACKUP" && ls -lh "$BACKUP"

npx wrangler deploy --dry-run --keep-vars
npx wrangler deploy --keep-vars
```

Do not run `wrangler d1 migrations apply` for this release. No migration is required.

## 3. Verify the service

```bash
curl -fsS https://food-img.acropin.com/api/v1/health
```

Get one approved image URL from the existing catalog endpoint, then request it twice:

```bash
curl -I "https://food-img.acropin.com/api/images/preview/VERSION/ASSET_ID.webp"
curl -I "https://food-img.acropin.com/api/images/preview/VERSION/ASSET_ID.webp"
```

The image response should include a long immutable browser cache policy and an asset cache tag. Cloudflare Workers Caching serves cache hits without invoking the Worker, so cache hits avoid Worker CPU and D1/R2 reads. Requests are still counted as Worker requests; the request allowance is not bypassed by the cache.

## 4. Security and revocation

- Keep `acropin-food-images` private. Do not enable a public `r2.dev` URL or attach a public R2 custom domain to it.
- Only approved, public images are served anonymously.
- Source masters and private images remain protected by the existing Worker authorization checks.
- Every preview response is tagged by asset ID. When an asset is rejected, revoked, made private, or deleted, the Worker purges the corresponding cache tag.
- Versioned preview paths change when the underlying image or its approval/visibility state changes.

## Current limits

This change improves repeated image delivery, but it does not mean every request or every API endpoint is cached. Catalog and authenticated API endpoints continue to execute the Worker. The first request for a new image URL also executes the Worker and reads its preview from the existing R2 bucket.

Monitor Worker requests, Worker CPU, D1 reads/writes, R2 operations, and Cloudflare Images transformations in the Cloudflare dashboard after deployment.
