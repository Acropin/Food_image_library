import { createHmac, timingSafeEqual } from 'node:crypto';

export interface RazorpayCredentials {
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_SUBSCRIPTION_PLAN_ID?: string;
}

export type RazorpayMode = 'test' | 'live';

export function getRazorpayMode(env: RazorpayCredentials): RazorpayMode {
  return env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'live' : 'test';
}

export const ACROPIN_MONTHLY_AMOUNT_PAISE = 9_900;
export const ACROPIN_FIRST_MONTH_UPFRONT_PAISE = 10_000;
// Razorpay allows subscriptions up to 100 years; 1,200 monthly cycles avoids a forced ten-year renewal.
export const ACROPIN_MONTHLY_TOTAL_COUNT = 1_200;
export const ACROPIN_MONTHLY_REQUEST_LIMIT = 5_000;
export const ACROPIN_MONTHLY_IMAGE_UPLOAD_LIMIT = 10;

export interface RazorpayPlan {
  id?: string;
  period?: string;
  interval?: number;
  item?: { amount?: number; currency?: string; name?: string };
}

export interface RazorpaySubscription {
  id?: string;
  plan_id?: string;
  status?: string;
  short_url?: string;
  current_start?: number | null;
  current_end?: number | null;
  charge_at?: number | null;
  start_at?: number | null;
  end_at?: number | null;
  paid_count?: number;
  total_count?: number;
  notes?: Record<string, unknown>;
}

export interface RazorpayPayment {
  id?: string;
  subscription_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  captured?: boolean;
  amount_refunded?: number;
  refund_status?: 'partial' | 'full' | null;
  created_at?: number;
  invoice_id?: string | null;
}

function safeEqualHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/iu.test(left) || !/^[a-f0-9]{64}$/iu.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function authorizationHeader(env: RazorpayCredentials): string {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new Error('Razorpay API credentials are not configured.');
  }
  return 'Basic ' + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
}

export async function razorpayRequest<T>(
  env: RazorpayCredentials,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: authorizationHeader(env),
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const payload = await response.json().catch(() => null) as
    | (T & { error?: { description?: string; code?: string } })
    | null;
  if (!response.ok || !payload || typeof payload !== 'object') {
    const description = payload && 'error' in payload ? payload.error?.description : undefined;
    throw new Error(description || `Razorpay API returned HTTP ${response.status} for ${path}.`);
  }
  return payload as T;
}

export async function getOrCreateAcropinMonthlyPlan(
  db: D1Database,
  env: RazorpayCredentials,
): Promise<string> {
  const configured = env.RAZORPAY_SUBSCRIPTION_PLAN_ID?.trim();
  if (configured) {
    if (!/^plan_[A-Za-z0-9]+$/u.test(configured)) throw new Error('RAZORPAY_SUBSCRIPTION_PLAN_ID is invalid.');
    const plan = await razorpayRequest<RazorpayPlan>(env, `/plans/${encodeURIComponent(configured)}`);
    if (plan.id !== configured || plan.period !== 'monthly' || plan.interval !== 1 ||
        plan.item?.amount !== ACROPIN_MONTHLY_AMOUNT_PAISE || plan.item?.currency !== 'INR') {
      throw new Error('Configured Razorpay plan must be ₹99 INR billed every month. Remove RAZORPAY_SUBSCRIPTION_PLAN_ID to let Acropin create the correct plan automatically.');
    }
    return configured;
  }

  const key = `razorpay-plan:acropin-food-library-monthly-v1:${getRazorpayMode(env)}`;
  const existing = await db.prepare('SELECT value_json FROM app_kv WHERE key = ? LIMIT 1')
    .bind(key).first<{ value_json: string }>();
  if (existing) {
    try {
      const parsed = JSON.parse(existing.value_json) as { id?: unknown; amount?: unknown; currency?: unknown };
      if (typeof parsed.id === 'string' && /^plan_[A-Za-z0-9]+$/u.test(parsed.id) &&
          parsed.amount === ACROPIN_MONTHLY_AMOUNT_PAISE && parsed.currency === 'INR') return parsed.id;
      throw new Error('Stored Acropin Razorpay plan configuration is invalid.');
    } catch (error) {
      if (error instanceof Error && error.message.includes('invalid')) throw error;
      throw new Error('Stored Acropin Razorpay plan configuration is malformed.');
    }
  }

  const created = await razorpayRequest<RazorpayPlan>(env, '/plans', {
    method: 'POST',
    body: JSON.stringify({
      period: 'monthly',
      interval: 1,
      item: {
        name: 'Acropin Food Image Library',
        amount: ACROPIN_MONTHLY_AMOUNT_PAISE,
        currency: 'INR',
        description: 'Monthly access to Acropin Food Image Library API and approved image delivery.',
      },
      notes: { product: 'acropin-food-library', plan_version: 'monthly-99-v1' },
    }),
  });
  if (!created.id || created.period !== 'monthly' || created.interval !== 1 ||
      created.item?.amount !== ACROPIN_MONTHLY_AMOUNT_PAISE || created.item?.currency !== 'INR') {
    throw new Error('Razorpay returned a plan that does not match Acropin monthly pricing.');
  }

  const value = JSON.stringify({
    id: created.id,
    amount: ACROPIN_MONTHLY_AMOUNT_PAISE,
    currency: 'INR',
    createdAt: new Date().toISOString(),
  });
  const write = await db.prepare('INSERT OR IGNORE INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)')
    .bind(key, value, new Date().toISOString()).run();
  if (write.meta.changes === 1) return created.id;

  // A simultaneous first subscription may have created the same logical plan.
  // The persisted winner is authoritative; the extra provider plan is harmless.
  const winner = await db.prepare('SELECT value_json FROM app_kv WHERE key = ? LIMIT 1')
    .bind(key).first<{ value_json: string }>();
  const parsed = winner ? JSON.parse(winner.value_json) as { id?: unknown; amount?: unknown; currency?: unknown } : null;
  if (!parsed || typeof parsed.id !== 'string' || parsed.amount !== ACROPIN_MONTHLY_AMOUNT_PAISE || parsed.currency !== 'INR') {
    throw new Error('Could not persist the Acropin Razorpay subscription plan.');
  }
  return parsed.id;
}

export async function createAcropinSubscription(
  env: RazorpayCredentials,
  planId: string,
  ownerId: string,
  customerEmail?: string,
  customerPhone?: string,
): Promise<RazorpaySubscription> {
  return razorpayRequest<RazorpaySubscription>(env, '/subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      plan_id: planId,
      total_count: ACROPIN_MONTHLY_TOTAL_COUNT,
      quantity: 1,
      customer_notify: true,
      addons: [{
        item: {
          name: 'First-month onboarding and image setup fee',
          amount: ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
          currency: 'INR',
        },
      }],
      ...(customerEmail || customerPhone ? {
        notify_info: {
          ...(customerEmail ? { notify_email: customerEmail } : {}),
          ...(customerPhone ? { notify_phone: customerPhone } : {}),
        },
      } : {}),
      notes: {
        ownerId,
        product: 'acropin-food-library',
        plan: 'monthly-99-v1',
        first_month_total_paise: String(ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE),
      },
    }),
  });
}

export function verifyRazorpaySubscriptionCheckoutSignature(
  subscriptionId: string,
  paymentId: string,
  signature: string,
  secret: string,
): boolean {
  const expected = createHmac('sha256', secret).update(`${paymentId}|${subscriptionId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

export function verifyRazorpayWebhookSignature(rawBody: string, signature: string, secret: string): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}
