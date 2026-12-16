/// <reference types="@cloudflare/workers-types" />

import { reserveUpload } from './dashboard-catalog';
import { ACROPIN_MONTHLY_REQUEST_LIMIT, getRazorpayMode } from './saas-subscriptions';
import { lookupDashboardImages } from './dashboard-public-api';
import { assetById } from './dashboard-assets';
import { menuImageQuality, negotiatePhotoFormat } from '../src/lib/images/delivery-policy';
import { previewWatermark, previewWatermarkWidth } from '../src/lib/images/preview-watermark';
import { expireDashboardAssets, handleDashboardApi, type DashboardEnv } from './dashboard';

interface Env extends DashboardEnv {
  DB: D1Database;
  FOOD_ASSETS: R2Bucket;
  IMAGES: ImagesBinding;
  ASSETS?: Fetcher;
  API_RATE_LIMITER: DurableObjectNamespace;
  OWNER_API_KEY: string;
  IMAGE_URL_SECRET: string;
  ACCESS_CONTACT_URL: string;
}

interface ApiKeyRow {
  id: string;
  label: string;
  requests_per_minute: number;
  requests_per_day: number;
  subscription_expires_at: number | null;
  tier?: 'free' | 'premium';
  owner_id?: string | null;
  subscription_id?: string | null;
  monthly_requests_limit?: number | null;
  subscription_monthly_requests_limit?: number | null;
  subscription_status?: string | null;
  subscription_mode?: 'test' | 'live' | null;
  subscription_current_start?: number | null;
  subscription_current_end?: number | null;
  subscription_charge_at?: number | null;
  subscription_start_at?: number | null;
  subscription_created_at?: string | null;
}

interface ImageVariant {
  objectKey: string;
  width: number;
  height: number;
  byteSize: number;
  format: 'webp';
}

interface FoodImageRow {
  slug: string;
  dish_name: string;
  canonical_dish_id: string | null;
  category: string;
  creator: string;
  tags_json: string;
  license: string;
  attribution: string | null;
  source_url: string | null;
  license_evidence_url: string | null;
  variants_json: string;
  rating_score: number;
  rating_count: number;
}

interface AuthenticatedClient {
  id: string;
  label: string;
  owner: boolean;
  ownerId?: string;
  subscriptionId?: string;
  subscriptionActive: boolean;
  currentStart?: number;
  currentEnd?: number;
  monthlyRequestsLimit: number;
  canDownloadClean: boolean;
  requestsPerMinute: number;
  requestsPerDay: number;
}

const DEFAULT_REQUESTS_PER_MINUTE = 120;
const DEFAULT_REQUESTS_PER_DAY = 5_000;
const TIER_LIMITS = {
  free: { minute: DEFAULT_REQUESTS_PER_MINUTE, day: DEFAULT_REQUESTS_PER_DAY },
  premium: { minute: 240, day: 20_000 },
} as const;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
const IMAGE_URL_TTL_SECONDS = 15 * 60;
const API_CLIENT_COLUMNS = `id, label, requests_per_minute, requests_per_day, subscription_expires_at,
  owner_id, subscription_id, monthly_requests_limit,
  (SELECT monthly_requests_limit FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_monthly_requests_limit,
  (SELECT status FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_status,
  (SELECT razorpay_mode FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_mode,
  (SELECT current_start FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_current_start,
  (SELECT current_end FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_current_end,
  (SELECT charge_at FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_charge_at,
  (SELECT start_at FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_start_at,
  (SELECT created_at FROM acropin_subscriptions s WHERE s.razorpay_subscription_id = api_keys.subscription_id) AS subscription_created_at`;
const VARIANT_SIZES = new Set(['128', '480', '960', '1600']);
const PROHIBITED_SOURCE_HOSTS = [
  'unsplash.com', 'pexels.com', 'shutterstock.com', 'gettyimages.com',
  'istockphoto.com', 'adobe.com', 'freepik.com',
];

function isRealHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password && !(
      ['example', 'example.com', 'example.org', 'localhost', 'local', 'test', 'invalid'].includes(host) ||
      ['.example', '.example.com', '.example.org', '.localhost', '.local', '.test', '.invalid']
        .some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

function json(data: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Acropin-Domain',
    'Access-Control-Expose-Headers': 'X-Acropin-Watermarked, Retry-After',
    'Access-Control-Max-Age': '86400',
  };
}

function constantTimeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length > 512 || b.length > 512) return false;

  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function randomToken(byteLength: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function ownerClient(): AuthenticatedClient {
  return {
    id: 'owner', label: 'Acropin owner', owner: true, subscriptionActive: true,
    monthlyRequestsLimit: Number.MAX_SAFE_INTEGER, canDownloadClean: true,
    requestsPerMinute: Number.MAX_SAFE_INTEGER, requestsPerDay: Number.MAX_SAFE_INTEGER,
  };
}

function customerClient(row: ApiKeyRow, env: Env): AuthenticatedClient {
  const limits = TIER_LIMITS[row.tier ?? 'free'];
  // Customer API keys are valid only in the same Razorpay mode that created
  // their subscription. Test-mode payments never authorize production traffic.
  const subscriptionEnd = row.subscription_current_end ?? row.subscription_charge_at ?? null;
  const subscriptionActive = Boolean(row.subscription_id) &&
    row.subscription_mode === getRazorpayMode(env) &&
    ['active', 'resumed'].includes(row.subscription_status || '') &&
    typeof subscriptionEnd === 'number' && Number.isFinite(subscriptionEnd) &&
    subscriptionEnd >= Math.floor(Date.now() / 1000);
  return {
    id: row.id,
    label: row.label,
    owner: false,
    ownerId: row.owner_id ?? undefined,
    subscriptionId: row.subscription_id ?? undefined,
    subscriptionActive,
    currentStart: row.subscription_current_start ?? row.subscription_start_at ?? (row.subscription_created_at ? Math.floor(Date.parse(row.subscription_created_at) / 1000) : undefined),
    currentEnd: subscriptionEnd ?? undefined,
    // The subscription record is the source of truth so a plan-limit
    // change applies to every already-issued key on the very next request.
    monthlyRequestsLimit: Math.max(0,
      row.subscription_monthly_requests_limit ?? row.monthly_requests_limit ?? ACROPIN_MONTHLY_REQUEST_LIMIT),
    canDownloadClean: subscriptionActive,
    requestsPerMinute: Math.min(row.requests_per_minute, limits.minute),
    requestsPerDay: Math.min(row.requests_per_day, limits.day),
  };
}

async function reserveMonthlyApiRequest(env: Env, client: AuthenticatedClient, usageKind: 'api' | 'image-delivery' = 'api'): Promise<boolean> {
  if (client.owner || !client.ownerId || !client.subscriptionId) return true;
  const now = Math.floor(Date.now() / 1000);
  const periodStart = client.currentStart ?? now;
  const periodEnd = client.currentEnd ?? (periodStart + 30 * 86_400);
  const imageDeliveryCount = usageKind === 'image-delivery' ? 1 : 0;
  const result = await env.DB.prepare(`INSERT INTO customer_usage
    (owner_id, razorpay_mode, subscription_id, period_start, period_end, api_request_count, custom_image_upload_count, image_delivery_count, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)
    ON CONFLICT(owner_id, razorpay_mode, period_start) DO UPDATE SET
      subscription_id = excluded.subscription_id,
      period_end = excluded.period_end,
      api_request_count = customer_usage.api_request_count + 1,
      image_delivery_count = customer_usage.image_delivery_count + excluded.image_delivery_count,
      updated_at = excluded.updated_at
    WHERE customer_usage.api_request_count < ?`)
    .bind(client.ownerId, getRazorpayMode(env), client.subscriptionId, periodStart, periodEnd,
      imageDeliveryCount, new Date().toISOString(), client.monthlyRequestsLimit).run();
  return result.meta.changes === 1;
}

async function authenticate(request: Request, env: Env): Promise<AuthenticatedClient | null> {
  const authorization = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/iu.exec(authorization);
  const token = match?.[1]?.trim() ?? '';
  if (!token || token.length > 256) return null;

  if (env.OWNER_API_KEY && constantTimeEqual(token, env.OWNER_API_KEY)) {
    return ownerClient();
  }

  const keyHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT ${API_CLIENT_COLUMNS}, tier FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL LIMIT 1`
  ).bind(keyHash).first<ApiKeyRow>();
  return row ? customerClient(row, env) : null;
}

async function enforceCustomerLimit(client: AuthenticatedClient, env: Env, usageKind: 'api' | 'image-delivery' = 'api'): Promise<Response | null> {
  if (client.owner) return null;
  if (!client.subscriptionActive) {
    return json({ error: 'An active Acropin subscription is required to use the Food Image Library API.', code: 'SUBSCRIPTION_REQUIRED' }, 402);
  }

  const objectId = env.API_RATE_LIMITER.idFromName(client.id);
  const limiter = env.API_RATE_LIMITER.get(objectId);
  const decisionResponse = await limiter.fetch('https://rate-limiter/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestsPerMinute: client.requestsPerMinute,
      requestsPerDay: client.requestsPerDay,
      now: Date.now(),
    }),
  });
  const decision = await decisionResponse.json<{
    allowed: boolean;
    remainingMinute: number;
    remainingDay: number;
    retryAfter: number;
  }>();

  if (!decision.allowed) {
    return json(
      {
        error: 'API request limit reached.',
        retryAfterSeconds: decision.retryAfter,
        contact: env.ACCESS_CONTACT_URL,
      },
      429,
      {
        'Retry-After': String(decision.retryAfter),
        'X-RateLimit-Limit-Minute': String(client.requestsPerMinute),
        'X-RateLimit-Remaining-Minute': String(decision.remainingMinute),
        'X-RateLimit-Remaining-Day': String(decision.remainingDay),
      }
    );
  }

  if (!(await reserveMonthlyApiRequest(env, client, usageKind))) {
    return json({
      error: 'Monthly API request allowance reached. Requests reset at the next subscription billing cycle.',
      code: 'MONTHLY_QUOTA_REACHED',
      monthlyLimit: client.monthlyRequestsLimit,
    }, 429);
  }
  return null;
}

async function importImageSigningKey(env: Env, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.IMAGE_URL_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

async function signImageUrls(
  signingKey: CryptoKey,
  clientId: string,
  slug: string,
  sizes: string[],
  origin: string
): Promise<Record<string, string>> {
  const expires = Math.floor(Date.now() / 1000) + IMAGE_URL_TTL_SECONDS;
  const payload = `${clientId}\n${slug}\n${expires}`;
  const signature = await crypto.subtle.sign('HMAC', signingKey, new TextEncoder().encode(payload));
  const signatureText = toBase64Url(new Uint8Array(signature));
  return Object.fromEntries(sizes.map((size) => {
    const signedPath = `/api/v1/images/${encodeURIComponent(slug)}/${size}.webp?client=${encodeURIComponent(clientId)}&exp=${expires}&sig=${signatureText}`;
    return [size, new URL(signedPath, origin).toString()];
  }));
}

async function verifyImageUrl(
  env: Env,
  clientId: string,
  slug: string,
  expires: number,
  signatureText: string
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires < now || expires > now + IMAGE_URL_TTL_SECONDS + 30) return false;
  if (!/^[A-Za-z0-9_-]{32,64}$/u.test(signatureText)) return false;

  const payload = `${clientId}\n${slug}\n${expires}`;
  const hmacKey = await importImageSigningKey(env, 'verify');
  const normalized = signatureText.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let signature: Uint8Array;
  try {
    signature = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  } catch {
    return false;
  }
  return crypto.subtle.verify('HMAC', hmacKey, signature as BufferSource, new TextEncoder().encode(payload));
}

function normalizeDomainHost(value: string): string | null {
  try {
    const parsed = new URL(value.includes('://') ? value : `https://${value}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port ||
        parsed.pathname !== '/' || parsed.search || parsed.hash ||
        !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(parsed.hostname)) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function signatureTextToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{32,64}$/u.test(value)) return null;
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try { return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0)); }
  catch { return null; }
}

async function signDashboardAssetUrl(env: Env, clientId: string, assetId: string, domain: string, origin: string): Promise<string> {
  if (!env.IMAGE_URL_SECRET) throw new Error('IMAGE_URL_SECRET is not configured on the Worker.');
  const expires = Math.floor(Date.now() / 1000) + 3_600;
  const payload = `${clientId}\n${assetId}\n480\n${domain}\n${expires}`;
  const key = await importImageSigningKey(env, 'sign');
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const signature = toBase64Url(new Uint8Array(signed));
  const path = `/api/v1/assets/${encodeURIComponent(assetId)}/480.webp?client=${encodeURIComponent(clientId)}&domain=${encodeURIComponent(domain)}&exp=${expires}&sig=${signature}`;
  return new URL(path, origin).toString();
}

async function verifyDashboardAssetUrl(env: Env, clientId: string, assetId: string, domain: string, expires: number, signatureText: string): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires < now || expires > now + 3_630) return false;
  if (!env.IMAGE_URL_SECRET) return false;
  const signature = signatureTextToBytes(signatureText);
  if (!signature) return false;
  const payload = `${clientId}\n${assetId}\n480\n${domain}\n${expires}`;
  const key = await importImageSigningKey(env, 'verify');
  return crypto.subtle.verify('HMAC', key, signature as BufferSource, new TextEncoder().encode(payload));
}

