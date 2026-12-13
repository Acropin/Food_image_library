import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { processDashboardImage } from '../src/lib/images/dashboard-preview';
import { handleDashboardApi, type DashboardEnv } from './dashboard';
import { assetById, changeAssetStatus, listAssets, saveAsset, type DashboardAsset } from './dashboard-assets';
import { versionPath } from './dashboard-image-cache';

const origin = 'https://food-img.example';
const admin = { Authorization: 'Bearer fixture' };
const fakeWebp = Buffer.from('RIFF0000WEBPfixture');
const sample = (id: string, partial: Partial<DashboardAsset> = {}) => ({
  id, dishName: 'Dal', storageKey: `food-assets/${id}/v1/480.webp`,
  publicUrl: `/api/images/food-assets/${id}/v1/480.webp`, sha256Hash: 'hash-' + id,
  width: 800, height: 600, tags: [], approvalStatus: 'approved', visibility: 'public',
  createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z', ...partial,
} as DashboardAsset);

function fixture(t: TestContext, seed: DashboardAsset[] = []) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const filename of ['0003_app_kv.sql', '0005_dashboard_asset_rows.sql', '0006_dashboard_preview_purges.sql']) {
    if (filename.startsWith('0005')) sqlite.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').run('app-data/catalog.json', JSON.stringify(seed), '');
    sqlite.exec(readFileSync(new URL('./migrations/' + filename, import.meta.url), 'utf8'));
  }
  const db = { prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    const bind = (...args: (string | number | null)[]) => ({
      async first<T>(column?: string): Promise<T> {
        const row = statement.get(...args);
        return (column ? row?.[column] : row ?? null) as T;
      },
      async all() { return { results: statement.all(...args) }; },
      async run() { return { meta: statement.run(...args) }; },
      bind,
    });
    return bind();
  }} as unknown as D1Database;
  const objects = new Map<string, Uint8Array>();
  let transforms = 0;
  const bucket = {
    async put(key: string, bytes: Uint8Array) { objects.set(key, bytes); },
    async get(key: string) { return objects.has(key) ? { body: new Blob([Uint8Array.from(objects.get(key)!)]).stream() } : null; },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) objects.delete(key); },
  } as unknown as R2Bucket;
  const env = {
    DB: db, FOOD_ASSETS: bucket, OWNER_API_KEY: 'fixture',
    IMAGE_PROCESSOR_URL: 'https://processor.example/process', IMAGE_PROCESSOR_TOKEN: 'test-secret',
    IMAGES: { input() { return { transform() { return { draw() { return { async output() {
      transforms++;
      return { image: () => new Blob(['legacy-watermarked']).stream() };
    } }; } }; } }; } } as unknown as ImagesBinding,
  } satisfies DashboardEnv;
  const entries = new Map<string, Response>();
  const cacheDescription = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match(key: Request) { return entries.get(key.url)?.clone(); },
    async put(key: Request, value: Response) { entries.set(key.url, value); },
    async delete(key: Request) { return entries.delete(key.url); },
  } } });
  t.after(() => {
    if (cacheDescription) Object.defineProperty(globalThis, 'caches', cacheDescription);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil(p: Promise<unknown>) { pending.push(p); } } as ExecutionContext;
  const call = async (path: string, options?: RequestInit, settings: DashboardEnv = env) => {
    const url = new URL(path, origin);
    const res = await handleDashboardApi(new Request(url, options), settings, url, context);
    await Promise.all(pending.splice(0));
    return res;
  };
  return { db, env, entries, objects, call, transforms: () => transforms };
}

test('Sharp honors size budgets and strips EXIF from both WebPs', async () => {
  const image = await sharp({ create: { width: 1500, height: 1000, channels: 3, background: '#a95f26' } })
    .withExif({ IFD0: { Artist: 'fixture' } }).jpeg().toBuffer();
  const result = await processDashboardImage(image);
  assert.equal(result.master.width, 1200);
  assert.equal(result.preview.width, 480);
  for (const [encoded, max] of [[result.master, 200 * 1024], [result.preview, 65 * 1024]] as const) {
    assert.ok(encoded.bytes.length <= max);
    const metadata = await sharp(encoded.bytes).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.exif, undefined);
  }
});

