import { hasWatermark } from './check-watermark';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const mode = process.argv[2] ?? '--media';
let failures = 0;
function check(name: string, pass: boolean, details = '') {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${details ? ' — ' + details : ''}`);
  if (!pass) failures++;
}
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Set ' + name + '.');
  return value;
}
function httpsUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use an HTTPS URL without embedded credentials.');
  return url;
}
async function probe(url: URL, redirect: RequestRedirect = 'manual') {
  return fetch(url, { method: 'GET', redirect, headers: { Accept: 'image/webp' }, signal: AbortSignal.timeout(15_000) });
}
async function inspect(response: Response) {
  const type = response.headers.get('Content-Type') || '';
  const marked = response.headers.get('X-Acropin-Watermarked') === '1';
  const reader = response.body?.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (reader) {
    const result = await reader.read();
    if (result.done) break;
    size += result.value.byteLength;
    if (size > 65 * 1024) {
      await reader.cancel();
      break;
    }
    chunks.push(result.value);
  }
  const bytes = Buffer.concat(chunks);
  const valid = /^image\/webp(?:;|$)/i.test(type) && size > 0 && size <= 65 * 1024 &&
    await sharp(bytes).metadata().then((meta) => meta.format === 'webp' && meta.width <= 480).catch(() => false);
  return { valid, marked, size, sha: createHash('sha256').update(bytes).digest('hex') };
}
const blocked = (status: number) => status === 401 || status === 403 || status === 404 || status === 410;

if (mode === '--watermark') {
  const url = new URL('/api/admin/preview-rollout/watermark', httpsUrl(required('FOOD_LIBRARY_ORIGIN')));
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + required('FOOD_LIBRARY_OWNER_KEY') },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  check('Cloudflare Images probe', response.ok, 'HTTP ' + response.status);
  if (response.ok) check('visible watermark on gray control', await hasWatermark(await response.arrayBuffer()));
} else if (mode === '--status') {
  const url = new URL('/api/admin/preview-rollout', httpsUrl(required('FOOD_LIBRARY_ORIGIN')));
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + required('FOOD_LIBRARY_OWNER_KEY') },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  check('owner rollout status available', response.ok, 'HTTP ' + response.status);
  if (response.ok) {
    const status = await response.json() as Record<string, unknown>;
    const stage = Number(process.env.FOOD_ROLLOUT_STAGE || 3);
    check('processor binding configured', status.processorConfigured === true);
    check('delivery mode', status.mode === (stage >= 8 ? 'prebuilt' : 'legacy'), String(status.mode));
    if (stage >= 4) check('public mirror binding configured', status.mirrorConfigured === true);
    if (stage >= 5) check('purge settings configured', status.purgeConfigured === true);
    if (stage >= 7) check('approved metadata complete', status.approvedMissingMetadata === 0, String(status.approvedMissingMetadata));
    console.log('Queued purge jobs:', status.queuedPurges);
  }
} else if (mode === '--legacy' || mode === '--media') {
  const origin = httpsUrl(required('FOOD_LIBRARY_ORIGIN')).origin;
  const approvedOrigins = new Set([origin]);
  if (process.env.FOOD_PREVIEW_ORIGIN) approvedOrigins.add(httpsUrl(process.env.FOOD_PREVIEW_ORIGIN).origin);
  const legacy = async (input: string) => {
    let url = httpsUrl(input);
    if (url.origin !== origin) throw new Error('An old menu URL must belong to FOOD_LIBRARY_ORIGIN.');
    let result = await probe(url);
    for (let hop = 0; hop < 3 && [301, 302, 307, 308].includes(result.status); hop++) {
      const location = result.headers.get('Location');
      if (!location) break;
      url = httpsUrl(new URL(location, url).href);
      if (!approvedOrigins.has(url.origin)) throw new Error('Unexpected preview redirect origin.');
      await result.body?.cancel();
      result = await probe(url);
    }
    return result;
  };
  for (const input of required('FOOD_OLD_MENU_URLS').trim().split(/\s+/)) {
    const result = await legacy(input);
    const photo = await inspect(result);
    // Legacy fallback may encode a valid 480 px image above the new preview byte cap.
    check('saved menu URL ' + httpsUrl(input).pathname,
      result.ok && photo.marked && /^image\/webp(?:;|$)/i.test(result.headers.get('Content-Type') || '') && photo.size > 0,
      `HTTP ${result.status}, watermark header ${photo.marked ? 'present' : 'missing'}`);
  }

  if (mode === '--media') {
    const publicUrl = httpsUrl(required('FOOD_PUBLIC_PREVIEW_URL'));
    if (!approvedOrigins.has(publicUrl.origin)) throw new Error('Unexpected public preview origin.');
    const first = await probe(publicUrl);
    const preview = await inspect(first);
    check('public preview is a <=65 KiB 480 px WebP', first.ok && preview.valid, preview.size + ' bytes');
    check('public watermark header', preview.marked);
    const cacheControl = first.headers.get('Cache-Control') || '';
    const maxAge = cacheControl.match(/(?:^|,)\s*max-age=(\d+)/i);
    check('browser TTL is at most 300 seconds', /\bpublic\b/i.test(cacheControl) && Boolean(maxAge && Number(maxAge[1]) <= 300)
      && !/private|no-store|immutable/i.test(cacheControl), cacheControl);
    const edgeControl = first.headers.get('CDN-Cache-Control') || cacheControl;
    const edgeAge = edgeControl.match(/(?:^|,)\s*s-maxage=(\d+)/i) ||
      (first.headers.has('CDN-Cache-Control') ? edgeControl.match(/(?:^|,)\s*max-age=(\d+)/i) : null);
    check('advertised CDN TTL is at least one hour', Boolean(edgeAge && Number(edgeAge[1]) >= 3600), edgeControl);
    let hit = false;
    let last = '';
    for (let attempt = 0; attempt < 5 && !hit; attempt++) {
      const repeat = await probe(publicUrl);
      last = repeat.headers.get('CF-Cache-Status') || repeat.headers.get('X-Cache') || 'no cache status';
      hit = repeat.ok && last.toUpperCase() === 'HIT';
      await repeat.body?.cancel();
      if (!hit) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    check('repeat request is a cache hit', hit, last);
    const master = await probe(httpsUrl(required('FOOD_MASTER_PROBE_URL')));
    await master.body?.cancel();
    check('anonymous direct master probe was denied', blocked(master.status), 'HTTP ' + master.status);
    if (process.env.FOOD_MASTER_SHA256) check('preview bytes differ from the clean master', preview.sha !== process.env.FOOD_MASTER_SHA256);
    if (publicUrl.origin === origin) console.log('Worker cache hits still count against the Worker request quota.');
  }
} else if (mode === '--watch-revocation') {
  const urls = required('FOOD_REVOKE_URLS').trim().split(/\s+/).map(httpsUrl);
  const started = Number(required('FOOD_REVOKED_AT_MS'));
  if (!Number.isSafeInteger(started) || started > Date.now() || Date.now() - started > 600_000) {
    throw new Error('Set FOOD_REVOKED_AT_MS to the timestamp captured immediately before revocation.');
  }
  const deadline = Date.now() + 120_000;
  const rejected = new Map<string, number>();
  while (Date.now() < deadline && rejected.size < urls.length) {
    await Promise.all(urls.filter((url) => !rejected.has(url.href)).map(async (url) => {
      const response = await probe(url);
      await response.body?.cancel();
      if (blocked(response.status)) rejected.set(url.href, Date.now());
    }));
    if (rejected.size < urls.length) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  for (const url of urls) {
    const stopped = rejected.get(url.href);
    check('revoked URL ' + url.host + url.pathname, stopped !== undefined,
      stopped ? `${((stopped - started) / 1000).toFixed(2)} seconds from revocation start` : 'still reachable or unverified');
  }
  console.log('Already cached browser responses may remain usable through their short browser TTL.');
} else {
  throw new Error('Use --watermark, --status, --legacy, --media, or --watch-revocation.');
}
if (failures) process.exitCode = 1;
