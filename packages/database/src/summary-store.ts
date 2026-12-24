import { Prisma } from './generated/client.js';
import type { PrismaClient, EsgDailySummary } from './generated/client.js';
import { esgSourceComponent, esgTotalsForReports } from './esg-reports.js';

type Seed = { id: string; deviceId: string; siteId: string };
type Group = ReturnType<typeof groupOperations>;
type Key = Prisma.EsgDailySummaryDeviceIdCustomerIdSiteIdSummaryDateCompoundUniqueInput;

// No delegate, client, arbitrary SQL or caller-supplied relation write escapes this boundary.
function groupOperations(tx: Prisma.TransactionClient, ids: string[]) {
  return {
    totals: () => esgTotalsForReports(tx, ids),
    find: (key: Key) => tx.esgDailySummary.findUnique({ where: { deviceId_customerId_siteId_summaryDate: key } }),
    remove: (id: string) => tx.esgDailySummary.delete({ where: { id } }),
    save(key: Key, values: Omit<EsgDailySummary, keyof Key | 'id' | 'createdAt'>, id?: string) {
      const {
        feedingWeightKg,
        dischargeWeightKg,
        reductionWeightKg,
        powerConsumptionKwh,
        carbonReductionKg,
        dataCompletenessPct,
        missingRecordCount,
        calculationVersionId,
      } = values;
      const data = {
        feedingWeightKg,
        dischargeWeightKg,
        reductionWeightKg,
        powerConsumptionKwh,
        carbonReductionKg,
        dataCompletenessPct,
        missingRecordCount,
        calculationVersionId,
      };
      const { deviceId, customerId, siteId, summaryDate } = key;
      return id === undefined
        ? tx.esgDailySummary.create({ data: { deviceId, customerId, siteId, summaryDate, ...data } })
        : tx.esgDailySummary.update({ where: { id }, data });
    },
    audit: (data: Prisma.EsgSummaryChangeCreateInput) => tx.esgSummaryChange.create({ data }),
    mark: (reportIds: string[], data: Prisma.EsgSummaryWorkUpdateManyMutationInput) =>
      tx.esgSummaryWork.updateMany({ where: { reportId: { in: reportIds } }, data }),
  };
}

// Package-internal. Only the scheduler's fixed operations can run without the preview barrier.
export function createSummaryStore(db: PrismaClient) {
  // Retain the former per-transaction wait budget even for one-off telemetry and retry writes.
  function write<T>(run: (tx: Prisma.TransactionClient) => Promise<T>, timeout = 5000) {
    return db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
        return run(tx);
      },
      { timeout },
    );
  }
  return {
    enrich: (args: Prisma.TelemetryHourlyUpdateManyArgs) => write((tx) => tx.telemetryHourly.updateMany(args)),
    rollup: (args: Prisma.TelemetryDailyUpsertArgs) => write((tx) => tx.telemetryDaily.upsert(args)),
    version(version: string, formula: Prisma.InputJsonObject, effectiveFrom: Date) {
      return write((tx) =>
        tx.esgCalculationVersion.upsert({
          where: { version },
          update: {},
          create: {
            version,
            description: 'BE-ESG-01 event-time + historical dimension rollup',
            formula,
            effectiveFrom,
            status: 'ACTIVE',
          },
        }),
      );
    },
    retry: (reportId: string, attempts: number, data: Prisma.EsgSummaryWorkUpdateManyMutationInput) =>
      write((tx) =>
        tx.esgSummaryWork.updateMany({ where: { reportId, status: { in: ['PENDING', 'RETRY'] }, attempts }, data }),
      ),
    withGroup<T>(seed: Seed, work: (group: Group, rows: Awaited<ReturnType<typeof esgSourceComponent>>) => Promise<T>) {
      const { id, deviceId, siteId } = seed;
      if (![id, deviceId, siteId].every((v) => typeof v === 'string' && v.length)) throw Error('INVALID_ESG_SEED');
      return write(async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '6s'`;
        await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
        const [lock] = await tx.$queryRaw<
          { ok: boolean }[]
        >`SELECT pg_try_advisory_xact_lock(hashtextextended(${'ingestion:' + deviceId + ':report'},0)) AS ok`;
        if (!lock?.ok) return;
        const first = await esgSourceComponent(tx, id);
        if (!first.length || first.some((r) => r.deviceId !== deviceId || r.siteId !== siteId)) return;
        const ids = first.map((row) => row.id);
        // A shared device row lock permits concurrent preview reads but blocks transfer and retirement.
        // Keep source order and take the work rows last. A busy or changed component is never split.
        await tx.$queryRaw`SELECT id FROM devices WHERE id=${deviceId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM device_assignments WHERE device_id=${deviceId} ORDER BY id FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM sites WHERE id=${siteId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM esg_reports WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
        const locked = await tx.$queryRaw<
          { report_id: string }[]
        >`SELECT report_id FROM esg_summary_work WHERE report_id IN (${Prisma.join(ids)}) ORDER BY report_id FOR UPDATE SKIP LOCKED`;
        const rows = await esgSourceComponent(tx, id);
        if (
          locked.length !== rows.filter((r) => r.status).length ||
          rows.length !== ids.length ||
          rows.some((row, i) => row.id !== ids[i] || row.deviceId !== deviceId || row.siteId !== siteId)
        )
          return;
        return work(groupOperations(tx, ids), rows);
      }, 10000);
    },
  };
}

export type SummaryGroup = Group;