test('processor failure and a bad byte budget write nothing; duplicate uploads return 409', async (t) => {
  const f = fixture(t);
  const send = async () => {
    const form = new FormData();
    form.set('image', new Blob([fakeWebp]));
    form.set('dishName', 'Dal');
    return f.call('/api/images/upload', { method: 'POST', headers: admin, body: form });
  };
  globalThis.fetch = async () => Response.json({ error: 'Fixture decode failed' }, { status: 422 });
  assert.equal((await send()).status, 422);
  assert.equal(f.objects.size, 0);
  assert.equal((await listAssets(f.db)).length, 0);
  const data = (bytes: Buffer) => ({ base64: bytes.toString('base64'), width: 480, height: 300, quality: 80 });
  const tooLarge = Buffer.alloc(201 * 1024);
  fakeWebp.copy(tooLarge);
  globalThis.fetch = async () => Response.json({ master: data(tooLarge), preview: data(fakeWebp), cleanExif: true });
  assert.equal((await send()).status, 502);
  assert.equal(f.objects.size, 0);
  globalThis.fetch = async () => Response.json({ master: data(fakeWebp), preview: data(fakeWebp), cleanExif: true });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 409);
  assert.equal(f.objects.size, 2);
  assert.equal((await listAssets(f.db)).length, 1);
});

test('legacy migration retains duplicate IDs and keys, and concurrent review decisions persist', async (t) => {
  const a = sample('a', { approvalStatus: 'pending_review', sha256Hash: 'same' });
  const b = sample('b', { approvalStatus: 'pending_review', sha256Hash: 'same' });
  const f = fixture(t, [a, b]);
  assert.deepEqual(new Set((await listAssets(f.db)).map((asset) => asset.publicUrl)), new Set([a.publicUrl, b.publicUrl]));
  assert.equal(await saveAsset(f.db, sample('c', { sha256Hash: 'same' })), false);
  await Promise.all([changeAssetStatus(f.db, a.id, 'approved'), changeAssetStatus(f.db, b.id, 'rejected')]);
  assert.equal((await assetById(f.db, a.id))?.approvalStatus, 'approved');
  assert.equal((await assetById(f.db, b.id))?.approvalStatus, 'rejected');
});

test('legacy URLs retain watermarking until backfill; prebuilt public previews use the right cache headers', async (t) => {
  const legacy = sample('legacy');
  const built = sample('built', { preview480Key: 'food-assets/built/v1/preview-480.webp' });
  const privateAsset = sample('private', { visibility: 'private', preview480Key: 'food-assets/private/v1/preview-480.webp' });
  const f = fixture(t, [legacy, built, privateAsset]);
  f.objects.set(legacy.storageKey, fakeWebp);
  f.objects.set(built.storageKey, fakeWebp);
  f.objects.set(built.preview480Key!, new TextEncoder().encode('prebuilt-preview'));
  assert.equal(await (await f.call(legacy.publicUrl)).text(), 'legacy-watermarked');
  const unversioned = await f.call(built.publicUrl);
  assert.equal(await unversioned.text(), 'prebuilt-preview');
  assert.match(unversioned.headers.get('Cache-Control') || '', /stale-while-revalidate=60/);
  const current = versionPath(built);
  assert.equal((await f.call(current)).headers.get('CDN-Cache-Control'), 'public, max-age=86400');
  const cached = await f.call(current);
  assert.equal(cached.headers.get('X-Cache'), 'HIT');
  assert.equal(cached.headers.get('Cache-Control'), 'public, max-age=300');
  assert.equal((await f.call(current, { headers: { 'If-None-Match': cached.headers.get('ETag')! } })).status, 304);
  assert.equal(await (await f.call(current, { method: 'HEAD' })).text(), '');
  assert.equal((await f.call(built.publicUrl, { headers: admin })).headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await f.call(privateAsset.publicUrl)).status, 403);
  assert.equal(f.transforms(), 1);
});

test('revocation sends a global URL purge and stops delivery from the compatibility and cached paths', async (t) => {
  const asset = sample('revoked', { preview480Key: 'food-assets/revoked/v1/preview-480.webp' });
  const f = fixture(t, [asset]);
  f.objects.set(asset.preview480Key!, fakeWebp);
  const settings = { ...f.env, IMAGE_CACHE_ZONE_ID: 'zone', IMAGE_CACHE_PURGE_TOKEN: 'fixture' };
  const current = versionPath(asset);
  assert.equal((await f.call(current)).status, 200);
  assert.equal(f.entries.size, 1);
  let purge: { files: string[] } | undefined;
  globalThis.fetch = async (input, options) => {
    assert.equal(String(input), 'https://api.cloudflare.com/client/v4/zones/zone/purge_cache');
    purge = JSON.parse(String(options?.body));
    return Response.json({ success: true });
  };
  const revoked = await f.call('/api/images/catalog/revoked/status', {
    method: 'PATCH', headers: admin, body: '{"status":"revoked"}',
  }, settings);
  assert.equal(revoked.status, 200);
  assert.deepEqual(purge?.files, [origin + current, origin + asset.publicUrl]);
  assert.equal(f.entries.size, 0);
  assert.equal((await f.call(current)).status, 403);
  assert.equal((await f.call(asset.publicUrl)).status, 403);
});
