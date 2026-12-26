import { loadPreview, publicPreviewPath } from '../src/lib/client/gallery-preview';
import { batchPhotos, resolveBatch, batchForm, distinctPhotos } from '../src/lib/client/batch-dishes';
import { inventoryData } from '../src/lib/client/inventory';
import { hasWatermark } from '../scripts/check-watermark';
import { photoError, submitPhoto, uploadRights, PhotoSignInRequired } from '../src/lib/client/photo-upload';
import worker from './worker';
import { reserveUpload } from './dashboard-catalog';
import { claimDish, commitDishClaim, releaseDishClaim } from './dashboard-dish-claims';
import { mutateKvJson } from './dashboard-kv';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { processDashboardImage } from '../src/lib/images/dashboard-preview';
import { handleDashboardApi, type DashboardEnv } from './dashboard';
import { assetById, changeAssetStatus, contributionStats, listAssets, saveAsset, type DashboardAsset } from './dashboard-assets';
import { previewCacheTag, purgePreviewCache, versionPath } from './dashboard-image-cache';

const origin = 'https://food-img.example';
const OWNER_EMAIL = 'manish.rathaur.dev@gmail.com';
const OWNER_GITHUB_LOGIN = 'Rawdyrathaur';
const OWNER_GITHUB_ID = '116822525';
const OWNER_SESSION_SECRET = 'fixture-google-owner-session-secret-32-bytes';
const ownerProfile = {
  id: 'google_fixture',
  login: 'manish.rathaur.dev',
  name: 'Library Owner',
  email: OWNER_EMAIL,
  avatarUrl: '',
  profileUrl: '',
  accessStatus: 'active',
  contributionCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  lastLoginAt: '2026-01-01T00:00:00.000Z',
};
const githubOwnerProfile = {
  ...ownerProfile,
  id: `github_${OWNER_GITHUB_ID}`,
  githubId: OWNER_GITHUB_ID,
  login: OWNER_GITHUB_LOGIN,
  email: undefined,
};
function sessionHeader(id: string, secret = OWNER_SESSION_SECRET, ownerVerified = id === ownerProfile.id || id === githubOwnerProfile.id) {
  const payload = Buffer.from(JSON.stringify({ id, ownerVerified, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return { Cookie: `acropin_github_session=${payload}.${signature}` };
}
const admin = sessionHeader(ownerProfile.id);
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
  for (const filename of ['0001_initial.sql', '0002_api_key_subscription.sql', '0003_app_kv.sql', '0004_image_ratings.sql']) {
    sqlite.exec(readFileSync(new URL('./migrations/' + filename, import.meta.url), 'utf8'));
  }
  sqlite.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').run('app-data/catalog.json', JSON.stringify(seed), '');
  for (const filename of [
    '0005_dashboard_asset_rows.sql',
    '0006_dashboard_preview_purges.sql',
    '0007_api_key_tiers.sql',
    '0008_dashboard_upload_limits.sql',
    '0009_dashboard_dish_claims.sql',
    '0010_saas_subscriptions_api.sql',
    '0011_subscription_refunds.sql',
  ]) {
    sqlite.exec(readFileSync(new URL('./migrations/' + filename, import.meta.url), 'utf8'));
  }
  sqlite.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').run(
    'app-data/contributors.json',
    JSON.stringify([ownerProfile, githubOwnerProfile]),
    new Date().toISOString()
  );
  const usage = { statements: 0, gets: 0, puts: 0 };
  const db = { prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    const bind = (...args: (string | number | null)[]) => ({
      async first<T>(column?: string): Promise<T> {
        usage.statements++;
        const row = statement.get(...args);
        return (column ? row?.[column] : row ?? null) as T;
      },
      async all() { usage.statements++; return { results: statement.all(...args) }; },
      async run() {
        usage.statements++;
        if (statement.columns().length) return { results: statement.all(...args) };
        return { meta: statement.run(...args) };
      },
      bind,
    });
    return bind();
  },
  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  const objects = new Map<string, Uint8Array>();
  let transforms = 0;
  const bucket = {
    async put(key: string, bytes: Uint8Array) { usage.puts++; objects.set(key, bytes); },
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.length, httpMetadata: { contentType: 'image/webp' } } : null;
    },
    async get(key: string) { usage.gets++; return objects.has(key) ? { body: new Blob([Uint8Array.from(objects.get(key)!)]).stream() } : null; },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) objects.delete(key); },
  } as unknown as R2Bucket;
  const apiRateLimiter = {
    idFromName(name: string) { return { name }; },
    get() {
      return {
        async fetch() {
          return new Response(JSON.stringify({
            allowed: true, remainingMinute: 119, remainingDay: 4_999, retryAfter: 0,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
      };
    },
  } as unknown as DurableObjectNamespace;
  const env = {
    DB: db, FOOD_ASSETS: bucket, OWNER_API_KEY: 'fixture', GITHUB_SESSION_SECRET: OWNER_SESSION_SECRET,
    IMAGE_URL_SECRET: 'fixture-image-url-secret-with-enough-entropy',
    ACCESS_CONTACT_URL: 'mailto:support@example.com',
    RAZORPAY_KEY_ID: 'rzp_test_fixture',
    RAZORPAY_KEY_SECRET: 'fixture-razorpay-secret',
    RAZORPAY_WEBHOOK_SECRET: 'fixture-webhook-secret',
    API_RATE_LIMITER: apiRateLimiter,
    IMAGES: { input() {
      return {
        transform() {
          let hasWatermark = false;
          const transformed = {
            draw() { hasWatermark = true; return transformed; },
            async output(options?: { format?: string; quality?: number; anim?: boolean }) {
              transforms++;
              const payload = hasWatermark ? 'legacy-watermarked' : 'transformed-test-image';
              const image = () => new Blob([payload]).stream();
              return {
                image,
                response(init?: { headers?: HeadersInit }) {
                  return new Response(image(), { status: 200, headers: init?.headers });
                },
              };
            },
          };
          return transformed;
        },
      };
    } } as unknown as ImagesBinding,
  } as DashboardEnv & {
    IMAGE_URL_SECRET: string;
    ACCESS_CONTACT_URL: string;
    API_RATE_LIMITER: DurableObjectNamespace;
  };
  const entries = new Map<string, { response: Response; expiresAt: number; tags: string[] }>();
  const invalidatedTags: string[] = [];
  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil(p: Promise<unknown>) { pending.push(p); },
    cache: {
      async purge(input: { tags: string[] }) {
        invalidatedTags.push(...input.tags);
        for (const [key, entry] of entries) {
          if (entry.tags.some((tag) => input.tags.includes(tag))) entries.delete(key);
        }
        return { success: true, errors: [] };
      },
    },
  } as unknown as ExecutionContext;
  const call = async (path: string, options?: RequestInit, settings: DashboardEnv = env) => {
    const url = new URL(path, origin);
    const request = new Request(url, options);
    const cacheable = ['GET', 'HEAD'].includes(request.method) &&
      !request.headers.has('Cookie') && !request.headers.has('Authorization');
    const key = url.pathname + url.search;
    const cached = cacheable ? entries.get(key) : undefined;
    if (cached && cached.expiresAt > Date.now()) {
      const headers = new Headers(cached.response.headers);
      const etags = request.headers.get('If-None-Match')?.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
      const notModified = etags?.some((tag) => tag === '*' || tag === headers.get('ETag'));
      return new Response(notModified || request.method === 'HEAD' ? null : cached.response.clone().body, {
        status: notModified ? 304 : cached.response.status,
        headers,
      });
    }
    const res = await handleDashboardApi(request, settings, url, context);
    const maxAge = /(?:^|,)\s*max-age=(\d+)/u.exec(res.headers.get('Cache-Control') || '')?.[1];
    if (cacheable && res.status === 200 && maxAge && Number(maxAge) > 0) {
      entries.set(key, {
        response: res.clone(),
        expiresAt: Date.now() + Number(maxAge) * 1000,
        tags: (res.headers.get('Cache-Tag') || '').split(',').filter(Boolean),
      });
    }
    await Promise.all(pending.splice(0));
    return res;
  };
  return { usage, db, env, entries, invalidatedTags, objects, call, transforms: () => transforms };
}

test('Google SaaS customers are isolated from contributor-only routes', async (t) => {
  const f = fixture(t, [sample('shared-dal')]);
  const customerProfile = {
    ...ownerProfile,
    id: 'google_customer_fixture',
    login: 'restaurant-customer',
    email: 'restaurant@example.com',
    accountType: 'customer',
  };
  const legacyGoogleProfile = {
    ...ownerProfile,
    id: 'google_legacy_fixture',
    login: 'legacy-customer',
    email: 'legacy@example.com',
  };
  const githubContributorProfile = {
    ...ownerProfile,
    id: 'github_123456789',
    githubId: '123456789',
    login: 'menu-contributor',
    ownerApproved: true,
    email: undefined,
    accountType: 'contributor',
  };
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, githubOwnerProfile, customerProfile, legacyGoogleProfile, githubContributorProfile]),
      'app-data/contributors.json').run();

  const customerHeaders = sessionHeader(customerProfile.id);
  const legacyCustomerHeaders = sessionHeader(legacyGoogleProfile.id);
  const contributorHeaders = sessionHeader(githubContributorProfile.id);

  assert.equal((await f.call('/api/restaurant/billing', { headers: customerHeaders })).status, 200);
  assert.equal((await f.call('/api/restaurant/domains', { headers: customerHeaders })).status, 200);
  assert.equal((await f.call('/api/images/catalog?status=approved', { headers: customerHeaders })).status, 200);
  assert.equal((await f.call('/api/dataset/targets', { headers: customerHeaders })).status, 200);

  // The standalone API still requires a subscription. The connected portal blocks the legacy path entirely.
  assert.equal((await f.call('/api/images/upload', { method: 'POST', headers: customerHeaders })).status, 403);
  assert.equal((await f.call('/api/images/upload', { method: 'POST', headers: customerHeaders }, { ...f.env, STANDALONE_CUSTOMER_UPLOADS:'true' })).status, 402);

  const customerContributorWrite = await f.call('/api/dataset/targets/add', {
    method: 'POST',
    headers: { ...customerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Customer Must Not Edit Library Targets' }),
  });
  assert.equal(customerContributorWrite.status, 403);
  assert.equal((await f.call('/api/admin/subscriptions', { headers: customerHeaders })).status, 403);

  // Legacy Google sessions without an explicit account type are safely treated as SaaS customers.
  assert.equal((await f.call('/api/dataset/targets/add', {
    method: 'POST',
    headers: { ...legacyCustomerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Legacy Customer Must Not Edit Targets' }),
  })).status, 403);

  // Contributor approval grants submission rights only.
  const contributorWrite = await f.call('/api/dataset/targets/add', {
    method: 'POST',
    headers: { ...contributorHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'GitHub Contributor Target' }),
  });
  assert.equal(contributorWrite.status, 403);
  assert.equal((await f.call('/api/dataset/targets/import', { method: 'POST', headers: contributorHeaders })).status, 403);
  assert.equal((await f.call('/api/dataset/targets/add', {
    method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Owner Target' }),
  })).status, 200);
});

test('GitHub OAuth does not grant access on first login or undo a subsequent block', async t => {
  const f = fixture(t);
  const env = { ...f.env, GITHUB_OAUTH_CLIENT_ID: 'fixture', GITHUB_OAUTH_CLIENT_SECRET: 'fixture' };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => String(input) === 'https://api.github.com/user'
    ? Response.json({ id: 555, login: 'new-member', avatar_url: 'https://example.com/a', html_url: 'https://github.com/new-member' })
    : Response.json({ access_token: 'fixture' });
  const login = async () => {
    const start = await f.call('/api/auth/github', {}, env);
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const callback = await f.call('/api/auth/github/callback?code=fixture&state=' + state, {
      headers: { Cookie: 'acropin_github_oauth_state=' + state },
    }, env);
    const cookie = callback.headers.get('set-cookie')?.match(/acropin_github_session=[^;]+/)?.[0];
    assert.ok(cookie);
    const status = await f.call('/api/auth/status', { headers: { Cookie: cookie } }, env);
    return (await status.json() as { contributor: { accessStatus: string } }).contributor.accessStatus;
  };
  assert.equal(await login(), 'pending');
  for (const status of ['active', 'blocked']) {
    const result = await f.call('/api/admin/contributors/github_555/access', {
      method: 'PATCH', headers: admin, body: JSON.stringify({ status }),
    });
    assert.equal(result.status, 200);
    assert.equal(await login(), status);
  }
});