async function findVerifiedCustomerDomain(db: D1Database, ownerId: string, hostname: string) {
  return db.prepare(`SELECT id, hostname FROM customer_domains
    WHERE owner_id = ? AND hostname = ? AND verified_at IS NOT NULL LIMIT 1`)
    .bind(ownerId, hostname).first<{ id: string; hostname: string }>();
}

function requestHost(request: Request): string | null | undefined {
  const value = request.headers.get('Origin') || request.headers.get('Referer');
  if (!value) return undefined;
  try { return new URL(value).hostname.toLowerCase(); } catch { return null; }
}

async function handleSignedDashboardAsset(request: Request, env: Env, url: URL, context: ExecutionContext): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, HEAD' });
  }
  const match = /^\/api\/v1\/assets\/([A-Za-z0-9_-]{8,64})\/480\.webp$/u.exec(url.pathname);
  if (!match) return json({ error: 'Image not found.' }, 404);
  const assetId = match[1];
  const clientId = url.searchParams.get('client') || '';
  const domain = url.searchParams.get('domain') || '';
  const expires = Number(url.searchParams.get('exp') || 0);
  const signature = url.searchParams.get('sig') || '';
  if (!clientId || clientId.length > 80 ||
      !(await verifyDashboardAssetUrl(env, clientId, assetId, domain, expires, signature))) {
    return json({ error: 'This image link is invalid or expired. Fetch a fresh library response using your API key.' }, 401);
  }

  let client: AuthenticatedClient;
  if (clientId === 'owner') {
    // The internal owner API key may mint short-lived URLs for public shared
    // assets. The signed token is the bearer credential for this delivery.
    client = ownerClient();
  } else {
    const row = await env.DB.prepare(`SELECT ${API_CLIENT_COLUMNS}, tier FROM api_keys
      WHERE id = ? AND revoked_at IS NULL LIMIT 1`)
      .bind(clientId).first<ApiKeyRow>();
    if (!row) return json({ error: 'The API key used to create this image link was revoked.' }, 401);
    client = customerClient(row, env);
  }
  let allowedDomain = '';
  if (!client.owner) {
    const normalized = normalizeDomainHost(domain);
    if (!normalized || !client.ownerId) return json({ error: 'A verified customer domain is required.' }, 403);
    const verifiedDomain = await findVerifiedCustomerDomain(env.DB, client.ownerId, normalized);
    if (!verifiedDomain) return json({ error: 'This API key is not authorized for the requested domain.' }, 403);
    const host = requestHost(request);
    // Some customer sites deliberately use Referrer-Policy: no-referrer, and
    // server-side image proxies have neither Origin nor Referer. The signed URL
    // already binds this verified domain, client key, asset and five-minute TTL.
    // When the browser supplies an origin/referrer, enforce an exact host match.
    if (host !== undefined && host !== normalized) {
      return json({ error: 'Image delivery is restricted to the registered customer website.' }, 403);
    }
    allowedDomain = normalized;
  }

  const asset = await assetById(env.DB, assetId);
  if (!asset || asset.approvalStatus !== 'approved') {
    return json({ error: 'Image is no longer available in the approved library.' }, 404);
  }
  const isPublic = (asset.visibility ?? 'public') === 'public';
  const isOwnedPrivate = !isPublic && Boolean(client.ownerId) && asset.contributorId === client.ownerId;
  if (!isPublic && !isOwnedPrivate) return json({ error: 'This image is not available to this customer.' }, 403);

  // Count only image requests that pass subscription, domain and asset checks.
  const limitResponse = await enforceCustomerLimit(client, env, 'image-delivery');
  if (limitResponse) return limitResponse;

  const sourceKey = asset.storageKey;
  const cache = (caches as CacheStorage & { default: Cache }).default;
  const cacheKey = new Request(`${url.origin}/__acropin_paid_assets/${encodeURIComponent(asset.id)}?v=${encodeURIComponent(asset.updatedAt || '')}`);
  let response = await cache.match(cacheKey);
  if (!response) {
    const object = await env.FOOD_ASSETS.get(sourceKey);
    if (!object?.body) return json({ error: 'Image file is missing from storage.' }, 404);
    const transformed = await env.IMAGES.input(object.body)
      .transform({ width: 480, height: 480, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: menuImageQuality(480), anim: false });
    response = transformed.response({
      headers: {
        'Content-Type': 'image/webp',
        'X-Content-Type-Options': 'nosniff',
        'X-Acropin-Watermarked': '0',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        // This response is stored only in the Worker Cache under a synthetic
        // asset-version key after authentication; the customer-facing response
        // below is always rewritten to private, short-lived caching.
        'Cache-Control': 'public, max-age=3600',
        ...(allowedDomain ? { 'Access-Control-Allow-Origin': `https://${allowedDomain}`, Vary: 'Origin' } : {}),
      },
    });
    context.waitUntil(cache.put(cacheKey, response.clone()));
  }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, max-age=60');
  headers.set('X-Acropin-Watermarked', '0');
  if (allowedDomain) headers.set('Access-Control-Allow-Origin', `https://${allowedDomain}`);
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(response.body, { status: response.status, headers });
}

async function handleDashboardLibraryLookup(
  request: Request,
  env: Env,
  url: URL,
  client: AuthenticatedClient,
): Promise<Response> {
  let domain = '';
  if (!client.owner) {
    domain = normalizeDomainHost(request.headers.get('X-Acropin-Domain') || '') || '';
    if (!domain || !client.ownerId) {
      return json({ error: 'Register and verify a customer domain, then send it in X-Acropin-Domain.', code: 'VERIFIED_DOMAIN_REQUIRED' }, 403);
    }
    if (!(await findVerifiedCustomerDomain(env.DB, client.ownerId, domain))) {
      return json({ error: 'This API key is not authorized for the requested domain.', code: 'DOMAIN_NOT_VERIFIED' }, 403);
    }
    const origin = request.headers.get('Origin');
    if (origin && normalizeDomainHost(origin) !== domain) {
      return json({ error: 'The browser origin does not match the verified customer domain.' }, 403);
    }
  }

  if (!client.owner && !env.IMAGE_URL_SECRET) {
    return json({ error: 'Signed image delivery is not configured. Contact Acropin support.' }, 503);
  }

  // Validate domain ownership before charging API quota for an invalid caller.
  const limitResponse = await enforceCustomerLimit(client, env);
  if (limitResponse) return limitResponse;

  let lookupRequest = request;
  if (url.pathname === '/api/v1/catalog' || url.pathname.startsWith('/api/v1/catalog/')) {
    const target = new URL(url);
    const suffix = target.pathname.slice('/api/v1/catalog'.length).replace(/^\/+|\/+$/gu, '');
    target.pathname = '/api/v1/library';
    if (suffix) {
      let slug = '';
      try { slug = decodeURIComponent(suffix); }
      catch { return json({ error: 'Invalid image slug encoding.' }, 400); }
      if (!/^[a-z0-9_-]{1,100}$/u.test(slug)) return json({ error: 'Invalid food image slug.' }, 400);
      target.searchParams.set('slug', slug);
    }
    if (!target.searchParams.has('q') && target.searchParams.has('search')) {
      target.searchParams.set('q', target.searchParams.get('search') || '');
    }
    lookupRequest = new Request(target, request);
  }

  const response = client.owner
    ? await lookupDashboardImages(lookupRequest, env)
    : await lookupDashboardImages(lookupRequest, env, {
      ownerId: client.ownerId!,
      createImageUrl: (asset) => signDashboardAssetUrl(env, client.id, asset.id, domain, url.origin),
    });
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders())) headers.set(name, value);
  const origin = request.headers.get('Origin');
  headers.set('Access-Control-Allow-Origin', origin && domain ? origin : '*');
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Origin');
  return new Response(response.body, { status: response.status, headers });
}

