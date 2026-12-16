/**
 * Compare-and-swap updates for JSON documents stored in D1 app_kv.
 * Mutators must be pure because a conflicting write can cause them to run again.
 */
export async function mutateKvJson<T, R>(
  db: D1Database,
  key: string,
  fallback: T,
  mutate: (current: T) => { value: T; result: R },
  maxAttempts = 12,
): Promise<R> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const previous = await db.prepare('SELECT value_json FROM app_kv WHERE key = ? LIMIT 1')
      .bind(key).first<{ value_json: string }>();
    let current = fallback;
    if (previous) {
      try {
        current = JSON.parse(previous.value_json) as T;
      } catch {
        throw new Error(`Refusing to overwrite malformed JSON stored at ${key}.`);
      }
    }
    const next = mutate(current);
    const json = JSON.stringify(next.value);
    const updatedAt = new Date().toISOString();
    const write = previous
      ? await db.prepare(`UPDATE app_kv SET value_json = ?, updated_at = ? WHERE key = ? AND value_json = ?`)
        .bind(json, updatedAt, key, previous.value_json).run()
      : await db.prepare(`INSERT OR IGNORE INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)`)
        .bind(key, json, updatedAt).run();
    if (write.meta.changes === 1) return next.result;
  }
  throw new Error(`Could not update ${key} after ${maxAttempts} concurrent-write retries.`);
}