test('new and legacy GitHub members require an owner decision before uploads, including existing sessions', async t => {
  const f = fixture(t);
  const legacy = { ...githubOwnerProfile, id: 'github_222', githubId: '222', login: 'legacy' };
  const applicant = { ...legacy, id: 'github_333', githubId: '333', login: 'applicant', accessStatus: 'pending' };
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, legacy, applicant]), 'app-data/contributors.json').run();
  const list = await f.call('/api/admin/contributors', { headers: admin });
  const { contributors } = await list.json() as { contributors: Array<{id:string;accessStatus:string}> };
  assert.deepEqual(contributors.map(c => [c.id, c.accessStatus]), [[legacy.id, 'pending'], [applicant.id, 'pending']]);
  for (const profile of [legacy, applicant]) {
    const headers = sessionHeader(profile.id);
    const auth = async () => (await f.call('/api/auth/status', { headers })).json() as Promise<{
      authenticated: boolean; administrator: boolean; contributor: { accessStatus: string }
    }>;
    const change = (who: typeof headers, status: string) => f.call('/api/admin/contributors/' + profile.id + '/access', {
      method: 'PATCH', headers: { ...who, 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
    });
    assert.equal((await auth()).authenticated, false);
    assert.equal((await auth()).contributor.accessStatus, 'pending');
    assert.equal((await change(headers, 'active')).status, 403);
    for (const path of ['/api/images/upload', '/api/images/process-url', '/api/ml/inspect', '/api/dataset/targets/add']) {
      assert.equal((await f.call(path, { method: 'POST', headers })).status, 403);
    }
    assert.equal((await change(admin, 'active')).status, 200);
    assert.equal((await auth()).authenticated, true);
    assert.equal((await auth()).administrator, false);
    assert.equal((await f.call('/api/dataset/targets', { headers })).status, 200);
    assert.equal((await f.call('/api/images/review-queue', { headers })).status, 403);
    assert.equal((await change(admin, 'blocked')).status, 200);
    assert.equal((await auth()).contributor.accessStatus, 'blocked');
    assert.equal((await f.call('/api/images/upload', { method: 'POST', headers })).status, 403);
  }
});

test('switching OAuth accounts expires both the previous session and restaurant identity', async (t) => {
  const f = fixture(t);
  for (const provider of ['github', 'google']) {
    const response = await f.call('/api/auth/' + provider, { headers: admin }, {
      ...f.env, GITHUB_OAUTH_CLIENT_ID: 'fixture', GITHUB_OAUTH_CLIENT_SECRET: 'fixture',
      GOOGLE_OAUTH_CLIENT_ID: 'fixture', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture',
    });
    assert.equal(response.status, 302);
    const cookies = response.headers.get('set-cookie') || '';
    assert.match(cookies, /acropin_github_session=; Path=\/; Max-Age=0/);
    assert.match(cookies, /owner_subject=; Path=\/api\/owner\/photos; Max-Age=0/);
  }
});

test('only the designated GitHub username and verified Google email receive owner privileges', async (t) => {
  const f = fixture(t);

  for (const profile of [ownerProfile, githubOwnerProfile]) {
    const headers = sessionHeader(profile.id, OWNER_SESSION_SECRET, false);
    const status = await f.call('/api/auth/status', { headers });
    assert.equal((await status.json() as { administrator: boolean }).administrator, false);
    assert.equal((await f.call('/api/images/review-queue', { headers })).status, 403);
    assert.equal((await f.call('/api/images/review-queue/photo/decision', {
      method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }),
    })).status, 403);
  }

  const googleOwnerStatus = await f.call('/api/auth/status', { headers: sessionHeader(ownerProfile.id) });
  assert.equal(googleOwnerStatus.status, 200);
  assert.equal((await googleOwnerStatus.json() as { administrator: boolean }).administrator, true);

  const githubOwnerStatus = await f.call('/api/auth/status', { headers: sessionHeader(githubOwnerProfile.id) });
  assert.equal(githubOwnerStatus.status, 200);
  assert.equal((await githubOwnerStatus.json() as { administrator: boolean }).administrator, true);
  assert.equal((await f.call('/api/images/review-queue', { headers: sessionHeader(githubOwnerProfile.id) })).status, 200);

  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([{ ...ownerProfile, accessStatus: 'blocked' }, githubOwnerProfile]), 'app-data/contributors.json').run();
  const blockedOwnerStatus = await f.call('/api/auth/status', { headers: sessionHeader(ownerProfile.id) });
  assert.equal((await blockedOwnerStatus.json() as { administrator: boolean }).administrator, false,
    'blocking an owner must immediately suspend access');
  assert.equal((await f.call('/api/images/review-queue', { headers: admin })).status, 403);

  const untrustedProfiles = [
    { ...ownerProfile, id: 'google_other', email: 'other@example.com', login: 'other' },
    {
      ...githubOwnerProfile,
      id: 'github_999999',
      githubId: '999999',
    },
    {
      ...githubOwnerProfile,
      login: 'previous-handle',
    },
  ];
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify(untrustedProfiles), 'app-data/contributors.json').run();

  for (const profile of untrustedProfiles) {
    const status = await f.call('/api/auth/status', { headers: sessionHeader(profile.id, OWNER_SESSION_SECRET, true) });
    assert.equal((await status.json() as { administrator: boolean }).administrator, false);
    const queue = await f.call('/api/images/review-queue', { headers: sessionHeader(profile.id) });
    assert.equal(queue.status, 403);
  }
});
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

// Offline Wrangler ignores draw(). This test adapter actually composites
// the supplied raster, while the rollout probe checks the deployed binding.
function testBinding(oversize = false) {
  const read = (stream: ReadableStream) => new Response(stream).arrayBuffer();
  function input(stream: ReadableStream) {
    let resize: { width: number; height?: number; fit?: string };
    let overlay: ReturnType<typeof input> | undefined;
    const frame = async () => sharp(await read(stream)).rotate().resize({
      width: resize.width, height: resize.height, fit: 'inside', withoutEnlargement: !!resize.fit,
    }).png().toBuffer();
    return {
      frame,
      transform(opts: typeof resize) { resize = opts; return this; },
      draw(stamp: ReturnType<typeof input>) { overlay = stamp; return this; },
      async output({ quality }: { quality: number }) {
        const photo = sharp(await frame());
        if (overlay) photo.composite([{ input: await overlay.frame(), top: 0, left: 0 }]);
        const webp = oversize ? Buffer.alloc(201 * 1024) : await photo.webp({ quality }).toBuffer();
        return { image: () => new Blob([Uint8Array.from(webp)]).stream() };
      },
    };
  }
  return { input, async info(stream: ReadableStream) { return sharp(await read(stream)).metadata(); } } as unknown as ImagesBinding;
}

test('owner-only watermark check detects a missing overlay without writing assets', async (t) => {
  const f = fixture(t);
  const path = '/api/admin/preview-rollout/watermark';
  assert.equal((await f.call(path)).status, 401);
  const response = await f.call(path, { headers: admin }, { ...f.env, IMAGES: testBinding() });
  assert.equal(response.status, 200);
  assert.ok(await hasWatermark(await response.arrayBuffer()));
  const plain = await sharp({ create: { width: 480, height: 160, channels: 3, background: '#808080' } }).webp().toBuffer();
  assert.equal(await hasWatermark(Uint8Array.from(plain).buffer), false);
  assert.equal(f.objects.size, 0);
});

test('processor failure and a bad byte budget write nothing; duplicate uploads return 409', async (t) => {
  const f = fixture(t);
  const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'brown' } }).jpeg().toBuffer();
  const send = async (images = testBinding()) => {
    const form = new FormData();
    form.set('image', new Blob([Uint8Array.from(photo)]));
    form.set('dishName', 'Dal');
    form.set('licenseType', 'CC0');
    form.set('rightsAttested', 'true');
    return f.call('/api/images/upload', { method: 'POST', headers: admin, body: form }, { ...f.env, IMAGES: images });
  };
  assert.equal((await send({} as ImagesBinding)).status, 503);
  assert.equal((await send(testBinding(true))).status, 422);
  assert.equal(f.objects.size, 0);
  assert.equal((await listAssets(f.db)).length, 0);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 409);
  assert.equal(f.objects.size, 2);
  assert.equal((await listAssets(f.db)).length, 1);
});

test('owner can approve and reject pending submissions through the review API', async (t) => {
  const f = fixture(t, [
    sample('approve-dal', { universalName: 'approve-dal', approvalStatus: 'pending_review' }),
    sample('reject-samosa', { universalName: 'reject-samosa', approvalStatus: 'pending_review' }),
  ]);
  const decide = (id: string, body: object) => f.call(`/api/images/review-queue/${id}/decision`, {
    method: 'POST',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const approved = await decide('approve-dal', { decision: 'approve' });
  assert.equal(approved.status, 200);
  assert.equal((await assetById(f.db, 'approve-dal'))?.approvalStatus, 'approved');

  const rejected = await decide('reject-samosa', { decision: 'reject', rejectionReason: 'Image does not match the dish.' });
  assert.equal(rejected.status, 200);
  const rejectedAsset = await assetById(f.db, 'reject-samosa');
  assert.equal(rejectedAsset?.approvalStatus, 'rejected');
  assert.equal(rejectedAsset?.rejectionReason, 'Image does not match the dish.');
  const queue = await f.call('/api/images/review-queue', { headers: admin });
  assert.deepEqual((await queue.json() as { pending: DashboardAsset[] }).pending, []);
});

test('approved image library shows one latest image per canonical dish slug', async (t) => {
  const f = fixture(t, [
    sample('rajma-old', { dishName: 'Rajma Masala', universalName: 'rajma-masala', updatedAt: '2026-12-01T00:00:00.000Z' }),
    sample('rajma-new', { dishName: 'Rajma Masala', universalName: 'rajma-masala', updatedAt: '2026-12-15T00:00:00.000Z' }),
    sample('dal-fry', { dishName: 'Dal Fry', universalName: 'dal-fry', updatedAt: '2026-12-14T00:00:00.000Z' }),
  ]);
  const response = await f.call('/api/images/catalog?status=approved', { headers: admin });
  assert.equal(response.status, 200);
  const body = await response.json() as { count: number; assets: DashboardAsset[] };
  assert.equal(body.count, 2);
  assert.deepEqual(body.assets.map((asset) => asset.id), ['rajma-new', 'dal-fry']);
});

test('approved previews use the existing private R2 object and a versioned Worker URL', async (t) => {
  const asset = sample('dal', {
    universalName: 'dal-fry',
    preview480Key: 'food-assets/dal/preview-480.webp',
  });
  const f = fixture(t, [asset]);
  f.objects.set(asset.preview480Key!, fakeWebp);

  const catalog = await f.call('/api/images/catalog?status=approved', { headers: admin });
  assert.equal(catalog.status, 200);
  const body = await catalog.json() as { assets: DashboardAsset[] };
  assert.equal(body.assets.length, 1);
  assert.equal(body.assets[0].publicUrl, versionPath(asset));

  const preview = await f.call(body.assets[0].publicUrl);
  assert.equal(await preview.text(), fakeWebp.toString());
  assert.equal(preview.headers.get('Cache-Control'), 'public, max-age=300, stale-while-revalidate=60');
  assert.equal(preview.headers.get('Cloudflare-CDN-Cache-Control'), 'public, max-age=31536000');
  assert.equal(preview.headers.get('Cache-Tag'), 'food-image-dal');
  assert.equal(f.objects.size, 1, 'preview remains in the existing FOOD_ASSETS bucket');
  assert.equal('PUBLIC_PREVIEWS' in f.env, false, 'no second R2 binding is required');
});

test('contributor counts use existing JSON identity fields without a schema migration', async (t) => {
  const f = fixture(t, [
    sample('github-asset', { contributorId: 'github_1', contributorGitHub: 'Rawdyrathaur' }),
    sample('legacy-github-asset', { contributorGitHub: 'Rawdyrathaur' }),
    sample('other-asset', { contributorId: 'google_2' }),
  ]);
  const counts = await contributionStats(f.db, [
    { id: 'github_1', login: 'Rawdyrathaur', githubId: '116822525' },
    { id: 'google_2', login: 'manish.rathaur.dev' },
    { id: 'google_3', login: 'other' },
  ], '2025-01-01');
  assert.equal(counts.get('github_1')?.todayCount, 2);
  assert.equal(counts.get('google_3')?.lastSubmissionAt, null);
  assert.equal(counts.get('github_1')?.contributionCount, 2);
  assert.equal(counts.get('google_2')?.contributionCount, 1);
  assert.equal(counts.get('google_3')?.contributionCount, 0);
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

  const contested = sample('contested', { approvalStatus: 'pending_review' });
  await saveAsset(f.db, contested);
  const decisions = await Promise.all([
    changeAssetStatus(f.db, contested.id, 'approved', undefined, undefined, undefined, 'pending_review'),
    changeAssetStatus(f.db, contested.id, 'rejected', 'Duplicate or unsuitable image', undefined, undefined, 'pending_review'),
  ]);
  assert.equal(decisions.filter(Boolean).length, 1, 'only one reviewer may transition a pending submission');
  assert.ok(['approved', 'rejected'].includes((await assetById(f.db, contested.id))?.approvalStatus || ''));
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
  const first = await f.call(current);
  assert.equal(first.headers.get('Cache-Control'), 'public, max-age=300, stale-while-revalidate=60');
  assert.equal(first.headers.get('Cloudflare-CDN-Cache-Control'), 'public, max-age=31536000');
  assert.equal(first.headers.get('Cache-Tag'), 'food-image-built');
  const cached = await f.call(current);
  assert.equal(cached.headers.get('Cache-Control'), 'public, max-age=300, stale-while-revalidate=60');
  assert.ok(f.entries.has(current), 'the versioned Worker response is stored in the edge cache');
  assert.equal((await f.call(current, { headers: { 'If-None-Match': cached.headers.get('ETag')! } })).status, 304);
  assert.equal(await (await f.call(current, { method: 'HEAD' })).text(), '');
  assert.equal((await f.call(built.publicUrl, { headers: admin })).headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await f.call(privateAsset.publicUrl)).status, 403);
  assert.equal(f.transforms(), 1);
});

test('legacy 480px image URLs resolve after an asset switches to master and preview storage keys', async (t) => {
  const asset = sample('legacy-route', {
    storageKey: 'food-assets/legacy-route/v1/master.webp',
    publicUrl: '/api/images/food-assets/legacy-route/v1/master.webp',
    preview480Key: 'food-assets/legacy-route/v1/preview-480.webp',
  });
  const f = fixture(t, [asset]);
  f.objects.set(asset.preview480Key!, new TextEncoder().encode('legacy-url-preview'));

  const response = await f.call('/api/images/food-assets/legacy-route/v1/480.webp');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'legacy-url-preview');
});

