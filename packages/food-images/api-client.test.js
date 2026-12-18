import assert from 'node:assert/strict';
import test from 'node:test';

import { createFoodImageClient } from './api-client.js';

const baseOptions = {
  baseUrl: 'https://food-img.acropin.com',
  apiKey: 'acropin_test_example_key',
  domain: 'menu.example.com',
};

test('customer API lookups send the subscription key and verified domain', async () => {
  let capturedUrl;
  let capturedHeaders;

  const client = createFoodImageClient({
    ...baseOptions,
    fetch: async (url, options) => {
      capturedUrl = new URL(url);
      capturedHeaders = options.headers;
      return new Response(JSON.stringify({
        assets: [],
        total: 0,
        hasMore: false,
        nextOffset: null,
        contact: 'mailto:support@example.com',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  await client.search('pizza', { limit: 20 });

  assert.equal(capturedUrl.pathname, '/api/v1/catalog');
  assert.equal(capturedUrl.searchParams.get('search'), 'pizza');
  assert.equal(capturedUrl.searchParams.get('limit'), '20');
  assert.equal(capturedHeaders.Authorization, `Bearer ${baseOptions.apiKey}`);
  assert.equal(capturedHeaders['X-Acropin-Domain'], 'menu.example.com');
});

test('normalizes an HTTPS customer domain to its hostname', async () => {
  let capturedHeaders;
  const client = createFoodImageClient({
    ...baseOptions,
    domain: 'https://Menu.Example.com/',
    fetch: async (_url, options) => {
      capturedHeaders = options.headers;
      return new Response(JSON.stringify({ assets: [] }), { status: 200 });
    },
  });

  await client.list();
  assert.equal(capturedHeaders['X-Acropin-Domain'], 'menu.example.com');
});

test('requires a valid verified customer hostname', () => {
  for (const domain of [undefined, '', 'http://menu.example.com', 'menu.example.com/path', 'menu.example.com:8443']) {
    assert.throws(
      () => createFoodImageClient({ ...baseOptions, domain }),
      /domain must be a verified HTTPS hostname|domain is required/u,
      `expected domain ${String(domain)} to be rejected`,
    );
  }
});
