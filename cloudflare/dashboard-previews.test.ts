import { photoError, submitPhoto } from '../src/lib/client/photo-upload';
import worker from './worker';
import { reserveUpload } from './dashboard-catalog';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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
  for (const filename of ['0003_app_kv.sql', '0005_dashboard_asset_rows.sql', '0006_dashboard_preview_purges.sql', '0008_dashboard_upload_limits.sql']) {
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
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.length, httpMetadata: { contentType: 'image/webp' } } : null;
    },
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

test('rollout refuses cutover until every approved preview has a recent physical R2 check', async (t) => {
  const built = sample('rollout-ready', { preview480Key: 'food-assets/rollout-ready/v1/preview-480.webp' });
  const legacy = sample('rollout-missing');
  const f = fixture(t, [built, legacy]);
  const mode = (value: string) => f.call('/api/admin/preview-rollout', {
    method: 'PUT', headers: admin, body: JSON.stringify({ mode: value }),
  });
  const verify = (ids: string[]) => f.call('/api/admin/preview-rollout/check', {
    method: 'POST', headers: admin, body: JSON.stringify({ ids }),
  });
  assert.equal((await mode('prebuilt')).status, 409);
  assert.equal((await f.call('/api/images/collection/rollout-ready/preview', { method: 'HEAD', headers: admin })).status, 404);
  assert.equal((await verify([built.id])).status, 409);
  f.objects.set(built.preview480Key!, fakeWebp);
  assert.equal((await f.call('/api/images/collection/rollout-ready/preview', { method: 'HEAD', headers: admin })).status, 204);
  assert.equal((await verify([built.id])).status, 200);
  assert.equal((await mode('prebuilt')).status, 409);
  await changeAssetStatus(f.db, legacy.id, 'pending_review');
  const switched = await mode('prebuilt');
  assert.equal(switched.status, 200);
  assert.equal((await switched.json() as { mode: string }).mode, 'prebuilt');
  assert.equal(await changeAssetStatus(f.db, legacy.id, 'approved'), undefined);
  assert.equal(await (await f.call(built.publicUrl)).text(), fakeWebp.toString());
  assert.equal(f.transforms(), 0);
  assert.equal((await mode('legacy')).status, 200);
  assert.ok(await changeAssetStatus(f.db, legacy.id, 'approved'));
});

test('menu picker projects only public CC0 assets without private storage or contributor metadata', async (t) => {
  const photo = sample('dal', { licenseType: 'CC0-1.0', universalName: 'dal-fry', contributorId: 'uploader' });
  const f = fixture(t, [photo, { ...photo, id: 'private', visibility: 'private' },
    { ...photo, id: 'pending', approvalStatus: 'pending_review' },
    { ...photo, id: 'credit', requiredAttribution: 'credit needed' },
    { ...photo, id: 'licensed', licenseType: 'CC-BY-4.0' }]);
  const path = '/api/images/catalog?status=approved&view=menu';
  const picker = await f.call(path + '&search=FRY');
  assert.equal(picker.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await picker.json(), { count: 1, assets: [{
    dishName: 'Dal', universalName: 'dal-fry', approvalStatus: 'approved', visibility: 'public',
    publicUrl: photo.publicUrl, licenseType: 'CC0-1.0',
  }] });
  assert.deepEqual(await (await f.call(path + '&search=missing')).json(), { count: 0, assets: [] });
  await changeAssetStatus(f.db, 'dal', 'rejected');
  assert.deepEqual(await (await f.call(path)).json(), { count: 0, assets: [] });
});

