type Asset = { id: string; storageKey: string; approvalStatus: string; visibility?: string; preview480Key?: string };

const args = new Set(process.argv.slice(2));
const smiley = args.has('--smiley');
if (smiley && [...args].some(arg => !['--smiley', '--apply'].includes(arg))) throw new Error('Use --smiley alone or with --apply.');
const modes = ['--smiley', '--apply', '--publish-all', '--require-ready', '--enable-prebuilt', '--legacy'];
if ([...args].some((arg) => !modes.includes(arg)) ||
    (args.has('--publish-all') && !args.has('--apply')) ||
    (args.has('--apply') && args.has('--enable-prebuilt')) ||
    (args.has('--legacy') && args.size !== 1)) throw new Error('Invalid or conflicting backfill flags.');
const input = process.env.FOOD_LIBRARY_ORIGIN;
const token = process.env.FOOD_LIBRARY_OWNER_KEY;
if (!input || !token) throw new Error('Set FOOD_LIBRARY_ORIGIN and FOOD_LIBRARY_OWNER_KEY.');
const origin = new URL(input);
if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('Use the HTTPS library origin.');
}
const headers = { Authorization: 'Bearer ' + token };
const request = (path: string, method = 'GET', body?: unknown) => fetch(new URL(path, origin), {
  method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
  redirect: 'error', signal: AbortSignal.timeout(45_000),
});
const previewPath = (id: string) => '/api/images/collection/' + encodeURIComponent(id) + (smiley ? '/preview?badge=smiley' : '/preview');

async function changeMode(mode: 'legacy' | 'prebuilt') {
  const result = await request('/api/admin/preview-rollout', 'PUT', { mode });
  if (!result.ok) throw new Error(`Delivery mode change refused (HTTP ${result.status}).`);
  console.log(await result.json());
}

async function inventory() {
  const response = await request('/api/images/catalog');
  if (!response.ok) throw new Error(`Could not read the owner catalog (HTTP ${response.status}).`);
  const { assets: catalog } = await response.json() as { assets: Asset[] };
  if (!Array.isArray(catalog)) throw new Error('Invalid owner catalog response.');
  // No per-image reads for a badge refresh. R2 keys identify completed work.
  const assets = smiley ? catalog.filter(a => a.approvalStatus === 'approved' &&
    (a.visibility ?? 'public') === 'public') : catalog;
  const entries: { asset: Asset; ready: boolean }[] = [];
  for (let offset = 0; offset < assets.length; offset += 8) {
    entries.push(...await Promise.all(assets.slice(offset, offset + 8).map(async (asset) => {
      if (smiley) return { asset, ready: asset.preview480Key === `food-assets/${asset.id}/v1/smiley/preview-480.webp` };
      if (!asset.preview480Key) return { asset, ready: false };
      const result = await request(previewPath(asset.id), 'HEAD');
      if (![204, 404].includes(result.status)) throw new Error(`Preview probe failed for ${asset.id} (HTTP ${result.status}).`);
      return { asset, ready: result.status === 204 };
    })));
  }
  const legacy = entries.filter(({ asset }) => !asset.storageKey.endsWith('/master.webp'));
  const ready = (list: typeof entries) => list.filter((entry) => entry.ready).length;
  const missing = entries.filter((entry) => !entry.ready);
  const approvedMissing = missing.filter(({ asset }) => asset.approvalStatus === 'approved').length;
  console.log(JSON.stringify({ legacyAssets: legacy.length, legacyReady: ready(legacy),
    legacyMissing: legacy.length - ready(legacy), ready: ready(entries), missing: missing.length, approvedMissing }));
  return { entries, approvedMissing };
}

if (args.has('--legacy')) {
  await changeMode('legacy');
} else {
  console.log(args.has('--apply') ? 'APPLY' : args.has('--enable-prebuilt') ? 'CUTOVER CHECK' : 'DRY RUN (GET/HEAD only)');
  let status = await inventory();
  let failures = 0;
  if (args.has('--apply')) {
    for (const { asset, ready } of status.entries) {
      if (ready && !args.has('--publish-all')) continue;
      try {
        const result = await request(previewPath(asset.id), 'POST');
        if (!result.ok) throw new Error('HTTP ' + result.status);
        console.log(asset.id, 'processed');
      } catch (error) {
        failures++;
        console.error(asset.id, error instanceof Error ? error.message : 'failed');
      }
    }
    status = await inventory();
  }
  if ((args.has('--require-ready') || args.has('--enable-prebuilt')) && status.approvedMissing) {
    throw new Error(`Cutover refused: ${status.approvedMissing} approved preview(s) missing.`);
  }
  if (args.has('--enable-prebuilt')) {
    const approved = status.entries.filter(({ asset }) => asset.approvalStatus === 'approved');
    for (let offset = 0; offset < approved.length; offset += 12) {
      const batch = approved.slice(offset, offset + 12).map(({ asset }) => asset.id);
      const result = await request('/api/admin/preview-rollout/check', 'POST', { ids: batch });
      if (!result.ok) throw new Error(`Cutover refused: R2 verification failed for a batch (HTTP ${result.status}).`);
    }
    await changeMode('prebuilt');
  }
  if (failures) process.exitCode = 1;
}
