/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DishDietary } from '../images/types.js';

export interface RawMenuItemInput {
  id?: string;
  name: string;
  category: string;
  price: number;
  description?: string;
  dietary?: DishDietary;
  spicyLevel?: number;
  isAvailable?: boolean;
}

export interface RawMenuJsonInput {
  restaurantName?: string;
  cuisine?: string;
  tagline?: string;
  categories?: string[];
  items?: RawMenuItemInput[];
  sections?: Array<{
    category: string;
    items: RawMenuItemInput[];
  }>;
}

/**
 * Normalizes raw input from either flat items array or hierarchical sections array.
 */
export function normalizeMenuInput(raw: unknown): RawMenuItemInput[] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Menu import payload must be a valid JSON object or array.');
  }

  // Case 1: Array of items directly
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => validateRawItem(item, idx));
  }

  const obj = raw as RawMenuJsonInput;

  // Case 2: { items: [...] }
  if (Array.isArray(obj.items)) {
    return obj.items.map((item, idx) => validateRawItem(item, idx));
  }

  // Case 3: { sections: [{ category: '...', items: [...] }] }
  if (Array.isArray(obj.sections)) {
    const flattened: RawMenuItemInput[] = [];
    let idx = 0;
    for (const section of obj.sections) {
      const category = typeof section.category === 'string' ? section.category.trim() : '';
      if (!category) throw new Error(`Section at index ${idx} is missing a required category.`);
      if (!Array.isArray(section.items)) {
        throw new Error(`Section "${category}" must contain an items array.`);
      }
      for (const item of section.items) {
        flattened.push(validateRawItem({ ...item, category: item.category || category }, idx++));
      }
    }
    return flattened;
  }

  throw new Error(
    'Unrecognized menu JSON structure. Expected a list of items or an object with "items" or "sections".'
  );
}

function validateRawItem(item: unknown, index: number): RawMenuItemInput {
  if (!item || typeof item !== 'object') {
    throw new Error(`Item at index ${index} is not an object.`);
  }
  const i = item as Record<string, unknown>;
  const name = typeof i.name === 'string' ? i.name.trim() : '';
  if (!name) {
    throw new Error(`Item at index ${index} is missing a required "name" field.`);
  }

  const price = typeof i.price === 'number'
    ? i.price
    : typeof i.price === 'string' && i.price.trim() ? Number(i.price) : Number.NaN;
  if (!Number.isFinite(price) || price < 0) {
    throw new Error(`Item at index ${index} must have a valid non-negative price.`);
  }
  const category = typeof i.category === 'string' ? i.category.trim() : '';
  if (!category) {
    throw new Error(`Item at index ${index} is missing a required "category" field.`);
  }
  const description = typeof i.description === 'string' ? i.description.trim() : '';
  const dietary = (['veg', 'non-veg', 'vegan'].includes(String(i.dietary))
    ? i.dietary
    : undefined) as DishDietary | undefined;

  return {
    id: typeof i.id === 'string' ? i.id : undefined,
    name,
    category,
    price,
    description,
    dietary,
    spicyLevel: typeof i.spicyLevel === 'number' ? i.spicyLevel : 0,
    isAvailable: i.isAvailable !== false,
  };
}
