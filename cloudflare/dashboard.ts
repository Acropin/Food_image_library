/// <reference types="@cloudflare/workers-types" />

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CANONICAL_DISHES } from '../src/lib/catalog/canonical-dishes';
import { matchCanonicalDish } from '../src/lib/catalog/matcher';
import { menuImageQuality, negotiatePhotoFormat } from '../src/lib/images/delivery-policy';
import { previewWatermark, previewWatermarkWidth } from '../src/lib/images/preview-watermark';
import { toUniversalFoodName } from '../src/lib/images/universal-naming';
import { parseDatasetTargetImport } from '../src/lib/import/dataset-target-import';
import { buildMonthlyContributorLeaderboard } from '../src/lib/server/contributor-rewards';
import type { ContributorAccessStatus, ContributorProfile } from '../src/lib/server/contributor-store';
import { changeAssetStatus, isPublicAsset, publicAssetSql, readAsset, readRows, removeUnpublishedAsset, reserveUpload, storeAsset } from './dashboard-catalog';
import { downloadDashboardImage, ImageInputError, MAX_UPLOAD_BYTES, normalizeDashboardImage } from './dashboard-images';
import type { ImageRequestAccess } from '../src/lib/server/image-authorization';
import type {
  AssetApprovalStatus,
  DatasetTargetDietary,
  DatasetTargetItem,
  ImageAsset,
  ImportPreviewItem,
  LicenseType,
  MenuItem,
  RestaurantMenu,
} from '../src/lib/images/types';

export interface DashboardEnv {
  DB: D1Database;
  FOOD_ASSETS: R2Bucket;
  IMAGES: ImagesBinding;
  ASSETS?: Fetcher;
  OWNER_API_KEY?: string;
  ADMIN_API_TOKEN?: string;
  GITHUB_OWNER_ID?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITHUB_OAUTH_CALLBACK_URL?: string;
  GITHUB_SESSION_SECRET?: string;
  CONTRIBUTOR_SESSION_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CALLBACK_URL?: string;
  GOOGLE_OWNER_EMAIL?: string;
  CONTRIBUTOR_DAILY_LIMIT?: string;
  PENDING_RETENTION_DAYS?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
}

const SESSION_COOKIE = 'acropin_github_session';
const OAUTH_STATE_COOKIE = 'acropin_github_oauth_state';
const GOOGLE_OAUTH_STATE_COOKIE = 'acropin_google_oauth_state';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const DEFAULT_GITHUB_OWNER_ID = '116822525';

