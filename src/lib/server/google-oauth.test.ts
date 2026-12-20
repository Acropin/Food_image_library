import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createGoogleAuthorization, fetchGoogleContributor, readGoogleVerifier } from './google-oauth.js';
import { flushContributors, initializeContributors, updateContributorAccess, upsertContributor, upsertGitHubContributor } from './contributor-store.js';

const config = {
  clientId: 'test-client',
  clientSecret: 'local-test-client-secret',
  callback: new URL('http://localhost:3000/api/auth/google/callback'),
  sessionSecret: 'example-test-secret-at-least-32-characters',
};

test('Google authorization binds an expiring state to its PKCE verifier', () => {
  const start = createGoogleAuthorization(config, 1_000);
  const state = start.url.searchParams.get('state')!;
  const verifier = readGoogleVerifier(config, start.cookie, state, 1_001);
  assert.ok(verifier);
  assert.equal(start.url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(start.url.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(readGoogleVerifier(config, start.cookie, 'wrong-state', 1_001), null);
  assert.equal(readGoogleVerifier(config, start.cookie + 'x', state, 1_001), null);
  assert.equal(readGoogleVerifier(config, start.cookie, state, 601_000), null);
});

test('verified Google identity stays distinct from GitHub and preserves blocks', async (context) => {
  let verified = false;
  context.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal((init?.body as URLSearchParams).get('code_verifier'), 'test-verifier');
      return Response.json({ access_token: 'test-access-token' });
    }
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-access-token');
    return Response.json({ sub: '123', email_verified: verified, name: 'Contributor', email: 'private@example.test' });
  });
  await assert.rejects(fetchGoogleContributor(config, 'test-code', 'test-verifier'), /verified profile/);
  verified = true;
  const google = await fetchGoogleContributor(config, 'test-code', 'test-verifier');
  assert.equal('email' in google, false);
  await initializeContributors();
  const github = await upsertGitHubContributor({ githubId: '123', login: 'fixture', avatarUrl: '', profileUrl: '' });
  assert.notEqual(google.id, github.id);
  assert.equal(github.accessStatus, 'pending');
  assert.equal((await upsertContributor(google)).accessStatus, 'pending');
  await updateContributorAccess(github.id, 'active');
  const approved = await upsertGitHubContributor({ githubId: '123', login: 'fixture', avatarUrl: '', profileUrl: '' });
  assert.equal(approved.accessStatus, 'active');
  assert.equal(approved.ownerApproved, true);
  await updateContributorAccess(google.id, 'blocked');
  assert.equal((await upsertContributor(google)).accessStatus, 'blocked');
  await flushContributors();
});