function parseVariants(row: FoodImageRow): Record<string, ImageVariant> {
  try {
    const parsed = JSON.parse(row.variants_json) as Record<string, ImageVariant>;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function slugIsValid(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug) && slug.length <= 64;
}

function dimensionsAtMaxEdge(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function handleCatalogRequest(request: Request, env: Env, client: AuthenticatedClient): Promise<Response> {
  const url = new URL(request.url);
  const search = (url.searchParams.get('search') ?? '').trim().slice(0, 100).toLowerCase();
  const category = (url.searchParams.get('category') ?? '').trim().slice(0, 80).toLowerCase();
  const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get('limit') ?? '24', 10) || 24));
  const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0));
  const slug = url.pathname.startsWith('/api/v1/catalog/')
    ? decodeURIComponent(url.pathname.slice('/api/v1/catalog/'.length))
    : null;

  if (slug && !slugIsValid(slug)) return json({ error: 'Invalid food image slug.' }, 400);

  const canonicalDishId = (url.searchParams.get('dishId') ?? '').trim().slice(0, 100);
  let query = `SELECT slug, dish_name, canonical_dish_id, category, creator, tags_json, license, attribution, source_url, license_evidence_url, variants_json, rating_score, rating_count
    FROM food_images WHERE approval_status = 'approved'`;
  const bindings: (string | number)[] = [];
  if (slug) {
    query += ' AND slug = ?';
    bindings.push(slug);
  }
  if (category) {
    query += ' AND lower(category) = ?';
    bindings.push(category);
  }
  if (canonicalDishId) {
    query += ' AND canonical_dish_id = ?';
    bindings.push(canonicalDishId);
  }
  if (search) {
    query += ' AND (lower(dish_name) LIKE ? OR lower(slug) LIKE ? OR lower(tags_json) LIKE ?)';
    const pattern = `%${search}%`;
    bindings.push(pattern, pattern, pattern);
  }
  query += ' ORDER BY rating_score DESC, dish_name LIMIT ? OFFSET ?';
  bindings.push(limit + 1, offset);

  const results = await env.DB.prepare(query).bind(...bindings).all<FoodImageRow>();
  const selectedRows = results.results ?? [];
  const hasMore = selectedRows.length > limit;
  const pageRows = selectedRows.slice(0, limit);
  const signingKey = pageRows.length ? await importImageSigningKey(env, 'sign') : null;
  const assets = await Promise.all(pageRows.map(async (row) => {
    let tags: string[] = [];
    try {
      const decoded = JSON.parse(row.tags_json) as unknown;
      if (Array.isArray(decoded)) tags = decoded.filter((tag): tag is string => typeof tag === 'string');
    } catch {
      tags = [];
    }
    const variants = parseVariants(row);
    const master = variants.source;
    const imageSizes = master?.objectKey
      ? [...VARIANT_SIZES].filter((size) => Number(size) <= Math.max(master.width, master.height))
      : Object.keys(variants).filter((size) => VARIANT_SIZES.has(size) && variants[size]?.objectKey);
    const signedUrls = imageSizes.length
      ? await signImageUrls(signingKey!, client.id, row.slug, imageSizes, url.origin)
      : {};
    const publicVariants: Record<string, {
      width: number;
      height: number;
      byteSize?: number;
      format: 'webp' | 'auto';
      url: string;
    }> = {};
    for (const size of imageSizes) {
      const storedVariant = variants[size];
      const variant = master?.objectKey
        ? { ...dimensionsAtMaxEdge(master.width, master.height, Number(size)), byteSize: undefined }
        : storedVariant;
      if (!variant) continue;
      const signedUrl = signedUrls[size];
      if (!signedUrl) continue;
      publicVariants[size] = {
        width: variant.width,
        height: variant.height,
        byteSize: variant.byteSize,
        format: master?.objectKey ? 'auto' : 'webp',
        url: signedUrl,
      };
    }
    return {
      slug: row.slug,
      dishName: row.dish_name,
      canonicalDishId: row.canonical_dish_id,
      category: row.category,
      creator: row.creator,
      tags,
      license: row.license,
      attribution: row.attribution,
      sourceUrl: row.source_url,
      licenseEvidenceUrl: row.license_evidence_url,
      variants: publicVariants,
    };
  }));

  if (slug && assets.length === 0) return json({ error: 'Food image not found.' }, 404);
  return json({ assets, total: assets.length, hasMore, nextOffset: hasMore ? offset + assets.length : null, watermarked: !client.canDownloadClean, contact: env.ACCESS_CONTACT_URL });
}

