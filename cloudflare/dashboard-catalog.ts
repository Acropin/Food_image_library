const publicStatus = 'approved';
const publicVisibility = 'public';
export const publicAssetSql = `status = '${publicStatus}' AND visibility = '${publicVisibility}'`;
export async function readRows<T>(db: D1Database, sql: string, ...params: (string | number)[]): Promise<T[]> {
  const rows = await db.prepare(sql).bind(...params).all<{ data: string }>();
  return rows.results.map(({ data }) => JSON.parse(data) as T);
}

export async function reserveUpload(db: D1Database, subject: string, limit: number): Promise<string | null> {
  limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 250;
  const day = new Date().toISOString().slice(0, 10);
  const result = await db.prepare(`INSERT INTO dashboard_upload_limits(subject, day, count) VALUES (?, ?, 1)
    ON CONFLICT(subject) DO UPDATE SET day = excluded.day,
    count = CASE WHEN day < excluded.day THEN 1 ELSE count + 1 END
    WHERE day < excluded.day OR (day = excluded.day AND count < ?)`).bind(subject, day, limit).run();
  return result.meta.changes === 1 ? day : null;
}


/** Refund one reservation only for the UTC day on which it was acquired. */
export async function releaseUploadReservation(db: D1Database, subject: string, day: string): Promise<boolean> {
  const result = await db.prepare(`UPDATE dashboard_upload_limits
    SET count = count - 1 WHERE subject = ? AND day = ? AND count > 0`).bind(subject, day).run();
  return result.meta.changes === 1;
}
