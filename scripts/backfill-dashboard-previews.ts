const input = process.env.FOOD_LIBRARY_ORIGIN;
const token = process.env.FOOD_LIBRARY_OWNER_KEY;
if (!input || !token) throw new Error('Set FOOD_LIBRARY_ORIGIN and FOOD_LIBRARY_OWNER_KEY.');
const origin = new URL(input);
if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Use the HTTPS library origin.');
const headers = { Authorization: 'Bearer ' + token };
const response = await fetch(new URL('/api/images/catalog', origin), { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error('Could not read the owner catalog.');
const catalog = await response.json() as { assets: { id: string; preview480Key?: string }[] };
let failures = 0;
for (const asset of catalog.assets) {
  if (asset.preview480Key && process.env.PUBLISH_ALL !== "1") continue;
  try {
    const result = await fetch(new URL('/api/images/collection/' + encodeURIComponent(asset.id) + '/preview', origin), {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(45_000),
    });
    if (!result.ok) throw new Error('HTTP ' + result.status);
    console.log(asset.id, 'ready');
  } catch (error) {
    failures++;
    console.error(asset.id, error instanceof Error ? error.message : 'failed');
  }
}
if (failures) process.exitCode = 1;