test('contributors see watermarked previews of other uploads and cannot preview another tenant’s import', async (t) => {
  const asset = sample('dal', { contributorId: 'uploader', preview480Key: 'preview-dal' });
  const f = fixture(t, [asset]);
  f.objects.set(asset.storageKey, Buffer.from('master'));
  f.objects.set(asset.preview480Key!, Buffer.from('preview'));
  const secret = 'local-test-only';
  const settings = { ...f.env, CONTRIBUTOR_SESSION_SECRET: secret };
  const save = (key: string, value: object) => f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)')
    .bind('app-data/' + key + '.json', JSON.stringify(value), '').run();
  await save('contributors', ['uploader', 'reader'].map((id) => ({ id, accessStatus: 'active' })));
  await save('restaurants', [{ id: 'venue', restaurantId: 'venue', ownerId: 'uploader', items: [] }]);
  const auth = (id: string) => {
    const payload = Buffer.from(JSON.stringify({ id, exp: Date.now() / 1000 + 60 })).toString('base64url');
    return { Cookie: 'acropin_github_session=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url') };
  };
  const read = (id: string) => f.call(asset.publicUrl, { headers: auth(id) }, settings);
  assert.equal(await (await read('uploader')).text(), 'master');
  const preview = await read('reader');
  assert.equal(await preview.text(), 'preview');
  assert.equal(preview.headers.get('Cache-Control'), 'private, no-store');
  const post = (id: string) => f.call('/api/restaurants/venue/import-preview', {
    method: 'POST', headers: auth(id), body: JSON.stringify({ menuJson: [{ name: 'Dal', category: 'Mains', price: 100 }] }),
  }, settings);
  assert.equal((await post('reader')).status, 403);
  assert.equal((await post('uploader')).status, 200);
});

test('menu imports keep one row per dish, preserve manual choices and reject unavailable images', async (t) => {
  const f = fixture(t, [sample('dal'), sample('hidden', { visibility: 'private' })]);
  const post = (path: string, body: object, method = 'POST') => f.call('/api/restaurants' + path,
    { method, headers: admin, body: JSON.stringify(body) });
  const created = await post('', { name: 'Restaurant A' });
  assert.equal(created.status, 201);
  const path = '/' + (await created.json() as { restaurant: { id: string } }).restaurant.id;
  const menuJson = { sections: [{ category: 'Mains', items: [{ id: 'dish', name: 'Dal', price: 70 }] }] };
  const preview = await post(path + '/import-preview', { menuJson });
  assert.equal(preview.status, 200);
  const { items } = await preview.json() as { items: { id: string; category: string }[] };
  assert.equal(items[0].category, 'Mains');
  const commit = (userOverrides = {}) => post(path + '/import-commit', { previewItems: items, userOverrides });
  assert.equal((await post(path + '/import-commit', { previewItems: [...items, ...items] })).status, 400);
  assert.equal((await commit({ dish: 'hidden' })).status, 409);
  assert.equal((await commit({ dish: 'dal' })).status, 200);
  const repeat = await commit();
  assert.equal(repeat.status, 200);
  const { menu } = await repeat.json() as { menu: { items: { imageAssignment: { imageAssetId: string } }[] } };
  assert.equal(menu.items.length, 1);
  assert.equal(menu.items[0].imageAssignment.imageAssetId, 'dal');
  const cleared = await commit({ dish: null });
  assert.equal(cleared.status, 200);
  const clearedMenu = await cleared.json() as { menu: typeof menu };
  assert.equal(clearedMenu.menu.items[0].imageAssignment.imageAssetId, undefined);
  await changeAssetStatus(f.db, 'dal', 'rejected');
  assert.equal((await post(path + '/assignments/dish', { assetId: 'dal' }, 'PATCH')).status, 409);
  assert.equal((await commit({ dish: 'dal' })).status, 409);
});

