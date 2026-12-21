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
  const inventory = new Map(rows.map(row => [key(row.name), row]));
  const seen = new Set<string>();
  return photos.map(({ file, name }, index) => {
    const error = dishNameError(name);
    if (error) throw new Error(`Photo ${index + 1}: ${error}`);
    const dish = inventory.get(key(name));
    if (dish && dish.status !== 'missing') throw new Error(`${dish.name} already has a photo or is in review.`);
    const identity = key(dish?.universalSlug || name);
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
