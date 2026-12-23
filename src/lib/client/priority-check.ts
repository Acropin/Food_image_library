import { inventoryKey } from '../images/inventory-match.js';
import { dishNameError } from '../images/submission-name.js';
import { parseDatasetTargetImport } from '../import/dataset-target-import.js';
import { prioritySlug } from '../import/priority-inventory.js';
import type { InventoryTableRow } from '../server/dataset-target-store.js';

type Dish = Pick<InventoryTableRow, 'name' | 'universalSlug' | 'status' | 'priority' | 'region' | 'dietary'>;

// An alias can identify more than one regional dish. Never silently pick the last one.
export function dishLookup<T extends Pick<Dish, 'name' | 'universalSlug'>>(rows: T[]) {
  const index = new Map<string, T | null>();
  for (const row of rows) {
    for (const key of [inventoryKey(row.name), inventoryKey(row.universalSlug), prioritySlug(row.name)]) {
      if (key) index.set(key, index.has(key) && index.get(key) !== row ? null : row);
    }
  }
  return (name: string) => {
    const direct = index.get(inventoryKey(name));
    const slug = index.get(prioritySlug(name));
    if (direct !== undefined && slug !== undefined && direct !== slug) return null;
    return direct === undefined ? slug : direct;
  };
}

export function checkPriorities(raw: string, lookup: ReturnType<typeof dishLookup<Dish>>) {
  const skipped = new Map<string, Set<string>>();
  function skip(reason: string, name: string) {
    if (!skipped.has(reason)) skipped.set(reason, new Set());
    skipped.get(reason)!.add(name);
  }
  const accepted = new Map<string, { name: string; region?: string; dietary: string; line: string }>();
  const conflicts = new Set<string>();
  for (const item of parseDatasetTargetImport(raw, true)) {
    const dish = lookup(item.name);
    const name = dish?.name ?? item.name;
    const slug = prioritySlug(name);
    if (dish === null || (dish && (
      lookup(dish.name) !== dish ||
      (item.region && dish.region && inventoryKey(item.region) !== inventoryKey(dish.region)) ||
      (item.dietary !== 'unknown' && dish.dietary !== 'unknown' && item.dietary !== dish.dietary)
    ))) {
      skip('Check dish match', item.name);
      continue;
    }
    if (dish?.status === 'available') { skip('Photo already available', name); continue; }
    if (dish?.status === 'in_review') { skip('In review', name); continue; }
    if (dish?.priority) { skip('Already prioritized', name); continue; }
    if (dishNameError(name) || !slug || slug.length > 100) { skip('Invalid dish name', name); continue; }
    const prior = accepted.get(slug);
    if (conflicts.has(slug) || (prior && (
      (prior.region && item.region && inventoryKey(prior.region) !== inventoryKey(item.region)) ||
      (prior.dietary !== 'unknown' && item.dietary !== 'unknown' && prior.dietary !== item.dietary)
    ))) {
      accepted.delete(slug);
      conflicts.add(slug);
      skip('Check dish match', prior?.name ?? name);
      continue;
    }
    if (prior) { skip('Repeated in list', prior.name); continue; }
    const line = [name, item.category, item.dietary, item.region, item.notes, item.sourceId]
      .map(value => value ? '"' + value.replaceAll('"', '""') + '"' : '').join(',');
    accepted.set(slug, { name, region: item.region, dietary: item.dietary, line });
  }
  const lines = Array.from(accepted.values(), row => row.line);
  const text = lines.length ? 'item_name,category,dietary,region,notes,item_id\n' + lines.join('\n') : '';
  if (text.length > 3 * 1024 * 1024) throw new Error('Split this list into smaller groups and try again.');
  return { text, count: lines.length, skipped };
}
