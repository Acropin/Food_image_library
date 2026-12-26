import { portalProxy, processRestaurantPhoto } from './restaurant-photos';
import { PHOTO_LIMIT_BYTES, PHOTO_LIMIT_MESSAGE } from '../src/lib/images/photo-limit';
import { reserveUpload, releaseUploadReservation } from './dashboard-catalog';
import {
  claimCustomerDish, claimDish, commitCustomerDishClaim, commitDishClaim,
  releaseCustomerDishClaim, releaseDishClaim,
} from './dashboard-dish-claims';
import { mutateKvJson } from './dashboard-kv';
import {
  ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
  ACROPIN_MONTHLY_AMOUNT_PAISE,
  ACROPIN_MONTHLY_IMAGE_UPLOAD_LIMIT,
  ACROPIN_MONTHLY_REQUEST_LIMIT,
  ACROPIN_MONTHLY_TOTAL_COUNT,
  getRazorpayMode,
  createAcropinSubscription,
  getOrCreateAcropinMonthlyPlan,
  razorpayRequest,
  verifyRazorpaySubscriptionCheckoutSignature,
  verifyRazorpayWebhookSignature,
  type RazorpaySubscription,
  type RazorpayPayment,
} from './saas-subscriptions';
/// <reference types="@cloudflare/workers-types" />

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CANONICAL_DISHES } from '../src/lib/catalog/canonical-dishes';
import { matchCanonicalDish } from '../src/lib/catalog/matcher';
import { menuImageQuality } from '../src/lib/images/delivery-policy';
import { previewWatermark, previewWatermarkWidth } from '../src/lib/images/preview-watermark';
import { distinctGallery, indexInventoryAssets, inventoryKey, inventoryRows } from '../src/lib/images/inventory-match';
import { dishNameError } from '../src/lib/images/submission-name';
import { toUniversalFoodName } from '../src/lib/images/universal-naming';
import { priorityFirst, priorityItems, updateQueue } from '../src/lib/import/priority-inventory';
import { parseDatasetTargetImport } from '../src/lib/import/dataset-target-import';
import { buildMonthlyContributorLeaderboard } from '../src/lib/server/contributor-rewards';
import type { ContributorAccessStatus, ContributorProfile } from '../src/lib/server/contributor-store';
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

import { downloadDashboardImage, ImageInputError, MAX_UPLOAD_BYTES, readLimited } from './dashboard-image-input';
import { requestImageProcessing } from './dashboard-processor';

import { assetById, changeAssetStatus, claimAssetDeletion, contributionStats, expiredAssets, findAsset, finishAssetDeletion,
  TARGETS_KV_KEY, listAssets, listAssetsByStatus, saveAsset, setAssetPreview, type DashboardAsset } from './dashboard-assets';

import { normalizeMenuInput } from '../src/lib/import/menu-input';
import { menuPhotos } from './dashboard-assets';
import { matchMenuLibraryImages, type MenuImageMatchInput } from './dashboard-menu-matches';
import { canReadImage, isAnonymousImageRequest, isPublicImage, previewHeaders, previewResponse,
  previewVersion, purgePreviewCache, versionPath, type ImageCacheEnv } from './dashboard-image-cache';

import { approvedMissingMetadata, isPrebuiltOnly, previewExists, recordPreviewCheck, setDeliveryMode } from './dashboard-rollout';

export interface DashboardEnv extends ImageCacheEnv {
  RESTRO_ORIGIN?: string;
  // Legacy standalone API installations only. A linked Owner portal always takes precedence.
  STANDALONE_CUSTOMER_UPLOADS?: string;
  PHOTO_PORTAL_SECRET?: string;
  PHOTO_PROCESSOR_SECRET?: string;
  PHOTO_AI?: Ai;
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
  REJECTED_RETENTION_DAYS?: string;
  PENDING_RETENTION_DAYS?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  RAZORPAY_SUBSCRIPTION_PLAN_ID?: string;
}

const SESSION_COOKIE = 'acropin_github_session';
const OAUTH_STATE_COOKIE = 'acropin_github_oauth_state';
const GOOGLE_OAUTH_STATE_COOKIE = 'acropin_google_oauth_state';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const LIBRARY_OWNER_EMAIL = 'manish.rathaur.dev@gmail.com';
const LIBRARY_OWNER_GITHUB_LOGIN = 'Rawdyrathaur';
const LIBRARY_OWNER_GITHUB_ID = '116822525';

const RESTAURANTS_KV_KEY = 'app-data/restaurants.json';
const CONTRIBUTORS_KV_KEY = 'app-data/contributors.json';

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

function startAccountSwitch(authorize: URL, stateCookie: string): Response {
  const headers = new Headers({ Location: authorize.href, 'Cache-Control': 'private, no-store' });
  headers.append('Set-Cookie', stateCookie);
  headers.append('Set-Cookie', cookieString(SESSION_COOKIE, '', 0));
  headers.append('Set-Cookie', cookieString('owner_subject', '', 0, '/api/owner/photos'));
  return new Response(null, { status: 302, headers });
}

function sessionSecret(env: DashboardEnv): string {
  return (env.CONTRIBUTOR_SESSION_SECRET || env.GITHUB_SESSION_SECRET || '').trim();
}

type StoredContributorProfile = ContributorProfile & {
  email?: string;
  accountType?: 'customer' | 'contributor';
};

function isLibraryOwner(profile: StoredContributorProfile | undefined): boolean {
  if (!profile) return false;

  const isGoogleOwner =
    profile.id.startsWith('google_') &&
    typeof profile.email === 'string' &&
    safeEqual(profile.email.trim().toLowerCase(), LIBRARY_OWNER_EMAIL);

  const isGitHubOwner =
    profile.id === `github_${LIBRARY_OWNER_GITHUB_ID}` &&
    profile.githubId === LIBRARY_OWNER_GITHUB_ID &&
    safeEqual(profile.login.toLowerCase(), LIBRARY_OWNER_GITHUB_LOGIN.toLowerCase());

  return isGoogleOwner || isGitHubOwner;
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

type AcropinSubscriptionRow = {
  id: string;
  owner_id: string;
  razorpay_subscription_id: string;
  razorpay_plan_id: string;
  razorpay_mode: 'test' | 'live';
  status: string;
  current_start: number | null;
  current_end: number | null;
  charge_at: number | null;
  start_at: number | null;
  end_at: number | null;
  created_at: string;
  paid_count: number;
  total_count: number;
  cancel_at_cycle_end: number;
  monthly_requests_limit: number;
  monthly_image_upload_limit: number;
  quota_source: 'provisional-default' | 'admin-configured';
};

function ownerIdForAccess(access: { role: 'admin' } | { role: 'contributor'; profile: ContributorProfile }): string {
  return access.role === 'contributor' ? access.profile.id : 'admin_owner';
}

async function acquireApiKeyRotationLock(db: D1Database, ownerId: string): Promise<string | null> {
  const now = Date.now();
  const token = crypto.randomUUID();
  await db.prepare('DELETE FROM api_key_rotation_locks WHERE locked_at < ?')
    .bind(now - 120_000).run();
  const result = await db.prepare(`INSERT OR IGNORE INTO api_key_rotation_locks (owner_id, lock_token, locked_at)
    VALUES (?, ?, ?)`).bind(ownerId, token, now).run();
  return result.meta.changes === 1 ? token : null;
}

async function releaseApiKeyRotationLock(db: D1Database, ownerId: string, token: string): Promise<void> {
  await db.prepare('DELETE FROM api_key_rotation_locks WHERE owner_id = ? AND lock_token = ?')
    .bind(ownerId, token).run();
}

async function acquireSubscriptionCreationLock(db: D1Database, ownerId: string): Promise<string | null> {
  const now = Date.now();
  const token = crypto.randomUUID();
  await db.prepare('DELETE FROM acropin_subscription_creation_locks WHERE locked_at < ?')
    .bind(now - 120_000).run();
  const result = await db.prepare(`INSERT OR IGNORE INTO acropin_subscription_creation_locks (owner_id, lock_token, locked_at)
    VALUES (?, ?, ?)`).bind(ownerId, token, now).run();
  return result.meta.changes === 1 ? token : null;
}

async function releaseSubscriptionCreationLock(db: D1Database, ownerId: string, token: string): Promise<void> {
  await db.prepare('DELETE FROM acropin_subscription_creation_locks WHERE owner_id = ? AND lock_token = ?')
    .bind(ownerId, token).run();
}

function subscriptionIsActive(subscription: Pick<AcropinSubscriptionRow, 'status' | 'current_end' | 'charge_at'> | null | undefined): boolean {
  if (!subscription || !['active', 'resumed'].includes(subscription.status)) return false;
  // Fail closed if Razorpay has not supplied a cycle end. Never grant indefinite access
  // just because a webhook omitted or failed to persist the billing boundary.
  const accessEnd = subscription.current_end ?? subscription.charge_at;
  return typeof accessEnd === 'number' && Number.isFinite(accessEnd) &&
    accessEnd >= Math.floor(Date.now() / 1000);
}

async function latestOwnerSubscription(
  db: D1Database,
  ownerId: string,
  mode: 'test' | 'live',
): Promise<AcropinSubscriptionRow | null> {
  return await db.prepare(`SELECT * FROM acropin_subscriptions
    WHERE owner_id = ? AND razorpay_mode = ?
    ORDER BY created_at DESC LIMIT 1`)
    .bind(ownerId, mode).first<AcropinSubscriptionRow>() ?? null;
}

function subscriptionUsageWindow(subscription: AcropinSubscriptionRow) {
  const now = Math.floor(Date.now() / 1000);
  const createdAt = Math.floor(Date.parse(subscription.created_at) / 1000);
  const fallbackStart = subscription.start_at ?? (Number.isFinite(createdAt) ? createdAt : now);
  const start = subscription.current_start ?? fallbackStart;
  const end = subscription.current_end ?? start + 30 * 86_400;
  return { start, end };
}

async function reserveCustomerUsage(
  db: D1Database,
  subscription: AcropinSubscriptionRow,
  kind: 'api' | 'image-upload',
): Promise<boolean> {
  const { start, end } = subscriptionUsageWindow(subscription);
  const now = new Date().toISOString();
  const api = kind === 'api';
  const column = api ? 'api_request_count' : 'custom_image_upload_count';
  const limit = api ? subscription.monthly_requests_limit : subscription.monthly_image_upload_limit;
  const result = await db.prepare(`INSERT INTO customer_usage
    (owner_id, razorpay_mode, subscription_id, period_start, period_end, api_request_count, custom_image_upload_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id, razorpay_mode, period_start) DO UPDATE SET
      subscription_id = excluded.subscription_id,
      period_end = excluded.period_end,
      ${column} = customer_usage.${column} + 1,
      updated_at = excluded.updated_at
    WHERE customer_usage.${column} < ?`)
    .bind(subscription.owner_id, subscription.razorpay_mode, subscription.razorpay_subscription_id,
      start, end, api ? 1 : 0, api ? 0 : 1, now, limit).run();
  return result.meta.changes === 1;
}

async function releaseCustomerImageUpload(db: D1Database, subscription: AcropinSubscriptionRow) {
  const { start } = subscriptionUsageWindow(subscription);
  await db.prepare(`UPDATE customer_usage SET custom_image_upload_count = CASE
    WHEN custom_image_upload_count > 0 THEN custom_image_upload_count - 1 ELSE 0 END,
    updated_at = ? WHERE owner_id = ? AND razorpay_mode = ? AND period_start = ?`)
    .bind(new Date().toISOString(), subscription.owner_id, subscription.razorpay_mode, start).run();
}

async function readCustomerUsage(db: D1Database, subscription: AcropinSubscriptionRow) {
  const { start, end } = subscriptionUsageWindow(subscription);
  const row = await db.prepare(`SELECT api_request_count, image_delivery_count, custom_image_upload_count
    FROM customer_usage WHERE owner_id = ? AND razorpay_mode = ? AND period_start = ? LIMIT 1`)
    .bind(subscription.owner_id, subscription.razorpay_mode, start)
    .first<{ api_request_count: number; image_delivery_count: number; custom_image_upload_count: number }>();
  return {
    periodStart: start,
    periodEnd: end,
    apiRequestsUsed: row?.api_request_count ?? 0,
    imageDeliveriesUsed: row?.image_delivery_count ?? 0,
    customImagesUploaded: row?.custom_image_upload_count ?? 0,
    monthlyApiLimit: subscription.monthly_requests_limit,
    monthlyCustomImageLimit: subscription.monthly_image_upload_limit,
  };
}

async function readKvJson<T>(env: DashboardEnv, key: string, fallback: T): Promise<T> {
  const row = await env.DB.prepare('SELECT value_json FROM app_kv WHERE key = ? LIMIT 1')
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    throw new Error(`Stored JSON value at ${key} is malformed. Refusing to treat it as empty data.`);
  }
}

const SUBSCRIPTION_QUOTAS_KV_KEY = 'billing/acropin-food-library/quotas/v1';

type SubscriptionQuotaDefaults = {
  monthlyRequestsLimit: number;
  monthlyImageUploadLimit: number;
  source: 'provisional-default' | 'admin-configured';
  updatedAt: string | null;
};

async function getSubscriptionQuotaDefaults(db: D1Database): Promise<SubscriptionQuotaDefaults> {
  const fallback: SubscriptionQuotaDefaults = {
    monthlyRequestsLimit: ACROPIN_MONTHLY_REQUEST_LIMIT,
    monthlyImageUploadLimit: ACROPIN_MONTHLY_IMAGE_UPLOAD_LIMIT,
    source: 'provisional-default',
    updatedAt: null,
  };
  const row = await db.prepare('SELECT value_json, updated_at FROM app_kv WHERE key = ? LIMIT 1')
    .bind(SUBSCRIPTION_QUOTAS_KV_KEY)
    .first<{ value_json: string; updated_at: string }>();
  if (!row) return fallback;
  try {
    const value = JSON.parse(row.value_json) as { monthlyRequestsLimit?: unknown; monthlyImageUploadLimit?: unknown };
    const requests = value.monthlyRequestsLimit;
    const uploads = value.monthlyImageUploadLimit;
    if (!Number.isSafeInteger(requests) || Number(requests) < 1 || Number(requests) > 1_000_000 ||
        !Number.isSafeInteger(uploads) || Number(uploads) < 0 || Number(uploads) > 10_000) {
      console.error('Stored Acropin subscription quota settings are invalid; using provisional defaults.');
      return fallback;
    }
    return {
      monthlyRequestsLimit: Number(requests),
      monthlyImageUploadLimit: Number(uploads),
      source: 'admin-configured',
      updatedAt: row.updated_at || null,
    };
  } catch {
    console.error('Stored Acropin subscription quota settings are malformed; using provisional defaults.');
    return fallback;
  }
}

