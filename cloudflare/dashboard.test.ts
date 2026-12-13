import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import sharp from 'sharp';
import { cleanDashboardImages, readAsset, reserveUpload, storeAsset } from './dashboard-catalog';
import { handleDashboardApi } from './dashboard';
import { downloadDashboardImage, normalizeDashboardImage } from './dashboard-images';
import { lookupDashboardImages } from './dashboard-public-api';
import type { ImageAsset } from '../src/lib/images/types';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('./migrations/0003_app_kv.sql', import.meta.url), 'utf8'));
  const seed = {
    id: 'legacy', storageKey: 'food-assets/legacy/v1/480.webp', approvalStatus: 'approved',
    dishName: 'Legacy', universalName: 'legacy', tags: [],
  };
  sqlite.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').run('app-data/catalog.json', JSON.stringify([seed]), '');
  sqlite.exec(readFileSync(new URL('./migrations/0005_dashboard_rows.sql', import.meta.url), 'utf8'));
  const db = { prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    const bind = (...args: []) => ({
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
  const bucket = {
    async put(key: string, body: Uint8Array) { objects.set(key, body); },
    async delete(key: string) { objects.delete(key); },
    async get(key: string) { return objects.has(key) ? {
      body: new Blob([Uint8Array.from(objects.get(key)!)]).stream(), httpMetadata: { contentType: 'image/webp' },
    } : null; },
  } as unknown as R2Bucket;
  return { db, bucket, objects, sqlite, seed };
}

function imageBinding(): ImagesBinding {
  return {
    async info(stream: ReadableStream) {
      const { width, height, format } = await sharp(Buffer.from(await new Response(stream).arrayBuffer())).metadata();
      return { width, height, format: 'image/' + format };
    },
    input(stream: ReadableStream) {
      return { transform({ width, height }: { width: number; height: number }) {
        return { async output({ quality }: { quality: number }) {
          const input = Buffer.from(await new Response(stream).arrayBuffer());
          const bytes = await sharp(input).resize(width, height, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality }).toBuffer();
          return { response: () => new Response(Uint8Array.from(bytes)) };
        }};
      }};
    },
  } as unknown as ImagesBinding;
}

function asset(id: string, fields: Partial<ImageAsset> = {}) {
  return {
    id, storageKey: `food-assets/${id}/v1/main.webp`, dishName: 'Dal Fry', universalName: 'dal-fry',
    approvalStatus: 'pending_review', visibility: 'public', tags: [], sha256Hash: 'hash',
    licenseType: 'CC0', createdAt: '2000-01-01T00:00:00Z', updatedAt: '2000-01-01T00:00:00Z',
    ...fields,
  } as ImageAsset;
}

test('encodes a bounded real WebP with verified dimensions and no EXIF', async () => {
  const original = await sharp({ create: { width: 1800, height: 1000, channels: 3, background: '#ab7423' } })
    .withExif({ IFD0: { Artist: 'test metadata' } }).jpeg().toBuffer();
  const result = await normalizeDashboardImage(imageBinding(), Uint8Array.from(original).buffer);
  assert.equal(result.width, 1200);
  assert.ok(result.bytes.byteLength <= 200 * 1024);
  const metadata = await sharp(result.bytes).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined);
});

test('invalid input and encoder failure never write R2 or consume a D1 upload slot', async () => {
  const { db, bucket, objects, sqlite } = fixture();
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(5 * 1024 * 1024)], { type: 'image/jpeg' }));
  form.append('dishName', 'Fixture');
  const url = new URL('https://example.test/api/images/upload');
  const response = await handleDashboardApi(new Request(url, {
    method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: form,
  }), { DB: db, FOOD_ASSETS: bucket, IMAGES: imageBinding(), OWNER_API_KEY: 'fixture' }, url);
  assert.equal(response.status, 422);
  assert.equal(objects.size, 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM dashboard_upload_limits').get()?.count, 0);
});

test('remote URL redirects are checked and non-image or oversized bodies are declined', async () => {
  await assert.rejects(downloadDashboardImage('https://photos.example/image', async () =>
    new Response(null, { status: 302, headers: { Location: 'https://private.internal/image' } })), /public HTTPS/);
  await assert.rejects(downloadDashboardImage('https://photos.example/image', async () =>
    new Response('not an image')), /did not return an image/);
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(20 * 1024 * 1024 + 1)); controller.close();
  }});
  await assert.rejects(downloadDashboardImage('https://photos.example/image', async () =>
    new Response(body, { headers: { 'Content-Type': 'image/jpeg' } })), /20 MiB/);
});

