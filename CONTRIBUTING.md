# Contributing to Acropin-SharpVips

Thank you for helping grow the shared restaurant menu image library and Cloudflare edge API.

## Architecture Overview

- **Frontend (`src/`)**: Vite + React + TypeScript UI with three distinct role flows:
  - **Visitor**: Public approved catalog and contributor leaderboard (no sign-in required).
  - **Contributor (GitHub OAuth)**: Mobile-friendly single and bulk dish photo uploads, target inventory progress, and monthly leaderboard.
  - **Restaurant Owner (Google OAuth)**: Restaurant dish photo staging/review queue, subscription plans, and `/api/v1/catalog` Web API access.
- **Backend (`cloudflare/`)**:
  - `cloudflare/worker.ts`: Main Cloudflare Worker entrypoint serving static assets (`env.ASSETS`), `/api/v1/*` edge APIs (with Durable Object per-key rate limiting and `caches.default` edge caching), and delegating `/api/*` dashboard routes.
  - `cloudflare/dashboard.ts`: Dashboard OAuth (GitHub & Google PKCE), D1 `app_kv` persistence, R2 `FOOD_ASSETS` storage, and Cloudflare Images WebP optimization/watermarking.
  - `cloudflare/migrations/`: D1 SQL schema migrations.

## Local Setup

```bash
git clone https://github.com/Acropin/Food_image_library.git
cd Food_image_library
npm install
```

Copy `.env.example` if running the local Express development server, or use Wrangler for Cloudflare Worker development.

## Required Checks Before Opening a PR

Run all checks locally and ensure they pass with zero errors:

```bash
npm test
npm run lint
npm run cloudflare:lint
npm run build
```

## Deployment (Maintainers)

```bash
npm run build
npm run cloudflare:migrate
npm run cloudflare:deploy
```

## Pull Request Guidelines

- Keep changes focused and well-typed (no `any` leaks or suppressed TypeScript errors).
- Preserve role isolation between Visitors, Contributors (GitHub), and Restaurant Owners (Google).
- Never commit secrets, `.env*` files, or `.wrangler/` state.
- Add unit tests under `src/lib/**` for new catalog, auth, or storage logic.
