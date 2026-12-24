/** Separate, operator-only CLI. No fallback to DATABASE_URL, Lambda events or deployment credentials. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createPrismaClient } from '@fdp/database';
import { repair, validateScope, type Action, type RepairScope } from './historical.js';
import { digest } from '../aggregation/esg-schedule.js';

async function main() {
  const [file, command = 'preview', ...extra] = process.argv.slice(2);
  const action = command as Action;
  if (!file || extra.length || !['preview', 'apply', 'verify', 'rollback'].includes(action))
    throw Error('ESG_REPAIR_USAGE');
  const scope = JSON.parse(readFileSync(file, 'utf8')) as RepairScope;
  const url = new URL(process.env.ESG_REPAIR_DATABASE_URL ?? '');
  const env = process.env.ESG_REPAIR_ENV ?? '';
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const socket = url.searchParams.get('host');
  const privateTestSocket =
    env === 'local' &&
    local &&
    url.port === '54734' &&
    url.username === 'fdp_local' &&
    /^\/test_[a-f0-9]{32}$/.test(url.pathname) &&
    /^\/(private\/)?tmp\/fdp074\.[a-zA-Z0-9]+$/.test(socket ?? '') &&
    url.searchParams.size === 1;
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hash ||
    !url.username ||
    (!privateTestSocket && [...url.searchParams.keys()].some((k) => k !== 'sslmode')) ||
    (env === 'local'
      ? !local
      : env !== 'fdp-test' ||
        !/^fdp-test-db\.[a-z0-9-]+\.ap-southeast-1\.rds\.amazonaws\.com$/.test(url.hostname) ||
        url.pathname !== '/fdp' ||
        url.search !== '?sslmode=verify-full')
  )
    throw Error('ESG_REPAIR_ENDPOINT');
  const release = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (env !== 'local' && execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim())
    throw Error('ESG_REPAIR_DIRTY');
  const toolHash = digest(
    [
      'cli.ts',
      'historical.ts',
      '../aggregation/esg-schedule.ts',
      '../aggregation/worker.ts',
      '../../../../packages/database/dist/esg-reports.js',
    ].map((p) => readFileSync(new URL(p, import.meta.url), 'utf8')),
  );
  const binding = {
    environment: env,
    endpoint: (socket ?? url.hostname) + ':' + (url.port || '5432'),
    database: url.pathname.slice(1),
    release,
    toolHash,
  };
  validateScope(scope, binding);
  const approval = {
    planHash: process.env.ESG_APPROVED_PLAN_SHA256 ?? '',
    afterHash: process.env.ESG_APPROVED_AFTER_SHA256 ?? '',
  };
  if (action !== 'preview' && !/^[a-f0-9]{64}$/.test(approval.planHash)) throw Error('ESG_REPAIR_APPROVAL');
  if ((action === 'apply' || action === 'rollback') && process.env.ESG_CONFIRMED_ACTION !== action + '-' + scope.batch)
    throw Error('ESG_REPAIR_ACTION_CONFIRMATION');
  const client = createPrismaClient(url.href);
  try {
    const result = await repair(client, binding, scope, action, approval);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    await client.$disconnect();
  }
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  process.stderr.write((/^ESG_REPAIR_[A-Z_]+$/.test(message) ? message : 'ESG_REPAIR_FAILED') + '\n');
  process.exitCode = 1;
});