async function listContributors(env: DashboardEnv): Promise<StoredContributorProfile[]> {
  const profiles = await readKvJson<StoredContributorProfile[]>(env, CONTRIBUTORS_KV_KEY, []);
  // Legacy "active" was automatic. Only an explicit owner decision grants uploads.
  return profiles.map(profile => profile.id.startsWith('github_') && !isLibraryOwner(profile)
    && profile.accessStatus === 'active' && profile.ownerApproved !== true
    ? { ...profile, accessStatus: 'pending' } : profile);
}

async function getContributorById(env: DashboardEnv, id: string): Promise<StoredContributorProfile | undefined> {
  const all = await listContributors(env);
  return all.find((c) => c.id === id);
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
    accountType: 'customer' | 'contributor';
  }
): Promise<StoredContributorProfile> {
  const now = new Date().toISOString();
  const created: StoredContributorProfile = {
    id: input.id,
    githubId: input.githubId,
    login: input.login,
    name: input.name,
    email: input.email,
    avatarUrl: input.avatarUrl,
    profileUrl: input.profileUrl,
    accountType: input.accountType,
    accessStatus: 'active',
    contributionCount: 0,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: now,
  };
  if (input.accountType === 'contributor' && !isLibraryOwner(created)) created.accessStatus = 'pending';
  return mutateKvJson<StoredContributorProfile[], StoredContributorProfile>(env.DB, CONTRIBUTORS_KV_KEY, [], (all) => {
    const index = all.findIndex((profile) => profile.id === input.id);
    if (index >= 0) {
      const existing = all[index];
      const updated: StoredContributorProfile = {
        ...existing,
        githubId: input.githubId ?? existing.githubId,
        login: input.login,
        name: input.name ?? existing.name,
        email: input.email, // Never carry an old verification across OAuth sign-ins.
        avatarUrl: input.avatarUrl,
        profileUrl: input.profileUrl,
        accountType: existing.accountType ?? input.accountType,
        // Preserve accessStatus, contributionCount and an established account type across OAuth logins.
        updatedAt: now,
        lastLoginAt: now,
      };
      const next = [...all];
      next[index] = updated;
      return { value: next, result: updated };
    }
    return { value: [...all, created], result: created };
  });
}

function isOwnerSession(profile?: StoredContributorProfile & { ownerVerified?: boolean }): boolean {
  return profile?.accessStatus === 'active' && profile.ownerVerified === true && isLibraryOwner(profile);
}

function makeSessionToken(profile: StoredContributorProfile, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ id: profile.id, ownerVerified: profile.accessStatus === 'active' && isLibraryOwner(profile), exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS }))
    .toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function getSessionContributor(request: Request, env: DashboardEnv): Promise<(StoredContributorProfile & { ownerVerified: boolean }) | undefined> {
  const token = readCookie(request, SESSION_COOKIE);
  const secret = sessionSecret(env);
  if (!token || !secret) return undefined;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(signature, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { id?: unknown; ownerVerified?: unknown; exp?: unknown };
    if (typeof parsed.id !== 'string' || typeof parsed.exp !== 'number' || parsed.exp <= Date.now() / 1000) {
      return undefined;
    }
    const profile = await getContributorById(env, parsed.id);
    // Never infer admin rights from a stored profile or a pre-upgrade session alone.
    return profile && { ...profile, ownerVerified: parsed.ownerVerified === true };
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

function uniqueAssetsByDish(assets: ImageAsset[]): ImageAsset[] {
  const unique = new Map<string, ImageAsset>();
  for (const asset of assets) {
    const slug = asset.universalName?.trim().toLowerCase();
    const key = slug || `asset:${asset.id}`;
    if (!unique.has(key)) unique.set(key, asset);
  }
  return [...unique.values()];
}

function isAllowedContributorRequest(request: Request, pathname: string): boolean {
  const method = request.method.toUpperCase();
  if (
    method === 'GET' &&
    (
      ['/api/dataset/targets', '/api/menu-tasks', '/api/images/catalog', '/api/canonical-dishes', '/api/contributors/leaderboard', '/api/restaurant/billing', '/api/restaurant/domains', '/api/restaurants'].includes(pathname) ||
      /^\/api\/restaurants\/[^/]+\/menu$/u.test(pathname)
    )
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    (
      ['/api/images/upload', '/api/images/process-url', '/api/ml/inspect',
        '/api/restaurant/subscription/create', '/api/restaurant/subscription/verify', '/api/restaurant/subscription/cancel', '/api/restaurant/subscription/resume',
        '/api/restaurant/api-key', '/api/restaurant/domains', '/api/restaurants'].includes(pathname) ||
      /^\/api\/restaurant\/domains\/[^/]+\/verify$/u.test(pathname) ||
      /^\/api\/restaurants\/[^/]+\/(?:import-preview|import-commit)$/u.test(pathname)
    )
  ) {
    return true;
  }
  if (method === 'PATCH' && /^\/api\/restaurants\/[^/]+\/assignments\/[^/]+$/u.test(pathname)) {
    return true;
  }
  if (method === 'DELETE' && /^\/api\/restaurant\/domains\/[^/]+$/u.test(pathname)) return true;
  return false;
}

function isAllowedCustomerRequest(request: Request, pathname: string): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' && [
    '/api/restaurant/billing',
    '/api/restaurant/domains',
    '/api/images/catalog',
    '/api/dataset/targets',
    '/api/menu-tasks',
    '/api/canonical-dishes',
  ].includes(pathname)) return true;

  if (method === 'POST' && [
    '/api/restaurant/subscription/create',
    '/api/restaurant/subscription/verify',
    '/api/restaurant/subscription/cancel',
    '/api/restaurant/subscription/resume',
    '/api/restaurant/api-key',
    '/api/restaurant/domains',
    '/api/images/upload',
    '/api/images/process-url',
  ].includes(pathname)) return true;

  if (method === 'POST' && /^\/api\/restaurant\/domains\/[^/]+\/verify$/u.test(pathname)) return true;
  if (method === 'DELETE' && /^\/api\/restaurant\/domains\/[^/]+$/u.test(pathname)) return true;
  return false;
}

async function resolveAccess(request: Request, env: DashboardEnv): Promise<{ role: 'admin' } | { role: 'contributor'; profile: ContributorProfile } | Response> {
  const profile = await getSessionContributor(request, env);
  if (isOwnerSession(profile)) return { role: 'admin' };
  const pathname = new URL(request.url).pathname;
  // Google accounts use the subscription-scoped customer routes, including legacy profiles.
  const customerAccount = profile?.id.startsWith('google_');
  if (profile?.accessStatus === 'active' && customerAccount) {
    if (isAllowedCustomerRequest(request, pathname)) return { role: 'contributor', profile };
    return json({ error: 'Customer accounts cannot access contributor or library administration routes.' }, 403);
  }
  if (profile?.accessStatus === 'active' && isAllowedContributorRequest(request, pathname)) {
    return { role: 'contributor', profile };
  }
  if (profile?.accessStatus === 'pending') {
    return json({ error: 'Contributor access is awaiting library owner approval.' }, 403);
  }
  if (profile?.accessStatus === 'blocked') {
    return json({ error: 'Contributor access for this account is disabled. Contact the library owner.' }, 403);
  }
  if (profile) {
    return json({ error: 'This action requires the designated library owner Google account.' }, 403);
  }
  return json({ error: 'Sign in with the authorized Google owner account or an active contributor account.' }, 401);
}

const smileyPreviewKey = (id: string) => `food-assets/${id}/v1/smiley/preview-480.webp`;

async function handleImageDelivery(request: Request, env: DashboardEnv, url: URL,
  access?: ImageRequestAccess): Promise<Response> {
  const fail = (error: string, status: number) => json({ error }, status, { 'Cache-Control': 'private, no-store' });
  const versioned = /^\/api\/images\/preview\/([a-f0-9]{20})\/([a-zA-Z0-9_-]+)\.webp$/u.exec(url.pathname);
  // Older menu records point at the versioned 480px storage path. Public
  // assets now use the preview route, so resolve this legacy URL by asset ID
  // when its old storage key is no longer present in the catalog row.
  const legacyPreview = /^\/api\/images\/food-assets\/([a-zA-Z0-9_-]{1,200})\/v[0-9]+\/480\.webp$/u.exec(url.pathname);
  const anonymous = isAnonymousImageRequest(request);
  let key = '';
  if (!versioned) {
    try { key = decodeURIComponent(url.pathname.slice('/api/images/'.length)); } catch {
      return fail('Invalid image path.', 400);
    }
    if (!key.startsWith('food-assets/') || key.includes('..')) return fail('Invalid image path.', 400);
  }
  const asset = versioned
    ? await assetById(env.DB, versioned[2])
    : legacyPreview
      ? (await findAsset(env.DB, key, url.pathname)) ?? await assetById(env.DB, legacyPreview[1])
      : await findAsset(env.DB, key, url.pathname);
  if (!asset) return fail('Image not found.', 404);
  if (!canReadImage(asset, access)) return fail('Image is not publicly available.', 403);
  if (versioned && (!isPublicImage(asset) || !asset.preview480Key || (versioned[1] !== previewVersion(asset) && versioned[1] !== asset.previousBadgeVersion))) {
    return fail('Image not found.', 404);
  }
  const ownsImage = access?.role === 'admin' ||
    (access?.role === 'contributor' && Boolean(asset.contributorId) && asset.contributorId === access.profile.id);
  if (ownsImage && !versioned) {
    const source = await env.FOOD_ASSETS.get(asset.storageKey);
    return source ? new Response(request.method === 'HEAD' ? null : source.body, { headers: {
      'Content-Type': source.httpMetadata?.contentType || 'image/webp', 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    } }) : fail('Image not found.', 404);
  }

  if (asset.preview480Key) {
    const object = await env.FOOD_ASSETS.get(asset.preview480Key);
    if (!object) return fail('Image preview not found.', 404);
    const headers = previewHeaders(asset, Boolean(versioned), anonymous);
    if (anonymous && !versioned) headers.set('Link', `<${versionPath(asset)}>; rel="canonical"`);
    return previewResponse(request, new Response(request.method === 'HEAD' ? null : object.body, { headers }));
  }

  // Only unmigrated legacy assets retain the temporary live watermark path.
  if (await isPrebuiltOnly(env.DB)) return fail('Image preview not found.', 404);
  const object = await env.FOOD_ASSETS.get(asset.storageKey);
  if (!object) return fail('Image not found.', 404);
  try {
    const watermark = env.IMAGES.input(new Blob([previewWatermark()]).stream()).transform({
      width: previewWatermarkWidth(Math.min(asset.width || 480, 480), Math.min(asset.height || 480, 480)),
    });
    const transformed = await env.IMAGES.input(object.body).transform({ width: 480, fit: 'scale-down' })
      .draw(watermark, { top: 0, left: 0 }).output({ format: 'image/webp', quality: menuImageQuality(480) });
    return previewResponse(request, new Response(request.method === 'HEAD' ? null : await new Response(transformed.image()).arrayBuffer(), {
      headers: previewHeaders(asset, false, anonymous),
    }));
  } catch {
    return fail('The watermarked image could not be generated.', 502);
  }
}

