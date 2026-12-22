# Acropin Food Images
 
An open-source library of food images for restaurant menus and food apps.
 
> **Status:** Early stage. Package version 0.1.0 has no images yet. You can help add the first ones.
 
## Problem it solves
 
Restaurants often cannot find good images for their menu items. Many also do not know if they are allowed to use an image. This project builds one shared, reviewed catalog with clear license details.
 
## How it works
 
<img width="1536" height="1024" alt="A contributor submits an image, it is optimized and checked, a maintainer reviews it, and approved images reach the npm package and API" src="https://github.com/user-attachments/assets/5e562aa7-f316-4b0c-bb1d-ebbcd99e8c34" />
 
1. A contributor opens a pull request with an image and its details.
2. Automated checks verify the license, size, name and duplicates.
3. A maintainer reviews the image and its rights.
4. After merge and release, the image is published in the npm package.
 
## Features
 
- 480 × 480 WebP images with metadata removed
- License and credit details for every image
- Duplicate checks and maintainer review
- Search by dish name, tag and license
- npm package with TypeScript types
- Contributor leaderboard
- Optional hosted API
 
## Folder structure
 
```text
contributions/<food-name>/   Source image and metadata.json
packages/food-images/        npm package
docs/                        Guides
```
 
Folder names use lowercase words with hyphens, such as `margherita-pizza`.
 
## How to use the images
 
```sh
npm install acropin-food-images
```
 
The examples below return results only after images are released.
 
```tsx
import { getFoodImage } from 'acropin-food-images';
 
const image = getFoodImage('margherita-pizza');
 
export function MenuItem() {
  return image ? <img src={image.url} alt={image.dishName} /> : null;
}
```
 
```ts
import { searchFoodImages } from 'acropin-food-images';
 
const results = searchFoodImages('pizza', { tags: ['vegetarian'] });
```
 
### Hosted API (optional, paid)
 
The npm package is free. A paid hosted API is also available for websites that want managed image delivery. See the [API guide](docs/saas-subscriptions-api.md) for pricing, limits and setup.
 
## How to contribute
 
1. Fork this repository.
2. Copy `contributions/_template/` and rename it to the dish name.
3. Add one image (at least 300 × 300 px, up to 15 MB).
4. Fill in `metadata.json`: source link, creator and license details.
5. Open a pull request.
 
Only share images you created or have permission to share under CC0 1.0 or CC BY 4.0. Do not copy images from search engines or stock sites without clear permission for this library.
 
Read [CONTRIBUTING.md](CONTRIBUTING.md) for the full checklist.
 
### Contributor recognition
 
Each month the top three contributors are named **Gold Chef**, **Silver Chef** and **Bronze Chef**. Only approved images earn points. These are badges, not cash rewards.
 
Images uploaded through the web dashboard are reviewed separately. They are not added to the npm package automatically.
 
## Self-hosting
 
The website runs on Cloudflare Workers, D1 and R2. Contributors sign in with GitHub and restaurant owners sign in with Google.
 
For Google sign-in, create a Web application OAuth client and set the redirect URI to `https://<your-domain>/api/auth/google/callback`. Add these as Worker secrets:
 
- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_CALLBACK_URL`
- `CONTRIBUTOR_SESSION_SECRET` or `GITHUB_SESSION_SECRET`
 
See the [rollout guide](docs/food-image-rollout.md) before deploying.
 
## Roadmap
 
- **Planned:** first set of reviewed images
- **Planned:** images grouped by category
- **Planned:** one combined `metadata.json` with categories
 
## License
 
- **Code:** [Apache License 2.0](packages/food-images/LICENSE)
- **Images:** each image has its own license (CC0 1.0 or CC BY 4.0). Check its license and credit text before use.
 