test('migration keeps old keys and atomic uploads deduplicate without sharing private images', async () => {
  const { db, bucket, objects, seed } = fixture();
  assert.equal((await readAsset(db, seed.id))?.storageKey, seed.storageKey);
  const bytes = new Uint8Array(10);
  const pair = await Promise.all([storeAsset(db, bucket, asset('a'), bytes), storeAsset(db, bucket, asset('b'), bytes)]);
  assert.equal(pair.filter((entry) => !entry.duplicate).length, 1);
  assert.equal(pair[0].asset.id, pair[1].asset.id);
  await storeAsset(db, bucket, asset('other', { contributorId: 'other-owner', visibility: 'private' }), bytes);
  assert.equal(objects.size, 2);
  const quota = await Promise.all([reserveUpload(db, 'owner', 1), reserveUpload(db, 'owner', 1)]);
  assert.deepEqual(quota.sort(), [false, true]);
});

test('public search, batch, delivery and cleanup honor status, visibility and protected references', async () => {
  const { db, bucket, objects, sqlite } = fixture();
  const bytes = new Uint8Array(10);
  await storeAsset(db, bucket, asset('public', { approvalStatus: 'approved' }), bytes);
  await storeAsset(db, bucket, asset('private', { approvalStatus: 'approved', visibility: 'private', sha256Hash: 'private' }), bytes);
  await storeAsset(db, bucket, asset('pending', { sha256Hash: 'pending' }), bytes);
  await storeAsset(db, bucket, asset('referenced', { sha256Hash: 'reference' }), bytes);
  sqlite.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').run('app-data/restaurants.json',
    JSON.stringify([{ items: [{ imageAssignment: { imageAssetId: 'referenced' } }] }]), '');
  const url = new URL('https://example.test/api/images/food-assets/private/v1/main.webp');
  const env = { DB: db, FOOD_ASSETS: bucket, IMAGES: imageBinding() };
  assert.equal((await handleDashboardApi(new Request(url), env, url)).status, 403);
  const result = await lookupDashboardImages(new Request('https://example.test/api/v1/library?slug=dal-fry&license=cc0'), db);
  assert.deepEqual((await result.json() as { assets: { id: string }[] }).assets.map(({ id }) => id), ['public']);
  const matched = await lookupDashboardImages(new Request('https://example.test/api/v1/library/match', {
    method: 'POST', body: JSON.stringify({ dishNames: ['Dal Fry', 'Other dish'] }),
  }), db);
  const { matches } = await matched.json() as { matches: { asset: { id: string } | null }[] };
  assert.equal(matches[0].asset?.id, 'public');
  assert.equal(matches[1].asset, null);
  await cleanDashboardImages(env);
  assert.equal(objects.has('food-assets/pending/v1/main.webp'), false);
  assert.equal(objects.has('food-assets/referenced/v1/main.webp'), true);
  assert.equal(objects.has('food-assets/public/v1/main.webp'), true);
});

test('an encoded result over the hard budget is rejected without falling back', async () => {
  const width = 1200;
  const pixels = Buffer.alloc(width * width * 3);
  let state = 317;
  for (let i = 0; i < pixels.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[i] = state >>> 24;
  }
  const image = await sharp(pixels, { raw: { width, height: width, channels: 3 } }).png().toBuffer();
  await assert.rejects(normalizeDashboardImage(imageBinding(), Uint8Array.from(image).buffer), /exceeds 200 KiB/);
});

test('revoked legacy URLs cannot use cached previews and a failed cleanup can retry', async () => {
  const { db, bucket, objects, seed } = fixture();
  const assetUrl = new URL('https://example.test/api/images/' + seed.storageKey);
  const legacyPreview = 'dashboard-previews/v1/legacy/missing/480.webp';
  objects.set(legacyPreview, new Uint8Array([1]));
  await db.prepare(`UPDATE dashboard_assets SET data = json_set(data, '$.approvalStatus', 'revoked') WHERE id = ?`)
    .bind(seed.id).run();
  assert.equal((await handleDashboardApi(new Request(assetUrl), { DB: db, FOOD_ASSETS: bucket, IMAGES: imageBinding() }, assetUrl)).status, 403);
  await storeAsset(db, bucket, asset('retry'), new Uint8Array(10));
  const deleteObject = bucket.delete.bind(bucket);
  let attempts = 0;
  bucket.delete = async (key) => {
    if (!attempts++) throw new Error('R2 failure');
    await deleteObject(key);
  };
  const env = { DB: db, FOOD_ASSETS: bucket };
  await cleanDashboardImages(env);
  assert.equal(await readAsset(db, 'retry'), undefined);
  assert.equal(objects.has('food-assets/retry/v1/main.webp'), true);
  await cleanDashboardImages(env);
  assert.equal(objects.has('food-assets/retry/v1/main.webp'), false);
});