test('library search and batch require a key and return only public approved previews', async (t) => {
  const photo = sample('dal', { universalName: 'dal', canonicalDishId: 'dal-id', licenseType: 'CC0', preview480Key: 'preview' });
  const f = fixture(t, [photo, { ...photo, id: 'private', visibility: 'private' },
    { ...photo, id: 'rejected', approvalStatus: 'rejected' }, { ...photo, id: 'pending', approvalStatus: 'pending_review' },
    { ...photo, id: 'credit', requiredAttribution: 'credit' }]);
  const call = (suffix: string, options: RequestInit = {}) => worker.fetch(
    new Request(origin + '/api/v1/library' + suffix, { headers: admin, ...options }),
    f.env as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  assert.equal((await call('', { headers: {} })).status, 401);
  assert.equal((await call('?format=jpeg')).status, 400);
  const res = await call('?license=cc0&dishId=dal-id&q=dal');
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  const data = await res.json() as { assets: { id: string; imageUrl: string }[] };
  assert.deepEqual(data.assets.map(a => a.id), ['dal']);
  assert.equal(data.assets[0].imageUrl, origin + versionPath(photo));
  const match = () => call('/match?license=cc0', { method: 'POST', body: JSON.stringify({ dishNames: ['Dal', 'Missing', 'Dal'] }) });
  const ids = async () => ((await (await match()).json()) as { matches: { asset: { id: string } | null }[] }).matches.map(m => m.asset?.id);
  assert.deepEqual(await ids(), ['dal', undefined, 'dal']);
  await changeAssetStatus(f.db, 'dal', 'rejected');
  assert.deepEqual(await ids(), [undefined, undefined, undefined]);
});

test('upload reservations are atomic, scoped to each uploader and reset daily', async (t) => {
  const { db } = fixture(t);
  const reserve = () => reserveUpload(db, 'a', 1);
  assert.deepEqual(await Promise.all([reserve(), reserve()]), [true, false]);
  assert.equal(await reserveUpload(db, 'b', 1), true);
  await db.prepare("UPDATE dashboard_upload_limits SET day = '2000-01-01'").run();
  assert.equal(await reserve(), true);
  assert.equal(await reserve(), false);
});

test('GitHub and Google sessions submit photos at the size limit for review and keep their own visibility', async (t) => {
  const f = fixture(t);
  const secret = 'test-session-signature-for-contributors';
  const ids = ['github_1', 'google_2'];
  await f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)')
    .bind('app-data/contributors.json', JSON.stringify(ids.map(id => ({ id, login: id, accessStatus: 'active' }))), '').run();
  // A valid PNG with trailing padding exercises the exact 2.2 MB boundary without a large fixture in Git.
  for (const [index, id] of ids.entries()) {
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: index ? 'red' : 'green' } }).png().toBuffer();
    const file = new File([Uint8Array.from(png), new Uint8Array(2_200_000 - png.length)], 'dal.png', { type: 'image/png' });
    assert.equal(photoError(file), undefined);
    const payload = Buffer.from(JSON.stringify({ id, exp: Date.now() / 1000 + 60 })).toString('base64url');
    const headers = { Cookie: 'acropin_github_session=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url') };
    const form = new FormData();
    form.set('image', file);
    form.set('dishName', 'Dal');
    form.set('submitDirect', 'true');
    form.set('rightsAttested', 'true');
    form.set('licenseType', 'CC0-1.0');
    globalThis.fetch = async (_url, init) => {
      const processed = await processDashboardImage(new Uint8Array(init!.body as ArrayBuffer));
      const pack = ({ bytes, ...meta }: typeof processed.master) => ({ ...meta, base64: bytes.toString('base64') });
      return Response.json({ master: pack(processed.master), preview: pack(processed.preview), cleanExif: true });
    };
    const res = await f.call('/api/images/upload', { method: 'POST', headers, body: form }, { ...f.env, CONTRIBUTOR_SESSION_SECRET: secret });
    assert.equal(res.status, 200);
    const { asset } = await res.json() as { asset: DashboardAsset };
    assert.equal(asset.approvalStatus, 'pending_review');
    assert.equal(asset.visibility, index ? 'private' : 'public');
    assert.equal(asset.contributorId, id);
    assert.equal((await f.call(asset.publicUrl)).status, 403);
    assert.ok(f.objects.has(asset.storageKey));
    assert.ok(f.objects.has(asset.preview480Key!));
  }
  assert.ok(photoError({ size: 2_200_001, type: 'image/jpeg' } as File));
});

test('one byte over 2.2 MB causes no client fetch, processor call, quota charge or storage write', async (t) => {
  const f = fixture(t);
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('Unexpected request'); };
  const form = new FormData();
  form.set('dishName', 'Dal');
  form.set('image', new File([new Uint8Array(2_200_001)], 'large.jpg', { type: 'image/jpeg' }));
  await assert.rejects(submitPhoto('/api/images/upload', { method: 'POST', body: form }), /2\.2 MB/);
  for (const path of ['/api/images/upload', '/api/ml/inspect']) {
    const response = await f.call(path, { method: 'POST', headers: admin, body: form });
    assert.equal(response.status, 413);
    assert.match(await response.text(), /2\.2 MB/);
  }
  assert.equal(calls, 0);
  assert.equal(f.objects.size, 0);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_upload_limits').first('n'), 0);
});
