import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const GOOGLE_OAUTH_PATH = '/api/auth/google';
export const GOOGLE_OAUTH_MAX_AGE = 600;

export function contributorSessionSecret(): string {
  return process.env.CONTRIBUTOR_SESSION_SECRET || process.env.GITHUB_SESSION_SECRET || '';
}

export function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const sessionSecret = contributorSessionSecret();
  try {
    const callback = new URL(process.env.GOOGLE_OAUTH_CALLBACK_URL?.trim() || '');
    const secure = callback.protocol === 'https:' ||
      (process.env.VERCEL !== '1' && callback.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(callback.hostname));
    if (!clientId || !clientSecret || sessionSecret.length < 32 || !secure ||
        callback.username || callback.password || callback.search || callback.hash ||
        callback.pathname !== `${GOOGLE_OAUTH_PATH}/callback`) return null;
    return { clientId, clientSecret, callback, sessionSecret };
  } catch {
    return null;
  }
}

type GoogleOAuthConfig = NonNullable<ReturnType<typeof getGoogleOAuthConfig>>;

function sign(value: string, secret: string): Buffer {
  return createHmac('sha256', secret).update('google-oauth-state:').update(value).digest();
}

export function createGoogleAuthorization(config: GoogleOAuthConfig, now = Date.now()) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ state, verifier, now })).toString('base64url');
  const cookie = `${payload}.${sign(payload, config.sessionSecret).toString('base64url')}`;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.callback.href,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return { url, cookie };
}

export function readGoogleVerifier(config: GoogleOAuthConfig, cookie: string, expectedState: string, now = Date.now()): string | null {
  const [payload, signature, extra] = cookie.split('.');
  if (!payload || !signature || extra !== undefined || !expectedState) return null;
  const supplied = Buffer.from(signature, 'base64url');
  const expected = sign(payload, config.sessionSecret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const state = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { state: string; verifier: string; now: number };
    if (state.state !== expectedState || !Number.isFinite(state.now) || state.now > now ||
        now - state.now >= GOOGLE_OAUTH_MAX_AGE * 1000 || !/^[\w-]{43}$/u.test(state.verifier)) return null;
    return state.verifier;
  } catch {
    return null;
  }
}

export async function fetchGoogleContributor(config: GoogleOAuthConfig, code: string, verifier: string) {
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.callback.href,
      code,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!tokenResponse.ok) throw new Error('Google token exchange failed.');
  const token = await tokenResponse.json() as { access_token?: unknown };
  if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('Google did not return an access token.');
  const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${token.access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!profileResponse.ok) throw new Error('Google profile lookup failed.');
  const profile = await profileResponse.json() as { sub?: unknown; email_verified?: unknown; name?: unknown; picture?: unknown };
  if (typeof profile.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/u.test(profile.sub) || profile.email_verified !== true) {
    throw new Error('Google did not return a verified profile.');
  }
  const subjectHash = createHash('sha256').update(profile.sub).digest('hex');
  let avatarUrl = '';
  if (typeof profile.picture === 'string') {
    try {
      const picture = new URL(profile.picture);
      if (picture.protocol === 'https:' && picture.hostname.endsWith('.googleusercontent.com')) avatarUrl = picture.href;
    } catch {
      // The profile can be used without an avatar.
    }
  }
  return {
    id: `google_${subjectHash}`,
    login: `google-${subjectHash.slice(0, 12)}`,
    name: typeof profile.name === 'string' ? profile.name.trim().slice(0, 100) : undefined,
    avatarUrl,
    profileUrl: '',
  };
}
