import { matchCanonicalDish } from '../src/lib/catalog/matcher';
import { menuPhotos, type DashboardAsset } from './dashboard-assets';
import { versionPath, type ImageCacheEnv } from './dashboard-image-cache';

export interface MenuImageMatchInput {
  id: string;
  name: string;
  isVeg: boolean;
}

const portionWords = new Set(['half', 'full', 'regular', 'small', 'medium', 'large', 'plate', 'pcs', 'piece', 'pieces', 'bowl', 'cup']);
const safeModifiers = new Set(['crispy', 'best', 'delicious', 'tasty', 'homemade', 'traditional', 'authentic', 'special', 'style', 'recipe']);
const separator = /[^\p{L}\p{M}\p{N}]+/gu;

function toSlug(name: string): string {
  return name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
}

/**
 * Prefer exact canonical names and approved aliases. Fuzzy catalog guesses can
 * map unrelated menu items (for example, Chicken Burger to Butter Chicken).
 */
export function menuPhotoLookupSlug(name: string, isVeg: boolean): string | null {
  const words = name.toLowerCase().split(separator).filter((word) => word && !portionWords.has(word));
  if (!words.length) return null;
  const cleanName = words.join(' ');
  const canonical = matchCanonicalDish(cleanName);
  if (canonical.canonicalDish && (canonical.matchType === 'exact' || canonical.matchType === 'alias')) {
    const dietary = canonical.canonicalDish.dietary;
    if (isVeg && dietary === 'non-veg' || !isVeg && (dietary === 'veg' || dietary === 'vegan')) return null;
    return toSlug(canonical.canonicalDish.canonicalName);
  }

  // Generic descriptors can be dropped for vegetarian dishes such as Crispy
  // Corn. Keep meat and vegetarian labels intact so they cannot cross-match.
  const simple = words.filter((word) => !isVeg || !safeModifiers.has(word));
  return toSlug(simple.slice(0, 3).join(' ')) || null;
}

export async function matchMenuLibraryImages(
  db: ImageCacheEnv['DB'],
  items: MenuImageMatchInput[],
): Promise<Array<{ id: string; imageUrl: string }>> {
  if (!items.length) return [];
  const assets = await menuPhotos(db, '');
  const byName = new Map<string, (typeof assets)[number]>();
  for (const asset of assets) {
    if (asset.universalName && !byName.has(asset.universalName)) byName.set(asset.universalName, asset);
  }
  const matches: Array<{ id: string; imageUrl: string }> = [];
  for (const item of items) {
    const slug = menuPhotoLookupSlug(item.name, item.isVeg);
    const asset = slug ? byName.get(slug) : undefined;
    if (!asset) continue;
    const relative = asset.preview480Key
      ? versionPath(asset as unknown as DashboardAsset)
      : asset.publicUrl;
    const url = new URL(relative, 'https://food-img.acropin.com');
    const publicAssetPath = /^\/api\/images\/food-assets\/[A-Za-z0-9_/-]+\.(?:webp|png|jpe?g|avif)$/u;
    const previewPath = /^\/api\/images\/preview\/[a-f0-9]{20}\/[A-Za-z0-9_-]+[.]webp$/u;
    if (url.origin === 'https://food-img.acropin.com' && !url.search && !url.hash &&
        (publicAssetPath.test(url.pathname) || previewPath.test(url.pathname))) {
      matches.push({ id: item.id, imageUrl: url.href });
    }
  }
  return matches;
}