test('revocation globally purges the Worker cache tag and blocks both public image paths', async (t) => {
  const asset = sample('revoked', { preview480Key: 'food-assets/revoked/v1/preview-480.webp' });
  const f = fixture(t, [asset]);
  f.objects.set(asset.preview480Key!, fakeWebp);
  const current = versionPath(asset);
  assert.equal((await f.call(current)).status, 200);
  assert.equal(f.entries.size, 1);

  const revoked = await f.call('/api/images/catalog/revoked/status', {
    method: 'PATCH', headers: admin, body: '{"status":"revoked"}',
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(f.invalidatedTags, ['food-image-revoked']);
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
  assert.deepEqual(await (await f.call(path + '&assetId=private')).json(), { count: 0, assets: [] });
  assert.equal((await (await f.call(path + '&assetId=dal')).json() as {count:number}).count, 1);
  assert.equal(picker.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=1800, stale-while-revalidate=86400');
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
  const save = (key: string, value: object) => f.db.prepare(
    `INSERT INTO app_kv VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).bind('app-data/' + key + '.json', JSON.stringify(value), '').run();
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
    new Request(origin + '/api/v1/library' + suffix, { headers: { Authorization: 'Bearer fixture' }, ...options }),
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
  const concurrent = await Promise.all([reserve(), reserve()]);
  assert.equal(concurrent.filter(Boolean).length, 1);
  assert.equal(concurrent.filter(value => value === null).length, 1);
  assert.equal(typeof await reserveUpload(db, 'b', 1), 'string');
  await db.prepare("UPDATE dashboard_upload_limits SET day = '2000-01-01'").run();
  assert.equal(typeof await reserve(), 'string');
  assert.equal(await reserve(), null);
});

test('GitHub and Google sessions submit photos at the size limit for review and keep their own visibility', async (t) => {
  const f = fixture(t);
  const secret = 'test-session-signature-for-contributors';
  const ids = ['github_1', 'google_2'];
  await f.db.prepare('UPDATE app_kv SET value_json = ?, updated_at = ? WHERE key = ?')
    .bind(JSON.stringify(ids.map(id => ({ id, login: id, ownerApproved: true, accessStatus: 'active' }))), new Date().toISOString(), 'app-data/contributors.json').run();
  // A valid PNG with trailing padding exercises the exact 2.2 MB boundary without a large fixture in Git.
  for (const [index, id] of ids.entries()) {
    if (id.startsWith('google_')) {
      const now = Math.floor(Date.now() / 1000);
      await f.db.prepare(`INSERT INTO acropin_subscriptions (
        id, owner_id, razorpay_subscription_id, razorpay_plan_id, status,
        current_start, current_end, charge_at, start_at, end_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`)
        .bind('sub_google_fixture', id, 'sub_google_fixture', 'plan_fixture',
          now - 60, now + 30 * 86_400, now + 30 * 86_400, now - 60, now + 30 * 86_400,
          new Date().toISOString(), new Date().toISOString()).run();
    }
    const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: index ? 'red' : 'green' } }).png().toBuffer();
    const file = new File([Uint8Array.from(png), new Uint8Array(2_200_000 - png.length)], 'dal.png', { type: 'image/png' });
    assert.equal(photoError(file), undefined);
    const payload = Buffer.from(JSON.stringify({ id, exp: Date.now() / 1000 + 60 })).toString('base64url');
    const headers = { Cookie: 'acropin_github_session=' + payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url') };
    const form = new FormData();
    form.set('image', file);
    form.set('dishName', index ? 'Chole' : 'Dal');
    form.set('submitDirect', 'true');
    form.set('rightsAttested', 'true');
    form.set('licenseType', 'CC0-1.0');
    globalThis.fetch = async () => { throw new Error('No external processor allowed'); };
    const baseline = f.usage.statements;
    const res = await f.call('/api/images/upload', { method: 'POST', headers, body: form }, { ...f.env, STANDALONE_CUSTOMER_UPLOADS: 'true', IMAGES: testBinding(), CONTRIBUTOR_SESSION_SECRET: secret });
    if (index === 0) {
      const upload = f.usage.statements - baseline;
      const settings = { ...f.env, CONTRIBUTOR_SESSION_SECRET: secret };
      const reads = async (path: string) => {
        const before = f.usage.statements;
        assert.equal((await f.call(path, { headers }, settings)).status, 200);
        return f.usage.statements - before;
      };
      const inventory = await reads('/api/dataset/targets');
      const catalog = await reads('/api/images/catalog?status=approved');
      t.diagnostic('GitHub fixture SQL statements: ' + JSON.stringify({ upload, inventory, catalog, r2Puts: f.usage.puts }));
    }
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

test('batch assignments keep the inventory dish through multipart upload and owner review', async t => {
  const f = fixture(t);
  const bytes = await sharp({ create: { width: 600, height: 600, channels: 3, background: 'orange' } }).jpeg().toBuffer();
  const file = new File([Uint8Array.from(bytes)], 'file_000000009d7082119f6a4a5611e5cdcd.jpg', { type: 'image/jpeg' });
  const dish = { name: 'Dal Fry', universalSlug: 'dal-fry', status: 'missing' as const };
  const batch = batchPhotos([file, file], dish.name);
  assert.equal(batch[0].name, dish.name);
  assert.equal(batch[1].name, '');
  assert.throws(() => resolveBatch(batch, [dish]), /Photo 2/);
  batch[1].name = 'dal-fry';
  assert.throws(() => resolveBatch(batch, [dish]), /only one/);
  batch[1].name = 'Chole';
  assert.throws(() => resolveBatch(batch, [{ ...dish, status: 'in_review' }]), /in review/);
  const matched = resolveBatch(batch, [dish]);
  assert.equal(batchForm(matched[1]).get('dishName'), 'Chole');
  assert.equal(batchForm(matched[1]).get('proposeDish'), 'true');
  assert.equal(batchForm(matched[0]).has('proposeDish'), false);
  const form = batchForm(matched[0]);
  assert.equal(form.get('universalName'), dish.universalSlug);
  form.set('licenseType', 'CC0');
  form.set('rightsAttested', 'true');
  const result = await f.call('/api/images/upload', { method: 'POST', headers: admin, body: form },
    { ...f.env, IMAGES: testBinding() });
  assert.equal(result.status, 200);
  const queue = await f.call('/api/images/review-queue', { headers: admin });
  const { pending } = await queue.json() as { pending: DashboardAsset[] };
  assert.equal(pending.length, 1);
  assert.equal(pending[0].dishName, dish.name);
  assert.equal(pending[0].universalName, dish.universalSlug);
});

test('legacy export IDs are rejected before processing or storing images', async t => {
  const f = fixture(t);
  for (const name of ['file 000000009d7082119f6a4a5611e5cdcd', 'IMG_12345.jpg']) {
    const form = new FormData();
    form.set('dishTitle', name);
    const result = await f.call('/api/images/upload', { method: 'POST', headers: admin, body: form });
    assert.equal(result.status, 400);
    assert.match(await result.text(), /filename/);
  }
  assert.equal(f.objects.size, 0);
  assert.equal(f.transforms(), 0);
});

test('library owner and first-time contributor submit public photos through browser multipart requests', async (t) => {
  const f = fixture(t);
  const contributor = { id: 'github_new', login: 'new', ownerApproved: true, accessStatus: 'active', contributionCount: 0 };
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, contributor]), 'app-data/contributors.json').run();
  assert.equal(uploadRights(true, 'google', false, 'CUSTOMER_PRIVATE').license, '');
  assert.deepEqual(uploadRights(false, 'google', false, 'CC0'), { customer: true, privatePhoto: true, license: 'CUSTOMER_PRIVATE' });
  assert.deepEqual(uploadRights(false, 'google', true, 'CC0'), { customer: true, privatePhoto: false, license: 'CC0' });
  for (const [index, profile] of [ownerProfile, contributor].entries()) {
    const rights = uploadRights(index === 0, index ? 'github' : 'google', false, 'CC0');
    const bytes = await sharp({ create: { width: 500, height: 500, channels: 3,
      background: index ? 'green' : 'orange' } }).jpeg().toBuffer();
    const form = new FormData();
    form.set('image', new File([Uint8Array.from(bytes)], 'पनीर.jpg', { type: 'image/jpeg' }));
    form.set('dishName', index ? 'Dal Fry' : 'Chole');
    form.set('proposeDish', 'true');
    form.set('licenseType', rights.license);
    form.set('allowPublicUse', String(!rights.privatePhoto));
    form.set('rightsAttested', 'true');
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
      calls++;
      assert.equal(init.credentials, 'same-origin');
      const req = new Request(new URL(path, origin), init);
      const encoded = await req.arrayBuffer();
      assert.match(req.headers.get('Content-Type')!, /^multipart\/form-data; boundary=/);
      return f.call(path, { method: 'POST', body: encoded, headers: {
        ...sessionHeader(profile.id), 'Content-Type': req.headers.get('Content-Type')!,
        'Content-Length': String(encoded.byteLength),
      } }, { ...f.env, IMAGES: testBinding() });
    });
    const result = await submitPhoto('/api/images/upload', {
      method: 'POST', body: form, headers: { 'Content-Type': 'multipart/form-data' },
    });
    assert.equal(calls, 1);
    assert.equal(result.asset.visibility, 'public');
    assert.equal(result.asset.approvalStatus, 'pending_review');
    assert.equal(result.asset.proposeDish, true);
    if (index) assert.equal(result.asset.contributorId, contributor.id);
  }
  assert.equal(f.objects.size, 4);
});

test('unreadable photos are stopped locally and failed uploads never replay automatically', async (t) => {
  const file = new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' });
  const form = new FormData();
  form.set('image', file);
  const upload = () => submitPhoto('/api/images/upload', { method: 'POST', body: form });
  const send = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const read = t.mock.method(file, 'arrayBuffer', async () => { throw new Error('file changed'); });
  await assert.rejects(upload(), /select it again/);
  assert.equal(send.mock.callCount(), 0);
  read.mock.restore();
  await assert.rejects(upload(), /connection was interrupted/);
  assert.equal(send.mock.callCount(), 1);
  send.mock.mockImplementation(async () => new Response('', { status: 401 }));
  await assert.rejects(upload(), PhotoSignInRequired);
  assert.equal(send.mock.callCount(), 2);
});

test('malformed file and URL submissions return actionable validation errors before storage', async (t) => {
  const f = fixture(t);
  for (const [path, type, message] of [
    ['upload', 'multipart/form-data', /select your photo again/i],
    ['process-url', 'application/json', /image URL submission/i],
  ] as const) {
    const res = await f.call('/api/images/' + path, {
      method: 'POST', headers: { ...admin, 'Content-Type': type }, body: 'broken',
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), message);
  }
  assert.equal(f.objects.size, 0);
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

test('legacy preview backfill leaves the stored master untouched and skips completed work', async (t) => {
  const asset = sample('existing');
  const f = fixture(t, [asset]);
  const source = await sharp({ create: { width: 480, height: 160, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  f.objects.set(asset.storageKey, source);
  const path = '/api/images/collection/existing/preview';
  const settings = { ...f.env, IMAGES: testBinding() };
  const post = { method: 'POST', headers: admin };
  assert.equal((await f.call(path, post, settings)).status, 200);
  assert.ok(await hasWatermark(await (await f.call(asset.publicUrl)).arrayBuffer()));
  assert.equal(f.objects.get(asset.storageKey), source);
  const second = await f.call(path, post, { ...settings, IMAGES: {} as ImagesBinding });
  assert.deepEqual(await second.json(), { id: 'existing', status: 'already-ready' });
  assert.equal(f.objects.size, 2);
});

test('repairing a missing prebuilt object rotates its version and purges the cached preview', async (t) => {
  const previewKey = 'food-assets/repair-preview/v1/preview-480.webp';
  const asset = sample('repair-preview', { preview480Key: previewKey });
  const f = fixture(t, [asset]);
  const source = await sharp({ create: { width: 480, height: 320, channels: 3, background: '#9b6b42' } }).jpeg().toBuffer();
  f.objects.set(asset.storageKey, source);
  f.objects.set(previewKey, fakeWebp);

  const oldPath = versionPath(asset);
  assert.equal((await f.call(oldPath)).status, 200);
  assert.ok(f.entries.has(oldPath), 'the old versioned preview is cached');

  // Simulate an R2 preview object being removed or found invalid after it was cached.
  f.objects.delete(previewKey);
  const repaired = await f.call('/api/images/collection/repair-preview/preview', {
    method: 'POST',
    headers: admin,
  }, { ...f.env, IMAGES: testBinding() });
  assert.equal(repaired.status, 200);
  assert.deepEqual(await repaired.json(), { id: asset.id, status: 'ready' });

  const updated = await assetById(f.db, asset.id);
  assert.ok(updated);
  assert.notEqual(updated.updatedAt, asset.updatedAt, 'repair advances the asset version timestamp');
  const newPath = versionPath(updated);
  assert.notEqual(newPath, oldPath, 'repaired bytes receive a new immutable URL');
  assert.equal(f.entries.has(oldPath), false, 'the previously cached response is purged');
  assert.deepEqual(f.invalidatedTags, [previewCacheTag(asset.id)]);

  const fresh = await f.call(newPath);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('Cloudflare-CDN-Cache-Control'), 'public, max-age=31536000');
});

test('cache invalidation retries hard purge, falls back to stale invalidation, and fails closed without a cache context', async () => {
  let purges = 0;
  let invalidations = 0;
  const context = {
    cache: {
      async purge() {
        purges += 1;
        return { success: false, errors: ['temporary purge error'] };
      },
      async invalidate() {
        invalidations += 1;
        return { success: true, errors: [] };
      },
    },
  } as unknown as ExecutionContext;

  await purgePreviewCache(context, { id: 'invalidate-fallback' });
  assert.equal(purges, 2);
  assert.equal(invalidations, 1);
  await assert.rejects(
    purgePreviewCache(undefined, { id: 'missing-context' }),
    /Workers Cache is unavailable/
  );
});

test('dish claims serialize competing submissions and recover expired or rejected claims', async (t) => {
  const { db } = fixture(t);
  assert.equal(await claimDish(db, 'dal-makhani', 'asset-a', 1_000, 60_000), true);
  assert.equal(await claimDish(db, 'dal-makhani', 'asset-b', 2_000, 60_000), false);
  assert.equal(await releaseDishClaim(db, 'dal-makhani', 'asset-b'), false);
  assert.equal(await claimDish(db, 'dal-makhani', 'asset-c', 70_000, 60_000), true, 'an abandoned lease can be reclaimed');
  assert.equal(await releaseDishClaim(db, 'dal-makhani', 'asset-a'), false);
  assert.equal(await commitDishClaim(db, 'dal-makhani', 'asset-c'), true);
  await saveAsset(db, sample('asset-c', { universalName: 'dal-makhani', approvalStatus: 'pending_review' }));
  assert.equal(await claimDish(db, 'dal-makhani', 'asset-d', 1_000_000, 60_000), false, 'a committed claim cannot be replaced while its asset is active');
  await changeAssetStatus(db, 'asset-c', 'rejected', 'Not suitable', undefined, undefined, 'pending_review');
  assert.equal(await claimDish(db, 'dal-makhani', 'asset-e', 1_000_001, 60_000), true, 'a rejected record can release a stale claim after a cleanup failure');
  assert.equal(await releaseDishClaim(db, 'dal-makhani', 'asset-e'), true);
});

test('failed R2 persistence refunds the upload quota and releases the dish claim', async (t) => {
  const f = fixture(t);
  const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'orange' } }).jpeg().toBuffer();
  const form = new FormData();
  form.set('image', new Blob([Uint8Array.from(photo)]));
  form.set('dishName', 'Masala Dosa');
  form.set('licenseType', 'CC0');
  form.set('rightsAttested', 'true');
  const failingBucket = {
    async put(key: string, bytes: Uint8Array) {
      if (key.endsWith('preview-480.webp')) throw new Error('simulated R2 outage');
      f.objects.set(key, bytes);
    },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) f.objects.delete(key); },
  } as unknown as R2Bucket;
  const response = await f.call('/api/images/upload', { method: 'POST', headers: admin, body: form },
    { ...f.env, FOOD_ASSETS: failingBucket, IMAGES: testBinding() });
  assert.equal(response.status, 503);
  assert.equal(await f.db.prepare('SELECT coalesce(sum(count), 0) AS n FROM dashboard_upload_limits').first('n'), 0);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_dish_claims').first('n'), 0);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_assets').first('n'), 0);
  assert.equal(f.objects.size, 0);
});

test('rights attestation and an explicit supported license are mandatory before image processing', async (t) => {
  const f = fixture(t);
  const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'purple' } }).jpeg().toBuffer();
  const form = new FormData();
  form.set('image', new Blob([Uint8Array.from(photo)]));
  form.set('dishName', 'Kachori');
  form.set('licenseType', 'CC0');
  form.set('rightsAttested', 'false');
  const response = await f.call('/api/images/upload', { method: 'POST', headers: admin, body: form });
  assert.equal(response.status, 400);
  assert.match((await response.json() as { error: string }).error, /permission to redistribute/i);
  const unsupported = new FormData();
  unsupported.set('image', new Blob([Uint8Array.from(photo)]));
  unsupported.set('dishName', 'Kachori');
  unsupported.set('licenseType', 'Unknown-License');
  unsupported.set('rightsAttested', 'true');
  assert.equal((await f.call('/api/images/upload', { method: 'POST', headers: admin, body: unsupported })).status, 400);
  const missingAttribution = new FormData();
  missingAttribution.set('image', new Blob([Uint8Array.from(photo)]));
  missingAttribution.set('dishName', 'Kachori');
  missingAttribution.set('licenseType', 'CC-BY-4.0');
  missingAttribution.set('rightsAttested', 'true');
  assert.equal((await f.call('/api/images/upload', { method: 'POST', headers: admin, body: missingAttribution })).status, 400);
  assert.equal(f.transforms(), 0);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_upload_limits').first('n'), 0);
  assert.equal(f.objects.size, 0);
});

test('subscribed restaurant uploads can stay privately customer-owned without granting public redistribution', async (t) => {
  const f = fixture(t);
  const customer = {
    id: 'google_customer_123',
    login: 'restaurant-demo',
    name: 'Restaurant Demo',
    email: 'owner@restaurant.example',
    avatarUrl: '',
    profileUrl: '',
    accessStatus: 'active',
    contributionCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
  };
  const secondCustomer = {
    ...customer,
    id: 'google_customer_456',
    login: 'restaurant-second',
    name: 'Second Restaurant',
    email: 'owner@second-restaurant.example',
  };
  await f.db.prepare('INSERT OR REPLACE INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)')
    .bind('app-data/contributors.json', JSON.stringify([ownerProfile, githubOwnerProfile, customer, secondCustomer]), new Date().toISOString()).run();
  const now = new Date().toISOString();
  const cycleStart = Math.floor(Date.now() / 1000) - 60;
  const cycleEnd = cycleStart + 30 * 86_400;
  for (const [suffix, account] of [['one', customer], ['two', secondCustomer]] as const) {
    await f.db.prepare(`INSERT INTO acropin_subscriptions (
      id, owner_id, razorpay_subscription_id, razorpay_plan_id, razorpay_mode, status,
      amount_paise, upfront_amount_paise, currency, current_start, current_end, charge_at,
      monthly_requests_limit, monthly_image_upload_limit, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'test', 'active', 9900, 10000, 'INR', ?, ?, ?, 5000, 10, ?, ?)`)
      .bind(`customer-subscription-${suffix}`, account.id, `sub_customer${suffix}`, 'plan_test123',
        cycleStart, cycleEnd, cycleEnd, now, now).run();
  }

  const makeForm = (
    background: string,
    allowPublicUse = false,
    dishName = 'Restaurant Signature Curry',
  ) => async () => {
    const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background } }).jpeg().toBuffer();
    const form = new FormData();
    form.set('image', new Blob([Uint8Array.from(photo)]));
    form.set('dishName', dishName);
    form.set('licenseType', 'CUSTOMER_PRIVATE');
    form.set('rightsAttested', 'true');
    form.set('allowPublicUse', String(allowPublicUse));
    return form;
  };
  const settings = {
    ...f.env,
    CONTRIBUTOR_SESSION_SECRET: OWNER_SESSION_SECRET,
    STANDALONE_CUSTOMER_UPLOADS:'true',
    IMAGES: testBinding(),
  };
  const session = sessionHeader(customer.id);
  for (const path of ['/api/images/upload','/api/images/process-url']) {
    const blocked = await f.call(path,{method:'POST',headers:session},{...settings,RESTRO_ORIGIN:'https://backend.example'});
    assert.equal(blocked.status,403);
  }
  const privateUpload = await f.call('/api/images/upload', {
    method: 'POST', headers: session, body: await makeForm('#b58a62')(),
  }, settings);
  assert.equal(privateUpload.status, 200);
  const privateBody = await privateUpload.json() as { asset: DashboardAsset };
  assert.equal(privateBody.asset.licenseType, 'CUSTOMER_PRIVATE');
  assert.equal(privateBody.asset.visibility, 'private');
  assert.equal(privateBody.asset.approvalStatus, 'pending_review');
  assert.equal(privateBody.asset.contributorId, customer.id);
  assert.equal(await f.db.prepare('SELECT custom_image_upload_count FROM customer_usage WHERE owner_id = ?')
    .bind(customer.id).first('custom_image_upload_count'), 1);

  const sameCustomerDuplicate = await f.call('/api/images/upload', {
    method: 'POST', headers: session, body: await makeForm('#7a5538')(),
  }, settings);
  assert.equal(sameCustomerDuplicate.status, 409,
    'one customer cannot accidentally create two active private images for the same dish');
  assert.equal(await f.db.prepare('SELECT custom_image_upload_count FROM customer_usage WHERE owner_id = ?')
    .bind(customer.id).first('custom_image_upload_count'), 1,
    'a duplicate dish rejection refunds its reserved monthly image-upload slot');

  await f.db.prepare('UPDATE acropin_subscriptions SET monthly_image_upload_limit = 1 WHERE owner_id = ?')
    .bind(customer.id).run();
  const overUploadQuota = await f.call('/api/images/upload', {
    method: 'POST', headers: session,
    body: await makeForm('#8d6a4c', false, 'Restaurant Second Signature Dish')(),
  }, settings);
  assert.equal(overUploadQuota.status, 429);
  assert.equal((await overUploadQuota.json() as { code: string }).code, 'IMAGE_UPLOAD_QUOTA_REACHED');
  assert.equal(await f.db.prepare('SELECT custom_image_upload_count FROM customer_usage WHERE owner_id = ?')
    .bind(customer.id).first('custom_image_upload_count'), 1,
    'the upload allowance blocks the next unique dish without over-counting usage');

  const secondCustomerUpload = await f.call('/api/images/upload', {
    method: 'POST', headers: sessionHeader(secondCustomer.id), body: await makeForm('#d2a66d')(),
  }, settings);
  assert.equal(secondCustomerUpload.status, 200,
    'a different restaurant can upload its own private image for the same dish');
  const secondBody = await secondCustomerUpload.json() as { asset: DashboardAsset };
  assert.equal(secondBody.asset.contributorId, secondCustomer.id);
  assert.equal(secondBody.asset.visibility, 'private');

  const publicUploadWithPrivateLicense = await f.call('/api/images/upload', {
    method: 'POST', headers: session, body: await makeForm('#3a2c20', true)(),
  }, settings);
  assert.equal(publicUploadWithPrivateLicense.status, 400,
    'a customer cannot place a private-only licence into the public shared library');

  const sharedPhoto = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#4b2f1b' } }).jpeg().toBuffer();
  const sharedForm = new FormData();
  sharedForm.set('image', new Blob([Uint8Array.from(sharedPhoto)]));
  sharedForm.set('dishName', 'Restaurant Signature Curry');
  sharedForm.set('licenseType', 'CC0');
  sharedForm.set('rightsAttested', 'true');
  const publicSharedUpload = await f.call('/api/images/upload', {
    method: 'POST', headers: admin, body: sharedForm,
  }, { ...f.env, IMAGES: testBinding() });
  assert.equal(publicSharedUpload.status, 200,
    'a private customer copy must not block a properly licensed shared-library image of the same dish');
  const sharedBody = await publicSharedUpload.json() as { asset: DashboardAsset };
  assert.equal(sharedBody.asset.visibility, 'public');
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_dish_claims WHERE asset_id = ?')
    .bind(sharedBody.asset.id).first('n'), 1,
    'the public shared contribution occupies the global dish claim');

  assert.equal(await f.db.prepare(`SELECT count(*) AS n FROM dashboard_assets WHERE json_extract(data, '$.contributorId') = ?`)
    .bind(customer.id).first('n'), 1);
  assert.equal(await f.db.prepare(`SELECT count(*) AS n FROM dashboard_assets WHERE json_extract(data, '$.contributorId') = ?`)
    .bind(secondCustomer.id).first('n'), 1);
});

test('different photos cannot concurrently claim an already-submitted dish', async (t) => {
  const f = fixture(t);
  const makeForm = async (background: string) => {
    const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background } }).jpeg().toBuffer();
    const form = new FormData();
    form.set('image', new Blob([Uint8Array.from(photo)]));
    form.set('dishName', 'Idli Sambar');
    form.set('licenseType', 'CC0');
    form.set('rightsAttested', 'true');
    return form;
  };
  const [oneForm, twoForm] = await Promise.all([makeForm('red'), makeForm('blue')]);
  const [first, second] = await Promise.all([
    f.call('/api/images/upload', { method: 'POST', headers: admin, body: oneForm }, { ...f.env, IMAGES: testBinding() }),
    f.call('/api/images/upload', { method: 'POST', headers: admin, body: twoForm }, { ...f.env, IMAGES: testBinding() }),
  ]);
  assert.equal([first.status, second.status].filter(status => status === 200).length, 1);
  assert.equal([first.status, second.status].filter(status => status === 409).length, 1);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM dashboard_assets').first('n'), 1);
  assert.equal(await f.db.prepare('SELECT coalesce(sum(count), 0) AS n FROM dashboard_upload_limits').first('n'), 1);
});

test('D1 JSON mutations preserve concurrent updates and refuse malformed state', async (t) => {
  const { db } = fixture(t);
  await Promise.all(Array.from({ length: 16 }, (_, index) => mutateKvJson<number, number>(db, 'test/counter', 0, (current) => ({
    value: current + 1,
    result: index,
  }), 40)));
  const counter = await db.prepare('SELECT value_json FROM app_kv WHERE key = ?').bind('test/counter').first<{ value_json: string }>();
  assert.equal(JSON.parse(counter!.value_json), 16);

  await Promise.all(Array.from({ length: 12 }, (_, index) => mutateKvJson<number[], undefined>(db, 'test/contributors', [], (current: number[]) => ({
    value: [...current, index],
    result: undefined,
  }), 40)));
  const contributors = await db.prepare('SELECT value_json FROM app_kv WHERE key = ?').bind('test/contributors').first<{ value_json: string }>();
  assert.deepEqual(new Set(JSON.parse(contributors!.value_json) as number[]), new Set(Array.from({ length: 12 }, (_, index) => index)));

  await db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').bind('test/corrupt', '{broken', '').run();
  await assert.rejects(mutateKvJson(db, 'test/corrupt', [], (current) => ({ value: current, result: true })), /malformed JSON/);
});

test('Razorpay subscription lifecycle provisions a key only after a signed activation webhook', async (t) => {
  const f = fixture(t, [sample('dal-image', { universalName: 'dal', preview480Key: 'food-assets/dal-image/v1/preview-480.webp' })]);

  const quotaDefaults = await f.call('/api/admin/subscription-limits', { headers: admin });
  assert.equal(quotaDefaults.status, 200);
  assert.deepEqual(await quotaDefaults.json(), {
    monthlyRequestsLimit: 5_000,
    monthlyImageUploadLimit: 10,
    source: 'provisional-default',
    updatedAt: null,
  });

  const invalidQuotas = await f.call('/api/admin/subscription-limits', {
    method: 'PUT',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ monthlyRequestsLimit: 0, monthlyImageUploadLimit: -1 }),
  });
  assert.equal(invalidQuotas.status, 400);

  const savedQuotas = await f.call('/api/admin/subscription-limits', {
    method: 'PUT',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ monthlyRequestsLimit: 1_234, monthlyImageUploadLimit: 7 }),
  });
  assert.equal(savedQuotas.status, 200);
  assert.deepEqual(await savedQuotas.json(), {
    monthlyRequestsLimit: 1_234,
    monthlyImageUploadLimit: 7,
    source: 'admin-configured',
    updatedAt: (await f.db.prepare('SELECT updated_at FROM app_kv WHERE key = ?')
      .bind('billing/acropin-food-library/quotas/v1').first<{ updated_at: string }>()).updated_at,
    appliesTo: 'new subscriptions only; existing subscriptions keep their stored limits',
  });

  f.objects.set('food-assets/dal-image/v1/480.webp', Uint8Array.from(fakeWebp));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const cachedResponses = new Map<string, Response>();
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(request: Request) {
          return cachedResponses.get(request.url)?.clone() ?? undefined;
        },
        async put(request: Request, response: Response) {
          cachedResponses.set(request.url, response.clone());
        },
      },
    },
  });
  t.after(() => {
    if (originalCachesDescriptor) Object.defineProperty(globalThis, 'caches', originalCachesDescriptor);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const planId = 'plan_fixture99';
  const subscriptionId = 'sub_fixture99';
  const cycleStart = Math.floor(Date.now() / 1000) - 60;
  const cycleEnd = cycleStart + 30 * 86_400;
  let expectedTxt = '';
  let createdPlanBody: Record<string, unknown> | undefined;
  let createdSubscriptionBody: Record<string, unknown> | undefined;

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/plans') && init?.method === 'POST') {
      createdPlanBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        id: planId, period: 'monthly', interval: 1,
        item: { amount: 9_900, currency: 'INR' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/subscriptions') && init?.method === 'POST') {
      createdSubscriptionBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        id: subscriptionId, plan_id: planId, status: 'created',
        total_count: 120, notes: { ownerId: 'admin_owner' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/subscriptions/' + subscriptionId + '/cancel') && init?.method === 'POST') {
      return new Response(JSON.stringify({
        id: subscriptionId, plan_id: planId, status: 'cancelled',
        current_start: cycleStart, current_end: cycleEnd,
        start_at: cycleStart, charge_at: cycleEnd, paid_count: 1, total_count: 120,
        notes: { ownerId: 'admin_owner' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/subscriptions/' + subscriptionId)) {
      return new Response(JSON.stringify({
        id: subscriptionId, plan_id: planId, status: 'active',
        current_start: cycleStart, current_end: cycleEnd,
        start_at: cycleStart, charge_at: cycleEnd, paid_count: 1, total_count: 120,
        notes: { ownerId: 'admin_owner' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      return new Response(JSON.stringify({ Answer: [{ data: `"${expectedTxt}"` }] }), {
        status: 200, headers: { 'Content-Type': 'application/dns-json' },
      });
    }
    return new Response(JSON.stringify({ error: { description: 'Unexpected fixture request.' } }), { status: 404 });
  };

  const createRequest = () => f.call('/api/restaurant/subscription/create', {
    method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ plan: 'monthly' }),
  });
  const [createOne, createTwo] = await Promise.all([createRequest(), createRequest()]);
  assert.deepEqual([createOne.status, createTwo.status].sort((a, b) => a - b), [201, 409],
    'concurrent checkout requests must not create two billable subscriptions');
  const create = createOne.status === 201 ? createOne : createTwo;
  const createBody = await create.json() as { subscriptionId: string; firstMonthInr: number; recurringInr: number; keyId: string };
  assert.equal(createBody.subscriptionId, subscriptionId);
  assert.equal(createBody.firstMonthInr, 199);
  assert.equal(createBody.recurringInr, 99);
  assert.equal(typeof createBody.keyId, 'string');

  const changedFutureDefaults = await f.call('/api/admin/subscription-limits', {
    method: 'PUT',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ monthlyRequestsLimit: 4_321, monthlyImageUploadLimit: 8 }),
  });
  assert.equal(changedFutureDefaults.status, 200);
  // The active subscription must retain the limits and source captured at creation.
  assert.equal((createdPlanBody?.item as { amount: number }).amount, 9_900);
  assert.deepEqual(createdSubscriptionBody?.addons, [{
    item: { name: 'First-month onboarding and image setup fee', amount: 10_000, currency: 'INR' },
  }]);
  assert.equal((await f.call('/api/restaurant/api-key', {
    method: 'POST', headers: admin, body: JSON.stringify({}),
  })).status, 402, 'a created but inactive subscription cannot issue an API key');

  const raw = JSON.stringify({
    event: 'subscription.activated',
    payload: { subscription: { entity: {
      id: subscriptionId, plan_id: planId, status: 'active', current_start: cycleStart, current_end: cycleEnd,
    } } },
  });
  const webhookSignature = createHmac('sha256', 'fixture-webhook-secret').update(raw).digest('hex');
  const webhookRequest = () => f.call('/api/webhooks/razorpay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': webhookSignature, 'X-Razorpay-Event-Id': 'evt_fixture_001' },
    body: raw,
  });
  const activated = await webhookRequest();
  assert.equal(activated.status, 200);
  assert.deepEqual(await activated.json(), { received: true, processed: true });
  const duplicate = await webhookRequest();
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { received: true, duplicate: true });

  const issued = await f.call('/api/restaurant/api-key', {
    method: 'POST', headers: admin, body: JSON.stringify({ label: 'Fixture restaurant' }),
  });
  assert.equal(issued.status, 201);
  const keyBody = await issued.json() as { apiKey: string; keyPrefix: string; monthlyRequestsLimit: number };
  assert.match(keyBody.apiKey, /^acropin_test_/u,
    'Test Mode API keys must be visibly distinct from production keys');
  assert.equal(keyBody.monthlyRequestsLimit, 1_234);
  assert.ok(keyBody.keyPrefix.endsWith('...'));

  const wrongMethod = await f.call('/api/webhooks/razorpay', { method: 'GET' });
  assert.equal(wrongMethod.status, 405, 'Razorpay webhook endpoint accepts POST only');

  // Refund webhooks are recorded in a separate ledger and update payment status.
  const refundPaymentId = 'pay_refundfixture';
  const nowIso = new Date().toISOString();
  await f.db.prepare(`INSERT INTO acropin_subscription_payments
    (razorpay_payment_id, razorpay_subscription_id, owner_id, amount_paise, currency, status, paid_at, created_at)
    VALUES (?, ?, ?, ?, 'INR', 'captured', ?, ?)`)
    .bind(refundPaymentId, subscriptionId, 'admin_owner', 19_900, cycleStart, nowIso).run();

  const sendRefund = async (refundId: string, refundAmount: number, totalRefunded: number, eventId: string) => {
    const rawRefund = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: { entity: {
          id: refundId, payment_id: refundPaymentId, amount: refundAmount,
          currency: 'INR', status: 'processed', created_at: cycleStart,
        } },
        payment: { entity: {
          id: refundPaymentId, subscription_id: subscriptionId, amount: 19_900,
          amount_refunded: totalRefunded, currency: 'INR', status: 'captured',
          refund_status: totalRefunded >= 19_900 ? 'full' : 'partial',
        } },
      },
    });
    const signature = createHmac('sha256', 'fixture-webhook-secret').update(rawRefund).digest('hex');
    return f.call('/api/webhooks/razorpay', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signature,
        'X-Razorpay-Event-Id': eventId,
      },
      body: rawRefund,
    });
  };

  const partialRefund = await sendRefund('rfnd_partial001', 9_900, 9_900, 'evt_refund_partial_001');
  assert.equal(partialRefund.status, 200, await partialRefund.clone().text());
  assert.deepEqual(await partialRefund.json(), {
    received: true, processed: true, paymentId: refundPaymentId,
    autoRefund: false, refundedAmountPaise: 9_900, refundStatus: 'partial',
  });
  const partialPayment = await f.db.prepare(`SELECT amount_refunded_paise, refund_status, status
    FROM acropin_subscription_payments WHERE razorpay_payment_id = ?`)
    .bind(refundPaymentId).first<{ amount_refunded_paise: number; refund_status: string; status: string }>();
  assert.deepEqual({ ...partialPayment }, {
    amount_refunded_paise: 9_900, refund_status: 'partial', status: 'partially_refunded',
  });

  const finalRefund = await sendRefund('rfnd_final001', 10_000, 19_900, 'evt_refund_final_001');
  assert.equal(finalRefund.status, 200, await finalRefund.clone().text());
  assert.equal((await finalRefund.json() as { refundStatus: string }).refundStatus, 'full');
  assert.equal(await f.db.prepare(`SELECT COUNT(*) AS n FROM acropin_subscription_refunds
    WHERE razorpay_payment_id = ? AND status = 'processed'`)
    .bind(refundPaymentId).first('n'), 2);
  const fullyRefundedPayment = await f.db.prepare(`SELECT amount_refunded_paise, refund_status, status
    FROM acropin_subscription_payments WHERE razorpay_payment_id = ?`)
    .bind(refundPaymentId).first<{ amount_refunded_paise: number; refund_status: string; status: string }>();
  assert.deepEqual({ ...fullyRefundedPayment }, {
    amount_refunded_paise: 19_900, refund_status: 'full', status: 'refunded',
  });

  // Razorpay also sends refund webhooks for automatic refunds on uncaptured payments.
  // Preserve the audit event, but do not count it as a refund of a successful charge.
  const autoPaymentId = 'pay_autorefund001';
  await f.db.prepare(`INSERT INTO acropin_subscription_payments
    (razorpay_payment_id, razorpay_subscription_id, owner_id, amount_paise, currency, status, paid_at, created_at)
    VALUES (?, ?, ?, ?, 'INR', 'failed', ?, ?)`)
    .bind(autoPaymentId, subscriptionId, 'admin_owner', 19_900, cycleStart, nowIso).run();
  const autoRefundPayload = JSON.stringify({
    event: 'refund.processed',
    payload: {
      refund: { entity: {
        id: 'rfnd_autorefund001', payment_id: autoPaymentId, amount: 19_900,
        currency: 'INR', status: 'processed', created_at: cycleStart,
      } },
      payment: { entity: {
        id: autoPaymentId, subscription_id: subscriptionId, amount: 19_900,
        amount_refunded: 19_900, currency: 'INR', status: 'failed', captured: false,
        refund_status: 'full',
      } },
    },
  });
  const autoRefundSignature = createHmac('sha256', 'fixture-webhook-secret').update(autoRefundPayload).digest('hex');
  const autoRefundResponse = await f.call('/api/webhooks/razorpay', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Razorpay-Signature': autoRefundSignature,
      'X-Razorpay-Event-Id': 'evt_auto_refund_001',
    },
    body: autoRefundPayload,
  });
  assert.equal(autoRefundResponse.status, 200, await autoRefundResponse.clone().text());
  assert.deepEqual(await autoRefundResponse.json(), {
    received: true, processed: true, paymentId: autoPaymentId,
    autoRefund: true, refundedAmountPaise: 0, refundStatus: null,
  });
  const autoRefundRow = await f.db.prepare(`SELECT is_auto_refund, status FROM acropin_subscription_refunds
    WHERE razorpay_refund_id = 'rfnd_autorefund001'`)
    .first<{ is_auto_refund: number; status: string }>();
  assert.deepEqual({ ...autoRefundRow }, { is_auto_refund: 1, status: 'processed' });
  const failedPayment = await f.db.prepare(`SELECT amount_refunded_paise, refund_status, status
    FROM acropin_subscription_payments WHERE razorpay_payment_id = ?`)
    .bind(autoPaymentId).first<{ amount_refunded_paise: number; refund_status: string | null; status: string }>();
  assert.deepEqual({ ...failedPayment }, {
    amount_refunded_paise: 0, refund_status: null, status: 'failed',
  });

  const domainResponse = await f.call('/api/restaurant/domains', {
    method: 'POST', headers: admin, body: JSON.stringify({ domain: 'menu.example.com' }),
  });
  assert.equal(domainResponse.status, 201);
  const domainBody = await domainResponse.json() as {
    domain: { id: string };
    dnsRecord: { value: string };
  };
  expectedTxt = domainBody.dnsRecord.value;
  const verified = await f.call(`/api/restaurant/domains/${domainBody.domain.id}/verify`, {
    method: 'POST', headers: admin,
  });
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), { verified: true, hostname: 'menu.example.com' });

  const lookup = await worker.fetch(new Request(origin + '/api/v1/library?q=dal', {
    headers: {
      Authorization: 'Bearer ' + keyBody.apiKey,
      'X-Acropin-Domain': 'menu.example.com',
      Origin: 'https://menu.example.com',
    },
  }), f.env as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  assert.equal(lookup.status, 200, await lookup.clone().text());
  const lookupBody = await lookup.json() as { assets: { id: string; imageUrl: string }[] };
  assert.equal(lookupBody.assets.length, 1);
  assert.equal(lookupBody.assets[0].id, 'dal-image');
  assert.match(lookupBody.assets[0].imageUrl, /\/api\/v1\/assets\/dal-image\/480\.webp\?/u);
  const signedUrl = new URL(lookupBody.assets[0].imageUrl);
  assert.ok(Number(signedUrl.searchParams.get('exp')) - Math.floor(Date.now() / 1000) <= 3_600,
    'customer menu URLs have a one-hour bounded lifetime');

  const waitUntilTasks: Promise<unknown>[] = [];
  const workerContext = { waitUntil(promise: Promise<unknown>) { waitUntilTasks.push(promise); } } as ExecutionContext;
  const deliveredImage = await worker.fetch(
    new Request(signedUrl),
    f.env as Parameters<typeof worker.fetch>[1],
    workerContext,
  );
  assert.equal(deliveredImage.status, 200, 'the signed URL works when a site suppresses Referer');
  assert.equal(deliveredImage.headers.get('Content-Type'), 'image/webp');
  assert.equal(deliveredImage.headers.get('Cache-Control'), 'private, max-age=60');
  await Promise.all(waitUntilTasks);

  const wrongDomainImage = await worker.fetch(
    new Request(signedUrl, { headers: { Referer: 'https://attacker.example/menu' } }),
    f.env as Parameters<typeof worker.fetch>[1],
    workerContext,
  );
  assert.equal(wrongDomainImage.status, 403, 'a supplied foreign referrer is rejected');

  const liveModeRequest = await worker.fetch(new Request(origin + '/api/v1/library?q=dal', {
    headers: {
      Authorization: 'Bearer ' + keyBody.apiKey,
      'X-Acropin-Domain': 'menu.example.com',
      Origin: 'https://menu.example.com',
    },
  }), { ...f.env, RAZORPAY_KEY_ID: 'rzp_live_fixture' } as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  assert.equal(liveModeRequest.status, 402,
    'a Test Mode subscription key must never authorize API requests when the Worker uses Live Mode credentials');

  const billing = await f.call('/api/restaurant/billing', { headers: admin });
  assert.equal(billing.status, 200);
  const billingBody = await billing.json() as {
    subscriptionActive: boolean;
    usage: { apiRequestsUsed: number; imageDeliveriesUsed: number; monthlyApiLimit: number };
    pricing: { apiRequestsPerCycle: number; customImageUploadsPerCycle: number; quotaSource: string };
    apiKey: { prefix: string };
    domains: { hostname: string; verified_at: string | null }[];
  };
  assert.equal(billingBody.subscriptionActive, true);
  assert.equal(billingBody.usage.apiRequestsUsed, 2,
    'both the catalog lookup and successful image delivery count toward monthly usage');
  assert.equal(billingBody.usage.imageDeliveriesUsed, 1,
    'successful signed image responses are visible in the separate delivery counter');
  assert.equal(billingBody.usage.monthlyApiLimit, 1_234);
  assert.equal(billingBody.pricing.apiRequestsPerCycle, 1_234);
  assert.equal(billingBody.pricing.customImageUploadsPerCycle, 7);
  assert.equal(billingBody.pricing.quotaSource, 'admin-configured');
  assert.equal(billingBody.apiKey.prefix, keyBody.keyPrefix);
  assert.equal(billingBody.domains[0].hostname, 'menu.example.com');
  assert.ok(billingBody.domains[0].verified_at);

  const adminSubscriptionsResponse = await f.call('/api/admin/subscriptions?mode=test', { headers: admin });
  assert.equal(adminSubscriptionsResponse.status, 200);
  const adminSubscriptionsBody = await adminSubscriptionsResponse.json() as {
    subscriptions: Array<{ razorpay_subscription_id: string; image_deliveries_used: number | null }>;
  };
  const adminSubscription = adminSubscriptionsBody.subscriptions.find((item) =>
    item.razorpay_subscription_id === subscriptionId);
  assert.equal(adminSubscription?.image_deliveries_used, 1,
    'admin billing view exposes the same successful image delivery count');

  // The two successful calls above have consumed the full adjusted fixture quota.
  await f.db.prepare('UPDATE acropin_subscriptions SET monthly_requests_limit = 2 WHERE razorpay_subscription_id = ?')
    .bind(subscriptionId).run();
  const overQuota = await worker.fetch(new Request(origin + '/api/v1/library?q=dal', {
    headers: {
      Authorization: 'Bearer ' + keyBody.apiKey,
      'X-Acropin-Domain': 'menu.example.com',
      Origin: 'https://menu.example.com',
    },
  }), f.env as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  assert.equal(overQuota.status, 429);
  assert.equal((await overQuota.json() as { code: string }).code, 'MONTHLY_QUOTA_REACHED');
  assert.equal(await f.db.prepare('SELECT api_request_count FROM customer_usage WHERE owner_id = ? AND razorpay_mode = ?')
    .bind('admin_owner', 'test').first('api_request_count'), 2,
    'a request rejected by the monthly quota does not increase billed usage');

  const firstKeyId = await f.db.prepare('SELECT id FROM api_keys WHERE key_hash = ?')
    .bind(createHash('sha256').update(keyBody.apiKey).digest('hex'))
    .first<{ id: string }>();
  assert.ok(firstKeyId);

  const rotate = () => f.call('/api/restaurant/api-key', {
    method: 'POST',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rotate: true, label: 'Rotated fixture key' }),
  });
  const [rotationOne, rotationTwo] = await Promise.all([rotate(), rotate()]);
  assert.deepEqual([rotationOne.status, rotationTwo.status].sort((a, b) => a - b), [201, 409],
    'parallel key rotations must serialize instead of revoking a key after returning it');
  const rotationResponse = rotationOne.status === 201 ? rotationOne : rotationTwo;
  const rotationBody = await rotationResponse.json() as { apiKey: string; keyPrefix: string };
  const newKeyHash = createHash('sha256').update(rotationBody.apiKey).digest('hex');
  const newKeyRow = await f.db.prepare('SELECT id, revoked_at FROM api_keys WHERE key_hash = ?')
    .bind(newKeyHash).first<{ id: string; revoked_at: string | null }>();
  assert.ok(newKeyRow);
  assert.equal(newKeyRow.revoked_at, null);
  const oldKeyRow = await f.db.prepare('SELECT revoked_at FROM api_keys WHERE id = ?')
    .bind(firstKeyId.id).first<{ revoked_at: string | null }>();
  assert.ok(oldKeyRow?.revoked_at);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM api_keys WHERE owner_id = ? AND revoked_at IS NULL')
    .bind('admin_owner').first('n'), 1);

  const oldImageRequest = await worker.fetch(new Request(lookupBody.assets[0].imageUrl, {
    headers: { Referer: 'https://menu.example.com/menu' },
  }), f.env as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  assert.equal(oldImageRequest.status, 401, 'a previously issued image URL stops working when its API key is rotated');

  await f.db.prepare('UPDATE acropin_subscriptions SET monthly_requests_limit = 4 WHERE razorpay_subscription_id = ?')
    .bind(subscriptionId).run();
  await f.db.prepare('UPDATE api_keys SET monthly_requests_limit = 4 WHERE owner_id = ? AND revoked_at IS NULL')
    .bind('admin_owner').run();
  const authorizedLookup = () => worker.fetch(new Request(origin + '/api/v1/library?q=dal', {
    headers: {
      Authorization: 'Bearer ' + rotationBody.apiKey,
      'X-Acropin-Domain': 'menu.example.com',
      Origin: 'https://menu.example.com',
    },
  }), f.env as Parameters<typeof worker.fetch>[1], {} as ExecutionContext);
  const quotaSecond = await authorizedLookup();
  assert.equal(quotaSecond.status, 200, 'a request within the remaining monthly allowance is accepted');
  const quotaThird = await authorizedLookup();
  assert.equal(quotaThird.status, 200, 'the final monthly request is accepted');
  const quotaFourth = await authorizedLookup();
  assert.equal(quotaFourth.status, 429, 'the next request is rejected after the monthly allowance is exhausted');
  assert.equal((await quotaFourth.json() as { code: string }).code, 'MONTHLY_QUOTA_REACHED');
  assert.equal(await f.db.prepare('SELECT image_delivery_count FROM customer_usage WHERE owner_id = ? AND razorpay_mode = ?')
    .bind('admin_owner', 'test').first('image_delivery_count'), 1,
    'the image counter includes the successful signed image response');

  const usageAfterLimit = await f.db.prepare('SELECT api_request_count FROM customer_usage WHERE owner_id = ? AND razorpay_mode = ? AND period_start = ?')
    .bind('admin_owner', 'test', cycleStart).first<{ api_request_count: number }>();
  assert.equal(usageAfterLimit?.api_request_count, 4, 'rejected requests do not increment monthly usage');

  await f.db.prepare('UPDATE acropin_subscriptions SET status = ? WHERE razorpay_subscription_id = ?')
    .bind('halted', subscriptionId).run();
  const failedCancel = await f.call('/api/restaurant/subscription/cancel', {
    method: 'POST', headers: admin,
  });
  assert.equal(failedCancel.status, 200);
  assert.deepEqual(await failedCancel.json(), {
    success: true,
    cancelAtCycleEnd: false,
    cancelledImmediately: true,
    status: 'cancelled',
    currentEnd: cycleEnd,
  });
  const afterCancellation = await authorizedLookup();
  assert.equal(afterCancellation.status, 402, 'a cancelled or halted subscription no longer authorizes API requests');
});

test('Razorpay subscription webhook rejects invalid signatures and never activates an unverified event', async (t) => {
  const f = fixture(t);
  const raw = JSON.stringify({
    event: 'subscription.activated',
    payload: { subscription: { entity: { id: 'sub_missing' } } },
  });
  const response = await f.call('/api/webhooks/razorpay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'bad-signature' },
    body: raw,
  });
  assert.equal(response.status, 403);
  assert.equal(await f.db.prepare('SELECT count(*) AS n FROM acropin_razorpay_webhook_events').first('n'), 0);

  const eventId = 'evt_inflight_001';
  await f.db.prepare(`INSERT INTO acropin_razorpay_webhook_events
    (event_key, event_type, subscription_id, status, received_at, processed_at)
    VALUES (?, 'subscription.activated', 'sub_missing', 'processing', ?, NULL)`)
    .bind(eventId, new Date().toISOString()).run();
  const validSignature = createHmac('sha256', 'fixture-webhook-secret').update(raw).digest('hex');
  const concurrentDuplicate = await f.call('/api/webhooks/razorpay', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Razorpay-Signature': validSignature,
      'X-Razorpay-Event-Id': eventId,
    },
    body: raw,
  });
  assert.equal(concurrentDuplicate.status, 503,
    'an in-flight duplicate must not acknowledge a webhook before the first processor commits');
  assert.deepEqual(await concurrentDuplicate.json(), { received: true, processing: true, retry: true });
});

test('concurrent dataset target additions do not overwrite one another or create duplicate slugs', async (t) => {
  const f = fixture(t);
  const add = (name: string) => f.call('/api/dataset/targets/add', {
    method: 'POST',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const [first, second] = await Promise.all([add('Samosa'), add('Pakora')]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const row = await f.db.prepare("SELECT value_json FROM app_kv WHERE key = 'app-data/dataset-targets.json'").first<{ value_json: string }>();
  assert.deepEqual(new Set((JSON.parse(row!.value_json) as { universalSlug: string }[]).map((target) => target.universalSlug)), new Set(['samosa', 'pakora']));

  const duplicates = await Promise.all([add('Masala Dosa'), add('Masala Dosa')]);
  assert.deepEqual(duplicates.map((response) => response.status).sort(), [200, 409]);
  const final = await f.db.prepare("SELECT value_json FROM app_kv WHERE key = 'app-data/dataset-targets.json'").first<{ value_json: string }>();
  const slugs = (JSON.parse(final!.value_json) as { universalSlug: string }[]).map((target) => target.universalSlug);
  assert.equal(slugs.filter((slug) => slug === 'masala-dosa').length, 1);
});

test('approved gallery photos appear once in contributor inventory after review', async (t) => {
  const reader = { ...githubOwnerProfile, id: 'github_12345', githubId: '12345', login: 'reader', ownerApproved: true, accountType: 'contributor' };
  const f = fixture(t, [
    sample('momos', { universalName: 'veg-momos', dishName: 'Veg Momos', byteSize: 32768,
      approvalStatus: 'pending_review', contributorId: reader.id }),
    sample('chole', { universalName: 'chole-masala', dishName: 'Chole Masala' }),
    sample('private', { universalName: 'raita', dishName: 'Raita', visibility: 'private' }),
    sample('rejected', { universalName: 'rajma', approvalStatus: 'rejected' }),
    sample('revoked', { universalName: 'roti', approvalStatus: 'revoked' }),
  ]);
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, reader]), 'app-data/contributors.json').run();
  await f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').bind('app-data/dataset-targets.json', JSON.stringify([
    { id: 'one', name: 'Momos', universalSlug: 'Veg_Momos', category: 'Snacks', dietary: 'veg' },
    { id: 'two', name: 'Raita', universalSlug: 'raita', category: 'Sides', dietary: 'veg' },
  ]), '').run();
  const inventory = async () => {
    const res = await f.call('/api/dataset/targets', { headers: sessionHeader(reader.id) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    return inventoryData(await res.json() as Parameters<typeof inventoryData>[0]);
  };
  const before = await inventory();
  assert.deepEqual(before.rows.map(r => r.status), ['in_review', 'missing']);
  assert.equal(before.pendingCount, 1);
  assert.equal(before.rows[1].asset, undefined);
  const gallery = async () => {
    const response = await f.call('/api/images/catalog?status=approved&view=gallery');
    assert.equal(response.status, 200);
    return (await response.json() as { assets: DashboardAsset[] }).assets.map(a => a.id);
  };
  assert.deepEqual(await gallery(), []);
  const decision = await f.call('/api/images/review-queue/momos/decision', {
    method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(decision.status, 200);
  const after = await inventory();
  assert.deepEqual(after.rows.map(r => r.status), ['available', 'missing']);
  assert.equal(after.rows[0].asset?.id, 'momos');
  assert.equal(after.rows[0].fileSizeKb, 32);
  assert.equal(after.completedCount, 1);
  assert.equal(after.pendingCount, 0);
  assert.equal(after.missingCount, 1);
  assert.deepEqual(inventoryData(after), after);
  assert.deepEqual(await gallery(), ['momos']);
  assert.equal((await f.call('/api/dataset/targets/one', { method: 'DELETE', headers: admin })).status, 200);
  assert.deepEqual(await gallery(), []);
  assert.equal((await inventory()).rows.length, 1);
  assert.equal((await assetById(f.db, 'momos'))?.approvalStatus, 'approved');
});

test('grid and modal share one anonymous request and cached preview without database or storage rereads', async t => {
  const item = sample('grid', { preview480Key: 'previews/grid.webp' });
  const f = fixture(t, [item]);
  f.objects.set(item.preview480Key!, fakeWebp);
  const path = versionPath(item);
  assert.equal(publicPreviewPath(path + '?width=480&format=webp'), path);
  assert.equal(publicPreviewPath(item.publicUrl), undefined);
  assert.equal(publicPreviewPath('https://example.com' + path), undefined);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(init.credentials, 'omit');
    return f.call(url, init);
  });
  const [grid, modal] = await Promise.all([loadPreview(path), loadPreview(path)]);
  assert.equal(grid, modal);
  assert.equal(calls, 1);
  assert.deepEqual(f.usage, { statements: 1, gets: 1, puts: 0 });
  await loadPreview(path);
  assert.equal(calls, 2);
  assert.deepEqual(f.usage, { statements: 1, gets: 1, puts: 0 });
  assert.equal(f.transforms(), 0);
  assert.equal((await f.call(path, { headers: admin })).headers.get('Cache-Control'), 'private, no-store');
  assert.equal(f.usage.statements, 2, 'versioned reads need no contributor lookup');
});

test('missing or unwatermarked previews never fall back to masters or poison retry', async t => {
  const path = versionPath(sample('retry'));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, path);
    calls++;
    return new Response(fakeWebp, { status: calls === 1 ? 404 : 200, headers: {
      'Content-Type': 'image/webp', 'X-Acropin-Watermarked': calls === 3 ? '1' : '0',
    } });
  });
  await assert.rejects(loadPreview(path));
  await assert.rejects(loadPreview(path));
  assert.equal((await loadPreview(path)).size, fakeWebp.length);
});

test('private and pending photos retain authenticated paths and cannot enter the public preview cache', async t => {
  const privateItem = sample('private-gallery', { visibility: 'private', preview480Key: 'private.webp' });
  const pendingItem = sample('pending-gallery', { approvalStatus: 'pending_review', preview480Key: 'pending.webp' });
  const f = fixture(t, [privateItem, pendingItem]);
  for (const item of [privateItem, pendingItem]) {
    f.objects.set(item.storageKey, fakeWebp);
    const list = await f.call('/api/images/catalog?status=' + item.approvalStatus, { headers: admin });
    const { assets } = await list.json() as { assets: DashboardAsset[] };
    assert.equal(assets[0].publicUrl, item.publicUrl);
    const photo = await f.call(item.publicUrl, { headers: admin });
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('Cache-Control'), 'private, no-store');
    assert.equal((await f.call(item.publicUrl)).status, 403);
    assert.equal((await f.call(versionPath(item))).status, 403);
  }
  assert.equal(f.entries.size, 0);
});

test('daily submissions and latest-first accounts use UTC creation time, independent of approval and login', async t => {
  const day = new Date().toISOString().slice(0, 10);
  const first = { id: 'github_321', login: 'first', githubId: '321', accessStatus: 'active' };
  const second = { id: 'github_432', login: 'second', githubId: '432', accessStatus: 'active' };
  const f = fixture(t, [
    sample('legacy', { contributorGitHub: first.login, createdAt: '2020-01-01T23:59:59Z', updatedAt: day + 'T13:00:00Z' }),
    sample('pending', { contributorId: second.id, createdAt: day + 'T00:00:00Z', approvalStatus: 'pending_review' }),
    sample('later', { contributorId: second.id, createdAt: day + 'T00:00:01Z' }),
  ]);
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, first, second]), 'app-data/contributors.json').run();
  const res = await f.call('/api/admin/contributors', { headers: admin });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  const { contributors } = await res.json() as { contributors: Array<{id:string; todayCount:number; contributionCount:number}> };
  assert.deepEqual(contributors.map(c => [c.id, c.todayCount, c.contributionCount]), [[second.id, 2, 2], [first.id, 0, 1]]);
  const auth = await f.call('/api/auth/status', { headers: sessionHeader(second.id) });
  const { contributor } = await auth.json() as { contributor: {todayCount:number;lastSubmissionAt:string} };
  assert.equal(contributor.todayCount, 2);
  assert.equal(contributor.lastSubmissionAt, day + 'T00:00:01.000Z');
  const reset = await contributionStats(f.db, [second], '2099-01-01');
  assert.equal(reset.get(second.id)?.todayCount, 0);
  assert.equal(reset.get(second.id)?.contributionCount, 2);
  assert.equal((await f.call('/api/admin/contributors', { headers: sessionHeader(second.id) })).status, 403);
});

test('restaurant service authenticates, fails closed on AI rejection and returns only a private optimized derivative', async (t) => {
  const f = fixture(t);
  const route = '/api/internal/restaurant-photo';
  const input = await sharp({ create: { width: 960, height: 960, channels: 3, background: '#aa3355' } })
    .png()
    .toBuffer();
  const options = {
    method: 'POST',
    headers: { Authorization: 'Bearer processing' },
    body: new Blob([Uint8Array.from(input)]),
  };
  let response = 'reject';
  const env = {
    ...f.env,
    IMAGES: testBinding(),
    PHOTO_PROCESSOR_SECRET: 'processing',
    PHOTO_AI: { run: async () => ({ response }) } as unknown as Ai,
  };
  assert.equal((await f.call(route, { ...options, headers: {} }, env)).status, 401);
  assert.equal((await f.call(route, options, env)).status, 422);
  response = 'dark';
  const result = await f.call(route, options, env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  const bytes = await result.arrayBuffer();
  assert.ok(bytes.byteLength <= 204800);
  assert.equal((await sharp(bytes).metadata()).format, 'webp');
  assert.equal((await f.call('/api/owner/photos')).status, 401);
});

test('owner portal proxy binds the authenticated subject and rejects cross-origin writes', async (t) => {
  const { portalProxy } = await import('./restaurant-photos');
  const f = fixture(t);
  const env = { ...f.env, RESTRO_ORIGIN: 'https://backend.example', PHOTO_PORTAL_SECRET: 'service' };
  const url = 'https://food-img.acropin.com/api/owner/photos/green/requests';
  const post = (origin: string) =>
    new Request(url, {
      method: 'POST',
      headers: {
        origin,
        Authorization: 'Bearer untrusted',
        'X-Portal-Subject': 'other',
        Cookie: 'untrusted=true',
      },
      body: '{"name":"Dal"}',
    });
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), 'https://backend.example/api/owner/photos/green/requests');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer service');
    assert.equal(headers.get('X-Portal-Subject'), 'verified');
    assert.equal(headers.get('Cookie'), null);
    return Response.json({ ok: true });
  };
  assert.equal((await portalProxy(post('https://other.example'), env, 'verified')).status, 403);
  assert.equal((await portalProxy(post(new URL(url).origin), env, 'verified')).status, 200);
  assert.equal(calls, 1);
});

test('only approved public dish proposals create persistent inventory targets', async t => {
  const f = fixture(t, ['new', 'duplicate', 'private', 'rejected'].map(id => sample(id, {
    dishName: ['duplicate', 'new'].includes(id) ? 'Dal Fry' : id,
    universalName: id === 'duplicate' ? 'Dal_Fry' : id === 'new' ? 'dal-fry' : id,
    approvalStatus: 'pending_review', proposeDish: true, visibility: id === 'private' ? 'private' : 'public',
  })));
  const rows = async () => (await (await f.call('/api/dataset/targets', { headers: admin })).json() as
    { rows: { name: string; status: string }[] }).rows;
  assert.deepEqual(await rows(), []);
  for (const id of ['private', 'rejected', 'new', 'duplicate']) {
    const decision = id === 'rejected' ? 'reject' : 'approve';
    const response = await f.call('/api/images/review-queue/' + id + '/decision', {
      method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, rejectionReason: 'Wrong dish' }),
    });
    assert.equal(response.status, 200);
    if (id === 'private' || id === 'rejected') assert.deepEqual(await rows(), []);
  }
  assert.deepEqual((await rows()).map(r => r.name), ['Dal Fry']);
  for (const id of ['new', 'duplicate']) await changeAssetStatus(f.db, id, 'revoked');
  assert.deepEqual((await rows()).map(r => r.status), ['missing']);
});

test('direct approval creates inventory atomically and duplicate uploads cannot add unrelated dishes', async t => {
  const f = fixture(t);
  const asset = sample('direct', { dishName: 'Dal Fry', universalName: 'dal-fry', proposeDish: true });
  assert.equal(await saveAsset(f.db, asset), true);
  assert.equal(await saveAsset(f.db, { ...asset, id: 'dup', dishName: 'Other', universalName: 'other' }), false);
  const inventory = await f.call('/api/dataset/targets', { headers: admin });
  assert.equal((await inventory.json() as { total: number }).total, 1);
  await f.db.prepare("UPDATE app_kv SET value_json = 'invalid' WHERE key = 'app-data/dataset-targets.json'").run();
  await assert.rejects(saveAsset(f.db, sample('bad', { dishName: 'Roti', universalName: 'roti', proposeDish: true })));
  assert.equal(await assetById(f.db, 'bad'), undefined);
});

test('failed inventory write leaves the proposed dish in review', async t => {
  const f = fixture(t, [sample('proposal', {
    dishName: 'Dosa', universalName: 'dosa', proposeDish: true, approvalStatus: 'pending_review',
  })]);
  await f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').bind('app-data/dataset-targets.json', 'broken', '').run();
  await assert.rejects(changeAssetStatus(f.db, 'proposal', 'approved'));
  assert.equal((await assetById(f.db, 'proposal'))?.approvalStatus, 'pending_review');
});

test('owner priority import moves unique missing names first, protects pending images and supports clearing', async t => {
  const reader = { ...githubOwnerProfile, id: 'github_113', githubId: '113', login: 'reader', ownerApproved: true, accountType: 'contributor' };
  const f = fixture(t, [
    sample('done', { universalName: 'dal-fry', dishName: 'Dal Fry' }),
    sample('waiting', { universalName: 'rajma', dishName: 'Rajma', contributorId: 'github_other', approvalStatus: 'pending_review' }),
  ]);
  await f.db.prepare('UPDATE app_kv SET value_json = ? WHERE key = ?')
    .bind(JSON.stringify([ownerProfile, reader]), 'app-data/contributors.json').run();
  await f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').bind('app-data/dataset-targets.json', JSON.stringify([
    { id: 'a', name: 'Idli', universalSlug: 'idli', category: 'Breakfast' },
    { id: 'b', name: 'Masala Dosa', universalSlug: 'masala_dosa', category: 'South Indian' },
    { id: 'c', name: 'IDLI', universalSlug: 'idli', category: 'Breakfast' },
  ]), '').run();
  const upload = (rawText: string, queueAction = 'prepend', headers = admin) =>
    f.call('/api/dataset/targets/import', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText, queueAction }) });
  const read = async () => {
    const response = await f.call('/api/dataset/targets', { headers: sessionHeader(reader.id) });
    assert.equal(response.status, 200);
    return inventoryData(await response.json() as Parameters<typeof inventoryData>[0]).rows;
  };
  const list = 'Dal Fry\nRajma\nRoti\nMASALA-DOSA\nmasala  dosa\nROTI';
  assert.equal((await upload(list, 'prepend', sessionHeader(reader.id))).status, 403);
  assert.equal((await upload('', 'prepend')).status, 400);
  assert.equal((await upload('Idli', 'delete')).status, 400);
  const result = await upload(list);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { success: true, addedCount: 3, duplicates: 2, total: 6 });
  assert.equal((await upload(list)).status, 200);
  const rows = await read();
  assert.deepEqual(rows.map(r => r.name), ['Roti', 'Masala Dosa', 'Idli', 'Dal Fry', 'Rajma']);
  assert.equal(rows[1].id, 'b');
  assert.equal(rows[1].category, 'South Indian');
  assert.equal(rows[4].status, 'in_review');
  assert.equal(rows[4].asset, undefined);
  assert.equal(rows[4].fileSizeKb, 0);
  await changeAssetStatus(f.db, 'waiting', 'rejected', 'Try again');
  assert.equal((await read())[0].name, 'Rajma');
  assert.equal((await upload('item_name,menu_category\nIdli,Breakfast')).status, 200);
  assert.deepEqual((await read()).slice(0, 3).map(r => r.name), ['Idli', 'Rajma', 'Roti']);
  assert.equal((await upload('', 'clear')).status, 200);
  const cleared = await read();
  assert.equal(cleared.length, 5);
  assert.ok(cleared.every(r => !r.priority));
  assert.equal(cleared[1].id, 'b');
});

test('renamed copies are skipped before upload, different same-size photos are kept', async () => {
  const first = new File(['photo'], 'a.jpg');
  const other = new File(['image'], 'a.jpg');
  const copy = new File(['photo'], 'renamed.jpg');
  const files = await distinctPhotos([first, copy, other]);
  assert.equal(files.length, 2);
  assert.equal(files[0], first);
  assert.equal(files[1], other);
});

test('gallery collapses repeated content without deleting storage or inventory', async t => {
  const f = fixture(t, [
    sample('a', { dishName: 'Tea', universalName: 'tea', sha256Hash: 'same' }),
    sample('b', { dishName: 'Chai', universalName: 'chai', sha256Hash: 'same' }),
  ]);
  await f.db.prepare('INSERT INTO app_kv VALUES (?, ?, ?)').bind('app-data/dataset-targets.json', JSON.stringify([
    { id: 'one', name: 'Tea', universalSlug: 'tea' }, { id: 'two', name: 'Chai', universalSlug: 'chai' },
  ]), '').run();
  const response = await f.call('/api/images/catalog?view=gallery');
  assert.equal((await response.json() as {count: number}).count, 1);
  assert.equal((await listAssets(f.db)).length, 2);
});

test('simultaneous priority imports retain both lists and a shared dish only once', async t => {
  const f = fixture(t);
  const prioritize = (rawText: string) => f.call('/api/dataset/targets/import', {
    method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawText, queueAction: 'prepend' }),
  });
  const responses = await Promise.all([prioritize('Tea\nRoti'), prioritize('Coffee\nROTI')]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  const response = await f.call('/api/dataset/targets', { headers: admin });
  const { rows } = await response.json() as { rows: { universalSlug: string; priority: number }[] };
  assert.deepEqual(rows.map(r => r.priority), [1, 2, 3]);
  assert.deepEqual(rows.map(r => r.universalSlug).sort(), ['coffee', 'roti', 'tea']);
});

test('smiley refresh replaces an existing badge once and preserves menu links until revocation', async t => {
  const oldKey = 'food-assets/badge/v1/preview-480.webp';
  const asset = sample('badge', { preview480Key: oldKey });
  const f = fixture(t, [asset]);
  const master = await sharp({ create: { width: 480, height: 160, channels: 3, background: '#808080' } }).webp().toBuffer();
  f.objects.set(asset.storageKey, master);
  f.objects.set(oldKey, fakeWebp);
  const oldUrl = versionPath(asset);
  assert.equal((await f.call(oldUrl)).status, 200);
  const path = '/api/images/collection/badge/preview?badge=smiley';
  const post = { method: 'POST', headers: admin };
  const response = await f.call(path, post, { ...f.env, IMAGES: testBinding() });
  assert.equal(response.status, 200);
  assert.equal(f.objects.get(asset.storageKey), master);
  assert.equal(f.objects.has(oldKey), false);
  assert.equal(f.entries.has(oldUrl), false);
  const current = await assetById(f.db, asset.id);
  assert.ok(current);
  assert.notEqual(versionPath(current), oldUrl);
  for (const url of [oldUrl, versionPath(current)]) {
    assert.ok(await hasWatermark(await (await f.call(url)).arrayBuffer()));
  }
  assert.deepEqual(await (await f.call(path, post)).json(), { id: asset.id, status: 'already-ready' });
  await f.call('/api/images/catalog/badge/status', { method: 'PATCH', headers: admin, body: '{"status":"revoked"}' });
  assert.equal((await f.call(oldUrl)).status, 403);
});
