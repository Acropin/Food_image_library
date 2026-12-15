import { readFile, writeFile } from 'node:fs/promises';

const stage = Number(process.argv[2]);
if (![3, 4, 5, 6].includes(stage)) throw new Error('Choose rollout stage 3, 4, 5, or 6.');
const required = (name) => {
  if (!process.env[name]) throw new Error('Set ' + name + '.');
  return process.env[name];
};
function https(name) {
  const url = new URL(required(name));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(name + ' must be HTTPS, with no credentials, query, or fragment.');
  }
  return url;
}
const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
config.workers_dev = false;
config.preview_urls = false;
config.vars.IMAGE_PROCESSOR_URL = https('FOOD_PROCESSOR_URL').href;
config.vars.IMAGE_PUBLIC_ORIGIN = https('FOOD_LIBRARY_ORIGIN').origin;
if (stage >= 4) {
  const preview = https('FOOD_PREVIEW_ORIGIN').origin;
  if (preview === config.vars.IMAGE_PUBLIC_ORIGIN) throw new Error('Use a separate preview hostname.');
  const bucket = required('FOOD_PREVIEW_BUCKET');
  if (config.r2_buckets.some((entry) => entry.bucket_name === bucket)) throw new Error('Use a separate bucket for public previews.');
  config.vars.PUBLIC_PREVIEW_ORIGIN = preview;
  config.r2_buckets.push({ binding: 'PUBLIC_PREVIEWS', bucket_name: bucket });
}
if (stage >= 5) {
  const zone = required('FOOD_ZONE_ID');
  if (!/^[a-f0-9]{32}$/i.test(zone)) throw new Error('Invalid Cloudflare Zone ID.');
  config.vars.IMAGE_CACHE_ZONE_ID = zone;
}
if (stage >= 6) config.triggers = { crons: ['*/5 * * * *'] };
const destination = '.food-rollout-' + stage + '.json';
await writeFile(destination, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
console.log('Wrote ' + destination + ' (configuration only; no Cloudflare requests).');
