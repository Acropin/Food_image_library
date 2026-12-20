// Read-only account analytics. Run in the Food Library checkout with Wrangler signed in.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const account = '277e9a5ff18c63bed6e324cf7aa313e5';
const worker = 'acropin-food-api';
const wrangler = fileURLToPath(new URL('../node_modules/.bin/wrangler', import.meta.url));
function run(args, capture = false) {
  const result = spawnSync(wrangler, args, {
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account },
    encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
  });
  if (result.status !== 0) throw new Error('Wrangler failed. Check the food-library profile and account access.');
  if (capture) {
    try { return JSON.parse(result.stdout); }
    catch { throw new Error('Could not read Wrangler JSON. Check the local Wrangler version.'); }
  }
}

async function report() {
  const identity = run(['whoami', '--json'], true);
  if (!identity.accounts?.some(a => a.id === account)) throw new Error('Expected Acropin account unavailable.');
  run(['d1', 'info', 'acropin-food-catalog']);
  const auth = run(['auth', 'token', '--json'], true);
  if (!auth.token) throw new Error('Worker analytics requires OAuth or a scoped API token.');
  const end = new Date();
  const start = new Date(end.getTime() - 86400000);
  const query = `query {
    viewer { accounts(filter: { accountTag: "${account}" }) {
      workersInvocationsAdaptive(limit: 1, filter: {
        scriptName: "${worker}", datetime_geq: "${start.toISOString()}", datetime_lt: "${end.toISOString()}"
      }) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
    } }
  }`;
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + auth.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  if (!response.ok) throw new Error('Analytics HTTP ' + response.status);
  const result = await response.json();
  const metrics = result.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive?.[0];
  if (result.errors?.length || !metrics) throw new Error('No Worker metrics returned. Check Analytics Read permission or the dashboard.');
  console.log(worker, 'last 24h, all routes combined', start.toISOString(), end.toISOString());
  console.table({ ...metrics.sum, ...metrics.quantiles });
}

report().catch(error => {
  console.error(error.message);
  console.error('https://dash.cloudflare.com/' + account + '/workers/services/view/' + worker + '/production/metrics');
  process.exitCode = 1;
});