const CATALOG_KV_KEY = 'app-data/catalog.json';
const RESTAURANTS_KV_KEY = 'app-data/restaurants.json';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      ...headers,
    },
  });
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readCookie(request: Request, name: string): string | undefined {
  const raw = request.headers.get('Cookie') || '';
  for (const chunk of raw.split(';')) {
    const eq = chunk.indexOf('=');
    if (eq < 0) continue;
    if (chunk.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(chunk.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function cookieString(name: string, value: string, maxAge: number, path = '/'): string {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Secure`;
}

function sessionSecret(env: DashboardEnv): string {
  return (env.CONTRIBUTOR_SESSION_SECRET || env.GITHUB_SESSION_SECRET || '').trim();
}

function adminToken(env: DashboardEnv): string {
  return (env.ADMIN_API_TOKEN || env.OWNER_API_KEY || '').trim();
}

type StoredContributorProfile = ContributorProfile & { email?: string };

function isGitHubOwner(profile: StoredContributorProfile | undefined, env: DashboardEnv): boolean {
  if (!profile) return false;
  if (profile.githubId) {
    const ownerId = (env.GITHUB_OWNER_ID || DEFAULT_GITHUB_OWNER_ID).trim();
    return Boolean(ownerId) && profile.githubId === ownerId;
  }
  if (profile.id.startsWith('google_') && profile.email) {
    const ownerEmail = (env.GOOGLE_OWNER_EMAIL || '').trim().toLowerCase();
    return Boolean(ownerEmail) && safeEqual(profile.email.trim().toLowerCase(), ownerEmail);
  }
  return false;
}

function countUserContributions(profile: StoredContributorProfile, catalog: ImageAsset[]): number {
  return catalog.filter(
    (asset) => asset.contributorId === profile.id || (Boolean(profile.githubId) && asset.contributorGitHub === profile.login)
  ).length;
}

function publicContributor(profile: ContributorProfile) {
  return {
    id: profile.id,
    provider: profile.id.startsWith('google_') ? 'google' : 'github',
    login: profile.login,
    name: profile.name,
    avatarUrl: profile.avatarUrl,
    profileUrl: profile.profileUrl,
    accessStatus: profile.accessStatus,
    contributionCount: profile.contributionCount,
    createdAt: profile.createdAt,
    lastLoginAt: profile.lastLoginAt,
  };
}

function contributorDailyLimit(env: DashboardEnv): number {
  const parsed = Number(env.CONTRIBUTOR_DAILY_LIMIT || 250);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 250;
}

async function readKvJson<T>(env: DashboardEnv, key: string, fallback: T): Promise<T> {
  const row = await env.DB.prepare('SELECT value_json FROM app_kv WHERE key = ? LIMIT 1')
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

async function writeKvJson<T>(env: DashboardEnv, key: string, value: T): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  )
    .bind(key, JSON.stringify(value), now)
    .run();
}

async function readCatalog(env: DashboardEnv, where = '1 = 1', ...params: (string | number)[]) {
  try {
    return await readRows<ImageAsset>(env.DB, `SELECT data FROM dashboard_assets WHERE deleting = 0 AND (${where}) ORDER BY created_at DESC`, ...params);
  } catch (error) {
    if (where !== '1 = 1' || !String(error).includes('no such table')) throw error;
    return readKvJson<ImageAsset[]>(env, CATALOG_KV_KEY, []);
  }
}

function canSeeAsset(asset: ImageAsset, access?: ImageRequestAccess) {
  return isPublicAsset(asset) || access?.role === 'admin' ||
    (access?.role === 'contributor' && asset.contributorId === access.profile.id);
}

async function listContributors(env: DashboardEnv): Promise<StoredContributorProfile[]> {
  return readRows<StoredContributorProfile>(env.DB, 'SELECT data FROM dashboard_contributors');
}

async function getContributorById(env: DashboardEnv, id: string): Promise<StoredContributorProfile | undefined> {
  return (await readRows<StoredContributorProfile>(env.DB, 'SELECT data FROM dashboard_contributors WHERE id = ?', id))[0];
}

async function upsertContributor(
  env: DashboardEnv,
  input: {
    id: string;
    githubId?: string;
    login: string;
    name?: string;
    email?: string;
    avatarUrl: string;
    profileUrl: string;
  }
): Promise<StoredContributorProfile> {
  const now = new Date().toISOString();
  const created: StoredContributorProfile = {
    ...input, accessStatus: 'active', contributionCount: 0, createdAt: now, updatedAt: now, lastLoginAt: now,
  };
  const patch = { ...input, updatedAt: now, lastLoginAt: now };
  const row = await env.DB.prepare(`INSERT INTO dashboard_contributors(id, data) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET data = json_patch(dashboard_contributors.data, ?) RETURNING data`)
    .bind(input.id, JSON.stringify(created), JSON.stringify(patch)).first<{ data: string }>();
  return JSON.parse(row!.data) as StoredContributorProfile;
}

function makeSessionToken(profileId: string, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ id: profileId, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS }))
    .toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function getSessionContributor(request: Request, env: DashboardEnv): Promise<ContributorProfile | undefined> {
  const token = readCookie(request, SESSION_COOKIE);
  const secret = sessionSecret(env);
  if (!token || !secret) return undefined;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(signature, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { id?: unknown; exp?: unknown };
    if (typeof parsed.id !== 'string' || typeof parsed.exp !== 'number' || parsed.exp <= Date.now() / 1000) {
      return undefined;
    }
    return await getContributorById(env, parsed.id);
  } catch {
    return undefined;
  }
}

function getGitHubConfig(env: DashboardEnv, requestUrl: URL) {
  const clientId = (env.GITHUB_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim();
  const callbackUrl = (env.GITHUB_OAUTH_CALLBACK_URL || new URL('/api/auth/github/callback', requestUrl.origin).href).trim();
  const secret = sessionSecret(env);
  return {
    clientId,
    clientSecret,
    callbackUrl,
    secret,
    configured: Boolean(clientId && clientSecret && secret.length >= 32),
  };
}

function getGoogleConfig(env: DashboardEnv, requestUrl: URL) {
  const clientId = (env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = (env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  const callbackUrl = (env.GOOGLE_OAUTH_CALLBACK_URL || new URL('/api/auth/google/callback', requestUrl.origin).href).trim();
  const secret = sessionSecret(env);
  return {
    clientId,
    clientSecret,
    callbackUrl,
    secret,
    configured: Boolean(clientId && clientSecret && secret.length >= 32),
  };
}

function redirectHtml(fallbackPath: string, cookies: string[] = []): Response {
  const headers = new Headers({
    Location: fallbackPath,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
}

function computeDatasetStatus(approved: ImageAsset[], pending: ImageAsset[]) {
  const active = approved.filter((a) => a.approvalStatus === 'approved');
  const vegCount = active.filter((a) => a.tags.includes('veg')).length;
  const nonVegCount = active.filter((a) => a.tags.includes('non-veg')).length;
  return {
    totalApproved: active.length,
    totalPending: pending.length,
    vegCount,
    nonVegCount,
  };
}

function isAllowedContributorRequest(request: Request, pathname: string): boolean {
  const method = request.method.toUpperCase();
  if (
    method === 'GET' &&
    (
      ['/api/dataset/targets', '/api/menu-tasks', '/api/images/catalog', '/api/canonical-dishes', '/api/contributors/leaderboard', '/api/restaurant/billing', '/api/restaurants'].includes(pathname) ||
      /^\/api\/restaurants\/[^/]+\/menu$/u.test(pathname)
    )
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    (
      ['/api/images/upload', '/api/images/process-url', '/api/ml/inspect', '/api/dataset/targets/import', '/api/dataset/targets/add', '/api/restaurant/api-key/free', '/api/restaurant/checkout/order', '/api/restaurant/checkout/verify', '/api/restaurants'].includes(pathname) ||
      /^\/api\/restaurants\/[^/]+\/(?:import-preview|import-commit)$/u.test(pathname)
    )
  ) {
    return true;
  }
  if (method === 'PATCH' && /^\/api\/restaurants\/[^/]+\/assignments\/[^/]+$/u.test(pathname)) {
    return true;
  }
  return false;
}

async function resolveAccess(request: Request, env: DashboardEnv): Promise<ImageRequestAccess | Response> {
  const expected = adminToken(env);
  const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (expected && safeEqual(supplied, expected)) {
    return { role: 'admin' };
  }
  const profile = await getSessionContributor(request, env);
  if (isGitHubOwner(profile, env)) {
    return { role: 'admin' };
  }
  const pathname = new URL(request.url).pathname;
  if (profile?.accessStatus === 'active' && isAllowedContributorRequest(request, pathname)) {
    return { role: 'contributor', profile };
  }
  if (profile?.accessStatus === 'blocked') {
    return json({ error: 'Contributor access for this account is disabled. Contact the library owner.' }, 403);
  }
  return json({ error: expected ? 'Sign in or enter the administrator access code.' : 'Admin access is not configured. Sign in to use contributor access.' }, expected ? 401 : 503);
}

async function handleImageDelivery(
  request: Request, env: DashboardEnv, url: URL, access?: ImageRequestAccess, context?: ExecutionContext,
): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice('/api/images/'.length));
  if (!key.startsWith('food-assets/') || key.includes('..')) return json({ error: 'Invalid image path.' }, 400);
  let asset: ImageAsset | undefined;
  try {
    [asset] = await readRows<ImageAsset>(env.DB, 'SELECT data FROM dashboard_assets WHERE deleting = 0 AND (storage_key = ? OR thumbnail_key = ? OR retina_key = ? OR hi_res_key = ?) LIMIT 1', key, key, key, key);
  } catch (error) {
    if (!String(error).includes('no such table')) throw error;
    asset = (await readKvJson<ImageAsset[]>(env, CATALOG_KV_KEY, [])).find((item) => [item.storageKey, item.thumbnailStorageKey, item.retinaStorageKey, item.hiResStorageKey].includes(key));
    if (asset && !asset.visibility) asset.visibility = 'public';
  }
  if (!asset) return json({ error: 'Image not found.' }, 404, { 'Cache-Control': 'no-store' });
  if (!canSeeAsset(asset, access)) {
    return json({ error: 'Image is not publicly available.' }, 403, { 'Cache-Control': 'no-store' });
  }
  const canReadOriginal = access?.role === 'admin' ||
    (access?.role === 'contributor' && asset.contributorId === access.profile.id);
  const head = request.method === 'HEAD';
  if (canReadOriginal) {
    const object = await env.FOOD_ASSETS.get(key);
    return object ? new Response(head ? null : object.body, { headers: {
      'Content-Type': object.httpMetadata?.contentType || 'image/webp',
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } }) : json({ error: 'Image not found.' }, 404);
  }

  const requestedWidth = Number(url.searchParams.get('w') || '480');
  const width = requestedWidth > 0 && requestedWidth <= 160 ? 160 : requestedWidth <= 320 && requestedWidth > 0 ? 320 : 480;
  const format = url.searchParams.get('format') || negotiatePhotoFormat(request.headers.get('Accept') || '');
  if (format !== 'webp' && format !== 'avif' && format !== 'jpeg') return json({ error: 'Unknown image format.' }, 400);
  const mime = `image/${format}` as const;
  const variantKey = `dashboard-previews/v1/${asset.id}/${asset.sha256Hash}/${width}.${format}`;
  const cacheKey = new Request(new URL('/__dashboard-preview/' + variantKey, url.origin));
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default;
  let response = await cache?.match(cacheKey);
  if (!response) {
    const persistVariant = width === 480;
    const savedVariant = persistVariant ? await env.FOOD_ASSETS.get(variantKey) : null;
    const headers = {
      'Content-Type': mime, 'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Acropin-Watermarked': '1', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Accept',
    };
    if (savedVariant) {
      response = new Response(savedVariant.body, { headers });
    } else {
      const object = await env.FOOD_ASSETS.get(asset.storageKey);
      if (!object) return json({ error: 'Image not found.' }, 404);
      const scale = Math.min(1, width / Math.max(asset.width, asset.height));
      const watermark = env.IMAGES.input(new Blob([previewWatermark()]).stream()).transform({
        width: previewWatermarkWidth(Math.round(asset.width * scale), Math.round(asset.height * scale)),
      });
      const source = await new Response(object.body).arrayBuffer();
      let bytes: ArrayBuffer | undefined;
      for (const quality of [menuImageQuality(width), 76, 66]) {
        const output = await env.IMAGES.input(new Blob([source]).stream())
          .transform({ width, height: width, fit: 'scale-down' }).draw(watermark, { top: 0, left: 0 })
          .output({ format: mime, quality, anim: false });
        const candidate = await output.response().arrayBuffer();
        if (!bytes || candidate.byteLength < bytes.byteLength) bytes = candidate;
        if (bytes.byteLength <= 65 * 1024) break;
      }
      if (persistVariant) await env.FOOD_ASSETS.put(variantKey, bytes!, { httpMetadata: { contentType: mime } });
      response = new Response(bytes!, { headers });
    }
    if (cache && context) context.waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
  }
  const headers = new Headers(response.headers);
  // Only the internal bytes cache is immutable. Each URL request checks current visibility.
  headers.set('Cache-Control', 'private, no-store');
  return new Response(head ? null : response.body, { headers });
}

export async function handleDashboardApi(request: Request, env: DashboardEnv, url: URL, context?: ExecutionContext): Promise<Response> {
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  // Auth status
  if (pathname === '/api/auth/status' && method === 'GET') {
    const expected = adminToken(env);
    const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const validToken = Boolean(expected) && safeEqual(supplied, expected);
    const contributor = await getSessionContributor(request, env);
    const contributionCount = contributor ? await env.DB.prepare(`SELECT count(*) AS count FROM dashboard_assets
      WHERE deleting = 0 AND (contributor_id = ? OR (? = 1 AND json_extract(data, '$.contributorGitHub') = ?))`)
      .bind(contributor.id, Number(Boolean(contributor.githubId)), contributor.login).first<number>('count') ?? 0 : 0;
    const adminAuthenticated = validToken || isGitHubOwner(contributor, env);
    const github = getGitHubConfig(env, url);
    const google = getGoogleConfig(env, url);
    return json(
      {
        required: true,
        configured: Boolean(expected),
        authenticated: adminAuthenticated || contributor?.accessStatus === 'active',
        administrator: adminAuthenticated,
        administratorTokenAccepted: validToken,
        isContributor: contributionCount > 0,
        githubConfigured: github.configured,
        githubSignInUrl: github.configured ? new URL('/api/auth/github', github.callbackUrl).href : null,
        googleSignInUrl: google.configured ? new URL('/api/auth/google', google.callbackUrl).href : null,
        dailyContributionLimit: contributorDailyLimit(env),
        contributor: contributor ? { ...publicContributor(contributor), contributionCount } : null,
      },
      200,
      { 'Cache-Control': 'private, no-store' }
    );
  }

  // Logout
  if ((pathname === '/api/auth/logout' || pathname === '/api/auth/github/logout') && method === 'POST') {
    const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
    headers.append('Set-Cookie', cookieString(SESSION_COOKIE, '', 0, '/'));
    return new Response(JSON.stringify({ success: true }), { status: 200, headers });
  }

  // GitHub OAuth start
  if (pathname === '/api/auth/github' && method === 'GET') {
    const cfg = getGitHubConfig(env, url);
    if (!cfg.configured) return new Response('GitHub sign-in is not configured for this deployment.', { status: 503 });
    const state = randomBytes(32).toString('base64url');
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', cfg.clientId);
    authorize.searchParams.set('redirect_uri', cfg.callbackUrl);
    authorize.searchParams.set('scope', 'read:user');
    authorize.searchParams.set('state', state);
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorize.toString(),
        'Cache-Control': 'private, no-store',
        'Set-Cookie': cookieString(OAUTH_STATE_COOKIE, state, 600, '/api/auth/github'),
      },
    });
  }

  // GitHub OAuth callback
  if (pathname === '/api/auth/github/callback' && method === 'GET') {
    const cfg = getGitHubConfig(env, url);
    const clearCookie = cookieString(OAUTH_STATE_COOKIE, '', 0, '/api/auth/github');
    if (!cfg.configured) return new Response('GitHub sign-in is not configured.', { status: 503, headers: { 'Set-Cookie': clearCookie } });

    const state = url.searchParams.get('state') || '';
    const storedState = readCookie(request, OAUTH_STATE_COOKIE) || '';
    const code = url.searchParams.get('code') || '';
    if (!state || !storedState || !safeEqual(state, storedState) || !code || url.searchParams.get('error')) {
      return redirectHtml('/?github=sign-in-failed', [clearCookie]);
    }

    try {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: cfg.callbackUrl }),
      });
      const tokenBody = (await tokenRes.json()) as { access_token?: unknown };
      if (!tokenRes.ok || typeof tokenBody.access_token !== 'string') throw new Error('github_token_exchange_failed');

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${tokenBody.access_token}`,
          'User-Agent': 'Acropin-Food-Image-Library',
        },
      });
      if (!userRes.ok) throw new Error('github_profile_failed');
      const user = (await userRes.json()) as { id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown; html_url?: unknown };
      const githubId = String(user.id ?? '');
      const login = typeof user.login === 'string' ? user.login : '';
      if (!githubId || !login || typeof user.avatar_url !== 'string' || typeof user.html_url !== 'string') {
        throw new Error('github_profile_invalid');
      }

      const profile = await upsertContributor(env, {
        id: `github_${githubId}`,
        githubId,
        login,
        name: typeof user.name === 'string' ? user.name : undefined,
        avatarUrl: user.avatar_url,
        profileUrl: user.html_url,
      });
      return redirectHtml('/?github=signed-in', [clearCookie, cookieString(SESSION_COOKIE, makeSessionToken(profile.id, cfg.secret), SESSION_TTL_SECONDS, '/')]);
    } catch {
      return redirectHtml('/?github=sign-in-failed', [clearCookie]);
    }
  }

  // Google OAuth PKCE start
  if (pathname === '/api/auth/google' && method === 'GET') {
    const cfg = getGoogleConfig(env, url);
    if (!cfg.configured) return new Response('Google sign-in is not configured for this deployment.', { status: 503 });
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ state, verifier, now: Date.now() })).toString('base64url');
    const sig = createHmac('sha256', cfg.secret).update('google-oauth-state:').update(payload).digest('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorize.search = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: cfg.callbackUrl,
      response_type: 'code',
      scope: 'openid email profile',
      prompt: 'select_account',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorize.toString(),
        'Cache-Control': 'private, no-store',
        'Set-Cookie': cookieString(GOOGLE_OAUTH_STATE_COOKIE, `${payload}.${sig}`, 600, '/api/auth/google'),
      },
    });
  }

  // Google OAuth PKCE callback
  if (pathname === '/api/auth/google/callback' && method === 'GET') {
    const cfg = getGoogleConfig(env, url);
    const clearCookie = cookieString(GOOGLE_OAUTH_STATE_COOKIE, '', 0, '/api/auth/google');
    if (!cfg.configured) return new Response('Google sign-in is not configured.', { status: 503, headers: { 'Set-Cookie': clearCookie } });

    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const cookieVal = readCookie(request, GOOGLE_OAUTH_STATE_COOKIE) || '';
    const [payload, sig] = cookieVal.split('.');
    const expectedSig = payload ? createHmac('sha256', cfg.secret).update('google-oauth-state:').update(payload).digest('base64url') : '';
    let verifier = '';
    if (payload && sig && expectedSig && safeEqual(sig, expectedSig)) {
      try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { state?: string; verifier?: string; now?: number };
        if (parsed.state && safeEqual(state, parsed.state) && parsed.verifier && parsed.now && Date.now() - parsed.now < 600_000) {
          verifier = parsed.verifier;
        }
      } catch {
        verifier = '';
      }
    }
    if (!state || !code || !verifier || url.searchParams.get('error')) {
      return redirectHtml('/?google=sign-in-failed', [clearCookie]);
    }

    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          code_verifier: verifier,
          redirect_uri: cfg.callbackUrl,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const tokenBody = (await tokenRes.json()) as { access_token?: unknown };
      if (!tokenRes.ok || typeof tokenBody.access_token !== 'string') throw new Error('google_token_failed');

      const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokenBody.access_token}` },
      });
      const user = (await userRes.json()) as { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown; picture?: unknown };
      if (!userRes.ok || typeof user.sub !== 'string' || !user.sub) throw new Error('google_profile_failed');
      const email = typeof user.email === 'string' && user.email_verified === true ? user.email : undefined;
      const login = email ? email.split('@')[0] : `google_${user.sub.slice(0, 8)}`;
      const subHash = createHash('sha256').update(user.sub).digest('hex');

      const profile = await upsertContributor(env, {
        id: `google_${subHash}`,
        login,
        name: typeof user.name === 'string' ? user.name : undefined,
        email,
        avatarUrl: typeof user.picture === 'string' ? user.picture : '',
        profileUrl: '',
      });
      return redirectHtml('/?google=signed-in', [clearCookie, cookieString(SESSION_COOKIE, makeSessionToken(profile.id, cfg.secret), SESSION_TTL_SECONDS, '/')]);
    } catch {
      return redirectHtml('/?google=sign-in-failed', [clearCookie]);
    }
  }

  // Public image delivery & leaderboard
  if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/images/food-assets/')) {
    const expected = adminToken(env);
    const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let access: ImageRequestAccess | undefined;
    if (expected && safeEqual(supplied, expected)) access = { role: 'admin' };
    else {
      const profile = await getSessionContributor(request, env);
      if (isGitHubOwner(profile, env)) access = { role: 'admin' };
      else if (profile?.accessStatus === 'active') access = { role: 'contributor', profile };
    }
    return await handleImageDelivery(request, env, url, access, context);
  }

  if (pathname === '/api/contributors/leaderboard' && method === 'GET') {
    const [contributors, catalog] = await Promise.all([
      listContributors(env),
      readCatalog(env, "status = 'approved' AND updated_at >= ?", new Date().toISOString().slice(0, 7) + '-01'),
    ]);
    return json(buildMonthlyContributorLeaderboard(contributors, catalog), 200, {
      'Cache-Control': 'public, max-age=30, s-maxage=60',
    });
  }

  // Public catalog read (approved assets for visitors; own pending + approved for signed-in users)
  if (pathname === '/api/images/catalog' && method === 'GET') {
    const expected = adminToken(env);
    const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let readAccess: ImageRequestAccess | undefined;
    if (expected && safeEqual(supplied, expected)) readAccess = { role: 'admin' };
    else {
      const profile = await getSessionContributor(request, env);
      if (isGitHubOwner(profile, env)) readAccess = { role: 'admin' };
      else if (profile?.accessStatus === 'active') readAccess = { role: 'contributor', profile };
    }
    const status = url.searchParams.get('status') as AssetApprovalStatus | null;
    const category = url.searchParams.get('category');
    const search = (url.searchParams.get('search') || '').trim().toLowerCase();
    const scope = readAccess?.role === 'admin' ? '1 = 1' : `(${publicAssetSql})` +
      (readAccess?.role === 'contributor' ? ' OR contributor_id = ?' : '');
    const predicates = [`(${scope})`];
    const params: (string | number)[] = readAccess?.role === 'contributor' ? [readAccess.profile.id] : [];
    if (status) { predicates.push('status = ?'); params.push(status); }
    if (category) { predicates.push("EXISTS (SELECT 1 FROM json_each(data, '$.tags') WHERE value = ?)"); params.push(category); }
    if (search) {
      predicates.push("(instr(lower(json_extract(data, '$.dishName')), ?) > 0 OR instr(lower(universal_name), ?) > 0)");
      params.push(search, search);
    }
    const where = predicates.join(' AND ');
    const select = async (limit?: number, offset = 0) => {
      try {
        return await readRows<ImageAsset>(env.DB, `SELECT data FROM dashboard_assets WHERE deleting = 0 AND ${where}
          ORDER BY created_at DESC, id${limit === undefined ? '' : ' LIMIT ? OFFSET ?'}`, ...params,
          ...(limit === undefined ? [] : [limit, offset]));
      } catch (error) {
        if (!String(error).includes('no such table')) throw error;
        const old = await readKvJson<ImageAsset[]>(env, CATALOG_KV_KEY, []);
        return old.map((a) => ({ ...a, visibility: a.visibility ?? 'public' as const }))
          .filter((a) => canSeeAsset(a, readAccess) && (!status || status === a.approvalStatus)
            && (!category || a.tags.includes(category))
            && (!search || a.dishName.toLowerCase().includes(search) || a.universalName.toLowerCase().includes(search)))
          .slice(offset, limit === undefined ? undefined : offset + limit);
      }
    };
    if (!url.searchParams.has('limit') && !url.searchParams.has('offset')) {
      const assets = await select();
      return json({ assets, count: assets.length });
    }
    const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 50)));
    const offset = Math.min(100_000, Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0)));
    const rows = await select(limit + 1, offset);
    const assets = rows.slice(0, limit);
    return json({ assets, count: assets.length, nextOffset: rows.length > limit ? offset + limit : null });
  }

  // Require auth for all remaining /api/* routes
  const accessOrResponse = await resolveAccess(request, env);
  if (accessOrResponse instanceof Response) return accessOrResponse;
  const access = accessOrResponse;

  // Admin contributors (only users who have actually made at least 1 contribution)
  if (pathname === '/api/admin/contributors' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const [allContributors, catalog] = await Promise.all([
      listContributors(env),
      readCatalog(env),
    ]);
    const actualContributors = allContributors
      .map((c) => ({ ...publicContributor(c), contributionCount: countUserContributions(c, catalog) }))
      .filter((c) => c.contributionCount > 0);
    return json({ contributors: actualContributors });
  }
  const contributorAccessMatch = /^\/api\/admin\/contributors\/([^/]+)\/access$/u.exec(pathname);
  if (contributorAccessMatch && method === 'PATCH') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const body = (await request.json().catch(() => ({}))) as { status?: ContributorAccessStatus };
    if (!body.status || !['active', 'blocked'].includes(body.status)) {
      return json({ error: 'Access status must be active or blocked.' }, 400);
    }
    const id = decodeURIComponent(contributorAccessMatch[1]);
    const target = await getContributorById(env, id);
    if (!target) return json({ error: 'Contributor profile not found.' }, 404);
    if (isGitHubOwner(target, env)) return json({ error: 'Owner access is managed through the dashboard configuration.' }, 403);
    const updated = await env.DB.prepare(`UPDATE dashboard_contributors SET data = json_set(data, '$.accessStatus', ?)
      WHERE id = ? RETURNING data`).bind(body.status, id).first<{ data: string }>();
    return json({ contributor: publicContributor(JSON.parse(updated!.data)) });
  }

  // Canonical dishes
  if (pathname === '/api/canonical-dishes' && method === 'GET') {
    return json({ dishes: CANONICAL_DISHES });
  }

  const deleteCatalogMatch = /^\/api\/images\/collection\/([^/]+)$/u.exec(pathname);
  if (deleteCatalogMatch && method === 'DELETE') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(deleteCatalogMatch[1]);
    if (!await removeUnpublishedAsset(env.DB, env.FOOD_ASSETS, id)) {
      return json({ error: 'Image is missing, has been published, or is referenced by a restaurant menu.' }, 409);
    }
    return json({ success: true });
  }

  // Review queue
  if (pathname === '/api/images/review-queue' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const pending = await readCatalog(env, "status = 'pending_review'");
    return json({ pending, count: pending.length });
  }

  const reviewDecisionMatch = /^\/api\/images\/review-queue\/([^/]+)\/decision$/u.exec(pathname);
  if (reviewDecisionMatch && method === 'POST') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(reviewDecisionMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { decision?: string; rejectionReason?: string };
    if (body.decision !== 'approve' && body.decision !== 'reject') {
      return json({ error: 'Decision must be "approve" or "reject".' }, 400);
    }
    const asset = await changeAssetStatus(env.DB, id, body.decision === 'approve' ? 'approved' : 'rejected', body.rejectionReason);
    if (!asset) return json({ error: 'Asset not found in review queue.' }, 404);
    const all = await readCatalog(env, "status IN ('approved', 'pending_review')");
    const datasetStatus = computeDatasetStatus(
      all.filter((a) => a.approvalStatus === 'approved'),
      all.filter((a) => a.approvalStatus === 'pending_review')
    );
    return json({
      success: true,
      asset,
      datasetStatus,
      message: body.decision === 'approve' ? 'Approved and committed to live database.' : 'Submission rejected.',
    });
  }

  const catalogStatusMatch = /^\/api\/images\/catalog\/([^/]+)\/status$/u.exec(pathname);
  if (catalogStatusMatch && method === 'PATCH') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(catalogStatusMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { status?: AssetApprovalStatus; reason?: string };
    if (!body.status || !['approved', 'pending_review', 'rejected', 'revoked'].includes(body.status)) {
      return json({ error: 'Invalid approval status provided.' }, 400);
    }
    const asset = await changeAssetStatus(env.DB, id, body.status, body.reason);
    if (!asset) return json({ error: 'Asset not found.' }, 404);
    return json({ asset });
  }

  // Upload & ML inspect
  if (pathname === '/api/ml/inspect' && method === 'POST') {
    const form = await request.formData();
    const file = form.get('image');
    if (!(file instanceof File)) return json({ error: 'No image file provided.' }, 400);
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength > MAX_UPLOAD_BYTES) return json({ error: 'Image exceeds 20 MB limit.' }, 400);
    const info = await env.IMAGES.info(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); },
    })).catch(() => null);
    if (!info || !('width' in info) || !info.width || !info.height) {
      return json({ error: 'Uploaded file is not a supported image.' }, 400);
    }
    return json({
      accepted: true,
      confidence: 0.9,
      dishMatches: [],
      warnings: [],
      dimensions: { width: info.width, height: info.height },
      inspector: 'cloudflare-images',
    });
  }

  if (pathname === '/api/images/upload' && method === 'POST') {
    const form = await request.formData();
    const file = form.get('image');
    if (!(file instanceof File)) return json({ error: 'Image file is required.' }, 400);
    if (file.size > MAX_UPLOAD_BYTES) return json({ error: 'Image exceeds 20 MB limit.' }, 400);

    const rawBytes = await file.arrayBuffer();
    const dishTitle = String(form.get('dishTitle') || form.get('dishName') || '').trim();
    if (!dishTitle) return json({ error: 'Dish name is required.' }, 400);

    let normalized;
    try { normalized = await normalizeDashboardImage(env.IMAGES, rawBytes); } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    }
    const { bytes: webpBytes, width, height, quality, metadataStripped } = normalized;
    const sha256Hash = createHash('sha256').update(webpBytes).digest('hex');
    const assetId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const storageKey = `food-assets/${assetId}/v1/main.webp`;

    const match = matchCanonicalDish(dishTitle);
    const now = new Date().toISOString();
    const naming = toUniversalFoodName(dishTitle);
    const contributorProfile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
    const isGoogleRestaurant = access.role === 'contributor' && access.profile.id.startsWith('google_');
    const allowPublicRaw = String(form.get('allowPublicUse') ?? '');
    const visibility: 'public' | 'private' = isGoogleRestaurant
      ? (allowPublicRaw === 'true' ? 'public' : 'private')
      : (allowPublicRaw === 'false' ? 'private' : 'public');
    const status: AssetApprovalStatus = access.role === 'admin' && String(form.get('submitDirect') || '') === 'true'
      ? 'approved'
      : 'pending_review';
    const record: ImageAsset & { visibility?: 'public' | 'private' } = {
      id: assetId,
      canonicalDishId: match.canonicalDish?.id,
      storageKey,
      publicUrl: `/api/images/${storageKey}`,
      width,
      height,
      format: 'webp',
      byteSize: webpBytes.byteLength,
      originalByteSize: rawBytes.byteLength,
      encodingResult: 'optimized-webp',
      sha256Hash,
      sourceProvider: 'cloudflare-upload',
      licenseType: (String(form.get('licenseType') || 'CC0-1.0') as LicenseType),
      licenseEvidence: String(form.get('licenseEvidence') || ''),
      requiredAttribution: String(form.get('requiredAttribution') || '').trim() || undefined,
      rightsAttested: true,
      rightsAttestedAt: now,
      processingVersion: 'v3-on-demand',
      processingQuality: quality,
      focalPoint: { x: 0.5, y: 0.5 },
      approvalStatus: status,
      visibility,
      tags: [String(form.get('category') || match.canonicalDish?.category || 'Uncategorized'), String(form.get('dietary') || match.canonicalDish?.dietary || 'veg')].filter(Boolean),
      dishName: dishTitle,
      universalName: naming.universalName,
      filename: naming.filename,
      contributorId: access.role === 'contributor' ? access.profile.id : undefined,
      contributorGitHub: contributorProfile?.login || String(form.get('contributorGitHub') || 'owner'),
      acropinMetadata: {
        publisher: 'acropin',
        universalName: naming.universalName,
        cleanExif: metadataStripped,
        schemaVersion: '1.0',
        variantsAvailable: ['480'],
        license: String(form.get('licenseType') || 'CC0-1.0'),
        contributorGitHub: contributorProfile?.login,
        rightsAttested: true,
        mlVerified: false,
        timestamp: now,
      },
      createdAt: now,
      updatedAt: now,
    };

    const subject = access.role === 'contributor' ? 'contributor:' + access.profile.id : 'dashboard-owner';
    if (!await reserveUpload(env.DB, subject, contributorDailyLimit(env))) {
      return json({ error: 'Daily image upload limit reached.' }, 429);
    }
    const result = await storeAsset(env.DB, env.FOOD_ASSETS, record, webpBytes);
    return json({ success: true, ...result });
  }

  if (pathname === '/api/images/process-url' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      imageUrl?: string;
      dishName?: string;
      dishTitle?: string;
      licenseType?: string;
      requiredAttribution?: string;
      submitDirect?: boolean;
      contributorGitHub?: string;
    };
    const rawUrl = String(body.imageUrl || '').trim();
    const dishTitle = String(body.dishTitle || body.dishName || '').trim();
    if (!rawUrl || !dishTitle) return json({ error: 'Image URL and dish name are required.' }, 400);

    let rawBytes;
    try { rawBytes = await downloadDashboardImage(rawUrl); } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    }
    let normalized;
    try { normalized = await normalizeDashboardImage(env.IMAGES, rawBytes); } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    }
    const { bytes: webpBytes, width, height, quality, metadataStripped } = normalized;
    const sha256Hash = createHash('sha256').update(webpBytes).digest('hex');
    const assetId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const storageKey = `food-assets/${assetId}/v1/main.webp`;

    const match = matchCanonicalDish(dishTitle);
    const now = new Date().toISOString();
    const naming = toUniversalFoodName(dishTitle);
    const contributorProfile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
    const isGoogleRestaurant = access.role === 'contributor' && access.profile.id.startsWith('google_');
    const allowPublicRaw = (body as { allowPublicUse?: boolean | string }).allowPublicUse;
    const visibility: 'public' | 'private' = isGoogleRestaurant
      ? (allowPublicRaw === true || allowPublicRaw === 'true' ? 'public' : 'private')
      : (allowPublicRaw === false || allowPublicRaw === 'false' ? 'private' : 'public');
    const status: AssetApprovalStatus = access.role === 'admin' && Boolean(body.submitDirect) ? 'approved' : 'pending_review';
    const record: ImageAsset & { visibility?: 'public' | 'private' } = {
      id: assetId,
      canonicalDishId: match.canonicalDish?.id,
      storageKey,
      publicUrl: `/api/images/${storageKey}`,
      width,
      height,
      format: 'webp',
      byteSize: webpBytes.byteLength,
      originalByteSize: rawBytes.byteLength,
      encodingResult: 'optimized-webp',
      sha256Hash,
      sourceProvider: 'cloudflare-url',
      licenseType: (String(body.licenseType || 'CC0-1.0') as LicenseType),
      licenseEvidence: new URL(rawUrl).origin + new URL(rawUrl).pathname,
      requiredAttribution: body.requiredAttribution?.trim() || undefined,
      rightsAttested: true,
      rightsAttestedAt: now,
      processingVersion: 'v3-on-demand',
      processingQuality: quality,
      focalPoint: { x: 0.5, y: 0.5 },
      approvalStatus: status,
      visibility,
      tags: [match.canonicalDish?.category || 'Uncategorized', match.canonicalDish?.dietary || 'veg'].filter(Boolean),
      dishName: dishTitle,
      universalName: naming.universalName,
      filename: naming.filename,
      contributorId: access.role === 'contributor' ? access.profile.id : undefined,
      contributorGitHub: contributorProfile?.login || String(body.contributorGitHub || 'owner'),
      acropinMetadata: {
        publisher: 'acropin',
        universalName: naming.universalName,
        cleanExif: metadataStripped,
        schemaVersion: '1.0',
        variantsAvailable: ['480'],
        license: String(body.licenseType || 'CC0-1.0'),
        contributorGitHub: contributorProfile?.login,
        rightsAttested: true,
        mlVerified: false,
        timestamp: now,
      },
      createdAt: now,
      updatedAt: now,
    };

    const subject = access.role === 'contributor' ? 'contributor:' + access.profile.id : 'dashboard-owner';
    if (!await reserveUpload(env.DB, subject, contributorDailyLimit(env))) {
      return json({ error: 'Daily image upload limit reached.' }, 429);
    }
    const result = await storeAsset(env.DB, env.FOOD_ASSETS, record, webpBytes);
    return json({ success: true, ...result });
  }

  // Dataset targets & menu tasks
  if (pathname === '/api/dataset/targets' && method === 'GET') {
    const targets = await readRows<DatasetTargetItem>(env.DB, 'SELECT data FROM dashboard_targets ORDER BY rowid');
    const catalog = await readCatalog(env, "status IN ('approved', 'pending_review') AND (visibility = 'public' OR ? = 1 OR contributor_id = ?)", access.role === 'admin' ? 1 : 0, access.role === 'contributor' ? access.profile.id : '');
    const approvedSlugs = new Set(catalog.filter((a) => a.approvalStatus === 'approved').map((a) => a.universalName));
    const pendingSlugs = new Set(catalog.filter((a) => a.approvalStatus === 'pending_review').map((a) => a.universalName));
    const rows = targets.map((t) => {
      const asset = catalog.find((a) => a.universalName === t.universalSlug && a.approvalStatus === 'approved')
        || catalog.find((a) => a.universalName === t.universalSlug);
      const status = approvedSlugs.has(t.universalSlug)
        ? 'approved'
        : pendingSlugs.has(t.universalSlug)
          ? 'pending_review'
          : 'missing';
      return {
        ...t,
        status,
        assetId: asset?.id,
        asset,
        previewUrl: asset?.publicUrl,
        variantsAvailable: asset?.acropinMetadata?.variantsAvailable ?? [],
        sizeKb: asset ? Math.round(asset.byteSize / 1024) : undefined,
        cleanExif: asset?.acropinMetadata?.cleanExif ?? false,
        mlVerified: asset?.acropinMetadata?.mlVerified ?? false,
      };
    });
    const completedCount = rows.filter((r) => r.status === 'approved').length;
    const pendingCount = rows.filter((r) => r.status === 'pending_review').length;
    const missingCount = rows.filter((r) => r.status === 'missing').length;
    const totalTargetDishes = rows.length;
    const coveragePercent = totalTargetDishes > 0 ? Math.round((completedCount / totalTargetDishes) * 100) : 0;
    return json({
      rows,
      total: totalTargetDishes,
      totalTargetDishes,
      completedCount,
      pendingCount,
      missingCount,
      coveragePercent,
      approvedImages: catalog.filter((a) => a.approvalStatus === 'approved').length,
      pendingImages: catalog.filter((a) => a.approvalStatus === 'pending_review').length,
    });
  }

  if (pathname === '/api/menu-tasks' && method === 'GET') {
    const targets = await readRows<DatasetTargetItem>(env.DB, 'SELECT data FROM dashboard_targets ORDER BY rowid');
    return json({ tasks: targets, count: targets.length });
  }

  if (pathname === '/api/dataset/targets/import' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { rawText?: string; csvText?: string };
    const inputText = typeof body.rawText === 'string' ? body.rawText : typeof body.csvText === 'string' ? body.csvText : '';
    let imported;
    try {
      imported = parseDatasetTargetImport(inputText);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Invalid CSV/spreadsheet data.' }, 400);
    }
    let addedCount = 0;
    for (const row of imported) {
      const slug = toUniversalFoodName(row.name).universalName;
      const item: DatasetTargetItem = {
        id: crypto.randomUUID(), name: row.name, universalSlug: slug, region: row.region,
        category: row.category, dietary: row.dietary, sourceIds: row.sourceId ? [row.sourceId] : undefined,
        notes: row.notes, createdAt: new Date().toISOString(),
      };
      const result = await env.DB.prepare(`INSERT INTO dashboard_targets(id, slug, data)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM dashboard_targets WHERE slug = ?)`)
        .bind(item.id, slug, JSON.stringify(item), slug).run();
      addedCount += result.meta.changes;
    }
    const total = await env.DB.prepare('SELECT count(*) AS count FROM dashboard_targets').first<number>('count');
    return json({ success: true, importedCount: imported.length, addedCount, total });
  }

  if (pathname === '/api/dataset/targets/add' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { name?: string; category?: string; dietary?: DatasetTargetDietary };
    const name = (body.name || '').trim();
    if (!name) return json({ error: 'Dish name is required.' }, 400);
    const created: DatasetTargetItem = {
      id: crypto.randomUUID(),
      name,
      universalSlug: toUniversalFoodName(name).universalName,
      category: body.category || 'Uncategorized',
      dietary: body.dietary || 'unknown',
      createdAt: new Date().toISOString(),
    };
    await env.DB.prepare('INSERT INTO dashboard_targets (id, slug, data) VALUES (?, ?, ?)')
      .bind(created.id, created.universalSlug, JSON.stringify(created)).run();
    return json({ success: true, target: created });
  }

  const deleteTargetMatch = /^\/api\/dataset\/targets\/([^/]+)$/u.exec(pathname);
  if (deleteTargetMatch && method === 'DELETE') {
    const id = decodeURIComponent(deleteTargetMatch[1]);
    await env.DB.prepare('DELETE FROM dashboard_targets WHERE id = ?').bind(id).run();
    return json({ success: true });
  }

  if (pathname === '/api/dataset/export-csv' && method === 'GET') {
    const catalog = await readCatalog(env);
    const lines = ['id,dishName,category,approvalStatus,publicUrl'];
    for (const item of catalog) {
      lines.push([item.id, JSON.stringify(item.dishName), JSON.stringify(item.tags[0] || ''), item.approvalStatus, item.publicUrl || ''].join(','));
    }
    return new Response(lines.join('\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="acropin-catalog.csv"',
      },
    });
  }

  // Restaurants (isolated per ownerId for multi-tenant Google restaurant owners)
  type OwnedRestaurantMenu = RestaurantMenu & { ownerId?: string };
  const canAccessRestaurant = (tenant: OwnedRestaurantMenu): boolean =>
    access.role === 'admin' || (access.role === 'contributor' && tenant.ownerId === access.profile.id);

  if (pathname === '/api/restaurants' && method === 'GET') {
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    const visible = access.role === 'admin'
      ? list
      : list.filter((r) => r.ownerId === access.profile.id);
    return json({ restaurants: visible });
  }

  if (pathname === '/api/restaurants' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { name?: string };
    const restaurantName = String(body.name || '').trim() || 'My Restaurant';
    const ownerId = access.role === 'contributor' ? access.profile.id : 'admin_owner';
    const now = new Date().toISOString();
    const id = `rest_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const created: OwnedRestaurantMenu = {
      id,
      restaurantId: id,
      restaurantName,
      tagline: '',
      cuisine: '',
      categories: [],
      ownerId,
      items: [],
      updatedAt: now,
    };
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    list.unshift(created);
    await writeKvJson(env, RESTAURANTS_KV_KEY, list);
    return json({ restaurant: created }, 201);
  }

  const menuMatch = /^\/api\/restaurants\/([^/]+)\/menu$/u.exec(pathname);
  if (menuMatch && method === 'GET') {
    const id = decodeURIComponent(menuMatch[1]);
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    if (!tenant) return json({ error: 'Restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    return json({ menu: tenant });
  }

  const previewMatch = /^\/api\/restaurants\/([^/]+)\/import-preview$/u.exec(pathname);
  if (previewMatch && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { menuJson?: unknown };
    const rawItems = Array.isArray(body.menuJson) ? body.menuJson : [];
    const catalog = await readCatalog(env, "status = 'approved'");
    const items: ImportPreviewItem[] = rawItems.map((raw) => {
      const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const name = String(entry.name || entry.dishName || '').trim();
      const matched = matchCanonicalDish(name);
      const proposedAsset = matched.canonicalDish
        ? catalog.find((a) => canSeeAsset(a, access) && a.approvalStatus === 'approved' && a.canonicalDishId === matched.canonicalDish?.id)
        : undefined;
      return {
        id: String(entry.id || crypto.randomUUID()),
        name,
        category: String(entry.category || matched.canonicalDish?.category || 'Uncategorized'),
        price: Number(entry.price || 0),
        description: String(entry.description || ''),
        status: proposedAsset ? 'new_assignment' : matched.canonicalDish ? 'needs_review' : 'no_image_match',
        canonicalMatch: matched.canonicalDish
          ? {
              dishId: matched.canonicalDish.id,
              dishName: matched.canonicalDish.canonicalName,
              confidence: matched.confidence,
              matchType: matched.matchType,
            }
          : undefined,
        proposedAsset,
        isLocked: false,
      };
    });
    return json({ items, summary: { totalProcessed: items.length, automaticallyAssigned: items.filter((i) => i.proposedAsset).length, preservedExisting: 0, needsReview: items.filter((i) => !i.proposedAsset).length } });
  }

  const commitMatch = /^\/api\/restaurants\/([^/]+)\/import-commit$/u.exec(pathname);
  if (commitMatch && method === 'POST') {
    const id = decodeURIComponent(commitMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { previewItems?: ImportPreviewItem[]; userOverrides?: Record<string, string>; actor?: string };
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    if (!tenant) return json({ error: 'Restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    const items = Array.isArray(body.previewItems) ? body.previewItems : [];
    const now = new Date().toISOString();
    for (const item of items) {
      const override = body.userOverrides?.[item.id];
      const assetId = override || item.proposedAsset?.id;
      if (assetId) {
        const asset = await readAsset(env.DB, assetId);
        if (!asset || asset.approvalStatus !== 'approved' || !canSeeAsset(asset, access)) {
          return json({ error: 'A selected image is no longer available.' }, 409);
        }
      }
      const nextItem: MenuItem = {
        id: item.id,
        name: item.name,
        category: item.category,
        price: item.price,
        description: item.description,
        dietary: item.dietary,
        isAvailable: true,
        imageAssignment: {
          id: crypto.randomUUID(),
          restaurantId: tenant.restaurantId,
          menuItemId: item.id,
          imageAssetId: assetId,
          assignmentMethod: override ? 'manual_owner' : 'automatic_exact',
          matchConfidence: item.canonicalMatch?.confidence || 0,
          assignedAt: now,
          assignedBy: body.actor || 'owner',
          isLocked: Boolean(override),
          auditTrail: [],
        },
      };
      tenant.items.push(nextItem);
    }
    tenant.updatedAt = now;
    await writeKvJson(env, RESTAURANTS_KV_KEY, list);
    return json({ success: true, menu: tenant });
  }

  const assignMatch = /^\/api\/restaurants\/([^/]+)\/assignments\/([^/]+)$/u.exec(pathname);
  if (assignMatch && method === 'PATCH') {
    const id = decodeURIComponent(assignMatch[1]);
    const itemId = decodeURIComponent(assignMatch[2]);
    const body = (await request.json().catch(() => ({}))) as { assetId?: string };
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    const item = tenant?.items.find((m: MenuItem) => m.id === itemId);
    if (!tenant || !item) return json({ error: 'Menu item or restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    if (body.assetId) {
      const asset = await readAsset(env.DB, body.assetId);
      if (!asset || asset.approvalStatus !== 'approved' || !canSeeAsset(asset, access)) {
        return json({ error: 'The selected image is no longer available.' }, 409);
      }
    }
    if (item.imageAssignment) {
      item.imageAssignment.imageAssetId = body.assetId;
      item.imageAssignment.assignmentMethod = 'manual_owner';
      item.imageAssignment.assignedAt = new Date().toISOString();
    }
    await writeKvJson(env, RESTAURANTS_KV_KEY, list);
    return json({ item });
  }

  // Restaurant Billing & Razorpay Checkout + API Key Provisioning
  const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

  interface OwnerBillingRecord {
    keyId: string;
    keyPrefix: string;
    plan: 'free' | 'monthly' | 'yearly';
    subscriptionExpiresAt: number | null;
    lastPaymentId?: string;
    updatedAt: string;
  }

  const issueOrUpgradeOwnerKey = async (
    ownerId: string,
    ownerLabel: string,
    plan: 'free' | 'monthly' | 'yearly',
    paymentId?: string,
    forceRotate = false,
  ): Promise<{ apiKey: string | null; billing: OwnerBillingRecord }> => {
    const kvKey = `restaurant-billing:${ownerId}`;
    const existing = await readKvJson<OwnerBillingRecord | null>(env, kvKey, null);
    const durationMs = plan === 'yearly' ? 365 * 86_400_000 : plan === 'monthly' ? 30 * 86_400_000 : 0;
    const subscriptionExpiresAt = durationMs > 0 ? Date.now() + durationMs : null;

    if (existing && !forceRotate) {
      const row = await env.DB.prepare('SELECT id FROM api_keys WHERE id = ? AND revoked_at IS NULL LIMIT 1')
        .bind(existing.keyId)
        .first<{ id: string }>();
      if (row) {
        if (subscriptionExpiresAt !== null) {
          await env.DB.prepare('UPDATE api_keys SET subscription_expires_at = ? WHERE id = ?')
            .bind(subscriptionExpiresAt, row.id)
            .run();
        }
        const nextBilling: OwnerBillingRecord = {
          ...existing,
          plan: plan === 'free' && existing.plan !== 'free' ? existing.plan : plan,
          subscriptionExpiresAt: subscriptionExpiresAt ?? existing.subscriptionExpiresAt,
          lastPaymentId: paymentId || existing.lastPaymentId,
          updatedAt: new Date().toISOString(),
        };
        await writeKvJson(env, kvKey, nextBilling);
        return { apiKey: null, billing: nextBilling };
      }
    }

    if (existing && forceRotate) {
      await env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .bind(new Date().toISOString(), existing.keyId)
        .run();
    }

    const keyId = crypto.randomUUID();
    const rawKey = `acropin_live_${randomBytes(24).toString('hex')}`;
    const keyHash = sha256Hex(rawKey);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO api_keys (id, key_hash, label, requests_per_minute, requests_per_day, created_at, subscription_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(keyId, keyHash, ownerLabel.slice(0, 80), 120, 5000, nowIso, subscriptionExpiresAt).run();

    const nextBilling: OwnerBillingRecord = {
      keyId,
      keyPrefix: `${rawKey.slice(0, 16)}...`,
      plan,
      subscriptionExpiresAt,
      lastPaymentId: paymentId,
      updatedAt: nowIso,
    };
    await writeKvJson(env, kvKey, nextBilling);
    return { apiKey: rawKey, billing: nextBilling };
  };

  if (pathname === '/api/restaurant/billing' && method === 'GET') {
    const access = await resolveAccess(request, env);
    if (access instanceof Response) return access;
    const ownerId = access.role === 'contributor' ? access.profile.id : 'admin_owner';
    const billing = await readKvJson<OwnerBillingRecord | null>(env, `restaurant-billing:${ownerId}`, null);
    return json({
      razorpayConfigured: Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
      razorpayKeyId: env.RAZORPAY_KEY_ID || null,
      plans: { monthlyInr: 199, yearlyInr: 1999 },
      billing,
    });
  }

  if (pathname === '/api/restaurant/api-key/free' && method === 'POST') {
    const access = await resolveAccess(request, env);
    if (access instanceof Response) return access;
    const body = (await request.json().catch(() => ({}))) as { rotate?: boolean };
    const ownerId = access.role === 'contributor' ? access.profile.id : 'admin_owner';
    const profile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
    const ownerLabel = profile
      ? `restaurant:${profile.login}`
      : 'restaurant:admin_owner';
    const result = await issueOrUpgradeOwnerKey(ownerId, ownerLabel, 'free', undefined, Boolean(body.rotate));
    return json(result, 201);
  }

  if (pathname === '/api/restaurant/checkout/order' && method === 'POST') {
    const access = await resolveAccess(request, env);
    if (access instanceof Response) return access;
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return json({
        error: 'Razorpay API keys are not configured on Cloudflare Worker yet.',
        code: 'RAZORPAY_NOT_CONFIGURED',
      }, 503);
    }
    const body = (await request.json().catch(() => ({}))) as { plan?: string };
    const plan = body.plan === 'yearly' ? 'yearly' : body.plan === 'monthly' ? 'monthly' : null;
    if (!plan) return json({ error: 'Invalid subscription plan.' }, 400);

    const amountPaise = plan === 'yearly' ? 199_900 : 19_900;
    const ownerId = access.role === 'contributor' ? access.profile.id : 'admin_owner';
    const profile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
    const receipt = `acr_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const authHeader = `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;

    const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt,
        notes: { ownerId, plan },
      }),
    });
    const orderData = (await orderRes.json().catch(() => ({}))) as { id?: string; amount?: number; currency?: string; error?: { description?: string } };
    if (!orderRes.ok || !orderData.id) {
      return json({ error: orderData.error?.description || 'Failed to create Razorpay order.' }, 502);
    }
    return json({
      orderId: orderData.id,
      amount: orderData.amount ?? amountPaise,
      currency: orderData.currency ?? 'INR',
      keyId: env.RAZORPAY_KEY_ID,
      plan,
      prefill: {
        name: profile ? (profile.name || profile.login || '') : 'Acropin Owner',
        email: '',
      },
    });
  }

  if (pathname === '/api/restaurant/checkout/verify' && method === 'POST') {
    const access = await resolveAccess(request, env);
    if (access instanceof Response) return access;
    if (!env.RAZORPAY_KEY_SECRET) {
      return json({ error: 'Razorpay is not configured.' }, 503);
    }
    const body = (await request.json().catch(() => ({}))) as {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
      plan?: string;
    };
    const orderId = String(body.razorpay_order_id || '');
    const paymentId = String(body.razorpay_payment_id || '');
    const signature = String(body.razorpay_signature || '');
    const plan = body.plan === 'yearly' ? 'yearly' : body.plan === 'monthly' ? 'monthly' : null;
    if (!orderId || !paymentId || !signature || !plan) {
      return json({ error: 'Missing Razorpay verification fields.' }, 400);
    }
    const expected = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');
    if (!safeEqual(expected, signature)) {
      return json({ error: 'Invalid Razorpay payment signature.' }, 403);
    }

    const ownerId = access.role === 'contributor' ? access.profile.id : 'admin_owner';
    const profile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
    const ownerLabel = profile
      ? `restaurant:${profile.login}`
      : 'restaurant:admin_owner';
    const result = await issueOrUpgradeOwnerKey(ownerId, ownerLabel, plan, paymentId, false);
    return json({ verified: true, ...result });
  }

  if (pathname === '/api/webhooks/razorpay' && method === 'POST') {
    if (!env.RAZORPAY_WEBHOOK_SECRET) {
      return json({ error: 'Razorpay webhook secret not configured.' }, 503);
    }
    const signature = request.headers.get('X-Razorpay-Signature') || '';
    const rawBody = await request.text();
    const expected = createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
    if (!signature || !safeEqual(expected, signature)) {
      return json({ error: 'Invalid webhook signature.' }, 403);
    }
    const event = JSON.parse(rawBody) as {
      event?: string;
      payload?: { payment?: { entity?: { id?: string; notes?: { ownerId?: string; plan?: string } } } };
    };
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      const entity = event.payload?.payment?.entity;
      const ownerId = entity?.notes?.ownerId;
      const plan = entity?.notes?.plan === 'yearly' ? 'yearly' : entity?.notes?.plan === 'monthly' ? 'monthly' : null;
      if (ownerId && plan) {
        await issueOrUpgradeOwnerKey(ownerId, `restaurant:${ownerId}`, plan, entity?.id, false);
      }
    }
    return json({ received: true });
  }

  return json({ error: `API route not found: ${method} ${pathname}` }, 404);
}
