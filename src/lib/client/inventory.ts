import type { InventoryTableRow } from '../server/dataset-target-store';

export interface DatasetResponse {
  totalTargetDishes: number;
  completedCount: number;
  missingCount: number;
  pendingCount: number;
  coveragePercent: number;
  rows: InventoryTableRow[];
}

type WireRow = Omit<InventoryTableRow, 'status' | 'fileSizeKb'> & {
  status: InventoryTableRow['status'] | 'approved' | 'pending_review';
  sizeKb?: number;
  fileSizeKb?: number;
};

// Cloudflare returns asset statuses. The local server already uses inventory statuses.
export function inventoryData(data: { rows: WireRow[] }): DatasetResponse {
  let completedCount = 0;
  let pendingCount = 0;
  const rows = data.rows.map((row): InventoryTableRow => {
    const status = row.status === 'approved' ? 'available'
      : row.status === 'pending_review' ? 'in_review' : row.status;
    if (status === 'available') completedCount++;
    if (status === 'in_review') pendingCount++;
    return { ...row, status, fileSizeKb: row.fileSizeKb ?? row.sizeKb ?? 0 };
  });
  return {
    rows, totalTargetDishes: rows.length, completedCount, pendingCount,
    missingCount: rows.length - completedCount - pendingCount,
    coveragePercent: rows.length ? Math.round(completedCount * 1000 / rows.length) / 10 : 0,
  };
}
