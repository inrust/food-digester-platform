import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSnapshot, compareMigrations, validateManifest } from './qa09-db-readonly-probe.mjs';
import { prepareProbe } from './prepare-qa09-db-readonly-probe.mjs';
const manifest = {
  sourceCommit: 'a'.repeat(40),
  schemaSha256: 'b'.repeat(64),
  tables: ['users'],
  migrations: [{ name: '20260929120000_csr_onboarding', checksum: 'c'.repeat(64) }],
};
const applied = {
  migration_name: manifest.migrations[0].name,
  checksum: 'c'.repeat(64),
  finished_at: '2026-10-02',
  rolled_back_at: null,
};
test('fixed manifest rejects unsafe SQL identifiers, missing hash and duplicates', () => {
  validateManifest(manifest);
  for (const m of [
    { ...manifest, tables: ['users; DROP TABLE users'] },
    { ...manifest, tables: ['users', 'users'] },
    { ...manifest, schemaSha256: null },
    { ...manifest, cleanupPrefix: 'arbitrary' },
    { ...manifest, migrations: [...manifest.migrations, ...manifest.migrations] },
  ])
    assert.throws(() => validateManifest(m));
});
test('migration comparison distinguishes missing, tampered, unfinished and rolled-back migrations', () => {
  assert.equal(compareMigrations(manifest.migrations, [applied]).status, 'PASS');
  assert.equal(compareMigrations(manifest.migrations, []).status, 'BLOCKED');
  assert.equal(compareMigrations(manifest.migrations, [{ ...applied, checksum: 'd'.repeat(64) }]).status, 'BLOCKED');
  assert.equal(compareMigrations(manifest.migrations, [{ ...applied, finished_at: null }]).status, 'BLOCKED');
  assert.equal(
    compareMigrations(manifest.migrations, [{ ...applied, rolled_back_at: '2026-10-02' }]).status,
    'BLOCKED',
  );
});
function mockClient({ writable = false, failCounts = false } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql) {
      queries.push(sql);
      if (sql.includes('current_database()'))
        return { rows: [{ database: 'fdp', read_only: writable ? 'off' : 'on' }] };
      if (sql.includes('_prisma_migrations')) return { rows: [applied] };
      if (sql.includes('to_regclass')) return { rows: [{ relation: 'users' }] };
      if (sql.includes('count(*)::text AS count')) {
        if (failCounts) throw Error('QUERY_FAILED');
        return { rows: [{ count: '2' }] };
      }
      if (sql.includes('distinct_customers'))
        return { rows: [{ total: '2', distinct_customers: '0', platform_scopes: '2' }] };
      return { rows: [] };
    },
  };
}
test('snapshot uses repeatable read/read only, timeouts, fixed SELECTs and always rolls back', async () => {
  const c = mockClient();
  const result = await collectSnapshot(c, manifest);
  assert.equal(result.migrationComparison.status, 'PASS');
  assert.equal(result.counts.users.count, '2');
  assert.deepEqual(result.onboardingSerialPrecheck, {
    status: 'PASS',
    groups: [],
    truncated: false,
    indexDefinitions: [],
  });
  assert.equal(c.queries[0], 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.equal(c.queries.at(-1), 'ROLLBACK');
  assert.ok(c.queries.some((q) => q.includes('statement_timeout')));
  assert.ok(c.queries.every((q) => !/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|COMMIT)\b/.test(q)));
});
test('historical duplicates block serial precheck without changing any request', async () => {
  const c = mockClient();
  const query = c.query.bind(c);
  const group = {
    serial_number: 'SN-OLD',
    request_count: '2',
    requests: [
      { id: 'r1', status: 'REJECTED' },
      { id: 'r2', status: 'PENDING' },
    ],
  };
  c.query = async (sql) =>
    sql.includes('GROUP BY serial_number HAVING count(*) > 1') ? { rows: [group] } : query(sql);
  const result = await collectSnapshot(c, manifest);
  assert.equal(result.onboardingSerialPrecheck.status, 'RECONCILIATION_REQUIRED');
  assert.deepEqual(result.onboardingSerialPrecheck.groups, [group]);
  assert.equal(result.onboardingSerialPrecheck.truncated, false);
  assert.equal(c.queries.at(-1), 'ROLLBACK');
});
test('serial precheck excludes completed resets when the reset column exists', async () => {
  const c = mockClient();
  const query = c.query.bind(c);
  c.query = async (sql) =>
    sql.includes('SELECT column_name') ? { rows: [{ column_name: 'reset_public_key_fingerprint' }] } : query(sql);
  await collectSnapshot(c, manifest);
  const serialCheck = c.queries.find((sql) => sql.includes('GROUP BY serial_number HAVING count(*) > 1'));
  assert.match(serialCheck, /WHERE status <> 'RESET' OR reset_public_key_fingerprint IS NOT NULL/);
});
test('writable transaction rejected before business queries and rolled back', async () => {
  const c = mockClient({ writable: true });
  await assert.rejects(() => collectSnapshot(c, manifest), /WRONG_DATABASE_OR_WRITABLE_TRANSACTION/);
  assert.equal(c.queries.at(-1), 'ROLLBACK');
  assert.ok(!c.queries.some((q) => q.includes('_prisma_migrations')));
});
test('query failure rolls back instead of yielding partial PASS', async () => {
  const c = mockClient({ failCounts: true });
  await assert.rejects(() => collectSnapshot(c, manifest), /QUERY_FAILED/);
  assert.equal(c.queries.at(-1), 'ROLLBACK');
});
test('dedicated query project never changes migration project or passes StartBuild overrides', () => {
  const p = prepareProbe();
  assert.equal(p.project.name, 'fdp-test-qa09-readonly-runner');
  assert.equal(p.project.source.type, 'NO_SOURCE');
  assert.deepEqual(Object.keys(p.request), ['projectName']);
  assert.equal(p.project.timeoutInMinutes, 5);
  assert.equal(p.project.autoRetryLimit, 0);
  const commands = JSON.parse(p.project.source.buildspec).phases;
  assert.ok(!JSON.stringify(commands).includes('migrate deploy'));
  assert.equal(p.project.vpcConfig.securityGroupIds[0], 'sg-081d9a3ee5f6011e9');
  assert.equal(p.manifest.migrations.length, 62);
  assert.ok(p.manifest.tables.includes('esg_summary_work'));
  assert.ok(p.manifest.tables.includes('esg_summary_changes'));
  assert.ok(p.manifest.tables.includes('ota_app_releases'));
  assert.ok(p.manifest.tables.includes('ota_app_uploads'));
  assert.deepEqual(
    p.manifest.migrations.slice(-17).map(({ name }) => name),
    [
      '20261124090000_user_last_disabled_at',
      '20261124130000_consumable_request_stage_notes',
      '20261124163000_configuration_deliveries',
      '20261124170000_consumable_device_submissions',
      '20261129090000_contract_sites_and_terms',
      '20261129113000_device_onboarding_configuration',
      '20261203090000_onboarding_request_reset',
      '20261205090000_board_reuse_expand',
      '20261205100000_board_reuse_enable',
      '20261221160000_ota_app_releases',
      '20261221193000_board_reuse_one_click',
      '20261221223000_fixed_device_users',
      '20261221230000_consumable_request_location',
      '20261221232000_consumable_request_paging',
      '20261222073000_service_hotlines',
      '20261222114500_customer_type',
      '20261223200000_esg_summary_work',
    ],
  );
  assert.ok(p.manifest.migrations.some(({ name }) => name === '20261119010000_media_capture_sort'));
});

test('legacy onboarding rows without CSR columns require reconciliation before migration', async () => {
  const c = mockClient();
  const result = await collectSnapshot(c, { ...manifest, tables: ['onboarding_requests'] });
  assert.equal(result.onboardingMigrationPrecheck.csrColumnsPresent, false);
  assert.equal(result.onboardingMigrationPrecheck.legacyRequestsWithoutCsr, '2');
  assert.equal(result.onboardingMigrationPrecheck.status, 'RECONCILIATION_REQUIRED');
});
