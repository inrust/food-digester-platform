/** 07-4. No scheduler or telemetry entrypoints. Only the approved five dates or one separate exception. */
import { isDeepStrictEqual } from 'node:util';
import {
  Prisma,
  acquireTransactionLock,
  esgSourceComponent,
  esgTotalsForReports,
  withTransaction,
  type DbClient,
  type PrismaClient,
} from '@fdp/database';
import { dailyKey, dailyValues, digest, lockSources } from '../aggregation/esg-schedule.js';
import { AGGREGATION_CALCULATION_VERSION as VERSION, AGGREGATION_FORMULA } from '../aggregation/worker.js';

const A = ['05', '06', '07', '08', '09'].map((d) => '2026-11-' + d);
const B = ['2026-10-28'];
const original = ['03', '04', '10', '11', '12', '19', '25', '26'].map((d) => '2026-11-' + d).concat('2026-12-22');
const V2 = 'aggregator@2.0.0';
export interface RepairScope {
  environment: 'local' | 'fdp-test';
  endpoint: string;
  database: string;
  release: string;
  batch: 'A' | 'B';
  approvalRef: string;
  attributionApprovalRef?: string;
  snapshotRef: string;
  deviceId: string;
  customerId: string;
  siteId: string;
  targets: { day: string; reportId: string; insertId: string }[];
  protectedIds: string[];
}
export interface RepairBinding {
  environment: string;
  endpoint: string;
  database: string;
  release: string;
  toolHash: string;
}
export type Action = 'preview' | 'apply' | 'verify' | 'rollback';
export interface Approval {
  planHash: string;
  afterHash?: string | null;
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ESG_REPAIR_' + message);
}
function valid(s: unknown) {
  return typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 512 && !/[\p{Cc}]/u.test(s);
}
export function validateScope(scope: RepairScope, binding: RepairBinding) {
  check(
    ['local', 'fdp-test'].includes(scope.environment) &&
      scope.environment === binding.environment &&
      scope.endpoint === binding.endpoint &&
      scope.database === binding.database &&
      scope.release === binding.release &&
      /^[a-f0-9]{40}$/.test(scope.release) &&
      /^[a-f0-9]{64}$/.test(binding.toolHash),
    'BINDING',
  );
  check(
    [
      scope.approvalRef,
      scope.snapshotRef,
      scope.database,
      scope.endpoint,
      scope.deviceId,
      scope.customerId,
      scope.siteId,
    ].every(valid) && scope.siteId !== '__UNASSIGNED__',
    'SCOPE',
  );
  check(scope.batch === 'A' || (scope.batch === 'B' && valid(scope.attributionApprovalRef)), 'BATCH');
  const days = scope.batch === 'A' ? A : B;
  check(
    Array.isArray(scope.targets) &&
      scope.targets.length === days.length &&
      scope.targets.every((t, i) => t.day === days[i] && valid(t.reportId) && valid(t.insertId)),
    'DATES',
  );
  const ids = scope.targets.map((t) => t.insertId);
  check(
    Array.isArray(scope.protectedIds) &&
      scope.protectedIds.length === (scope.batch === 'A' ? 9 : 14) &&
      scope.protectedIds.every(valid) &&
      new Set([...ids, ...scope.protectedIds]).size === ids.length + scope.protectedIds.length &&
      new Set(scope.targets.map((x) => x.reportId)).size === days.length,
    'IDENTIFIERS',
  );
}
function assertVersion(v: { status: string; formula: unknown; effectiveFrom: Date } | null) {
  check(
    v?.status === 'ACTIVE' &&
      v.effectiveFrom.toISOString() === '2026-12-18T16:00:00.000Z' &&
      isDeepStrictEqual(v.formula, AGGREGATION_FORMULA),
    'VERSION',
  );
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
async function inspect(tx: DbClient, scope: RepairScope, binding: RepairBinding) {
  const { deviceId, customerId, siteId, protectedIds, batch, targets } = scope;
  const version = await tx.esgCalculationVersion.findUnique({ where: { version: VERSION } });
  assertVersion(version);
  check(version, 'VERSION');
  const guards = await tx.esgDailySummary.findMany({
    where: { id: { in: protectedIds } },
    include: { calculationVersion: { select: { version: true } } },
    orderBy: { summaryDate: 'asc' },
  });
  const dates = batch === 'A' ? original : original.concat(A).sort();
  check(
    guards.length === dates.length &&
      guards.every((g, i) => {
        const day = dayOf(g.summaryDate);
        const same = g.deviceId === deviceId && g.customerId === customerId && g.siteId === siteId;
        return (
          day === dates[i] &&
          (same || day === '2026-11-19' || day === '2026-12-22') &&
          g.calculationVersion?.version === (day === '2026-12-22' || A.includes(day) ? VERSION : V2)
        );
      }),
    'PROTECTED',
  );
  const protectedHash = digest({ guards, images: await rowImages(tx, protectedIds) });
  // A second report for the same device/day under a different customer/site is
  // an attribution conflict, even when it has not produced a summary yet.
  const actualReports = await tx.$queryRaw<{ id: string }[]>`
   SELECT id FROM esg_reports WHERE device_id=${deviceId}
   AND (period_start_time AT TIME ZONE 'Asia/Shanghai')::date IN
    (${Prisma.join(targets.map((t) => Prisma.sql`${t.day}::date`))})
   ORDER BY period_start_time,id`;
  check(
    actualReports.length === targets.length && actualReports.every((r, i) => r.id === targets[i].reportId),
    'SOURCE_SCOPE',
  );
  const plan = [];
  for (const t of targets) {
    const sources = await esgSourceComponent(tx, t.reportId);
    const source = sources[0];
    check(
      sources.length === 1 &&
        source.id === t.reportId &&
        source.day === t.day &&
        source.deviceId === deviceId &&
        source.customerId === customerId &&
        source.siteId === siteId,
      'SOURCE_SCOPE',
    );
    check(source.status === null, 'WORK_CONFLICT');
    const report = await tx.esgReport.findUniqueOrThrow({ where: { id: t.reportId } });
    check(
      report.reportType === 'DAILY' &&
        report.calculationVersionId === null &&
        report.periodStartTime.toISOString() === t.day + 'T00:00:00.000Z' &&
        report.periodEndTime.getTime() - report.periodStartTime.getTime() === 86399000,
      'SOURCE_PERIOD',
    );
    if (batch === 'A') check(source.attributed, 'ASSIGNMENT');
    else {
      // B requires a documented exception for the pre-assignment day, never an override of another owner.
      const [site, overlap, later] = await Promise.all([
        tx.site.findFirst({ where: { id: siteId, customerId, deletedAt: null } }),
        tx.deviceAssignment.count({
          where: {
            deviceId,
            assignedAt: { lt: report.periodEndTime },
            OR: [{ endedAt: null }, { endedAt: { gt: report.periodStartTime } }],
          },
        }),
        tx.deviceAssignment.findMany({
          where: {
            deviceId,
            assignedAt: { lte: report.createdAt },
            OR: [{ endedAt: null }, { endedAt: { gt: report.createdAt } }],
          },
        }),
      ]);
      check(
        site && overlap === 0 && later.length === 1 && later[0].customerId === customerId && later[0].siteId === siteId,
        'B_ATTRIBUTION',
      );
    }
    const totals = await esgTotalsForReports(tx, [t.reportId]);
    const total = totals[0];
    check(totals.length === 1 && total.reportCount === 1 && dayOf(total.summaryDate) === t.day, 'EXTRA_DAY');
    check(
      [
        total.feedingWeightKg,
        total.dischargeWeightKg,
        total.reductionWeightKg,
        total.powerConsumptionKwh,
        total.carbonReductionKg,
        report.missingRecordCount,
      ].every((v) => v === null) &&
        total.dataCompletenessPct?.equals(100) &&
        total.missingRecordCount === 0,
      'EXPECTED_VALUES',
    );
    const data = { id: t.insertId, ...dailyKey(total), ...dailyValues(total, version.id) };
    plan.push({ sourceHash: digest(source.source), data });
  }
  const assignments = await tx.deviceAssignment.findMany({ where: { deviceId }, orderBy: { id: 'asc' } });
  const planHash = digest({ binding, scope, version, protectedHash, assignments, plan });
  return { plan, planHash, protectedHash };
}

type Plan = Awaited<ReturnType<typeof inspect>>;
// Keep PostgreSQL timestamp precision. Emit only the key, creation time and digest per row.
async function rowImages(tx: DbClient, ids: string[]) {
  const rows = await tx.$queryRaw<{ id: string; createdAt: string; image: string }[]>`
    SELECT id, to_jsonb(created_at) #>> '{}' AS "createdAt", to_jsonb(s)::text AS image
    FROM esg_daily_summary s WHERE id IN (${Prisma.join(ids)}) ORDER BY id`;
  return rows.map(({ id, createdAt, image }) => ({ id, createdAt, rowHash: digest(image) }));
}
async function readback(tx: DbClient, scope: RepairScope, plan: Plan['plan']) {
  // Include extra sites/customers and primary-key collisions in the conflict check.
  const rows = await tx.esgDailySummary.findMany({
    where: {
      OR: [
        { deviceId: scope.deviceId, summaryDate: { in: plan.map((x) => x.data.summaryDate) } },
        { id: { in: plan.map((x) => x.data.id) } },
      ],
    },
    orderBy: { summaryDate: 'asc' },
  });
  if (!rows.length) return null;
  check(
    rows.length === plan.length &&
      rows.every((row, i) =>
        Object.entries(plan[i].data).every(
          ([k, v]) => JSON.stringify(v) === JSON.stringify(row[k as keyof typeof row]),
        ),
      ),
    'ROW_CONFLICT',
  );
  const images = await rowImages(
    tx,
    rows.map((x) => x.id),
  );
  return { images, hash: digest(images) };
}
export async function repair(
  client: PrismaClient,
  binding: RepairBinding,
  scope: RepairScope,
  action: Action = 'preview',
  approval?: Approval,
) {
  validateScope(scope, binding);
  check(['preview', 'verify', 'apply', 'rollback'].includes(action), 'ACTION');
  const write = action === 'apply' || action === 'rollback';
  const run = async (tx: Prisma.TransactionClient) => {
    if (!write) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
    const [db] = await tx.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    check(db.name === scope.database, 'DATABASE');
    if (write) {
      await acquireTransactionLock(tx, 'ingestion:' + scope.deviceId + ':report');
      await lockSources(
        tx,
        scope.deviceId,
        scope.siteId,
        scope.targets.map((t) => t.reportId),
      );
      await tx.$queryRaw`SELECT id FROM esg_daily_summary WHERE id IN (${Prisma.join(scope.protectedIds)}) OR (device_id=${scope.deviceId} AND summary_date IN (${Prisma.join(scope.targets.map((t) => Prisma.sql`${t.day}::date`))})) ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM esg_calculation_versions WHERE version IN (${VERSION},${V2}) FOR SHARE`;
    }
    const { plan, planHash, protectedHash } = await inspect(tx, scope, binding);
    if (action !== 'preview') check(approval?.planHash === planHash, 'PLAN_CHANGED');
    const before = await readback(tx, scope, plan);
    let inserted = 0,
      removed = 0;
    if (action === 'preview') check(before === null, 'ALREADY_EXISTS');
    if (action === 'apply' && !before) {
      check(!approval?.afterHash, 'RECEIPT_MISMATCH');
      for (const { data } of plan) {
        await tx.esgDailySummary.create({ data });
        inserted++;
      }
    } else if (action === 'apply') {
      check(before && before.hash === approval?.afterHash, 'RECEIPT_MISMATCH');
    } else if (action === 'rollback') {
      check(before && approval?.afterHash === before.hash, 'ROLLBACK_MISMATCH');
      removed = (await tx.esgDailySummary.deleteMany({ where: { id: { in: plan.map((x) => x.data.id) } } })).count;
      check(removed === plan.length, 'ROLLBACK_COUNT');
    } else if (action === 'verify') {
      check(before !== null && before.hash === approval?.afterHash, 'VERIFY_MISMATCH');
    }
    const after = await readback(tx, scope, plan);
    const afterHash = after?.hash ?? null;
    check(action === 'apply' || action === 'verify' ? afterHash !== null : afterHash === null, 'POSTCONDITION');
    if (write) check((await inspect(tx, scope, binding)).planHash === planHash, 'CHANGED_DURING_WRITE');
    return {
      action,
      recordedAt: new Date().toISOString(),
      batch: scope.batch,
      approvalRef: scope.approvalRef,
      snapshotRef: scope.snapshotRef,
      reportIds: scope.targets.map((t) => t.reportId),
      attributionApprovalRef: scope.attributionApprovalRef,
      version: VERSION,
      binding,
      planHash,
      protectedHash,
      plan,
      inserted,
      removed,
      beforeRows: before?.images ?? [],
      afterRows: after?.images ?? [],
      afterHash,
    };
  };
  return withTransaction(client, run, { timeout: 20000, isolationLevel: write ? 'Serializable' : 'RepeatableRead' });
}