async function handleSignedImage(request: Request, env: Env, url: URL, context: ExecutionContext): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, OPTIONS' });
  const pathname = decodeURIComponent(url.pathname);
  const match = /^\/api\/v1\/images\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(128|480|960|1600)\.webp$/u.exec(pathname);
  if (!match) return json({ error: 'Image not found.' }, 404);

  const [, slug, size] = match;
  const clientId = url.searchParams.get('client') ?? '';
  const expiry = Number.parseInt(url.searchParams.get('exp') ?? '', 10);
  const signature = url.searchParams.get('sig') ?? '';
  if (!clientId || clientId.length > 80 || !(await verifyImageUrl(env, clientId, slug, expiry, signature))) {
    return json({ error: 'This image link is invalid or expired. Fetch a new catalog response with your API key.' }, 401);
  }

  let client = ownerClient();
  if (clientId !== 'owner') {
    const row = await env.DB.prepare(
      `SELECT ${API_CLIENT_COLUMNS}, tier FROM api_keys WHERE id = ? AND revoked_at IS NULL LIMIT 1`
    ).bind(clientId).first<ApiKeyRow>();
    if (!row) return json({ error: 'The API key used to create this image link was revoked.' }, 401);
    client = customerClient(row, env);
    if (!client.ownerId) return json({ error: 'This legacy image link is no longer supported. Fetch a fresh library response.' }, 403);
    const host = requestHost(request);
    if (!host || !(await findVerifiedCustomerDomain(env.DB, client.ownerId, host))) {
      return json({ error: 'Image delivery is restricted to verified customer domains.' }, 403);
    }
  }

  const limitResponse = await enforceCustomerLimit(client, env, 'image-delivery');
  if (limitResponse) return limitResponse;

  const image = await env.DB.prepare(
    "SELECT variants_json FROM food_images WHERE slug = ? AND approval_status = 'approved' LIMIT 1"
  ).bind(slug).first<{ variants_json: string }>();
  if (!image) return json({ error: 'Food image not found.' }, 404);

  let variants: Record<string, ImageVariant>;
  try {
    variants = JSON.parse(image.variants_json) as Record<string, ImageVariant>;
  } catch {
    return json({ error: 'Image variant metadata is invalid.' }, 500);
  }
  const edge = Number(size);
  const master = variants.source;
  if (master?.objectKey && edge > Math.max(master.width, master.height)) {
    return json({ error: 'This source image does not have enough pixels for the requested size.' }, 404);
  }

  const source = master?.objectKey ? master : variants[size];
  if (!source?.objectKey) return json({ error: 'Requested image size is not available.' }, 404);

  const requestedFormat = (url.searchParams.get('format') ?? 'auto').toLowerCase();
  if (!['auto', 'webp', 'avif', 'jpeg', 'png'].includes(requestedFormat)) {
    return json({ error: 'format must be auto, webp, avif, jpeg, or png.' }, 400);
  }
  const format = requestedFormat === 'auto'
    ? master?.objectKey ? negotiatePhotoFormat(request.headers.get('Accept') ?? '') : 'webp'
    : requestedFormat;
  const formatMime = `image/${format}` as 'image/webp' | 'image/avif' | 'image/jpeg' | 'image/png';
  const watermarked = !client.canDownloadClean;
  const cacheKey = new Request(
    `${url.origin}/__acropin_delivery_v2/${encodeURIComponent(source.objectKey)}?edge=${size}&format=${format}&watermark=${watermarked}`
  );
  const cache = (caches as CacheStorage & { default: Cache }).default;
  let response = await cache.match(cacheKey);

  if (!response) {
    const object = await env.FOOD_ASSETS.get(source.objectKey);
    if (!object?.body) return json({ error: 'Image file is missing from storage.' }, 404);
    const headers = {
      ...corsHeaders(),
      'Cache-Control': 'public, max-age=3600, s-maxage=86400',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Acropin-Watermarked': String(watermarked),
    };

    if (!master?.objectKey && !watermarked && format === 'webp') {
      response = new Response(object.body, { headers: { ...headers, 'Content-Type': 'image/webp' } });
    } else {
      const sourceImage = env.IMAGES.input(object.body).transform({ width: edge, height: edge, fit: 'scale-down' });
      const dimensions = dimensionsAtMaxEdge(source.width, source.height, edge);
      const watermark = watermarked
        ? env.IMAGES.input(new Blob([previewWatermark()]).stream()).transform({
          width: previewWatermarkWidth(dimensions.width, dimensions.height),
        })
        : null;
      const composed = watermark ? sourceImage.draw(watermark, { top: 0, left: 0 }) : sourceImage;
      response = (await composed.output({ format: formatMime, quality: menuImageQuality(edge), anim: false })).response({ headers });
    }

    context.waitUntil(cache.put(cacheKey, response.clone()));
  }

  // Authorization is rechecked on every request. Only the internal cache
  // stores bytes, with clean and preview images in separate entries.
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  if (requestedFormat === 'auto') headers.set('Vary', 'Accept');
  return new Response(response.body, { status: response.status, headers });
}

async function requireOwner(request: Request, env: Env): Promise<boolean> {
  const authorization = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/iu.exec(authorization);
  const token = match?.[1]?.trim() ?? '';
  return Boolean(env.OWNER_API_KEY && token && constantTimeEqual(token, env.OWNER_API_KEY));
}

