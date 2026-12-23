import { dishLookup } from './priority-check.js';
import { prioritySlug } from '../import/priority-inventory.js';
import { dishNameError } from '../images/submission-name';
import type { InventoryTableRow } from '../server/dataset-target-store';

type Dish = Pick<InventoryTableRow, 'name' | 'universalSlug' | 'status'>;
export interface BatchPhoto { file: File; name: string }

export function batchPhotos(files: File[], selectedName: string): BatchPhoto[] {
  return files.map((file, index) => ({ file, name: index === 0 ? selectedName : '' }));
}

const key = (name: string) => name.trim().toLowerCase().replace(/[\s_-]+/gu, ' ');

// Resolve all assignments against the current inventory before sending any requests.
export function resolveBatch(photos: BatchPhoto[], rows: Dish[]) {
  const inventory = dishLookup(rows);
  const seen = new Set<string>();
  return photos.map(({ file, name }, index) => {
    const error = dishNameError(name);
    if (error) throw new Error(`Photo ${index + 1}: ${error}`);
    const dish = inventory(name);
    if (dish === null) throw new Error(`Photo ${index + 1}: Multiple dishes match. Use the individual inventory selector.`);
    if (dish && dish.status !== 'missing') throw new Error(`${dish.name} already has a photo or is in review.`);
    const identity = dish ? key(dish.universalSlug) : prioritySlug(name) || key(name);
    if (seen.has(identity)) throw new Error(`Choose only one photo for ${name}.`);
    seen.add(identity);
    return { file, name: dish?.name ?? name.trim(), slug: dish?.universalSlug };
  });
}

export function batchForm(photo: ReturnType<typeof resolveBatch>[number]) {
  const form = new FormData();
  form.append('image', photo.file);
  form.append('dishName', photo.name);
  if (photo.slug) form.append('universalName', photo.slug);
  else form.append('proposeDish', 'true');
  return form;
}

// Only equal-sized files can be identical. Read one at a time on phones.
export async function distinctPhotos(files: File[]) {
  const sizes = new Map<number, number>();
  for (const file of files) sizes.set(file.size, (sizes.get(file.size) ?? 0) + 1);
  const seen = new Set<string>();
  const unique: File[] = [];
  for (const file of files) {
    if (sizes.get(file.size)! > 1 && globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const key = new Uint8Array(digest).join('.');
      if (seen.has(key)) continue;
      seen.add(key);
    }
    unique.push(file);
  }
  return unique;
}
