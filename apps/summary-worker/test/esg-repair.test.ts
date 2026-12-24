import { afterAll, beforeAll, expect, test } from 'vitest';
import { createEsgDb } from './esg-test-db.js';
import type { PrismaClient } from '@fdp/database';
import { AGGREGATION_FORMULA, AGGREGATION_CALCULATION_VERSION } from '../src/aggregation/worker.js';
import { repair, type RepairScope } from '../src/repair/historical.js';
import { esgPolicy } from '../src/aggregation/esg-schedule.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const binding = {
  environment: 'local',
  endpoint: 'isolated',
  database: 'postgres',
  release: 'a'.repeat(40),
  toolHash: 'b'.repeat(64),
};
const key = { deviceId: 'test-only', customerId: 'test-customer', siteId: 'test-site' };
const targets = [5, 6, 7, 8, 9].map((day) => ({
  day: '2026-11-0' + day,
  reportId: 'test-report-' + day,
  insertId: 'test-summary-' + day,
}));
const old = ['11-03', '11-04', '11-10', '11-11', '11-12', '11-19', '11-25', '11-26', '12-22'];
const scope: RepairScope = {
  ...key,
  environment: 'local',
  database: 'postgres',
  endpoint: 'isolated',
  release: binding.release,
  batch: 'A',
  approvalRef: 'fixture',
  snapshotRef: 'local-before',
  targets,
  protectedIds: old.map((x) => 'keep-' + x),
};
const exception = { day: '2026-10-28', reportId: 'test-pre', insertId: 'test-b' };
let pg: Awaited<ReturnType<typeof createEsgDb>>['pg'];
let db: PrismaClient;
beforeAll(async () => {
  ({ pg, prisma: db } = await createEsgDb());
  await pg.exec("SET TIME ZONE 'UTC'");
  binding.database = scope.database = (
    await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`
  )[0].name;
  await db.customer.create({ data: { id: key.customerId, name: 'Test' } });
  await db.site.create({ data: { id: key.siteId, customerId: key.customerId, name: 'Test' } });
  await db.device.create({
    data: {
      id: key.deviceId,
      serialNumber: 'fixture',
      hardwareVersion: '1',
      model: 'T',
      manufacturer: 'T',
      lifecycleStatus: 'Active',
      manufactureDate: new Date(0),
      customerId: key.customerId,
      siteId: key.siteId,
    },
  });
  await db.deviceAssignment.create({
    data: {
      ...key,
      assignedBy: 'test',
      assignedAt: new Date('2026-11-03T12:00Z'),
      endedAt: new Date('2026-12-01T00:00Z'),
      status: 'ENDED',
    },
  });
  await db.esgCalculationVersion.createMany({
    data: [
      { id: 'test-v2', version: 'aggregator@2.0.0', effectiveFrom: new Date(0) },
      {
        id: 'test-v3',
        version: AGGREGATION_CALCULATION_VERSION,
        formula: AGGREGATION_FORMULA,
        effectiveFrom: new Date('2026-12-18T16:00Z'),
      },
    ],
  });
  await db.esgDailySummary.createMany({
    data: old.map((day) => ({
      ...key,
      id: 'keep-' + day,
      summaryDate: new Date('2026-' + day),
      calculationVersionId: day === '12-22' ? 'test-v3' : 'test-v2',
      feedingWeightKg: 3,
    })),
  });
  // Simulate pre-migration rows only inside this disposable test database.
  await pg.exec('ALTER TABLE esg_reports DISABLE TRIGGER esg_report_enqueue');
  await db.esgReport.createMany({
    data: [...targets, exception].map((t) => ({
      ...key,
      id: t.reportId,
      reportType: 'DAILY',
      periodStartTime: new Date(t.day),
      periodEndTime: new Date(t.day + 'T23:59:59Z'),
      createdAt: new Date('2026-11-12T00:00Z'),
      dataCompletenessPct: 100,
    })),
  });
  await pg.exec('ALTER TABLE esg_reports ENABLE TRIGGER esg_report_enqueue');
}, 60000);
afterAll(async () => {
  await db.$disconnect();
  await pg.close();
});

test('invalid mode, date and unbounded batch fail closed', () => {
  const env = { ESG_SUMMARY_MODE: 'active', ESG_SUMMARY_FROM_DAY: '2026-12-23', ESG_SUMMARY_LIMIT: '100' };
  expect(esgPolicy(env).limit).toBe(100);
  for (const incorrect of [
    { ESG_SUMMARY_MODE: 'force' },
    { ENV_NAME: 'test', ESG_SUMMARY_FROM_DAY: '2026-12-22' },
    { ESG_SUMMARY_FROM_DAY: '2026-02-29' },
    { ESG_SUMMARY_LIMIT: '0' },
    { ESG_SUMMARY_LIMIT: '50000' },
  ])
    expect(() => esgPolicy({ ...env, ...incorrect })).toThrow();
  expect(() => esgPolicy({})).toThrow();
});
test('preview cannot create versions or bypass date, site, environment and approval checks', async () => {
  for (const invalid of [
    { targets: [] },
    { targets: targets.slice(1) },
    { siteId: 'other' },
    { release: 'c'.repeat(40) },
    { environment: 'fdp-test' as const },
    { protectedIds: [] },
    { batch: 'B' as const, targets: [exception] },
  ])
    await expect(repair(db, binding, { ...scope, ...invalid })).rejects.toThrow('ESG_REPAIR_');
  await expect(repair(db, binding, scope, 'apply', { planHash: 'bad' })).rejects.toThrow('PLAN_CHANGED');
  await db.esgCalculationVersion.update({ where: { id: 'test-v3' }, data: { status: 'SUPERSEDED' } });
  await expect(repair(db, binding, scope)).rejects.toThrow('VERSION');
  await db.esgCalculationVersion.update({ where: { id: 'test-v3' }, data: { status: 'ACTIVE' } });
  expect(await db.esgDailySummary.count()).toBe(9);
  expect(await db.esgCalculationVersion.count()).toBe(2);
});
test('drift in a protected row or an additional source stops the whole plan', async () => {
  const plan = await repair(db, binding, scope);
  const where = { id: 'keep-11-03' };
  await db.esgDailySummary.update({ where, data: { feedingWeightKg: 5 } });
  await expect(repair(db, binding, scope, 'apply', plan)).rejects.toThrow('PLAN_CHANGED');
  await db.esgDailySummary.update({ where, data: { feedingWeightKg: 3 } });
  const extra = await db.esgReport.create({
    data: {
      ...key,
      reportType: 'CYCLE',
      periodStartTime: new Date('2026-11-06T11:00Z'),
      periodEndTime: new Date('2026-11-06T12:00Z'),
    },
  });
  await expect(repair(db, binding, scope, 'apply', plan)).rejects.toThrow('SOURCE_SCOPE');
  await db.esgReport.delete({ where: { id: extra.id } });
  expect(await db.esgDailySummary.count()).toBe(9);
});
test('insert-only A, acknowledgement loss, conditional B, independent verification and exact rollback', async () => {
  const before = await db.esgDailySummary.findMany({ orderBy: { id: 'asc' } });
  const plan = await repair(db, binding, scope);
  expect(plan.inserted).toBe(0);
  await pg.exec("ALTER TABLE esg_daily_summary ADD CONSTRAINT fault CHECK(id <> 'test-summary-9')");
  await expect(repair(db, binding, scope, 'apply', plan)).rejects.toThrow();
  expect(await db.esgDailySummary.count()).toBe(9);
  await pg.exec('ALTER TABLE esg_daily_summary DROP CONSTRAINT fault');
  const a = await repair(db, binding, scope, 'apply', plan);
  expect(a.inserted).toBe(5);
  const approval = { planHash: a.planHash, afterHash: a.afterHash! };
  expect(a.afterRows).toHaveLength(5);
  expect(a.afterRows[0]).toMatchObject({
    createdAt: expect.stringContaining('T'),
    rowHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  await expect(repair(db, binding, scope, 'apply', plan)).rejects.toThrow('RECEIPT_MISMATCH');
  expect((await repair(db, binding, scope, 'apply', approval)).inserted).toBe(0);
  expect((await repair(db, binding, scope, 'verify', approval)).afterRows).toEqual(a.afterRows);
  expect(await db.esgDailySummary.count({ where: { calculationVersionId: 'test-v3' } })).toBe(6);
  expect(await db.esgDailySummary.findUnique({ where: { id: targets[0].insertId } })).toMatchObject({
    feedingWeightKg: null,
    carbonReductionKg: null,
    missingRecordCount: 0,
  });
  const b: RepairScope = {
    ...scope,
    batch: 'B',
    targets: [exception],
    protectedIds: [...scope.protectedIds, ...targets.map((t) => t.insertId)],
    attributionApprovalRef: 'separate-fixture-decision',
  };
  await expect(repair(db, binding, { ...b, attributionApprovalRef: '' })).rejects.toThrow('BATCH');
  const bp = await repair(db, binding, b);
  const applied = await repair(db, binding, b, 'apply', bp);
  expect(await db.esgDailySummary.count()).toBe(15);
  await repair(db, binding, b, 'rollback', { planHash: bp.planHash, afterHash: applied.afterHash! });
  const where = { id: targets[0].insertId };
  await db.esgDailySummary.update({ where, data: { missingRecordCount: 7 } });
  await expect(repair(db, binding, scope, 'rollback', approval)).rejects.toThrow('ROW_CONFLICT');
  expect(await db.esgDailySummary.count()).toBe(14);
  await db.esgDailySummary.update({ where, data: { missingRecordCount: 0 } });
  await expect(repair(db, binding, scope, 'rollback', { ...approval, afterHash: 'bad' })).rejects.toThrow(
    'ROLLBACK_MISMATCH',
  );
  const undone = await repair(db, binding, scope, 'rollback', approval);
  expect(undone.removed).toBe(5);
  expect(undone.beforeRows).toEqual(a.afterRows);
  await expect(repair(db, binding, scope, 'apply', approval)).rejects.toThrow('RECEIPT_MISMATCH');
  expect(await db.esgDailySummary.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  expect(await db.esgSummaryChange.count()).toBe(0);
  expect(await db.esgSummaryWork.count()).toBe(0);
  expect(await db.esgReport.count()).toBe(6);
});

if (process.env.FDP_ESG_LOCAL_SOCKET)
  test('PG16: standalone CLI defaults to preview, validates approval and reads back on a fresh connection', () => {
    const socket = process.env.FDP_ESG_LOCAL_SOCKET!;
    const cli = fileURLToPath(new URL('../src/repair/cli.ts', import.meta.url));
    const file = socket + '/' + scope.database + '.json';
    const release = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    writeFileSync(file, JSON.stringify({ ...scope, release, endpoint: socket + ':54734' }), {
      mode: 0o600,
      flag: 'wx',
    });
    const execute = (action?: string, planHash = '', afterHash = '', confirmation = '') =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', cli, file, ...(action ? [action] : [])], {
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            ESG_REPAIR_ENV: 'local',
            ESG_REPAIR_DATABASE_URL:
              'postgresql://fdp_local@localhost:54734/' + scope.database + '?host=' + encodeURIComponent(socket),
            ESG_APPROVED_PLAN_SHA256: planHash,
            ESG_APPROVED_AFTER_SHA256: afterHash,
            ESG_CONFIRMED_ACTION: confirmation,
          },
        }),
      );
    const plan = execute();
    expect(plan.action).toBe('preview');
    expect(() => execute('apply', plan.planHash)).toThrow(/CONFIRMATION/);
    const applied = execute('apply', plan.planHash, '', 'apply-A');
    expect(applied.inserted).toBe(5);
    expect(execute('verify', plan.planHash, applied.afterHash).inserted).toBe(0);
    expect(execute('rollback', plan.planHash, applied.afterHash, 'rollback-A').removed).toBe(5);
    expect(execute().planHash).toBe(plan.planHash);
  }, 30000);
