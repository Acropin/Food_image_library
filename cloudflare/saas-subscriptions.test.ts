import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
  ACROPIN_MONTHLY_AMOUNT_PAISE,
  ACROPIN_MONTHLY_IMAGE_UPLOAD_LIMIT,
  ACROPIN_MONTHLY_REQUEST_LIMIT,
  ACROPIN_MONTHLY_TOTAL_COUNT,
  createAcropinSubscription,
  getOrCreateAcropinMonthlyPlan,
  verifyRazorpaySubscriptionCheckoutSignature,
  verifyRazorpayWebhookSignature,
} from './saas-subscriptions';

test('Acropin monthly plan pricing and allowances are internally consistent', () => {
  assert.equal(ACROPIN_MONTHLY_AMOUNT_PAISE, 9_900);
  assert.equal(ACROPIN_FIRST_MONTH_UPFRONT_PAISE, 10_000);
  assert.equal(ACROPIN_MONTHLY_AMOUNT_PAISE + ACROPIN_FIRST_MONTH_UPFRONT_PAISE, 19_900);
  assert.equal(ACROPIN_MONTHLY_REQUEST_LIMIT, 5_000);
  assert.equal(ACROPIN_MONTHLY_IMAGE_UPLOAD_LIMIT, 10);
  assert.equal(ACROPIN_MONTHLY_TOTAL_COUNT, 1_200);
});

test('Razorpay plan cache is isolated between Test Mode and Live Mode credentials', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE app_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...args: (string | number | null)[]) {
          return {
            async first<T>() { return (statement.get(...args) ?? null) as T | null; },
            async run() { return { meta: statement.run(...args) }; },
          };
        },
      };
    },
  } as unknown as D1Database;

  const originalFetch = globalThis.fetch;
  let planCreates = 0;
  globalThis.fetch = async (_input, init) => {
    planCreates += 1;
    const headers = new Headers(init?.headers);
    const encoded = (headers.get('Authorization') || '').replace(/^Basic /u, '');
    const keyId = Buffer.from(encoded, 'base64').toString('utf8').split(':')[0];
    const id = keyId.startsWith('rzp_live_') ? 'plan_live123' : 'plan_test123';
    return new Response(JSON.stringify({
      id, period: 'monthly', interval: 1,
      item: { amount: ACROPIN_MONTHLY_AMOUNT_PAISE, currency: 'INR' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const testEnv = { RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'test_secret' };
    const liveEnv = { RAZORPAY_KEY_ID: 'rzp_live_fixture', RAZORPAY_KEY_SECRET: 'live_secret' };
    assert.equal(await getOrCreateAcropinMonthlyPlan(db, testEnv), 'plan_test123');
    assert.equal(await getOrCreateAcropinMonthlyPlan(db, liveEnv), 'plan_live123');
    assert.equal(await getOrCreateAcropinMonthlyPlan(db, testEnv), 'plan_test123');
    assert.equal(planCreates, 2, 'each Razorpay mode creates one plan, then reuses its own cached ID');

    const keys = await sqlite.prepare('SELECT key FROM app_kv ORDER BY key').all() as unknown as { key: string }[];
    assert.deepEqual(keys.map((row) => row.key), [
      'razorpay-plan:acropin-food-library-monthly-v1:live',
      'razorpay-plan:acropin-food-library-monthly-v1:test',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('subscription checkout signature verifies the documented payment|subscription payload', () => {
  const secret = 'razorpay-test-secret';
  const paymentId = 'pay_test123';
  const subscriptionId = 'sub_test456';
  const signature = createHmac('sha256', secret)
    .update(`${paymentId}|${subscriptionId}`)
    .digest('hex');

  assert.equal(verifyRazorpaySubscriptionCheckoutSignature(subscriptionId, paymentId, signature, secret), true);
  assert.equal(verifyRazorpaySubscriptionCheckoutSignature(subscriptionId, paymentId, signature, 'wrong-secret'), false);
  assert.equal(verifyRazorpaySubscriptionCheckoutSignature(subscriptionId, 'pay_other', signature, secret), false);
  assert.equal(verifyRazorpaySubscriptionCheckoutSignature(subscriptionId, paymentId, 'not-a-signature', secret), false);
});

test('Razorpay webhook signature verifies the exact raw request body', () => {
  const secret = 'razorpay-webhook-test-secret';
  const body = '{"event":"subscription.activated","payload":{"subscription":{"entity":{"id":"sub_test456"}}}}';
  const signature = createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(verifyRazorpayWebhookSignature(body, signature, secret), true);
  assert.equal(verifyRazorpayWebhookSignature(body + ' ', signature, secret), false);
  assert.equal(verifyRazorpayWebhookSignature(body, signature, 'wrong-secret'), false);
  assert.equal(verifyRazorpayWebhookSignature(body, 'bad', secret), false);
});

test('subscription creation sends the ₹100 upfront amount as an authorization addon', async () => {
  const previousFetch = globalThis.fetch;
  let captured: { url: string; body: Record<string, unknown> } | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    captured = { url, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    return new Response(JSON.stringify({
      id: 'sub_test456',
      plan_id: 'plan_test123',
      status: 'created',
      total_count: ACROPIN_MONTHLY_TOTAL_COUNT,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const subscription = await createAcropinSubscription(
      { RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'rzp_test_secret' },
      'plan_test123',
      'google_customer_1',
      'customer@example.com',
    );
    assert.equal(subscription.id, 'sub_test456');
    assert.equal(captured?.url, 'https://api.razorpay.com/v1/subscriptions');
    assert.equal(captured?.body.plan_id, 'plan_test123');
    assert.equal(captured?.body.total_count, ACROPIN_MONTHLY_TOTAL_COUNT);
    assert.deepEqual(captured?.body.addons, [{
      item: {
        name: 'First-month onboarding and image setup fee',
        amount: ACROPIN_FIRST_MONTH_UPFRONT_PAISE,
        currency: 'INR',
      },
    }]);
    assert.deepEqual(captured?.body.notes, {
      ownerId: 'google_customer_1',
      product: 'acropin-food-library',
      plan: 'monthly-99-v1',
      first_month_total_paise: '19900',
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});
