import { inventoryKey } from '../images/inventory-match.js';
import { dishNameError } from '../images/submission-name.js';
import type { DatasetTargetItem } from '../images/types.js';
import { parseDatasetTargetImport } from './dataset-target-import.js';

export type QueueAction = 'prepend' | 'clear';

export function prioritySlug(name: string) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function priorityItems(raw: string, action: QueueAction): DatasetTargetItem[] {
  if (action === 'clear') return [];
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 3 * 1024 * 1024) {
    throw new Error('Paste dish names or choose a menu file up to 3 MB.');
  }
  const now = new Date().toISOString();
  return parseDatasetTargetImport(raw, true).map(row => {
    const error = dishNameError(row.name);
    if (error) throw new Error(error);
    // Avoid the fuzzy catalog matcher here. Similar names and different
    // portion sizes must not silently collapse into a single priority.
    const universalSlug = prioritySlug(row.name);
    if (!universalSlug || universalSlug.length > 100) throw new Error('Invalid dish name: ' + row.name);
    return {
      id: crypto.randomUUID(), name: row.name, category: row.category, dietary: row.dietary,
      region: row.region, sourceIds: row.sourceId ? [row.sourceId] : undefined,
      notes: row.notes, universalSlug, createdAt: now,
    };
  });
}

// Keep natural inventory order and immutable target IDs. Retrying a list puts
// the same dishes first without cloning targets or losing earlier priorities.
export function updateQueue(existing: DatasetTargetItem[], incoming: DatasetTargetItem[]) {
  const targets = existing.slice();
  const names = new Map<string, DatasetTargetItem>();
  const slugs = new Map<string, DatasetTargetItem>();
  function remember(item: DatasetTargetItem) {
    const name = inventoryKey(item.name);
    const slug = inventoryKey(item.universalSlug);
    if (!names.has(name)) names.set(name, item);
    if (!slugs.has(slug)) slugs.set(slug, item);
  }
  existing.forEach(remember);
  const order = new Map<string, number>();
  for (const item of incoming) {
    const found = names.get(inventoryKey(item.name)) ?? slugs.get(inventoryKey(item.universalSlug));
    if (!found) {
      targets.push(item);
      remember(item);
    }
    const id = found?.id ?? item.id;
    if (!order.has(id)) order.set(id, order.size + 1);
  }
  const duplicates = incoming.length - order.size;
  if (incoming.length) {
    for (const item of existing.filter(t => t.priority).sort((a, b) => a.priority! - b.priority!)) {
      if (!order.has(item.id)) order.set(item.id, order.size + 1);
    }
  }
  return {
    value: targets.map(item => ({ ...item, priority: order.get(item.id) })),
    result: { addedCount: targets.length - existing.length, duplicates, total: targets.length },
  };
}

export function priorityFirst<T extends { priority?: number; status: string }>(rows: T[]) {
  const rank = (item: T) => item.status === 'missing' && item.priority ? item.priority : Number.MAX_SAFE_INTEGER;
  return rows.sort((a, b) => rank(a) - rank(b));
}
