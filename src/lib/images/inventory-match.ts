import type { DatasetTargetItem, ImageAsset } from './types.js';
import { dishNameError } from './submission-name.js';

// Legacy CSV slugs may use spaces or underscores. Avoid fuzzy matches
// here: a similar dish still needs its own photo.
export function inventoryKey(value?: string) {
  return value?.trim().toLowerCase().replace(/[ _-]+/g, '-') ?? '';
}

export function indexInventoryAssets<T extends ImageAsset>(assets: T[], targets: DatasetTargetItem[]) {
  const seenNames = new Set<string>();
  const ambiguousNames = new Set<string>();
  for (const target of targets) {
    const name = inventoryKey(target.name);
    if (seenNames.has(name)) ambiguousNames.add(name);
    seenNames.add(name);
  }
  const slugs = new Map<string, T>();
  const names = new Map<string, T | undefined>();
  const ids = new Map<string, T>();
  for (const asset of assets) {
    const slug = inventoryKey(asset.universalName || asset.dishName);
    if (!slug || slugs.has(slug)) continue; // newest first
    slugs.set(slug, asset);
    const name = inventoryKey(asset.dishName);
    if (name && !ambiguousNames.has(name)) names.set(name, names.has(name) ? undefined : asset);
    if (asset.canonicalDishId && !ids.has(asset.canonicalDishId)) ids.set(asset.canonicalDishId, asset);
  }
  return {
    find: (target: DatasetTargetItem) => slugs.get(inventoryKey(target.universalSlug))
      ?? ids.get(target.id) ?? names.get(inventoryKey(target.name)),
  };
}

export function proposedTarget(asset: ImageAsset): DatasetTargetItem | undefined {
  if (!asset.proposeDish || asset.approvalStatus !== 'approved' || asset.visibility === 'private'
      || dishNameError(asset.dishName) || !asset.universalName) return;
  return {
    id: crypto.randomUUID(), name: asset.dishName.trim(), universalSlug: asset.universalName,
    category: 'Uncategorized', dietary: 'unknown', createdAt: new Date().toISOString(),
  };
}

export function hasTarget(targets: DatasetTargetItem[], asset: ImageAsset) {
  const slug = inventoryKey(asset.universalName);
  const name = inventoryKey(asset.dishName);
  return targets.some(t => inventoryKey(t.universalSlug) === slug ||
    t.id === asset.canonicalDishId || inventoryKey(t.name) === name);
}
