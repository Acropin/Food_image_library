# Contributing to Acropin Food Image Library

Thank you for helping improve the shared restaurant-menu image library and its managed API.

## Architecture

- **Frontend (`src/`)**: Vite, React, and TypeScript dashboard for visitors, GitHub-authenticated contributors, and Google-authenticated restaurant customers.
- **Cloudflare Worker (`cloudflare/worker.ts`)**: Production entry point for static assets, public catalog endpoints, subscription-backed customer APIs, signed image delivery, and scheduled maintenance.
- **Dashboard services (`cloudflare/dashboard.ts`)**: OAuth, customer and contributor access, D1 persistence, R2 image operations, subscription billing, and administrative routes.
- **Image package (`packages/food-images/`)**: Reviewed, license-aware catalog packaged for npm.
- **Local server (`server.ts`)**: Express development/compatibility server; production API delivery is handled by the Cloudflare Worker.

## Local setup

```sh
git clone https://github.com/Acropin/Food_image_library.git
cd Food_image_library
npm ci
```

Use `.env.example` only for local development. Cloudflare and Razorpay secrets must be configured through their intended secret stores, never committed to the repository.

## Required checks

Run the checks before opening a pull request:

```sh
npm run build:food-images
npm test
npm run lint
npm run cloudflare:lint
npm audit --audit-level=high
npm run build
```

## Production changes

Production changes are gated. Follow [the image-delivery rollout runbook](docs/food-image-rollout.md) and [the SaaS API guide](docs/saas-subscriptions-api.md). Back up D1, verify pending migration state, and complete the documented test-mode checks before applying remote migrations or deploying Worker code. Do not run `cloudflare:migrate` or `cloudflare:deploy` as an unreviewed one-step shortcut.

## Pull request guidelines

- Keep changes focused, typed, and backed by tests.
- Preserve isolation between visitors, GitHub contributors, Google customers, and administrators.
- Avoid duplicate helpers and dead code; prefer the existing service/module boundaries.
- Never commit secrets, `.env*` files, tokens, or `.wrangler/` state.
- Include migration and rollback notes whenever a change alters persistent D1 or R2 data.