export async function handleDashboardApi(request: Request, env: DashboardEnv, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (pathname === '/api/internal/restaurant-photo') {
    if (method !== 'POST' || !env.PHOTO_PROCESSOR_SECRET ||
        !safeEqual(request.headers.get('Authorization') || '', 'Bearer ' + env.PHOTO_PROCESSOR_SECRET)) {
      return json({ error: 'Unauthorized.' }, 401);
    }
    return processRestaurantPhoto(request, env);
  }
  if (pathname === '/api/owner/photos' || pathname.startsWith('/api/owner/photos/')) {
    const profile = await getSessionContributor(request, env);
    const subject = readCookie(request, 'owner_subject');
    if (!subject || profile?.accessStatus !== 'active' ||
        profile.id !== 'google_' + createHash('sha256').update(subject).digest('hex')) {
      return json({ error: 'Sign in again with your verified Google Owner account.' }, 401);
    }
    return portalProxy(request, env, subject);
  }
  // Auth status
  if (pathname === '/api/auth/status' && method === 'GET') {
    const contributor = await getSessionContributor(request, env);
    const adminAuthenticated = isOwnerSession(contributor);
    const activity = contributor && !adminAuthenticated
      ? (await contributionStats(env.DB, [contributor])).get(contributor.id) : undefined;
    const contributionCount = activity?.contributionCount ?? 0;
    const github = getGitHubConfig(env, url);
    const google = getGoogleConfig(env, url);
    return json(
      {
        required: true,
        configured: Boolean(github.configured || google.configured),
        authenticated: adminAuthenticated || contributor?.accessStatus === 'active',
        administrator: adminAuthenticated,
        isContributor: contributionCount > 0,
        githubConfigured: github.configured,
        githubSignInUrl: github.configured ? new URL('/api/auth/github', github.callbackUrl).href : null,
        googleSignInUrl: google.configured ? new URL('/api/auth/google', google.callbackUrl).href : null,
        dailyContributionLimit: contributorDailyLimit(env),
        contributor: contributor ? { ...publicContributor(contributor), ...activity, contributionCount } : null,
      },
      200,
      { 'Cache-Control': 'private, no-store' }
    );
  }

  // Logout
  if ((pathname === '/api/auth/logout' || pathname === '/api/auth/github/logout') && method === 'POST') {
    const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
    headers.append('Set-Cookie', cookieString(SESSION_COOKIE, '', 0, '/'));
    headers.append('Set-Cookie', cookieString('owner_subject', '', 0, '/api/owner/photos'));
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
    authorize.searchParams.set('prompt', 'select_account');
    authorize.searchParams.set('state', state);
    return startAccountSwitch(authorize, cookieString(OAUTH_STATE_COOKIE, state, 600, '/api/auth/github'));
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
        accountType: 'contributor',
      });
      return redirectHtml('/?github=signed-in', [clearCookie, cookieString(SESSION_COOKIE, makeSessionToken(profile, cfg.secret), SESSION_TTL_SECONDS, '/')]);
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
    return startAccountSwitch(authorize, cookieString(GOOGLE_OAUTH_STATE_COOKIE, `${payload}.${sig}`, 600, '/api/auth/google'));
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
        accountType: 'customer',
      });
      return redirectHtml('/?google=signed-in', [clearCookie, cookieString('owner_subject', email ? user.sub : '', SESSION_TTL_SECONDS, '/api/owner/photos'), cookieString(SESSION_COOKIE, makeSessionToken(profile, cfg.secret), SESSION_TTL_SECONDS, '/')]);
    } catch {
      return redirectHtml('/?google=sign-in-failed', [clearCookie]);
    }
  }

  // Public image delivery & leaderboard
  if ((method === 'GET' || method === 'HEAD') && (pathname.startsWith('/api/images/food-assets/') || pathname.startsWith('/api/images/preview/'))) {
    let access: ImageRequestAccess | undefined;
    // Versioned routes never grant access to a master or private photo.
    if (pathname.startsWith('/api/images/preview/')) return handleImageDelivery(request, env, url);
    const profile = await getSessionContributor(request, env);
    if (isOwnerSession(profile)) access = { role: 'admin' };
    else if (profile?.accessStatus === 'active') access = { role: 'contributor', profile };
    return await handleImageDelivery(request, env, url, access);
  }

  if (pathname === '/api/contributors/leaderboard' && method === 'GET') {
    const [contributors, catalog] = await Promise.all([
      listContributors(env),
      listAssets(env.DB),
    ]);
    return json(buildMonthlyContributorLeaderboard(contributors, catalog), 200, {
      'Cache-Control': 'public, max-age=30, s-maxage=60',
    });
  }

  // Public catalog read (approved assets for visitors; own pending + approved for signed-in users)
  if (pathname === '/api/images/catalog/match' && method === 'POST') {
    let body: { items?: unknown } | null = null;
    try {
      const bytes = await readLimited(request.body, 32 * 1024);
      body = JSON.parse(Buffer.from(bytes).toString('utf8')) as { items?: unknown };
    } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      return json({ error: 'Send a valid menu image match request.' }, 400);
    }
    const validItem = (item: unknown): item is MenuImageMatchInput => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const candidate = item as Record<string, unknown>;
      return typeof candidate.id === 'string' && candidate.id.length > 0 && candidate.id.length <= 128 &&
        typeof candidate.name === 'string' && candidate.name.trim().length > 0 && candidate.name.length <= 160 &&
        typeof candidate.isVeg === 'boolean';
    };
    if (!Array.isArray(body?.items) || !body.items.length || body.items.length > 100 || !body.items.every(validItem)) {
      return json({ error: 'Supply 1–100 menu items with an id, name and vegetarian status.' }, 400);
    }
    const items = body.items as MenuImageMatchInput[];
    const matches = await matchMenuLibraryImages(env.DB, items);
    return json({ matches }, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=300' });
  }

  if (pathname === '/api/images/catalog' && method === 'GET') {
    // Opt-in projection for the native menu picker. Never include contributor
    // metadata, storage keys, session details or subscription credentials.
    if (url.searchParams.get('view') === 'menu') {
      const search = (url.searchParams.get('search') || '').trim().slice(0, 120).toLowerCase();
      const assetId = url.searchParams.get('assetId') || '';
      if (assetId && !/^[A-Za-z0-9_-]{1,200}$/.test(assetId)) return json({error:'Invalid photo ID.'},400);
      const assets = await menuPhotos(env.DB, search, assetId);
      const publicAssets = assets.map((asset) => ({
        dishName: asset.dishName,
        universalName: asset.universalName,
        publicUrl: asset.preview480Key ? versionPath(asset as unknown as DashboardAsset) : asset.publicUrl,
        approvalStatus: asset.approvalStatus,
        visibility: asset.visibility,
        licenseType: asset.licenseType,
      }));
      return json({ assets: publicAssets, count: publicAssets.length }, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=1800, stale-while-revalidate=86400' });
    }
    if (url.searchParams.get('view') === 'gallery') {
      const [targets, approved] = await Promise.all([
        readKvJson<DatasetTargetItem[]>(env, TARGETS_KV_KEY, []),
        listAssetsByStatus(env.DB, 'approved'),
      ]);
      const index = indexInventoryAssets(approved.filter(isPublicImage), targets);
      const matched = new Set(inventoryRows(targets.map(t => {
        const asset = index.find(t);
        return { name: t.name, region: t.region, status: asset ? 'approved' : 'missing', id: asset?.id };
      })).map(row => row.id));
      const assets = distinctGallery(approved.filter(a => matched.has(a.id))).map(asset => ({
        ...asset, publicUrl: asset.preview480Key ? versionPath(asset) : asset.publicUrl,
      }));
      return json({ assets, count: assets.length }, 200, { 'Cache-Control': 'private, no-store' });
    }
    let readAccess: ImageRequestAccess | undefined;
    const profile = await getSessionContributor(request, env);
    if (isOwnerSession(profile)) readAccess = { role: 'admin' };
    else if (profile?.accessStatus === 'active') readAccess = { role: 'contributor', profile };
    const status = url.searchParams.get('status') as AssetApprovalStatus | null;
    const category = url.searchParams.get('category');
    const search = (url.searchParams.get('search') || '').trim().toLowerCase();
    const knownStatuses: AssetApprovalStatus[] = ['pending_review', 'approved', 'rejected', 'revoked'];
    const all = status && knownStatuses.includes(status)
      ? await listAssetsByStatus(env.DB, status)
      : await listAssets(env.DB);
    const filtered = all.filter((asset) => {
      if (!canReadImage(asset, readAccess)) return false;
      if (status && asset.approvalStatus !== status) return false;
      if (category && !asset.tags?.includes(category)) return false;
      if (search && !asset.dishName?.toLowerCase().includes(search) && !asset.universalName?.toLowerCase().includes(search)) return false;
      return true;
    });
    const visible = status === 'approved' ? uniqueAssetsByDish(filtered) : filtered;
    const responseAssets = visible.map((asset) => ({
      ...asset,
      publicUrl: asset.preview480Key && isPublicImage(asset) ? versionPath(asset) : asset.publicUrl,
    }));
    return json({ assets: responseAssets, count: responseAssets.length }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/webhooks/razorpay' && method !== 'POST') {
    return json({ error: 'Razorpay webhooks accept POST requests only.' }, 405, { Allow: 'POST' });
  }

  // Razorpay webhooks authenticate with their HMAC signature, not a browser session.
  // All other remaining /api/* routes require a signed-in dashboard identity.
  const isRazorpayWebhook = pathname === '/api/webhooks/razorpay' && method === 'POST';
  const accessOrResponse = isRazorpayWebhook ? undefined : await resolveAccess(request, env);
  if (accessOrResponse instanceof Response) return accessOrResponse;
  const access = accessOrResponse ?? { role: 'admin' as const };

  // Include first-time applicants before they have permission to submit.
  if (pathname === '/api/admin/contributors' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const allContributors = await listContributors(env);
    const contributionCounts = await contributionStats(env.DB, allContributors);
    const actualContributors = allContributors
      .map(c => ({ ...publicContributor(c), ...contributionCounts.get(c.id), role: isLibraryOwner(c) ? 'owner' : 'contributor' }))
      .filter(c => c.contributionCount > 0 || (c.provider === 'github' && c.role !== 'owner'))
      .sort((a, b) => Number(b.accessStatus === 'pending') - Number(a.accessStatus === 'pending') || (b.lastSubmissionAt ?? '').localeCompare(a.lastSubmissionAt ?? '') || a.id.localeCompare(b.id));
    return json({ contributors: actualContributors }, 200, { 'Cache-Control': 'private, no-store' });
  }
  const contributorAccessMatch = /^\/api\/admin\/contributors\/([^/]+)\/access$/u.exec(pathname);
  if (contributorAccessMatch && method === 'PATCH') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const body = (await request.json().catch(() => ({}))) as { status?: ContributorAccessStatus };
    if (!body.status || !['active', 'blocked'].includes(body.status)) {
      return json({ error: 'Access status must be active or blocked.' }, 400);
    }
    const target = await mutateKvJson<StoredContributorProfile[], { ownerManaged: true } | { contributor: StoredContributorProfile } | undefined>(env.DB, CONTRIBUTORS_KV_KEY, [], (all) => {
      const index = all.findIndex((profile) => profile.id === decodeURIComponent(contributorAccessMatch[1]));
      if (index < 0) return { value: all, result: undefined };
      const current = all[index];
      if (isLibraryOwner(current)) {
        return { value: all, result: { ownerManaged: true as const } };
      }
      const updated = { ...current, accessStatus: body.status!, ownerApproved: body.status === 'active', updatedAt: new Date().toISOString() };
      const next = [...all];
      next[index] = updated;
      return { value: next, result: { contributor: updated } };
    });
    if (!target) return json({ error: 'Contributor profile not found.' }, 404);
    if ('ownerManaged' in target) return json({ error: 'Owner access is managed through the dashboard configuration.' }, 403);
    return json({ contributor: publicContributor(target.contributor) });
  }

  // Canonical dishes
  if (pathname === '/api/canonical-dishes' && method === 'GET') {
    return json({ dishes: CANONICAL_DISHES });
  }

  // A fixed gray control lets the operator verify actual overlay pixels without publishing a dish.
  if (pathname === '/api/admin/preview-rollout/watermark' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const gray = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAeAAAACgCAMAAADjJU9/AAAAA1BMVEWAgICQdD0xAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAYklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAoJsBLK8AATkhr/cAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    try {
      const { preview } = await requestImageProcessing(env, gray.buffer, true);
      return new Response(preview.bytes, { headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'private, no-store' } });
    } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  if (pathname === '/api/admin/preview-rollout/check' && method === 'POST') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const body = await request.json<{ ids?: unknown[] }>().catch(() => null);
    if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 12 ||
        body.ids.some((id) => typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id))) {
      return json({ error: 'Provide 1–12 image IDs.' }, 400);
    }
    const missing: string[] = [];
    for (const id of new Set(body.ids as string[])) {
      const asset = await assetById(env.DB, id);
      if (asset?.approvalStatus !== 'approved') continue;
      if (!asset.preview480Key || !await previewExists(env.FOOD_ASSETS, asset.preview480Key)) {
        missing.push(id);
      } else {
        await recordPreviewCheck(env.DB, id, asset.preview480Key);
      }
    }
    return json({ missing }, missing.length ? 409 : 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/admin/preview-rollout' && (method === 'GET' || method === 'PUT')) {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    if (method === 'PUT') {
      const body = await request.json<{ mode?: unknown }>().catch(() => null);
      if (body?.mode !== 'legacy' && body?.mode !== 'prebuilt') {
        return json({ error: 'Select legacy or prebuilt delivery.' }, 400);
      }
      if (!await setDeliveryMode(env.DB, body.mode === 'prebuilt')) {
        return json({ error: 'Approved assets are missing prebuilt previews or recent R2 checks.' }, 409);
      }
    }
    return json({
      mode: await isPrebuiltOnly(env.DB) ? 'prebuilt' : 'legacy',
      approvedMissingMetadata: await approvedMissingMetadata(env.DB),
      processorConfigured: typeof env.IMAGES?.input === 'function' && typeof env.IMAGES?.info === 'function',
    }, 200, { 'Cache-Control': 'private, no-store' });
  }

  const backfill = /^\/api\/images\/collection\/([^/]+)\/preview$/u.exec(pathname);
  if (backfill && (method === 'POST' || method === 'HEAD')) {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const assetId = decodeURIComponent(backfill[1]);
    const asset = await assetById(env.DB, assetId);
    if (!asset) return json({ error: 'Image not found in catalog.' }, 404);
    const destination = smileyPreviewKey(asset.id);
    const upgrade = url.searchParams.get('badge') === 'smiley' && asset.preview480Key !== destination;
    if (upgrade && !isPublicImage(asset)) return json({ error: 'Only public approved previews can be refreshed.' }, 409);
    const ready = !upgrade && await previewExists(env.FOOD_ASSETS, asset.preview480Key);
    if (method === 'HEAD') return new Response(null, { status: ready ? 204 : 404,
      headers: { 'Cache-Control': 'private, no-store' } });
    if (ready) {
      return json({ id: asset.id, status: 'already-ready' });
    }
    const object = await env.FOOD_ASSETS.get(asset.storageKey);
    if (!object) return json({ error: 'Source image not found.' }, 404);
    try {
      const bytes = await readLimited(object.body, MAX_UPLOAD_BYTES);
      const { preview } = await requestImageProcessing(env, bytes, true);
      await env.FOOD_ASSETS.put(destination, preview.bytes, { httpMetadata: { contentType: 'image/webp' } });
      if (!await setAssetPreview(env.DB, asset.id, asset.storageKey, destination, preview.bytes.length, asset.updatedAt,
        upgrade && asset.preview480Key ? previewVersion(asset) : asset.previousBadgeVersion)) {
        const current = await assetById(env.DB, asset.id);
        // A concurrent backfill may already have stored this deterministic key.
        // Do not delete it when the winning request now references that object.
        if (current?.preview480Key !== destination) await env.FOOD_ASSETS.delete(destination);
        return json({ error: 'Source image changed. Retry preview generation.' }, 409);
      }
      await purgePreviewCache(ctx, asset);
      // Retire only our known old preview after the replacement is committed.
      if (upgrade && asset.preview480Key === `food-assets/${asset.id}/v1/preview-480.webp`
          && asset.preview480Key !== asset.storageKey) {
        await env.FOOD_ASSETS.delete(asset.preview480Key);
      }
      return json({ id: asset.id, status: 'ready' });
    } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  const deleteCatalogMatch = /^\/api\/images\/collection\/([^/]+)$/u.exec(pathname);
  if (deleteCatalogMatch && method === 'DELETE') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(deleteCatalogMatch[1]);
    const removed = await claimAssetDeletion(env.DB, id);
    if (!removed) return json({ error: 'Image not found in catalog.' }, 404);
    await purgePreviewCache(ctx, removed);
    await finishAssetDeletion(env.DB, env.FOOD_ASSETS, removed);
    return json({ success: true });
  }

  // Review queue
  if (pathname === '/api/images/review-queue' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const pending = await listAssetsByStatus(env.DB, 'pending_review');
    return json({ pending, count: pending.length }, 200, { 'Cache-Control': 'private, no-store' });
  }

  const reviewDecisionMatch = /^\/api\/images\/review-queue\/([^/]+)\/decision$/u.exec(pathname);
  if (reviewDecisionMatch && method === 'POST') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(reviewDecisionMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { decision?: string; rejectionReason?: string };
    if (body.decision !== 'approve' && body.decision !== 'reject') {
      return json({ error: 'Decision must be "approve" or "reject".' }, 400);
    }
    const rejectionReason = String(body.rejectionReason || '').trim();
    if (body.decision === 'reject' && !rejectionReason) {
      return json({ error: 'A rejection reason is required.' }, 400);
    }
    if (rejectionReason.length > 500) return json({ error: 'Rejection reason must be 500 characters or fewer.' }, 400);
    const change = await changeAssetStatus(env.DB, id, body.decision === 'approve' ? 'approved' : 'rejected',
      body.decision === 'reject' ? rejectionReason : undefined, undefined, undefined, 'pending_review');
    if (!change) return json({ error: 'This submission has already been reviewed or is no longer available. Refresh the review queue.' }, 409);
    const asset = change.current;
    await purgePreviewCache(ctx, change.previous);
    if (body.decision === 'reject') {
      try {
        if (asset.visibility === 'private' && asset.contributorId?.startsWith('google_')) {
          await releaseCustomerDishClaim(env.DB, asset.contributorId, asset.universalName, asset.id);
        } else {
          await releaseDishClaim(env.DB, asset.universalName, asset.id);
        }
      } catch (error) {
        console.error('Rejected dish claim will be recovered on its next submission:', error);
      }
    }
    return json({
      success: true,
      asset: asset.preview480Key && isPublicImage(asset) ? { ...asset, publicUrl: versionPath(asset) } : asset,
      message: body.decision === 'approve' ? 'Approved and committed to live database.' : 'Submission rejected.',
    });
  }

  const catalogStatusMatch = /^\/api\/images\/catalog\/([^/]+)\/status$/u.exec(pathname);
  if (catalogStatusMatch && method === 'PATCH') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const id = decodeURIComponent(catalogStatusMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { status?: AssetApprovalStatus; reason?: string; visibility?: 'public' | 'private' };
    if (!body.status || !['approved', 'pending_review', 'rejected', 'revoked'].includes(body.status)) {
      return json({ error: 'Invalid approval status provided.' }, 400);
    }
    if (body.visibility !== undefined && body.visibility !== 'public' && body.visibility !== 'private') {
      return json({ error: 'Invalid visibility provided.' }, 400);
    }
    const reason = String(body.reason || '').trim();
    if (body.status === 'rejected' && !reason) return json({ error: 'A rejection reason is required.' }, 400);
    if (reason.length > 500) return json({ error: 'Reason must be 500 characters or fewer.' }, 400);
    const change = await changeAssetStatus(env.DB, id, body.status, reason || undefined, body.visibility);
    if (!change) return json({ error: 'Asset not found or its prebuilt preview is missing.' }, 409);
    const asset = change.current;
    await purgePreviewCache(ctx, change.previous);
    if (body.status === 'rejected') {
      try {
        if (asset.visibility === 'private' && asset.contributorId?.startsWith('google_')) {
          await releaseCustomerDishClaim(env.DB, asset.contributorId, asset.universalName, asset.id);
        } else {
          await releaseDishClaim(env.DB, asset.universalName, asset.id);
        }
      } catch (error) {
        console.error('Rejected dish claim will be recovered on its next submission:', error);
      }
    }
    return json({ asset });
  }

  // Upload & ML inspect
  if (pathname === '/api/ml/inspect' && method === 'POST') {
    const form = await request.formData();
    const file = form.get('image');
    if (!(file instanceof File)) return json({ error: 'No image file provided.' }, 400);
    if (file.size > PHOTO_LIMIT_BYTES) return json({ error: PHOTO_LIMIT_MESSAGE }, 413);
    const bytes = await file.arrayBuffer();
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

  if (method === 'POST' && (pathname === '/api/images/upload' || pathname === '/api/images/process-url')) {
    let customerSubscription: AcropinSubscriptionRow | null = null;
    let customerUsageReserved = false;
    let customerUsageCommitted = false;
    try {
      if (access.role === 'contributor' && access.profile.id.startsWith('google_')) {
        if (env.RESTRO_ORIGIN || env.STANDALONE_CUSTOMER_UPLOADS !== 'true') {
          return json({ error: 'Select a verified restaurant in Dish Photos.' }, 403);
        }
        customerSubscription = await latestOwnerSubscription(env.DB, access.profile.id, getRazorpayMode(env));
        if (!subscriptionIsActive(customerSubscription)) {
          return json({ error: 'An active Acropin subscription is required before uploading custom restaurant images.', code: 'SUBSCRIPTION_REQUIRED' }, 402);
        }
      }
      const remote = pathname.endsWith('/process-url');
      const limit = remote ? 64 * 1024 : PHOTO_LIMIT_BYTES + 64 * 1024;
      const length = Number(request.headers.get('Content-Length'));
      if (length > limit) return json({ error: PHOTO_LIMIT_MESSAGE }, 413);
      // Cloudflare supplies the framing length. Avoid buffering a second copy of large multipart bodies.
      const payload = length > 0 ? request : new Response(await readLimited(request.body, limit), { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } });
      let body: Record<string, unknown>;
      try {
        body = remote ? await payload.json() as Record<string, unknown> : Object.fromEntries(await payload.formData());
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SyntaxError();
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error;
        return json({ error: remote ? 'Invalid image URL submission.' : 'Could not read the upload. Select your photo again.' }, 400);
      }
      const submittedName = body.dishName ?? body.dishTitle;
      const nameError = dishNameError(submittedName);
      if (nameError) return json({ error: nameError }, 400);
      const dishTitle = String(submittedName).trim();
      const rawUrl = String(body.imageUrl || '').trim();
      const file = body.image;
      if (!remote && file instanceof File && file.size > PHOTO_LIMIT_BYTES) return json({ error: PHOTO_LIMIT_MESSAGE }, 413);
      if (!remote && (!(file instanceof File) || !file.size)) {
        return json({ error: 'Choose a non-empty image.' }, 400);
      }
      const isCustomerPrivateUpload = access.role === 'contributor' &&
        access.profile.id.startsWith('google_') && String(body.allowPublicUse) !== 'true';
      const requestedLicense = String(body.licenseType || '').trim();
      const license = requestedLicense === 'CC0-1.0' ? 'CC0' : requestedLicense;
      const sharedLicenses = ['CC0', 'CC-BY-4.0'];
      const customerLicenses = [...sharedLicenses, 'CUSTOMER_PRIVATE'];
      if (!(isCustomerPrivateUpload ? customerLicenses : sharedLicenses).includes(license) ||
          (license === 'CUSTOMER_PRIVATE' && !isCustomerPrivateUpload)) {
        return json({
          error: isCustomerPrivateUpload
            ? 'Choose Customer-owned Private, CC0 or CC-BY-4.0.'
            : 'Choose CC0 or CC-BY-4.0 for images submitted to the shared library.',
        }, 400);
      }
      const rightsAttested = String(body.rightsAttested || '').toLowerCase() === 'true';
      if (!rightsAttested) {
        return json({
          error: isCustomerPrivateUpload
            ? 'Confirm that you own this image or have permission for Acropin to process and display it privately.'
            : 'Confirm that you created this image or have permission to redistribute it under the selected license.',
        }, 400);
      }
      const requiredAttribution = String(body.requiredAttribution || '').trim();
      if (license === 'CC-BY-4.0' && !requiredAttribution) {
        return json({ error: 'Attribution is required for CC-BY-4.0 contributions.' }, 400);
      }
      if (requiredAttribution.length > 1000) return json({ error: 'Attribution must be 1,000 characters or fewer.' }, 400);

      // Reserve the paid monthly allowance before any remote download or image
      // processing work. Invalid/duplicate/storage-failed submissions are
      // refunded in the outer finally block below.
      if (customerSubscription) {
        if (!await reserveCustomerUsage(env.DB, customerSubscription, 'image-upload')) {
          return json({
            error: 'Your monthly custom-image upload allowance is used up. It resets with your next billing cycle.',
            code: 'IMAGE_UPLOAD_QUOTA_REACHED',
          }, 429);
        }
        customerUsageReserved = true;
      }

      const raw = remote ? await downloadDashboardImage(rawUrl) : await (file as File).arrayBuffer();
      const { master, preview, cleanExif } = await requestImageProcessing(env, raw);
      if (!master) throw new ImageInputError('Image processor did not return a master.', 502);
      const sha256Hash = createHash('sha256').update(master.bytes).digest('hex');
      const assetId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const storageKey = `food-assets/${assetId}/v1/master.webp`;
      const preview480Key = smileyPreviewKey(assetId);
      const match = matchCanonicalDish(dishTitle);
      const now = new Date().toISOString();
      const naming = toUniversalFoodName(dishTitle);
      const contributor = access.role === 'contributor' ? access.profile : undefined;
      const visibility = contributor?.id.startsWith('google_')
        ? String(body.allowPublicUse) === 'true' ? 'public' : 'private'
        : String(body.allowPublicUse) === 'false' ? 'private' : 'public';
      const approvalStatus = access.role === 'admin' && String(body.submitDirect ?? body.autoApprove) === 'true'
        ? 'approved' : 'pending_review';
      const record: ImageAsset & { visibility: 'public' | 'private' } = {
        id: assetId, canonicalDishId: match.canonicalDish?.id, storageKey, preview480Key,
        publicUrl: `/api/images/${storageKey}`,
        width: master.width, height: master.height, format: 'webp', byteSize: master.bytes.length,
        originalByteSize: raw.byteLength, preview480ByteSize: preview.bytes.length,
        sha256Hash, encodingResult: 'optimized-webp', sourceProvider: remote ? 'cloudflare-url' : 'cloudflare-upload',
        sourceUrl: remote ? rawUrl : undefined,
        licenseType: license as LicenseType, licenseEvidence: String(body.licenseEvidence || ''),
        requiredAttribution: requiredAttribution || undefined,
        rightsAttested, rightsAttestedAt: now, processingVersion: 'v3-on-demand', processingQuality: master.quality,
        focalPoint: { x: 0.5, y: 0.5 }, approvalStatus, visibility,
        tags: [String(body.category || match.canonicalDish?.category || 'Uncategorized'),
          String(body.dietary || match.canonicalDish?.dietary || 'veg')],
        proposeDish: visibility === 'public' && String(body.proposeDish) === 'true',
        dishName: dishTitle, universalName: naming.universalName, filename: naming.filename,
        contributorId: contributor?.id, contributorGitHub: contributor?.login || String(body.contributorGitHub || 'owner'),
        acropinMetadata: { publisher: 'acropin', universalName: naming.universalName, cleanExif,
          schemaVersion: '1.0', variantsAvailable: ['480'], license,
          contributorGitHub: contributor?.login, rightsAttested, mlVerified: false, timestamp: now },
        createdAt: now, updatedAt: now,
      };
      if (await env.DB.prepare('SELECT id FROM dashboard_assets WHERE hash_claim = ?').bind(sha256Hash).first()) {
        return json({ error: 'This image has already been uploaded.' }, 409);
      }
      if (!naming.universalName || !/^[a-z0-9_-]{1,100}$/u.test(naming.universalName)) {
        return json({ error: 'Dish name must produce a valid library identity.' }, 400);
      }
      const subject = access.role === 'contributor' ? 'contributor:' + access.profile.id : 'dashboard-owner';
      const customerPrivateOwner = isCustomerPrivateUpload && contributor ? contributor.id : null;
      const claimForDish = () => customerPrivateOwner
        ? claimCustomerDish(env.DB, customerPrivateOwner, naming.universalName, assetId)
        : claimDish(env.DB, naming.universalName, assetId);
      const commitDishReservation = () => customerPrivateOwner
        ? commitCustomerDishClaim(env.DB, customerPrivateOwner, naming.universalName, assetId)
        : commitDishClaim(env.DB, naming.universalName, assetId);
      const releaseDishReservation = () => customerPrivateOwner
        ? releaseCustomerDishClaim(env.DB, customerPrivateOwner, naming.universalName, assetId)
        : releaseDishClaim(env.DB, naming.universalName, assetId);
      if (!await claimForDish()) {
        return json({ error: 'An image for this dish is already pending or approved in this library or your restaurant account.' }, 409);
      }
      let reservationDay: string | null;
      try {
        reservationDay = await reserveUpload(env.DB, subject, contributorDailyLimit(env));
      } catch (error) {
        await releaseDishReservation().catch(() => false);
        throw error;
      }
      if (!reservationDay) {
        await releaseDishReservation();
        return json({ error: 'Daily image upload limit reached.' }, 429);
      }
      try {
        const options = { httpMetadata: { contentType: 'image/webp' } };
        const writes = await Promise.allSettled([
          env.FOOD_ASSETS.put(storageKey, master.bytes, options),
          env.FOOD_ASSETS.put(preview480Key, preview.bytes, options),
        ]);
        if (writes.some(write => write.status === 'rejected')) {
          throw new ImageInputError('Photo storage failed. Please try again.', 503);
        }
        if (!await saveAsset(env.DB, record)) {
          throw new ImageInputError('This image has already been uploaded.', 409);
        }
        customerUsageCommitted = true;
      } catch (error) {
        let persisted: ImageAsset | undefined;
        let lookupFailed = false;
        try { persisted = await assetById(env.DB, assetId); } catch { lookupFailed = true; }
        if (persisted) {
          // D1 confirms that the image exists despite the failed response path.
          // Keep the customer quota charged rather than refunding a persisted upload.
          customerUsageCommitted = true;
          await commitDishReservation().catch((cleanupError) => {
            console.error('Could not finalize dish claim after a committed upload:', cleanupError);
          });
        } else if (!lookupFailed) {
          const cleanup = await Promise.allSettled([
            env.FOOD_ASSETS.delete(storageKey),
            env.FOOD_ASSETS.delete(preview480Key),
            releaseUploadReservation(env.DB, subject, reservationDay),
            releaseDishReservation(),
          ]);
          for (const result of cleanup) if (result.status === 'rejected') {
            console.error('Upload compensation failed:', result.reason);
          }
        } else {
          // D1 could not confirm whether the asset row committed. Keep the
          // reservation to avoid giving a free upload if the write succeeded.
          customerUsageCommitted = true;
          console.error('Upload persistence is uncertain; storage and quota reservation were retained for safety.');
        }
        throw error;
      }
      await commitDishReservation().catch((error) => {
        // The persisted dashboard_assets row also protects this slug if the lease cannot be finalized.
        console.error('Could not finalize dish claim:', error);
      });
      return json({ success: true, asset: record });
    } catch (error) {
      if (error instanceof ImageInputError) return json({ error: error.message }, error.status);
      throw error;
    } finally {
      if (customerUsageReserved && !customerUsageCommitted && customerSubscription) {
        await releaseCustomerImageUpload(env.DB, customerSubscription).catch((error) => {
          console.error('Could not refund failed customer image upload quota:', error);
        });
      }
    }
  }

  // Dataset targets & menu tasks
  if (pathname === '/api/dataset/targets' && method === 'GET') {
    const [targets, approvedAssets, pendingAssets] = await Promise.all([
      readKvJson<DatasetTargetItem[]>(env, TARGETS_KV_KEY, []),
      listAssetsByStatus(env.DB, 'approved'),
      listAssetsByStatus(env.DB, 'pending_review'),
    ]);
    const approvedIndex = indexInventoryAssets(approvedAssets.filter(isPublicImage), targets);
    const visiblePending = pendingAssets.filter(asset => asset.visibility !== 'private' && canReadImage(asset, access));
    // Show that another contributor has claimed the dish, without exposing their submission.
    const pendingIndex = indexInventoryAssets(pendingAssets.filter(a => a.visibility !== 'private'), targets);
    const makeRow = (t: DatasetTargetItem, approved?: DashboardAsset, pending?: DashboardAsset) => {
      const sourceAsset = approved ?? (pending && canReadImage(pending, access) ? pending : undefined);
      const asset = sourceAsset ? {
        ...sourceAsset,
        publicUrl: sourceAsset.preview480Key && isPublicImage(sourceAsset) ? versionPath(sourceAsset) : sourceAsset.publicUrl,
      } : undefined;
      const status = approved ? 'approved' : pending ? 'pending_review' : 'missing';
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
    };
    const rows = inventoryRows(targets.map((target) => {
      const approved = approvedIndex.find(target);
      return makeRow(target, approved, approved ? undefined : pendingIndex.find(target));
    }));
    const completedCount = rows.filter((r) => r.status === 'approved').length;
    const pendingCount = rows.filter((r) => r.status === 'pending_review').length;
    const missingCount = rows.filter((r) => r.status === 'missing').length;
    const totalTargetDishes = rows.length;
    const coveragePercent = totalTargetDishes > 0 ? Math.round(completedCount * 1000 / totalTargetDishes) / 10 : 0;
    return json({
      rows: priorityFirst(rows),
      total: totalTargetDishes,
      totalTargetDishes,
      completedCount,
      pendingCount,
      missingCount,
      coveragePercent,
      approvedImages: completedCount,
      pendingImages: visiblePending.length,
    }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/menu-tasks' && method === 'GET') {
    const targets = await readKvJson<DatasetTargetItem[]>(env, TARGETS_KV_KEY, []);
    return json({ tasks: targets, count: targets.length });
  }

  if (pathname === '/api/dataset/targets/import' && method === 'POST') {
    if (access.role !== 'admin') return json({ error: 'Owner access required.' }, 403);
    const body = (await request.json().catch(() => ({}))) as { rawText?: string; csvText?: string; queueAction?: string };
    const inputText = typeof body.rawText === 'string' ? body.rawText : typeof body.csvText === 'string' ? body.csvText : '';
    if (body.queueAction !== undefined) {
      if (body.queueAction !== 'prepend' && body.queueAction !== 'clear') return json({ error: 'Unknown priority action.' }, 400);
      let incoming;
      try {
        incoming = priorityItems(inputText, body.queueAction);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'Invalid list.' }, 400);
      }
      const saved = await mutateKvJson(env.DB, TARGETS_KV_KEY, [] as DatasetTargetItem[],
        current => updateQueue(current, incoming));
      return json({ success: true, ...saved });
    }
    let imported;
    try {
      imported = parseDatasetTargetImport(inputText);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Invalid CSV/spreadsheet data.' }, 400);
    }
    const importedResult = await mutateKvJson<DatasetTargetItem[], { addedCount: number; total: number }>(env.DB, TARGETS_KV_KEY, [], (existing) => {
      const merged = [...existing];
      const seenSlugs = new Set(existing.map(item => inventoryKey(item.universalSlug)));
      const seenNames = new Set(existing.map(item => inventoryKey(item.name)));
      let addedCount = 0;
      for (const row of imported) {
        const slug = toUniversalFoodName(row.name).universalName;
        if (!slug || seenSlugs.has(slug) || seenNames.has(inventoryKey(row.name))) continue;
        seenNames.add(inventoryKey(row.name));
        seenSlugs.add(slug);
        addedCount += 1;
        merged.push({
          id: crypto.randomUUID(),
          name: row.name,
          universalSlug: slug,
          region: row.region,
          category: row.category,
          dietary: row.dietary,
          sourceIds: row.sourceId ? [row.sourceId] : undefined,
          notes: row.notes,
          createdAt: new Date().toISOString(),
        });
      }
      return { value: merged, result: { addedCount, total: merged.length } };
    });
    return json({ success: true, importedCount: imported.length, ...importedResult });
  }

  if (pathname === '/api/dataset/targets/add' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { name?: string; category?: string; dietary?: DatasetTargetDietary };
    const name = (body.name || '').trim();
    if (!name) return json({ error: 'Dish name is required.' }, 400);
    const universalSlug = toUniversalFoodName(name).universalName;
    if (!universalSlug) return json({ error: 'Dish name must produce a valid inventory identity.' }, 400);
    const created: DatasetTargetItem = {
      id: crypto.randomUUID(),
      name,
      universalSlug,
      category: body.category || 'Uncategorized',
      dietary: body.dietary || 'unknown',
      createdAt: new Date().toISOString(),
    };
    const target = await mutateKvJson<DatasetTargetItem[], { target: DatasetTargetItem; created: boolean }>(env.DB, TARGETS_KV_KEY, [], (existing) => {
      const duplicate = existing.find(item => inventoryKey(item.universalSlug) === universalSlug || inventoryKey(item.name) === inventoryKey(name));
      if (duplicate) return { value: existing, result: { target: duplicate, created: false } };
      return { value: [...existing, created], result: { target: created, created: true } };
    });
    if (!target.created) return json({ error: 'This dish already exists in the inventory.', target: target.target }, 409);
    return json({ success: true, target: target.target });
  }

  const deleteTargetMatch = /^\/api\/dataset\/targets\/([^/]+)$/u.exec(pathname);
  if (deleteTargetMatch && method === 'DELETE') {
    const id = decodeURIComponent(deleteTargetMatch[1]);
    await mutateKvJson<DatasetTargetItem[], void>(env.DB, TARGETS_KV_KEY, [], (existing) => ({
      value: existing.filter((target) => target.id !== id),
      result: undefined,
    }));
    return json({ success: true });
  }

  if (pathname === '/api/dataset/export-csv' && method === 'GET') {
    const catalog = await listAssets(env.DB);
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

  // Compare the original JSON in the same statement that checks the new
  // assignments. A concurrent write to another venue cannot be silently lost.
  const saveRestaurants = async (list: OwnedRestaurantMenu[], previous: string | null, images: Set<string>) => {
    const now = new Date().toISOString();
    const next = JSON.stringify(list);
    if (previous === null) {
      const result = await env.DB.prepare('INSERT OR IGNORE INTO app_kv VALUES (?, ?, ?)').bind(RESTAURANTS_KV_KEY, next, now).run();
      return result.meta.changes === 1;
    }
    const result = await env.DB.prepare(`UPDATE app_kv SET value_json = ?, updated_at = ?
      WHERE key = ? AND value_json = ? AND NOT EXISTS (
        SELECT 1 FROM json_each(?) selected WHERE NOT EXISTS (
          SELECT 1 FROM dashboard_assets a WHERE a.id = selected.value AND a.deleting = 0
            AND a.status = 'approved' AND coalesce(a.visibility, 'public') = 'public'
        )
      )`).bind(next, now, RESTAURANTS_KV_KEY, previous, JSON.stringify([...images])).run();
    return result.meta.changes === 1;
  };
  const loadRestaurants = async () => {
    const record = await env.DB.prepare('SELECT value_json FROM app_kv WHERE key = ?').bind(RESTAURANTS_KV_KEY)
      .first<{ value_json: string }>();
    const previous = record?.value_json ?? null;
    const list = (previous === null ? [] : JSON.parse(previous)) as OwnedRestaurantMenu[];
    if (!Array.isArray(list)) throw new Error('Invalid restaurant catalog.');
    return { previous, list };
  };
  const conflict = () => json({ error: 'The menu or selected image changed. Reload and try again.' }, 409);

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
    const { previous, list } = await loadRestaurants();
    list.unshift(created);
    if (!await saveRestaurants(list, previous, new Set())) return conflict();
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
    const id = decodeURIComponent(previewMatch[1]);
    const list = await readKvJson<OwnedRestaurantMenu[]>(env, RESTAURANTS_KV_KEY, []);
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    if (!tenant) return json({ error: 'Restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    const body = (await request.json().catch(() => ({}))) as { menuJson?: unknown };
    let rawItems;
    try { rawItems = normalizeMenuInput(body.menuJson); }
    catch (error) { return json({ error: error instanceof Error ? error.message : 'Invalid menu.' }, 400); }
    if (!rawItems.length || rawItems.length > 250) return json({ error: 'Import 1 to 250 items at once.' }, 400);
    const byDish = new Map<string, ImageAsset>();
    const byId = new Map<string, ImageAsset>();
    for (const asset of await listAssets(env.DB)) {
      if (!isPublicImage(asset)) continue;
      byId.set(asset.id, asset);
      if (asset.canonicalDishId && !byDish.has(asset.canonicalDishId)) byDish.set(asset.canonicalDishId, asset);
    }
    const dishKey = (item: { name: string; category: string }) => JSON.stringify([item.name.toLowerCase(), item.category]);
    const currentById = new Map(tenant.items.map((item) => [item.id, item]));
    const currentByName = new Map(tenant.items.map((item) => [dishKey(item), item]));
    const items: ImportPreviewItem[] = rawItems.map((entry) => {
      const existing = entry.id ? currentById.get(entry.id) : currentByName.get(dishKey(entry));
      const assignment = existing?.imageAssignment;
      const retain = Boolean(assignment?.isLocked || assignment?.imageAssetId || existing?.resolvedImageUrl);
      const matched = matchCanonicalDish(entry.name);
      const proposedAsset = retain ? byId.get(assignment?.imageAssetId ?? '') :
        matched.canonicalDish && matched.confidence >= 0.85 && !matched.requiresReview
          ? byDish.get(matched.canonicalDish.id) : undefined;
      return {
        ...entry,
        id: existing?.id || entry.id || crypto.randomUUID(),
        description: entry.description || '',
        status: retain ? 'preserved_existing' : proposedAsset ? 'new_assignment' : matched.canonicalDish ? 'needs_review' : 'no_image_match',
        existingAssetId: assignment?.imageAssetId,
        canonicalMatch: matched.canonicalDish
          ? {
              dishId: matched.canonicalDish.id,
              dishName: matched.canonicalDish.canonicalName,
              confidence: matched.confidence,
              matchType: matched.matchType,
            }
          : undefined,
        proposedAsset,
        isLocked: assignment?.isLocked ?? false,
      };
    });
    return json({ items, summary: { totalProcessed: items.length, automaticallyAssigned: items.filter((i) => i.status === 'new_assignment').length, preservedExisting: items.filter((i) => i.status === 'preserved_existing').length, needsReview: items.filter((i) => i.status === 'needs_review').length } });
  }

  const commitMatch = /^\/api\/restaurants\/([^/]+)\/import-commit$/u.exec(pathname);
  if (commitMatch && method === 'POST') {
    const id = decodeURIComponent(commitMatch[1]);
    const body = (await request.json().catch(() => ({}))) as { previewItems?: ImportPreviewItem[]; userOverrides?: Record<string, string | null> };
    const { previous, list } = await loadRestaurants();
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    if (!tenant) return json({ error: 'Restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    const items = Array.isArray(body.previewItems) ? body.previewItems : [];
    if (!items.length || items.length > 250 || items.some((item) => !item || typeof item.id !== 'string' || !item.id.trim())
        || new Set(items.map((item) => item.id)).size !== items.length) return json({ error: 'Use distinct menu item IDs.' }, 400);
    let validated;
    try { validated = normalizeMenuInput(items); }
    catch { return json({ error: 'Invalid menu items.' }, 400); }
    const now = new Date().toISOString();
    const selected = new Set<string>();
    const current = new Map(tenant.items.map((item) => [item.id, item]));
    for (const [index, item] of items.entries()) {
      const existing = current.get(item.id);
      const manual = Object.prototype.hasOwnProperty.call(body.userOverrides ?? {}, item.id);
      const keep = !manual && (existing?.imageAssignment?.imageAssetId || existing?.imageAssignment?.isLocked || existing?.resolvedImageUrl);
      const imageId = manual ? body.userOverrides![item.id] : item.proposedAsset?.id;
      const nextItem: MenuItem = {
        ...existing, ...validated[index], id: item.id, description: validated[index].description || '',
        isAvailable: existing?.isAvailable ?? validated[index].isAvailable ?? true,
      };
      if (!keep && (manual || imageId)) {
        if (imageId != null && (typeof imageId !== 'string' || !imageId)) return json({ error: 'Invalid asset ID.' }, 400);
        if (imageId) selected.add(imageId);
        delete nextItem.resolvedImageUrl;
        delete nextItem.attribution;
        nextItem.imageAssignment = {
          id: crypto.randomUUID(), restaurantId: tenant.restaurantId, menuItemId: item.id, imageAssetId: imageId ?? undefined,
          assignmentMethod: manual ? 'manual_owner' : 'automatic_exact', matchConfidence: item.canonicalMatch?.confidence || 0,
          assignedAt: now, assignedBy: access.role === 'admin' ? 'admin_owner' : access.profile.id,
          isLocked: manual, auditTrail: existing?.imageAssignment?.auditTrail ?? [],
        };
      }
      current.set(item.id, nextItem);
    }
    tenant.items = [...current.values()];
    tenant.updatedAt = now;
    if (!await saveRestaurants(list, previous, selected)) return conflict();
    return json({ success: true, menu: tenant });
  }

  const assignMatch = /^\/api\/restaurants\/([^/]+)\/assignments\/([^/]+)$/u.exec(pathname);
  if (assignMatch && method === 'PATCH') {
    const id = decodeURIComponent(assignMatch[1]);
    const itemId = decodeURIComponent(assignMatch[2]);
    const body = (await request.json().catch(() => ({}))) as { assetId?: string };
    const { previous, list } = await loadRestaurants();
    const tenant = list.find((r) => r.restaurantId === id || r.id === id);
    const item = tenant?.items.find((m: MenuItem) => m.id === itemId);
    if (!tenant || !item) return json({ error: 'Menu item or restaurant not found.' }, 404);
    if (!canAccessRestaurant(tenant)) return json({ error: 'Forbidden: restaurant belongs to another owner.' }, 403);
    if (body.assetId !== null && (typeof body.assetId !== 'string' || !body.assetId)) return json({ error: 'Invalid asset ID.' }, 400);
    const now = new Date().toISOString();
    item.imageAssignment = {
      id: item.imageAssignment?.id ?? crypto.randomUUID(), restaurantId: tenant.restaurantId, menuItemId: itemId,
      imageAssetId: body.assetId ?? undefined, assignmentMethod: 'manual_owner', matchConfidence: 1,
      assignedAt: now, assignedBy: access.role === 'admin' ? 'admin_owner' : access.profile.id,
      isLocked: true, auditTrail: item.imageAssignment?.auditTrail ?? [],
    };
    delete item.resolvedImageUrl;
    delete item.attribution;
    tenant.updatedAt = now;
    if (!await saveRestaurants(list, previous, new Set(body.assetId ? [body.assetId] : []))) return conflict();
    return json({ item });
  }

  // SaaS subscriptions, API-key provisioning and customer domain protection.
  const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

  if (pathname === '/api/restaurant/billing' && method === 'GET') {
    const ownerId = ownerIdForAccess(access);
    const subscription = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
    const usage = subscription ? await readCustomerUsage(env.DB, subscription) : null;
    const quotaDefaults = await getSubscriptionQuotaDefaults(env.DB);
    const apiKey = await env.DB.prepare(`SELECT k.id, k.key_prefix, k.label, k.created_at
      FROM api_keys k JOIN acropin_subscriptions s ON s.razorpay_subscription_id = k.subscription_id
      WHERE k.owner_id = ? AND k.revoked_at IS NULL AND s.razorpay_mode = ?
        AND s.status IN ('active', 'resumed')
      ORDER BY k.created_at DESC LIMIT 1`)
      .bind(ownerId, getRazorpayMode(env))
      .first<{ id: string; key_prefix: string | null; label: string; created_at: string }>();
    const domains = await env.DB.prepare(`SELECT id, hostname, verification_token, verified_at, created_at
      FROM customer_domains WHERE owner_id = ? ORDER BY created_at DESC`)
      .bind(ownerId).all();
    const payments = subscription
      ? await env.DB.prepare(`SELECT razorpay_payment_id, amount_paise, amount_refunded_paise, refund_status,
                 currency, status, paid_at, created_at
          FROM acropin_subscription_payments
          WHERE owner_id = ? AND razorpay_subscription_id = ?
          ORDER BY COALESCE(paid_at, 0) DESC, created_at DESC LIMIT 12`)
          .bind(ownerId, subscription.razorpay_subscription_id).all()
      : { results: [] };
    return json({
      razorpayConfigured: Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
      pricing: {
        currency: 'INR',
        firstMonthPaise: ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
        firstMonthInr: (ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE) / 100,
        recurringPaise: ACROPIN_MONTHLY_AMOUNT_PAISE,
        recurringInr: ACROPIN_MONTHLY_AMOUNT_PAISE / 100,
        period: 'monthly',
        apiRequestsPerCycle: subscription?.monthly_requests_limit ?? quotaDefaults.monthlyRequestsLimit,
        customImageUploadsPerCycle: subscription?.monthly_image_upload_limit ?? quotaDefaults.monthlyImageUploadLimit,
        quotaSource: subscription?.quota_source ?? quotaDefaults.source,
      },
      subscription,
      subscriptionActive: subscriptionIsActive(subscription),
      usage,
      apiKey: apiKey ? {
        id: apiKey.id,
        prefix: apiKey.key_prefix,
        label: apiKey.label,
        createdAt: apiKey.created_at,
      } : null,
      domains: domains.results ?? [],
      payments: payments.results ?? [],
    }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/admin/subscription-limits' && (method === 'GET' || method === 'PUT')) {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    if (method === 'GET') {
      return json(await getSubscriptionQuotaDefaults(env.DB), 200, { 'Cache-Control': 'private, no-store' });
    }
    const body = await request.json().catch(() => null) as {
      monthlyRequestsLimit?: unknown;
      monthlyImageUploadLimit?: unknown;
    } | null;
    const requests = body?.monthlyRequestsLimit;
    const uploads = body?.monthlyImageUploadLimit;
    if (typeof requests !== 'number' || !Number.isSafeInteger(requests) || requests < 1 || requests > 1_000_000 ||
        typeof uploads !== 'number' || !Number.isSafeInteger(uploads) || uploads < 0 || uploads > 10_000) {
      return json({
        error: 'Monthly API requests must be an integer from 1 to 1,000,000. Monthly custom uploads must be an integer from 0 to 10,000.',
      }, 400);
    }
    const updatedAt = new Date().toISOString();
    await env.DB.prepare(`INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .bind(SUBSCRIPTION_QUOTAS_KV_KEY, JSON.stringify({
        monthlyRequestsLimit: requests,
        monthlyImageUploadLimit: uploads,
      }), updatedAt)
      .run();
    return json({
      monthlyRequestsLimit: requests,
      monthlyImageUploadLimit: uploads,
      source: 'admin-configured',
      updatedAt,
      appliesTo: 'new subscriptions only; existing subscriptions keep their stored limits',
    }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/admin/subscriptions' && method === 'GET') {
    if (access.role !== 'admin') return json({ error: 'Administrator access required.' }, 403);
    const requestedMode = url.searchParams.get('mode');
    const mode = requestedMode === 'test' || requestedMode === 'live' ? requestedMode : getRazorpayMode(env);
    const [rows, profiles] = await Promise.all([
      env.DB.prepare(`SELECT
          s.id, s.owner_id, s.razorpay_subscription_id, s.razorpay_plan_id,
          s.razorpay_mode, s.status, s.amount_paise, s.upfront_amount_paise,
          s.current_start, s.current_end, s.charge_at, s.paid_count, s.total_count,
          s.cancel_at_cycle_end, s.monthly_requests_limit, s.monthly_image_upload_limit,
          s.last_payment_id, s.created_at, s.updated_at,
          (SELECT k.key_prefix FROM api_keys k
            WHERE k.owner_id = s.owner_id AND k.subscription_id = s.razorpay_subscription_id
              AND k.revoked_at IS NULL ORDER BY k.created_at DESC LIMIT 1) AS api_key_prefix,
          (SELECT COUNT(*) FROM customer_domains d
            WHERE d.owner_id = s.owner_id AND d.verified_at IS NOT NULL) AS verified_domain_count,
          (SELECT u.api_request_count FROM customer_usage u
            WHERE u.owner_id = s.owner_id AND u.razorpay_mode = s.razorpay_mode
              AND u.period_start = COALESCE(s.current_start, s.start_at, CAST(strftime('%s', s.created_at) AS INTEGER))
            LIMIT 1) AS api_requests_used,
          (SELECT u.image_delivery_count FROM customer_usage u
            WHERE u.owner_id = s.owner_id AND u.razorpay_mode = s.razorpay_mode
              AND u.period_start = COALESCE(s.current_start, s.start_at, CAST(strftime('%s', s.created_at) AS INTEGER))
            LIMIT 1) AS image_deliveries_used,
          (SELECT u.custom_image_upload_count FROM customer_usage u
            WHERE u.owner_id = s.owner_id AND u.razorpay_mode = s.razorpay_mode
              AND u.period_start = COALESCE(s.current_start, s.start_at, CAST(strftime('%s', s.created_at) AS INTEGER))
            LIMIT 1) AS custom_images_uploaded,
          (SELECT COUNT(*) FROM acropin_subscription_payments p
            WHERE p.razorpay_subscription_id = s.razorpay_subscription_id) AS payment_count
        FROM acropin_subscriptions s
        WHERE s.razorpay_mode = ?
        ORDER BY s.created_at DESC LIMIT 250`)
        .bind(mode).all(),
      listContributors(env),
    ]);
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
    const subscriptions = (rows.results ?? []).map((row) => {
      const profile = profileById.get(String(row.owner_id));
      return {
        ...row,
        customer: profile ? {
          id: profile.id,
          name: profile.name || profile.login,
          login: profile.login,
          email: profile.email || null,
          provider: profile.id.startsWith('google_') ? 'google' : 'github',
        } : { id: String(row.owner_id), name: 'Acropin owner', login: null, email: null, provider: 'owner' },
      };
    });
    return json({ mode, subscriptions, count: subscriptions.length }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/restaurant/subscription/create' && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    if (access.role !== 'admin' && !ownerId.startsWith('google_')) {
      return json({ error: 'Restaurant subscriptions are available to Google customer accounts.' }, 403);
    }
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return json({ error: 'Razorpay API keys are not configured on the Worker.', code: 'RAZORPAY_NOT_CONFIGURED' }, 503);
    }

    const lockToken = await acquireSubscriptionCreationLock(env.DB, ownerId);
    if (!lockToken) {
      return json({
        error: 'A subscription checkout is already being prepared for this account. Retry in a few seconds.',
        code: 'SUBSCRIPTION_CREATION_IN_PROGRESS',
      }, 409);
    }

    try {
      const existing = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
      if (existing && ['active', 'resumed', 'pending', 'halted', 'paused'].includes(existing.status)) {
        return json({ error: 'An existing subscription must be resumed or cancelled before creating another one.', subscriptionStatus: existing.status }, 409);
      }
      if (existing?.status === 'created' || existing?.status === 'authenticated') {
        const provider = await razorpayRequest<RazorpaySubscription>(env, `/subscriptions/${encodeURIComponent(existing.razorpay_subscription_id)}`);
        if (provider.id === existing.razorpay_subscription_id && provider.plan_id === existing.razorpay_plan_id) {
          if (provider.status === 'created') {
            return json({
              subscriptionId: provider.id,
              keyId: env.RAZORPAY_KEY_ID,
              firstMonthInr: (ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE) / 100,
              recurringInr: ACROPIN_MONTHLY_AMOUNT_PAISE / 100,
              reused: true,
            });
          }
          if (provider.status === 'authenticated' || provider.status === 'active' || provider.status === 'resumed') {
            const now = new Date().toISOString();
            await env.DB.prepare(`UPDATE acropin_subscriptions SET status = ?, current_start = ?,
              current_end = ?, charge_at = ?, start_at = ?, end_at = ?, paid_count = ?,
              total_count = ?, updated_at = ? WHERE razorpay_subscription_id = ? AND owner_id = ?`)
              .bind(provider.status, provider.current_start ?? existing.current_start,
                provider.current_end ?? existing.current_end, provider.charge_at ?? existing.charge_at,
                provider.start_at ?? existing.start_at, provider.end_at ?? existing.end_at,
                provider.paid_count ?? existing.paid_count, provider.total_count ?? existing.total_count,
                now, existing.razorpay_subscription_id, ownerId).run();
            return json({
              error: provider.status === 'authenticated'
                ? 'Razorpay has already authorized this subscription. Acropin is waiting for the activation event; do not create another subscription.'
                : 'This subscription is already active. Refresh the billing page to continue.',
              code: provider.status === 'authenticated' ? 'SUBSCRIPTION_AUTH_PENDING' : 'SUBSCRIPTION_ALREADY_ACTIVE',
              status: provider.status,
            }, 409);
          }
          await env.DB.prepare('UPDATE acropin_subscriptions SET status = ?, updated_at = ? WHERE razorpay_subscription_id = ? AND owner_id = ?')
            .bind(provider.status || 'expired', new Date().toISOString(), existing.razorpay_subscription_id, ownerId).run();
        }
      }

      const planId = await getOrCreateAcropinMonthlyPlan(env.DB, env);
      const quotaDefaults = await getSubscriptionQuotaDefaults(env.DB);
      const profile = access.role === 'contributor' ? await getContributorById(env, access.profile.id) : undefined;
      let provider: RazorpaySubscription | null = null;
      try {
        provider = await createAcropinSubscription(env, planId, ownerId, profile?.email);
        if (!provider.id || provider.plan_id !== planId) {
          throw new Error('Razorpay returned an invalid Acropin subscription.');
        }
        const now = new Date().toISOString();
        await env.DB.prepare(`INSERT INTO acropin_subscriptions (
          id, owner_id, razorpay_subscription_id, razorpay_plan_id, razorpay_mode, status,
          amount_paise, upfront_amount_paise, currency, current_start, current_end,
          charge_at, start_at, end_at, paid_count, total_count, cancel_at_cycle_end,
          monthly_requests_limit, monthly_image_upload_limit, quota_source, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
          .bind(
            crypto.randomUUID(), ownerId, provider.id, planId, getRazorpayMode(env),
            provider.status || 'created',
            ACROPIN_MONTHLY_AMOUNT_PAISE, ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
            provider.current_start ?? null, provider.current_end ?? null,
            provider.charge_at ?? null, provider.start_at ?? null, provider.end_at ?? null,
            provider.paid_count ?? 0, provider.total_count ?? ACROPIN_MONTHLY_TOTAL_COUNT,
            quotaDefaults.monthlyRequestsLimit, quotaDefaults.monthlyImageUploadLimit, quotaDefaults.source, now, now,
          ).run();
      } catch (error) {
        // If Razorpay created a subscription but the local record failed, cancel
        // the orphan immediately so a retry cannot accidentally bill twice.
        if (provider?.id) {
          try {
            await razorpayRequest<RazorpaySubscription>(
              env,
              `/subscriptions/${encodeURIComponent(provider.id)}/cancel`,
              { method: 'POST', body: JSON.stringify({ cancel_at_cycle_end: false }) },
            );
          } catch (cancelError) {
            console.error('Could not cancel orphaned Razorpay subscription:', provider.id, cancelError);
          }
        }
        throw error;
      }

      return json({
        subscriptionId: provider.id,
        keyId: env.RAZORPAY_KEY_ID,
        firstMonthInr: (ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE) / 100,
        recurringInr: ACROPIN_MONTHLY_AMOUNT_PAISE / 100,
        currency: 'INR',
        status: provider.status || 'created',
      }, 201);
    } finally {
      await releaseSubscriptionCreationLock(env.DB, ownerId, lockToken).catch((error) => {
        console.error('Could not release subscription creation lock:', error);
      });
    }
  }

  if (pathname === '/api/restaurant/subscription/verify' && method === 'POST') {
    if (!env.RAZORPAY_KEY_SECRET) return json({ error: 'Razorpay is not configured.' }, 503);
    const body = await request.json().catch(() => null) as {
      razorpay_subscription_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    } | null;
    const subscriptionId = String(body?.razorpay_subscription_id || '');
    const paymentId = String(body?.razorpay_payment_id || '');
    const signature = String(body?.razorpay_signature || '');
    if (!/^sub_[A-Za-z0-9]+$/u.test(subscriptionId) ||
        !/^pay_[A-Za-z0-9]+$/u.test(paymentId) ||
        !/^[a-f0-9]{64}$/iu.test(signature)) {
      return json({ error: 'Missing or invalid Razorpay subscription verification fields.' }, 400);
    }

    const ownerId = ownerIdForAccess(access);
    const local = await env.DB.prepare(`SELECT * FROM acropin_subscriptions
      WHERE owner_id = ? AND razorpay_subscription_id = ? LIMIT 1`)
      .bind(ownerId, subscriptionId).first<AcropinSubscriptionRow>();
    if (!local) return json({ error: 'Subscription does not belong to this customer account.' }, 404);
    if (!verifyRazorpaySubscriptionCheckoutSignature(subscriptionId, paymentId, signature, env.RAZORPAY_KEY_SECRET)) {
      return json({ error: 'Invalid Razorpay subscription signature.' }, 403);
    }

    const provider = await razorpayRequest<RazorpaySubscription>(env, `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    if (provider.id !== subscriptionId || provider.plan_id !== local.razorpay_plan_id ||
        provider.notes?.ownerId !== ownerId || !['authenticated', 'active'].includes(String(provider.status))) {
      return json({ error: 'Razorpay subscription owner, plan or authorization status does not match.' }, 403);
    }

    const now = new Date().toISOString();
    await env.DB.prepare(`UPDATE acropin_subscriptions SET status = ?, current_start = ?,
      current_end = ?, charge_at = ?, start_at = ?, end_at = ?, paid_count = ?,
      total_count = ?, updated_at = ? WHERE razorpay_subscription_id = ? AND owner_id = ?`)
      .bind(
        provider.status, provider.current_start ?? null, provider.current_end ?? null,
        provider.charge_at ?? null, provider.start_at ?? null, provider.end_at ?? null,
        provider.paid_count ?? local.paid_count, provider.total_count ?? local.total_count,
        now, subscriptionId, ownerId,
      ).run();

    // The webhook is authoritative for activation and subsequent renewals. This
    // endpoint verifies the Checkout callback and reconciles the current provider state.
    return json({
      verified: true,
      subscriptionId,
      status: provider.status,
      accessActive: ['active', 'resumed'].includes(String(provider.status)),
      message: provider.status === 'active'
        ? 'Subscription is active. You can now create your API key.'
        : 'Authorization was verified. API access will activate when Razorpay confirms the subscription activation webhook.',
    });
  }

  if (pathname === '/api/restaurant/subscription/resume' && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    const subscription = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
    if (!subscription) return json({ error: 'No subscription was found.' }, 404);
    if (subscription.status !== 'paused') {
      return json({ error: 'Only a paused Razorpay subscription can be resumed from this screen.', status: subscription.status }, 409);
    }
    const resumed = await razorpayRequest<RazorpaySubscription>(
      env,
      `/subscriptions/${encodeURIComponent(subscription.razorpay_subscription_id)}/resume`,
      { method: 'POST', body: JSON.stringify({ resume_at: 'now' }) },
    );
    await env.DB.prepare(`UPDATE acropin_subscriptions SET status = ?, cancel_at_cycle_end = 0,
      current_start = ?, current_end = ?, charge_at = ?, start_at = ?, end_at = ?,
      paid_count = ?, total_count = ?, updated_at = ?
      WHERE razorpay_subscription_id = ? AND owner_id = ?`)
      .bind(
        resumed.status || 'resumed', resumed.current_start ?? subscription.current_start,
        resumed.current_end ?? subscription.current_end, resumed.charge_at ?? subscription.charge_at,
        resumed.start_at ?? subscription.start_at, resumed.end_at ?? subscription.end_at,
        resumed.paid_count ?? subscription.paid_count, resumed.total_count ?? subscription.total_count,
        new Date().toISOString(), subscription.razorpay_subscription_id, ownerId,
      ).run();
    return json({ success: true, status: resumed.status || 'resumed' });
  }

  if (pathname === '/api/restaurant/subscription/cancel' && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    const subscription = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
    if (!subscription) return json({ error: 'No subscription was found.' }, 404);

    const active = subscriptionIsActive(subscription);
    const canCancelImmediately = ['created', 'pending', 'halted', 'paused'].includes(subscription.status);
    if (!active && !canCancelImmediately) {
      return json({
        error: subscription.status === 'authenticated'
          ? 'The first payment has been authorized. Wait for Razorpay to confirm activation before changing this subscription.'
          : 'This subscription is already in a terminal state.',
        status: subscription.status,
      }, 409);
    }

    // Active subscriptions stop renewing at the end of the paid cycle. A failed,
    // halted, paused or never-authorized subscription is cancelled immediately
    // so the customer can safely create a fresh authorization.
    const cancelAtCycleEnd = active;
    const cancelled = await razorpayRequest<RazorpaySubscription>(
      env,
      `/subscriptions/${encodeURIComponent(subscription.razorpay_subscription_id)}/cancel`,
      { method: 'POST', body: JSON.stringify({ cancel_at_cycle_end: cancelAtCycleEnd }) },
    );
    const status = cancelled.status || (cancelAtCycleEnd ? subscription.status : 'cancelled');
    await env.DB.prepare(`UPDATE acropin_subscriptions SET status = ?, cancel_at_cycle_end = ?,
      current_start = ?, current_end = ?, charge_at = ?, updated_at = ?
      WHERE razorpay_subscription_id = ? AND owner_id = ?`)
      .bind(status, cancelAtCycleEnd ? 1 : 0,
        cancelled.current_start ?? subscription.current_start,
        cancelled.current_end ?? subscription.current_end,
        cancelled.charge_at ?? subscription.charge_at,
        new Date().toISOString(), subscription.razorpay_subscription_id, ownerId).run();
    return json({
      success: true,
      cancelAtCycleEnd,
      cancelledImmediately: !cancelAtCycleEnd,
      status,
      currentEnd: cancelled.current_end ?? subscription.current_end,
    });
  }

  if (pathname === '/api/restaurant/api-key' && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    const subscription = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
    if (!subscriptionIsActive(subscription) || !subscription) {
      return json({ error: 'An active paid subscription is required before creating an API key.', code: 'SUBSCRIPTION_REQUIRED' }, 402);
    }
    const body = await request.json().catch(() => ({})) as { rotate?: unknown; label?: unknown };
    if (body.rotate !== undefined && typeof body.rotate !== 'boolean') {
      return json({ error: 'rotate must be true or false.' }, 400);
    }
    if (body.label !== undefined && (typeof body.label !== 'string' || body.label.length > 160)) {
      return json({ error: 'API key label must be 160 characters or fewer.' }, 400);
    }

    // Serialize create/rotate per customer. Otherwise two simultaneous rotate
    // requests can revoke the key returned by the other request.
    const lockToken = await acquireApiKeyRotationLock(env.DB, ownerId);
    if (!lockToken) {
      return json({
        error: 'An API key operation is already in progress for this account. Retry in a few seconds.',
        code: 'API_KEY_OPERATION_IN_PROGRESS',
      }, 409);
    }

    try {
      const existing = await env.DB.prepare(`SELECT id, key_prefix, subscription_id FROM api_keys
        WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`)
        .bind(ownerId).first<{ id: string; key_prefix: string | null; subscription_id: string | null }>();
      const existingMatchesSubscription = existing?.subscription_id === subscription.razorpay_subscription_id;
      if (existingMatchesSubscription && body.rotate !== true) {
        return json({
          apiKey: null,
          keyPrefix: existing.key_prefix,
          alreadyExists: true,
          message: 'For security, an existing API key cannot be displayed again. Rotate it to create a new key.',
        }, 409);
      }

      const keyMode = getRazorpayMode(env);
      const rawKey = `acropin_${keyMode}_${randomBytes(24).toString('hex')}`;
      const keyId = crypto.randomUUID();
      const keyPrefix = rawKey.slice(0, 20) + '...';
      const expiry = (subscription.current_end ?? subscription.charge_at)
        ? (subscription.current_end ?? subscription.charge_at)! * 1000
        : null;
      const statements: D1PreparedStatement[] = [];
      if (existing) {
        statements.push(env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL')
          .bind(new Date().toISOString(), ownerId));
      }
      statements.push(env.DB.prepare(`INSERT INTO api_keys (
        id, key_hash, label, requests_per_minute, requests_per_day, created_at,
        subscription_expires_at, tier, owner_id, subscription_id,
        monthly_requests_limit, key_prefix
      ) VALUES (?, ?, ?, 120, ?, ?, ?, 'premium', ?, ?, ?, ?)`)
        .bind(keyId, sha256Hex(rawKey), String(body.label || (access.role === 'contributor' ? access.profile.login : 'Acropin owner')).trim().slice(0, 80) || 'Acropin customer',
          5_000, new Date().toISOString(), expiry, ownerId, subscription.razorpay_subscription_id,
          subscription.monthly_requests_limit, keyPrefix));

      // D1 batch executes the revoke + insert atomically. If insertion fails,
      // the previous active key remains valid.
      await env.DB.batch(statements);
      return json({
        apiKey: rawKey,
        keyPrefix,
        message: 'Copy this API key now. The full key is shown only once.',
        monthlyRequestsLimit: subscription.monthly_requests_limit,
        subscriptionId: subscription.razorpay_subscription_id,
      }, 201);
    } finally {
      await releaseApiKeyRotationLock(env.DB, ownerId, lockToken).catch((error) => {
        console.error('Could not release customer API-key lock:', error);
      });
    }
  }

  if (pathname === '/api/restaurant/domains' && method === 'GET') {
    const ownerId = ownerIdForAccess(access);
    const result = await env.DB.prepare(`SELECT id, hostname, verification_token, verified_at, created_at
      FROM customer_domains WHERE owner_id = ? ORDER BY created_at DESC`)
      .bind(ownerId).all();
    return json({ domains: result.results ?? [] }, 200, { 'Cache-Control': 'private, no-store' });
  }

  if (pathname === '/api/restaurant/domains' && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    const subscription = await latestOwnerSubscription(env.DB, ownerId, getRazorpayMode(env));
    if (!subscriptionIsActive(subscription)) return json({ error: 'An active subscription is required to register a domain.' }, 402);
    const body = await request.json().catch(() => null) as { domain?: unknown } | null;
    const rawDomain = typeof body?.domain === 'string' ? body.domain.trim().toLowerCase() : '';
    let hostname = '';
    try {
      const parsed = new URL(rawDomain.includes('://') ? rawDomain : `https://${rawDomain}`);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
          parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.port ||
          parsed.hostname.length > 253 || !parsed.hostname.includes('.') ||
          !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(parsed.hostname)) {
        return json({ error: 'Enter a valid public hostname, for example menu.example.com.' }, 400);
      }
      hostname = parsed.hostname;
    } catch {
      return json({ error: 'Enter a valid public hostname, for example menu.example.com.' }, 400);
    }
    const id = crypto.randomUUID();
    const token = randomBytes(24).toString('hex');
    const now = new Date().toISOString();
    await env.DB.prepare(`INSERT INTO customer_domains (id, owner_id, hostname, verification_token, verified_at, created_at)
      VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(owner_id, hostname) DO NOTHING`)
      .bind(id, ownerId, hostname, token, now).run();
    const domain = await env.DB.prepare(`SELECT id, hostname, verification_token, verified_at, created_at
      FROM customer_domains WHERE owner_id = ? AND hostname = ? LIMIT 1`)
      .bind(ownerId, hostname).first();
    return json({
      domain,
      dnsRecord: {
        type: 'TXT',
        name: `_acropin-verification.${hostname}`,
        value: `acropin-verification=${(domain as { verification_token: string }).verification_token}`,
      },
      instructions: 'Add this TXT record at your DNS provider, wait for DNS propagation, then click Verify domain.',
    }, 201);
  }

  const verifyDomainMatch = /^\/api\/restaurant\/domains\/([^/]+)\/verify$/u.exec(pathname);
  if (verifyDomainMatch && method === 'POST') {
    const ownerId = ownerIdForAccess(access);
    const id = decodeURIComponent(verifyDomainMatch[1]);
    const domain = await env.DB.prepare(`SELECT id, hostname, verification_token, verified_at
      FROM customer_domains WHERE id = ? AND owner_id = ? LIMIT 1`)
      .bind(id, ownerId).first<{ id: string; hostname: string; verification_token: string; verified_at: string | null }>();
    if (!domain) return json({ error: 'Domain registration not found.' }, 404);
    if (domain.verified_at) return json({ verified: true, hostname: domain.hostname });
    const dnsUrl = new URL('https://cloudflare-dns.com/dns-query');
    dnsUrl.searchParams.set('name', `_acropin-verification.${domain.hostname}`);
    dnsUrl.searchParams.set('type', 'TXT');
    const dnsResponse = await fetch(dnsUrl, {
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!dnsResponse.ok) return json({ error: 'DNS verification service is temporarily unavailable. Try again.' }, 502);
    const dns = await dnsResponse.json().catch(() => null) as { Answer?: Array<{ data?: string }> } | null;
    const expected = `acropin-verification=${domain.verification_token}`;
    const found = (dns?.Answer ?? []).some((answer) => String(answer.data || '').replace(/^"|"$/gu, '') === expected);
    if (!found) return json({ verified: false, error: 'TXT record was not found yet. Check the DNS name and value, then retry.' }, 409);
    await env.DB.prepare('UPDATE customer_domains SET verified_at = ? WHERE id = ? AND owner_id = ?')
      .bind(new Date().toISOString(), id, ownerId).run();
    return json({ verified: true, hostname: domain.hostname });
  }

  const deleteDomainMatch = /^\/api\/restaurant\/domains\/([^/]+)$/u.exec(pathname);
  if (deleteDomainMatch && method === 'DELETE') {
    const ownerId = ownerIdForAccess(access);
    const id = decodeURIComponent(deleteDomainMatch[1]);
    const result = await env.DB.prepare('DELETE FROM customer_domains WHERE id = ? AND owner_id = ?')
      .bind(id, ownerId).run();
    if (!result.meta.changes) return json({ error: 'Domain registration not found.' }, 404);
    return json({ success: true });
  }

  if (pathname === '/api/webhooks/razorpay' && method === 'POST') {
    if (!env.RAZORPAY_WEBHOOK_SECRET || !env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return json({ error: 'Razorpay webhook or API credentials are not configured.' }, 503);
    }
    const rawBody = await request.text();
    const signature = request.headers.get('X-Razorpay-Signature') || '';
    if (!verifyRazorpayWebhookSignature(rawBody, signature, env.RAZORPAY_WEBHOOK_SECRET)) {
      return json({ error: 'Invalid Razorpay webhook signature.' }, 403);
    }
    let event: {
      event?: string;
      payload?: {
        subscription?: { entity?: RazorpaySubscription & { customer_id?: string; ended_at?: number; cancel_at_cycle_end?: boolean } };
        payment?: { entity?: RazorpayPayment };
        refund?: { entity?: {
          id?: string;
          payment_id?: string;
          amount?: number;
          currency?: string;
          status?: string;
          created_at?: number;
        } };
      };
    };
    try {
      event = JSON.parse(rawBody) as typeof event;
    } catch {
      return json({ error: 'Invalid webhook JSON.' }, 400);
    }
    const isRefundEvent = /^refund\.(?:created|processed|failed|speed_changed)$/u.test(event.event || '');
    const isSubscriptionEvent = Boolean(event.event?.startsWith('subscription.'));
    const entity = event.payload?.subscription?.entity;
    const refund = event.payload?.refund?.entity;
    const paymentEntity = event.payload?.payment?.entity;
    let subscriptionId = '';

    if (isRefundEvent) {
      const paymentId = String(refund?.payment_id || paymentEntity?.id || '');
      const refundId = String(refund?.id || '');
      if (!/^pay_[A-Za-z0-9]+$/u.test(paymentId) || !/^rfnd_[A-Za-z0-9]+$/u.test(refundId)) {
        return json({ error: 'Refund webhook is missing a valid refund or payment ID.' }, 400);
      }

      let linkedPayment = await env.DB.prepare(`SELECT razorpay_subscription_id, owner_id
        FROM acropin_subscription_payments WHERE razorpay_payment_id = ? LIMIT 1`)
        .bind(paymentId)
        .first<{ razorpay_subscription_id: string; owner_id: string }>();

      // A refund notification can race the subscription.charged delivery. If
      // its payment entity carries subscription_id, reconstruct the association
      // only after verifying that subscription belongs to this Acropin product.
      if (!linkedPayment && paymentEntity?.subscription_id && paymentEntity.id === paymentId) {
        const parent = await env.DB.prepare(`SELECT owner_id
          FROM acropin_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1`)
          .bind(paymentEntity.subscription_id)
          .first<{ owner_id: string }>();
        if (parent) {
          await env.DB.prepare(`INSERT OR IGNORE INTO acropin_subscription_payments
            (razorpay_payment_id, razorpay_subscription_id, owner_id, amount_paise, currency, status, paid_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .bind(paymentId, paymentEntity.subscription_id, parent.owner_id,
              Math.max(0, Math.floor(Number(paymentEntity.amount) || 0)),
              paymentEntity.currency || 'INR',
              paymentEntity.status || (paymentEntity.captured ? 'captured' : 'authorized'),
              paymentEntity.created_at ?? null, new Date().toISOString())
            .run();
          linkedPayment = await env.DB.prepare(`SELECT razorpay_subscription_id, owner_id
            FROM acropin_subscription_payments WHERE razorpay_payment_id = ? LIMIT 1`)
            .bind(paymentId)
            .first<{ razorpay_subscription_id: string; owner_id: string }>();
        }
      }

      // The shared Razorpay webhook may receive refunds for unrelated products.
      if (!linkedPayment) return json({ received: true, ignored: true });
      if (paymentEntity?.subscription_id && paymentEntity.subscription_id !== linkedPayment.razorpay_subscription_id) {
        return json({ error: 'Refund payment does not match its recorded subscription.' }, 400);
      }
      subscriptionId = linkedPayment.razorpay_subscription_id;
    } else if (isSubscriptionEvent) {
      subscriptionId = String(entity?.id || '');
      if (!/^sub_[A-Za-z0-9]+$/u.test(subscriptionId)) {
        return json({ error: 'Webhook is missing a valid subscription ID.' }, 400);
      }
    } else {
      return json({ received: true, ignored: true });
    }

    const eventHeaderId = request.headers.get('X-Razorpay-Event-Id');
    const eventKey = eventHeaderId && /^[A-Za-z0-9_-]{8,160}$/u.test(eventHeaderId)
      ? eventHeaderId
      : sha256Hex(rawBody);
    const receivedAt = new Date().toISOString();
    const claim = await env.DB.prepare(`INSERT OR IGNORE INTO acropin_razorpay_webhook_events
      (event_key, event_type, subscription_id, status, received_at, processed_at)
      VALUES (?, ?, ?, 'processing', ?, NULL)`)
      .bind(eventKey, event.event, subscriptionId, receivedAt).run();
    if (claim.meta.changes !== 1) {
      const previous = await env.DB.prepare('SELECT status, received_at FROM acropin_razorpay_webhook_events WHERE event_key = ?')
        .bind(eventKey).first<{ status: string; received_at: string }>();
      if (previous?.status === 'processed') return json({ received: true, duplicate: true });
      const previousAge = previous ? Date.now() - Date.parse(previous.received_at) : Number.POSITIVE_INFINITY;
      if (previous?.status === 'processing' && Number.isFinite(previousAge) && previousAge < 120_000) {
        // Ask Razorpay to retry rather than acknowledge an event whose first
        // delivery may still fail after this concurrent duplicate returns.
        return json({ received: true, processing: true, retry: true }, 503);
      }
      if (previous?.status === 'failed' || previous?.status === 'processing') {
        await env.DB.prepare(`UPDATE acropin_razorpay_webhook_events SET status = 'processing', received_at = ?, processed_at = NULL WHERE event_key = ? AND status IN ('failed', 'processing')`)
          .bind(receivedAt, eventKey).run();
      }
    }

    try {
      const local = await env.DB.prepare('SELECT owner_id, razorpay_plan_id FROM acropin_subscriptions WHERE razorpay_subscription_id = ? LIMIT 1')
        .bind(subscriptionId).first<{ owner_id: string; razorpay_plan_id: string }>();
      if (!local) throw new Error('Webhook subscription does not exist in Acropin billing records.');
      const now = new Date().toISOString();
      if (isRefundEvent) {
        const refundId = String(refund?.id || '');
        const paymentId = String(refund?.payment_id || paymentEntity?.id || '');
        const amountPaise = Math.max(0, Math.floor(Number(refund?.amount) || 0));
        const eventRefundStatus = event.event === 'refund.processed'
          ? 'processed'
          : event.event === 'refund.failed'
            ? 'failed'
            : String(refund?.status || (event.event === 'refund.created' ? 'created' : 'pending'));
        const isAutoRefund = paymentEntity?.captured === false;
        if (!['created', 'pending', 'processed', 'failed'].includes(eventRefundStatus)) {
          throw new Error('Razorpay returned an unsupported refund state.');
        }
        if (amountPaise <= 0) throw new Error('Razorpay refund amount must be positive.');

        const paymentRecord = await env.DB.prepare(`SELECT amount_paise, currency, amount_refunded_paise, status
          FROM acropin_subscription_payments
          WHERE razorpay_payment_id = ? AND razorpay_subscription_id = ? LIMIT 1`)
          .bind(paymentId, subscriptionId)
          .first<{ amount_paise: number; currency: string; amount_refunded_paise: number; status: string }>();
        if (!paymentRecord) throw new Error('Refund payment record disappeared during processing.');
        const refundCurrency = refund?.currency || paymentEntity?.currency || paymentRecord.currency;
        if (refundCurrency !== paymentRecord.currency || amountPaise > paymentRecord.amount_paise) {
          throw new Error('Refund amount or currency does not match the recorded payment.');
        }

        await env.DB.prepare(`INSERT INTO acropin_subscription_refunds
          (razorpay_refund_id, razorpay_payment_id, razorpay_subscription_id, owner_id,
           amount_paise, currency, status, is_auto_refund, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(razorpay_refund_id) DO UPDATE SET
            amount_paise = excluded.amount_paise,
            currency = excluded.currency,
            is_auto_refund = MAX(acropin_subscription_refunds.is_auto_refund, excluded.is_auto_refund),
            status = CASE
              WHEN acropin_subscription_refunds.status = 'processed' THEN 'processed'
              WHEN acropin_subscription_refunds.status = 'failed' AND excluded.status IN ('created', 'pending')
                THEN 'failed'
              ELSE excluded.status
            END,
            updated_at = excluded.updated_at`)
          .bind(refundId, paymentId, subscriptionId, local.owner_id, amountPaise,
            refundCurrency, eventRefundStatus, isAutoRefund ? 1 : 0,
            refund?.created_at ? new Date(refund.created_at * 1000).toISOString() : now, now)
          .run();

        // Aggregate processed refund rows inside one D1 UPDATE. This avoids a
        // read-then-write race when Razorpay delivers two refund events together.
        await env.DB.prepare(`UPDATE acropin_subscription_payments
          SET amount_refunded_paise = MIN(amount_paise, MAX(amount_refunded_paise,
                COALESCE((SELECT SUM(r.amount_paise) FROM acropin_subscription_refunds r
                  WHERE r.razorpay_payment_id = ? AND r.razorpay_subscription_id = ?
                    AND r.status = 'processed' AND r.is_auto_refund = 0), 0))),
              refund_status = CASE
                WHEN MIN(amount_paise, MAX(amount_refunded_paise,
                  COALESCE((SELECT SUM(r.amount_paise) FROM acropin_subscription_refunds r
                    WHERE r.razorpay_payment_id = ? AND r.razorpay_subscription_id = ?
                      AND r.status = 'processed' AND r.is_auto_refund = 0), 0))) >= amount_paise THEN 'full'
                WHEN MIN(amount_paise, MAX(amount_refunded_paise,
                  COALESCE((SELECT SUM(r.amount_paise) FROM acropin_subscription_refunds r
                    WHERE r.razorpay_payment_id = ? AND r.razorpay_subscription_id = ?
                      AND r.status = 'processed' AND r.is_auto_refund = 0), 0))) > 0 THEN 'partial'
                ELSE NULL
              END,
              status = CASE
                WHEN MIN(amount_paise, MAX(amount_refunded_paise,
                  COALESCE((SELECT SUM(r.amount_paise) FROM acropin_subscription_refunds r
                    WHERE r.razorpay_payment_id = ? AND r.razorpay_subscription_id = ?
                      AND r.status = 'processed' AND r.is_auto_refund = 0), 0))) >= amount_paise THEN 'refunded'
                WHEN MIN(amount_paise, MAX(amount_refunded_paise,
                  COALESCE((SELECT SUM(r.amount_paise) FROM acropin_subscription_refunds r
                    WHERE r.razorpay_payment_id = ? AND r.razorpay_subscription_id = ?
                      AND r.status = 'processed' AND r.is_auto_refund = 0), 0))) > 0 THEN 'partially_refunded'
                ELSE status
              END
          WHERE razorpay_payment_id = ? AND razorpay_subscription_id = ?`)
          .bind(
            paymentId, subscriptionId,
            paymentId, subscriptionId,
            paymentId, subscriptionId,
            paymentId, subscriptionId,
            paymentId, subscriptionId,
            paymentId, subscriptionId,
          )
          .run();

        const updatedPayment = await env.DB.prepare(`SELECT amount_refunded_paise, refund_status
          FROM acropin_subscription_payments
          WHERE razorpay_payment_id = ? AND razorpay_subscription_id = ? LIMIT 1`)
          .bind(paymentId, subscriptionId)
          .first<{ amount_refunded_paise: number; refund_status: 'partial' | 'full' | null }>();
        if (!updatedPayment) throw new Error('Updated refund payment could not be read.');


        await env.DB.prepare(`UPDATE acropin_razorpay_webhook_events
          SET status = 'processed', processed_at = ? WHERE event_key = ?`)
          .bind(now, eventKey).run();
        return json({
          received: true,
          processed: true,
          paymentId,
          autoRefund: isAutoRefund,
          refundedAmountPaise: updatedPayment.amount_refunded_paise,
          refundStatus: updatedPayment.refund_status,
        });
      }

      // Webhooks can be delayed or arrive out of order. Re-read the provider's
      // current state so an older "pending" event cannot downgrade an active plan.
      const authoritative = await razorpayRequest<RazorpaySubscription>(
        env,
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      );
      if (authoritative.id !== subscriptionId || authoritative.plan_id !== local.razorpay_plan_id ||
          (authoritative.notes?.ownerId && authoritative.notes.ownerId !== local.owner_id)) {
        throw new Error('Razorpay subscription does not match the locally recorded owner and plan.');
      }
      const eventStatus: Record<string, string> = {
        'subscription.authenticated': 'authenticated',
        'subscription.activated': 'active',
        'subscription.charged': 'active',
        'subscription.pending': 'pending',
        'subscription.halted': 'halted',
        'subscription.paused': 'paused',
        'subscription.resumed': 'active',
        'subscription.cancelled': 'cancelled',
        'subscription.completed': 'completed',
      };
      const status = String(authoritative.status || eventStatus[event.event ?? ''] || entity?.status || 'created');
      if (!['created', 'authenticated', 'active', 'pending', 'halted', 'paused', 'cancelled', 'completed', 'expired'].includes(status)) {
        throw new Error('Razorpay returned an unsupported subscription state.');
      }
      const payment = paymentEntity;
      await env.DB.prepare(`UPDATE acropin_subscriptions SET status = ?, current_start = ?,
        current_end = ?, charge_at = ?, start_at = ?, end_at = ?, paid_count = ?,
        total_count = ?,
        cancel_at_cycle_end = CASE WHEN ? IN ('cancelled', 'completed', 'expired', 'resumed') THEN 0 ELSE cancel_at_cycle_end END,
        last_payment_id = COALESCE(?, last_payment_id), updated_at = ?
        WHERE razorpay_subscription_id = ? AND owner_id = ?`)
        .bind(
          status, authoritative.current_start ?? null, authoritative.current_end ?? null,
          authoritative.charge_at ?? null, authoritative.start_at ?? null, authoritative.end_at ?? null,
          authoritative.paid_count ?? 0, authoritative.total_count ?? ACROPIN_MONTHLY_TOTAL_COUNT,
          status, payment?.id ?? null, now, subscriptionId, local.owner_id,
        ).run();

      if (payment?.id) {
        await env.DB.prepare(`INSERT INTO acropin_subscription_payments
          (razorpay_payment_id, razorpay_subscription_id, owner_id, amount_paise, currency, status, paid_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(razorpay_payment_id) DO UPDATE SET
            amount_paise = excluded.amount_paise,
            currency = excluded.currency,
            status = CASE
              WHEN acropin_subscription_payments.status IN ('refunded', 'partially_refunded')
                THEN acropin_subscription_payments.status
              WHEN acropin_subscription_payments.status = 'captured' THEN 'captured'
              WHEN excluded.status = 'captured' THEN 'captured'
              WHEN acropin_subscription_payments.status = 'failed' AND excluded.status = 'authorized'
                THEN 'failed'
              ELSE excluded.status
            END,
            paid_at = COALESCE(excluded.paid_at, acropin_subscription_payments.paid_at)`)
          .bind(payment.id, subscriptionId, local.owner_id, payment.amount ?? 0,
            payment.currency ?? 'INR', payment.status ?? (event.event === 'subscription.charged' ? 'captured' : 'authorized'),
            payment.created_at ?? null, now).run();
      }

      await env.DB.prepare(`UPDATE acropin_razorpay_webhook_events
        SET status = 'processed', processed_at = ? WHERE event_key = ?`)
        .bind(now, eventKey).run();
      return json({ received: true, processed: true });
    } catch (error) {
      await env.DB.prepare(`UPDATE acropin_razorpay_webhook_events SET status = 'failed' WHERE event_key = ?`)
        .bind(eventKey).run();
      console.error('Acropin subscription webhook processing failed:', error);
      return json({ error: 'Subscription webhook could not be processed. Razorpay should retry delivery.' }, 503);
    }
  }

  return json({ error: `API route not found: ${method} ${pathname}` }, 404);
}

export async function expireDashboardAssets(env: DashboardEnv) {
  const days = (value: string | undefined, fallback: number) => Math.max(1, Math.min(365, Number(value) || fallback));
  const assets = await expiredAssets(env.DB, days(env.REJECTED_RETENTION_DAYS, 30), days(env.PENDING_RETENTION_DAYS, 90));
  for (const candidate of assets) {
    try {
      const claimed = await claimAssetDeletion(env.DB, candidate.id, candidate);
      if (claimed) await finishAssetDeletion(env.DB, env.FOOD_ASSETS, claimed);
    } catch {
      console.error('Image retention deferred', candidate.id);
    }
  }
}