async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await requireOwner(request, env))) return json({ error: 'Owner API key required.' }, 401);

  if (request.method === 'GET' && url.pathname === '/api/v1/admin/storage') {
    const prefix = url.searchParams.get('prefix') ?? '';
    const cursor = url.searchParams.get('cursor') || undefined;
    const [page, catalog] = await Promise.all([
      env.FOOD_ASSETS.list({ prefix, cursor, delimiter: '/', limit: 100 }),
      env.DB.prepare('SELECT approval_status AS status, COUNT(*) AS count FROM food_images GROUP BY approval_status').all(),
    ]);
    return json({
      prefix,
      folders: page.delimitedPrefixes,
      objects: page.objects.map(({ key, size }) => ({ key, size })),
      nextCursor: page.truncated ? page.cursor : null,
      catalog: catalog.results,
      imageSigningConfigured: Boolean(env.IMAGE_URL_SECRET),
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/v1/admin/keys') {
    const result = await env.DB.prepare(
      `SELECT ${API_CLIENT_COLUMNS}, created_at, revoked_at FROM api_keys ORDER BY created_at DESC LIMIT 200`
    ).all();
    return json({ keys: result.results ?? [] });
  }

  if (request.method === 'POST' && url.pathname === '/api/v1/admin/keys') {
    let body: { label?: unknown; requestsPerMinute?: unknown; requestsPerDay?: unknown };
    try {
      body = await request.json() as typeof body;
    } catch {
      return json({ error: 'Request body must be valid JSON.' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Request body must be a JSON object.' }, 400);
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '';
    const requestedTier = (body as { tier?: unknown }).tier ?? 'free';
    if (requestedTier !== 'free' && requestedTier !== 'premium') return json({ error: 'Tier must be free or premium.' }, 400);
    const limits = TIER_LIMITS[requestedTier];
    const rpm = body.requestsPerMinute === undefined ? limits.minute : Number(body.requestsPerMinute);
    const daily = body.requestsPerDay === undefined ? limits.day : Number(body.requestsPerDay);
    if (label.length < 2) return json({ error: 'Set a descriptive label of at least 2 characters.' }, 400);
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > limits.minute) {
      return json({ error: `requestsPerMinute must be between 1 and ${limits.minute}.` }, 400);
    }
    if (!Number.isInteger(daily) || daily < 1 || daily > limits.day) {
      return json({ error: `requestsPerDay must be between 1 and ${limits.day}.` }, 400);
    }

    const id = crypto.randomUUID();
    const key = `acropin_live_${randomToken(32)}`;
    await env.DB.prepare(
      'INSERT INTO api_keys (id, key_hash, label, requests_per_minute, requests_per_day, created_at, tier) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, await sha256Hex(key), label, rpm, daily, new Date().toISOString(), requestedTier).run();
    return json({ id, label, apiKey: key, plan: 'preview', requestsPerMinute: rpm, requestsPerDay: daily, warning: 'Copy this key now. It is shown only once.' }, 201);
  }

  const keyRevoke = /^\/api\/v1\/admin\/keys\/([0-9a-f-]{36})$/u.exec(url.pathname);
  const subscriptionRoute = /^\/api\/v1\/admin\/keys\/([0-9a-f-]{36})\/subscription$/u.exec(url.pathname);
  if (request.method === 'PUT' && subscriptionRoute) {
    const body = await request.json<{ expiresAt?: unknown }>().catch(() => null);
    const expiration = body?.expiresAt;
    let timestamp: number | null = null;
    if (expiration !== null) {
      if (typeof expiration !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(expiration)) {
        return json({ error: 'Set expiresAt to a future UTC date and time, or null for preview access.' }, 400);
      }
      timestamp = Date.parse(expiration);
      if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
        return json({ error: 'Subscription expiration must be in the future.' }, 400);
      }
    }
    const result = await env.DB.prepare(
      'UPDATE api_keys SET subscription_expires_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).bind(timestamp, subscriptionRoute[1]).run();
    if (!result.meta.changes) return json({ error: 'Active API key not found.' }, 404);
    return json({ plan: timestamp === null ? 'preview' : 'subscriber', expiresAt: timestamp === null ? null : new Date(timestamp).toISOString() });
  }
  if (request.method === 'DELETE' && keyRevoke) {
    const result = await env.DB.prepare(
      'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).bind(new Date().toISOString(), keyRevoke[1]).run();
    if (!result.meta.changes) return json({ error: 'Active API key not found.' }, 404);
    return json({ success: true, revokedKeyId: keyRevoke[1] });
  }

  const upsertMatch = /^\/api\/v1\/admin\/catalog\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(url.pathname);
  if (request.method === 'PUT' && upsertMatch) {
    const slug = upsertMatch[1];
    let body: Record<string, unknown>;
    try {
      body = await request.json() as Record<string, unknown>;
    } catch {
      return json({ error: 'Request body must be valid JSON.' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Request body must be a JSON object.' }, 400);
    const dishName = typeof body.dishName === 'string' ? body.dishName.trim().slice(0, 120) : '';
    const canonicalDishId = typeof body.canonicalDishId === 'string' ? body.canonicalDishId.trim().slice(0, 100) : null;
    const category = typeof body.category === 'string' ? body.category.trim().slice(0, 80) : '';
    const creator = typeof body.creator === 'string' ? body.creator.trim().slice(0, 200) : '';
    const license = typeof body.license === 'string' ? body.license.trim().slice(0, 80) : '';
    const tags = Array.isArray(body.tags)
      ? [...new Set(body.tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 30)
      : [];
    const attribution = typeof body.attribution === 'string' ? body.attribution.trim().slice(0, 500) : null;
    const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim().slice(0, 2048) : null;
    const licenseEvidenceUrl = typeof body.licenseEvidenceUrl === 'string' ? body.licenseEvidenceUrl.trim().slice(0, 2048) : null;
    const requestedSizes = Array.isArray(body.variantSizes)
      ? body.variantSizes.filter((size): size is string => typeof size === 'string')
      : null;
    if (dishName.length < 2 || /replace with/i.test(dishName) || !category || !creator || !license || tags.length === 0) {
      return json({ error: 'Provide a real dishName, category, creator, license, and at least one useful tag.' }, 400);
    }
    if (/your name|community contributor|rightsholder/i.test(creator)) {
      return json({ error: 'Creator must identify the actual image creator or rightsholder.' }, 400);
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(category)) return json({ error: 'category must be lowercase kebab-case.' }, 400);
    if (license !== 'CC0-1.0' && license !== 'CC-BY-4.0') return json({ error: 'license must be CC0-1.0 or CC-BY-4.0.' }, 400);
    if (license === 'CC-BY-4.0' && !attribution) return json({ error: 'Attribution text is required for CC-BY-4.0.' }, 400);
    if (!sourceUrl || !licenseEvidenceUrl || !isRealHttpsUrl(sourceUrl) || !isRealHttpsUrl(licenseEvidenceUrl)) {
      return json({ error: 'Provide real HTTPS source and image-specific license evidence URLs.' }, 400);
    }
    const source = new URL(sourceUrl);
    const evidence = new URL(licenseEvidenceUrl);
    if (source.toString() === evidence.toString()) {
      return json({ error: 'The source link is not license evidence; provide a separate rights record.' }, 400);
    }
    if (PROHIBITED_SOURCE_HOSTS.some((host) => source.hostname === host || source.hostname.endsWith(`.${host}`))) {
      return json({ error: 'Stock-image sources require image-specific redistribution permission.' }, 400);
    }
    if (requestedSizes && requestedSizes.some((size) => !VARIANT_SIZES.has(size))) {
      return json({ error: 'variantSizes may contain only 480, 960, and 1600.' }, 400);
    }

    const now = new Date().toISOString();
    await env.DB.prepare(`INSERT INTO food_images (slug, dish_name, canonical_dish_id, category, creator, tags_json, license, attribution, source_url, license_evidence_url, variants_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
      ON CONFLICT(slug) DO UPDATE SET dish_name = excluded.dish_name, canonical_dish_id = excluded.canonical_dish_id,
        category = excluded.category, creator = excluded.creator, tags_json = excluded.tags_json,
        license = excluded.license, attribution = excluded.attribution, source_url = excluded.source_url,
        license_evidence_url = excluded.license_evidence_url,
        variants_json = CASE WHEN ?13 IS NULL THEN food_images.variants_json ELSE (
          SELECT json_group_object(key, json(value))
          FROM json_each(CASE WHEN json_valid(food_images.variants_json) THEN food_images.variants_json ELSE '{}' END)
          WHERE key IN (SELECT value FROM json_each(?13))
        ) END,
        approval_status = 'approved', updated_at = excluded.updated_at`)
      .bind(slug, dishName, canonicalDishId, category, creator, JSON.stringify(tags), license, attribution,
        sourceUrl, licenseEvidenceUrl, now, now, requestedSizes ? JSON.stringify(requestedSizes) : null).run();
    return json({ success: true, slug, next: `Upload the single high-resolution WebP master to /api/v1/admin/catalog/${slug}/source.webp` });
  }

  const sourceUploadMatch = /^\/api\/v1\/admin\/catalog\/([a-z0-9]+(?:-[a-z0-9]+)*)\/source\.webp$/u.exec(url.pathname);
  if (request.method === 'PUT' && sourceUploadMatch) {
    const slug = sourceUploadMatch[1];
    if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('image/webp')) {
      return json({ error: 'Upload the normalized high-resolution master as image/webp.' }, 415);
    }
    const declaredLength = Number(request.headers.get('Content-Length') ?? 0);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 1 || declaredLength > MAX_IMAGE_SOURCE_BYTES) {
      return json({ error: 'Provide a non-empty source image with Content-Length no greater than 20 MB.' }, 413);
    }
    const buffer = await request.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > MAX_IMAGE_SOURCE_BYTES || buffer.byteLength !== declaredLength) {
      return json({ error: 'Source image is empty, too large, or its Content-Length did not match.' }, 413);
    }
    const bytes = new Uint8Array(buffer);
    const isWebp = bytes.byteLength >= 12
      && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    if (!isWebp) return json({ error: 'The uploaded source is not a valid WebP container.' }, 415);

    const info = await env.IMAGES.info(new Blob([buffer]).stream()).catch(() => null);
    if (!info || !('width' in info) || info.format !== 'image/webp') {
      return json({ error: 'The uploaded source must be a readable WebP image.' }, 415);
    }
    const { width, height } = info;
    if (width !== Number(request.headers.get('X-Source-Width')) || height !== Number(request.headers.get('X-Source-Height'))) {
      return json({ error: 'Declared dimensions do not match the uploaded image.' }, 400);
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        Math.max(width, height) > 1600 || width * height > 2_560_000) {
      return json({ error: 'Source dimensions must be positive integers with a maximum edge of 1600 pixels.' }, 400);
    }
    const row = await env.DB.prepare('SELECT slug FROM food_images WHERE slug = ? LIMIT 1')
      .bind(slug).first<{ slug: string }>();
    if (!row) return json({ error: 'Create the catalog record before uploading its source image.' }, 404);
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const objectKey = `food-assets/${slug}/source/${contentHash}.webp`;
    const source: ImageVariant = { objectKey, width, height, byteSize: buffer.byteLength, format: 'webp' };
    if (!await reserveUpload(env.DB, 'v1-owner-key', Number(env.CONTRIBUTOR_DAILY_LIMIT))) {
      return json({ error: 'Daily image upload limit reached.' }, 429);
    }
    await env.FOOD_ASSETS.put(objectKey, buffer, {
      httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' },
      customMetadata: { slug, sourceHash: contentHash },
    });
    const updated = await env.DB.prepare('UPDATE food_images SET variants_json = ?, updated_at = ? WHERE slug = ?')
      .bind(JSON.stringify({ source }), new Date().toISOString(), slug).run();
    if (!updated.meta.changes) return json({ error: 'Catalog entry no longer exists.' }, 404);
    return json({ success: true, slug, width, height, byteSize: buffer.byteLength, storedObjectsPerImage: 1 });
  }

  const uploadMatch = /^\/api\/v1\/admin\/catalog\/([a-z0-9]+(?:-[a-z0-9]+)*)\/variants\/(480|960|1600)\.webp$/u.exec(url.pathname);
  if (request.method === 'PUT' && uploadMatch) {
    const [, slug, size] = uploadMatch;
    if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('image/webp')) {
      return json({ error: 'Upload a processed image/webp file.' }, 415);
    }
    const declaredLength = Number(request.headers.get('Content-Length') ?? 0);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 1 || declaredLength > MAX_IMAGE_BYTES) {
      return json({ error: 'Provide a non-empty image with Content-Length no greater than 10 MB.' }, 413);
    }
    const buffer = await request.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > MAX_IMAGE_BYTES || buffer.byteLength !== declaredLength) {
      return json({ error: 'Image is empty, too large, or its Content-Length did not match.' }, 413);
    }
    const bytes = new Uint8Array(buffer);
    const isWebp = bytes.byteLength >= 12
      && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    if (!isWebp) return json({ error: 'The uploaded file is not a valid WebP container.' }, 415);

    // The size in the route is the variant's maximum edge, not a square
    // dimension. The catalog sync sends the actual aspect-preserving size.
    const info = await env.IMAGES.info(new Blob([buffer]).stream()).catch(() => null);
    if (!info || !('width' in info) || info.format !== 'image/webp') {
      return json({ error: 'The uploaded variant must be a readable WebP image.' }, 415);
    }
    const { width, height } = info;
    const widthHeader = request.headers.get('X-Variant-Width');
    const heightHeader = request.headers.get('X-Variant-Height');
    if ((widthHeader !== null && width !== Number(widthHeader)) || (heightHeader !== null && height !== Number(heightHeader))) {
      return json({ error: 'Declared dimensions do not match the uploaded image.' }, 400);
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || Math.max(width, height) > Number(size)) {
      return json({ error: `Variant dimensions must be positive integers with a maximum edge no greater than ${size}px.` }, 400);
    }

    const row = await env.DB.prepare('SELECT slug FROM food_images WHERE slug = ? LIMIT 1').bind(slug).first<{ slug: string }>();
    if (!row) return json({ error: 'Create the catalog record before uploading its variants.' }, 404);
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const objectKey = `food-assets/${slug}/${size}/${contentHash}.webp`;
    if (!await reserveUpload(env.DB, 'v1-owner-key', Number(env.CONTRIBUTOR_DAILY_LIMIT))) {
      return json({ error: 'Daily image upload limit reached.' }, 429);
    }
    await env.FOOD_ASSETS.put(objectKey, buffer, {
      httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' },
      customMetadata: { slug, size },
    });
    const variant: ImageVariant = { objectKey, width, height, byteSize: buffer.byteLength, format: 'webp' };
    const updated = await env.DB.prepare(`UPDATE food_images
      SET variants_json = json_set(
        CASE WHEN json_valid(variants_json) THEN
          CASE WHEN json_type(variants_json, '$') = 'object' THEN variants_json ELSE '{}' END
        ELSE '{}' END,
        ?, json(?)
      ), updated_at = ?
      WHERE slug = ?`)
      .bind(`$."${size}"`, JSON.stringify(variant), new Date().toISOString(), slug).run();
    if (!updated.meta.changes) return json({ error: 'Catalog entry no longer exists.' }, 404);
    return json({ success: true, slug, size, byteSize: buffer.byteLength });
  }

  const catalogDelete = /^\/api\/v1\/admin\/catalog\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(url.pathname);
  if (request.method === 'DELETE' && catalogDelete) {
    const slug = catalogDelete[1];
    const row = await env.DB.prepare('SELECT variants_json FROM food_images WHERE slug = ? LIMIT 1').bind(slug).first<{ variants_json: string }>();
    if (!row) return json({ error: 'Catalog entry not found.' }, 404);
    const variants = JSON.parse(row.variants_json) as Record<string, ImageVariant>;
    await Promise.all(Object.values(variants).map((variant) => env.FOOD_ASSETS.delete(variant.objectKey)));
    await env.DB.prepare('DELETE FROM food_images WHERE slug = ?').bind(slug).run();
    return json({ success: true, slug });
  }

  return json({ error: 'Admin API route not found.' }, 404);
}

export class ApiKeyRateLimiter {
  private readonly storage: DurableObjectStorage;

  constructor(state: DurableObjectState) {
    this.storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const body = await request.json() as {
      requestsPerMinute: number;
      requestsPerDay: number;
      now: number;
    };
    const rpm = Math.max(1, Math.floor(body.requestsPerMinute));
    const daily = Math.max(1, Math.floor(body.requestsPerDay));
    const nowSeconds = Math.floor((Number.isFinite(body.now) ? body.now : Date.now()) / 1000);
    const minuteWindow = Math.floor(nowSeconds / 60);
    const dayWindow = Math.floor(nowSeconds / 86_400);

    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS counters (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      minute_window INTEGER NOT NULL,
      minute_count INTEGER NOT NULL,
      day_window INTEGER NOT NULL,
      day_count INTEGER NOT NULL
    )`);

    const current = this.storage.sql.exec<{
      minute_window: number;
      minute_count: number;
      day_window: number;
      day_count: number;
    }>('SELECT minute_window, minute_count, day_window, day_count FROM counters WHERE id = 1').toArray()[0];

    const minuteCount = current?.minute_window === minuteWindow ? current.minute_count : 0;
    const dayCount = current?.day_window === dayWindow ? current.day_count : 0;
    const minuteBlocked = minuteCount >= rpm;
    const dayBlocked = dayCount >= daily;
    const retryAfter = minuteBlocked
      ? Math.max(1, 60 - (nowSeconds % 60))
      : Math.max(1, 86_400 - (nowSeconds % 86_400));

    if (!minuteBlocked && !dayBlocked) {
      this.storage.sql.exec(`INSERT INTO counters (id, minute_window, minute_count, day_window, day_count)
        VALUES (1, ?, 1, ?, 1)
        ON CONFLICT(id) DO UPDATE SET
          minute_window = excluded.minute_window,
          minute_count = CASE WHEN counters.minute_window = excluded.minute_window THEN counters.minute_count + 1 ELSE 1 END,
          day_window = excluded.day_window,
          day_count = CASE WHEN counters.day_window = excluded.day_window THEN counters.day_count + 1 ELSE 1 END`,
      minuteWindow, dayWindow);
    }

    return Response.json({
      allowed: !minuteBlocked && !dayBlocked,
      remainingMinute: Math.max(0, rpm - minuteCount - (minuteBlocked || dayBlocked ? 0 : 1)),
      remainingDay: Math.max(0, daily - dayCount - (minuteBlocked || dayBlocked ? 0 : 1)),
      retryAfter: minuteBlocked || dayBlocked ? retryAfter : 0,
    });
  }
}

export default {
  async scheduled(_event: ScheduledController, env: Env) { await expireDashboardAssets(env); },
  async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return json({ error: 'Static assets are not configured.' }, 404);
    }
    if (!url.pathname.startsWith('/api/v1/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
      try {
        return await handleDashboardApi(request, env, url, context);
      } catch (error) {
        console.error('Acropin dashboard API request failed:', error);
        return json({ error: 'Internal API error.' }, 500);
      }
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });

    try {
      if (url.pathname === '/api/v1/health' && request.method === 'GET') {
        return json({
          ok: true,
          service: 'Acropin Food Images API',
          deliveryPolicy: 'subscription-watermark-v1',
          contact: env.ACCESS_CONTACT_URL,
        });
      }

      if (url.pathname.startsWith('/api/v1/assets/')) return await handleSignedDashboardAsset(request, env, url, context);
      if (url.pathname.startsWith('/api/v1/images/')) return await handleSignedImage(request, env, url, context);
      if (url.pathname.startsWith('/api/v1/admin/')) return await handleAdmin(request, env, url);

      if (url.pathname === '/api/v1/library' || url.pathname === '/api/v1/library/match') {
        const client = await authenticate(request, env);
        if (!client) return json({ error: 'API access requires an approved key.' }, 401);
        return await handleDashboardLibraryLookup(request, env, url, client);
      }

      if (url.pathname === '/api/v1/catalog' || url.pathname.startsWith('/api/v1/catalog/')) {
        const rateMatch = /^\/api\/v1\/catalog\/([a-z0-9]+(?:-[a-z0-9]+)*)\/rate$/u.exec(url.pathname);
        if (rateMatch && request.method === 'POST') {
          const client = await authenticate(request, env);
          if (!client) return json({ error: 'API access requires an approved key.', contact: env.ACCESS_CONTACT_URL }, 401);
          const limitResponse = await enforceCustomerLimit(client, env);
          if (limitResponse) return limitResponse;
          const body = (await request.json().catch(() => ({}))) as { rating?: unknown };
          const rating = Number(body.rating);
          if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
            return json({ error: 'rating must be a number between 1 and 5.' }, 400);
          }
          const updated = await env.DB.prepare(
            `UPDATE food_images
             SET rating_score = ((rating_score * rating_count) + ?) / (rating_count + 1),
                 rating_count = rating_count + 1,
                 updated_at = ?
             WHERE slug = ? AND approval_status = 'approved'`
          ).bind(rating, new Date().toISOString(), rateMatch[1]).run();
          if (!updated.meta.changes) return json({ error: 'Food image not found.' }, 404);
          const row = await env.DB.prepare('SELECT slug, rating_score, rating_count FROM food_images WHERE slug = ? LIMIT 1')
            .bind(rateMatch[1]).first<{ slug: string; rating_score: number; rating_count: number }>();
          return json({ success: true, slug: rateMatch[1], ratingScore: row?.rating_score ?? rating, ratingCount: row?.rating_count ?? 1 });
        }
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, OPTIONS' });
        const client = await authenticate(request, env);
        if (!client) return json({ error: 'API access requires an approved key. Contact the owner to request access.', contact: env.ACCESS_CONTACT_URL }, 401);
        return await handleDashboardLibraryLookup(request, env, url, client);
      }

      return json({ error: `API route not found: ${request.method} ${url.pathname}` }, 404);
    } catch (error) {
      console.error('Acropin API request failed:', error);
      return json({ error: 'Internal API error.' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
