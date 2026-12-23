import { beforeAll, afterAll, test, expect } from 'vitest';
import { createEsgDb } from './esg-test-db.js';
import { createAggregationWorker } from '../src/aggregation/worker.js';
import { aggregationWindow } from '../src/runtime/summary-entry.js';
import type { PrismaClient } from '@fdp/database';

let db: PrismaClient;
let connect: Awaited<ReturnType<typeof createEsgDb>>['connect'];
let pg: Awaited<ReturnType<typeof createEsgDb>>['pg'];
beforeAll(async () => {
  ({ pg, prisma: db, connect } = await createEsgDb());
  await pg.exec("SET TIME ZONE 'UTC'");
}, 60000);
afterAll(async () => {
  await db.$disconnect();
  await pg.close();
});
const instant = (day: number, hour = 0) => new Date(Date.UTC(2027, 0, day, hour));
const win = aggregationWindow(instant(15, 6));
const policy = { mode: 'active' as const, fromDay: '2027-01-01', limit: 100 };
const run = (mode: 'active' | 'observe' | 'paused' = 'active') =>
  createAggregationWorker({ client: db, esg: { ...policy, mode } }).recomputeWindow(win);
async function seed(deviceId: string, assignedAt = instant(1)) {
  const customerId = 'customer-' + deviceId,
    siteId = 'site-' + deviceId;
  const key = { deviceId, customerId, siteId };
  await db.customer.create({ data: { id: customerId, name: customerId } });
  await db.site.create({ data: { id: siteId, customerId, name: siteId } });
  await db.device.create({
    data: {
      id: deviceId,
      serialNumber: 'sn-' + deviceId,
      model: 'M',
      hardwareVersion: '1',
      manufacturer: 'F',
      manufactureDate: instant(1),
      customerId,
      siteId,
      lifecycleStatus: 'Active',
    },
  });
  await db.deviceAssignment.create({ data: { ...key, assignedAt, assignedBy: 'test' } });
  return key;
}
function report(key: Awaited<ReturnType<typeof seed>>, day: number) {
  return {
    ...key,
    reportType: 'DAILY',
    periodStartTime: instant(day),
    periodEndTime: instant(day + 1),
    dataCompletenessPct: 100,
  };
}
test('50h / 174h / 48h outage: late reports are not lost, empty measures stay null', async () => {
  const key = await seed('late');
  for (const day of [8, 13, 14])
    await db.esgReport.create({
      data: { ...report(key, day), periodStartTime: instant(day, day === 13 ? 4 : 0), createdAt: instant(15, 6) },
    });
  await run();
  const rows = await db.esgDailySummary.findMany({ where: key, orderBy: { summaryDate: 'asc' } });
  expect(rows.map((r) => r.summaryDate)).toEqual([8, 13, 14].map((d) => instant(d)));
  expect(rows[0]).toMatchObject({ feedingWeightKg: null, carbonReductionKg: null, missingRecordCount: 0 });
});

test('pause keeps the outbox; observation handles only recent work; retry is idempotent', async () => {
  const key = await seed('mode');
  await db.esgReport.createMany({ data: [report(key, 8), report(key, 15)] });
  await run('paused');
  expect(await db.esgDailySummary.count({ where: key })).toBe(0);
  expect((await run('observe')).esg?.previewChanges).toBe(1);
  expect(await db.esgDailySummary.count({ where: key })).toBe(1);
  await run();
  await run();
  expect(await db.esgDailySummary.count({ where: key })).toBe(2);
  expect(await db.esgSummaryChange.count({ where: key })).toBe(2);
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'DONE' } })).toBe(2);
});
test('pre-assignment, cross-assignment and protected dates block both routes, including same-day peers', async () => {
  const key = await seed('review', instant(14, 12));
  for (const d of [4, 14]) await db.esgReport.create({ data: report(key, d) });
  await db.esgReport.create({
    data: {
      ...report(key, 14),
      reportType: 'HOURLY',
      periodStartTime: instant(14, 13),
      periodEndTime: instant(14, 14),
    },
  });
  const old = await seed('cutoff', instant(-10));
  await db.esgReport.create({ data: report(old, -1) });
  await run();
  await run('observe');
  for (const k of [key, old]) expect(await db.esgDailySummary.count({ where: k })).toBe(0);
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'REVIEW' } })).toBe(3);
  expect(await db.esgSummaryWork.count({ where: { report: old, reason: 'PROTECTED_DAY' } })).toBe(1);
});
test('delayed daily suppresses a cross-day hourly row and restores the previously hidden cycle', async () => {
  const key = await seed('mixed');
  await db.esgReport.create({
    data: {
      ...report(key, 7),
      periodStartTime: instant(7, 15),
      periodEndTime: instant(7, 17),
      reportType: 'HOURLY',
      feedingWeightKg: 30,
    },
  });
  await db.esgReport.create({
    data: {
      ...report(key, 7),
      periodStartTime: instant(7, 15),
      periodEndTime: instant(7, 16),
      reportType: 'CYCLE',
      feedingWeightKg: 2,
    },
  });
  await run();
  await db.esgReport.create({ data: { ...report(key, 7), periodStartTime: instant(7, 16), feedingWeightKg: 17 } });
  await run();
  await run();
  const rows = await db.esgDailySummary.findMany({ where: key, orderBy: { summaryDate: 'asc' } });
  expect(rows.map((r) => Number(r.feedingWeightKg))).toEqual([2, 17]);
  expect(await db.esgReport.count({ where: key })).toBe(3);
});
test('late daily removes only the day with no surviving reports', async () => {
  const key = await seed('obsolete');
  await db.esgReport.create({
    data: { ...report(key, 7), periodStartTime: instant(7, 15), periodEndTime: instant(7, 17), reportType: 'HOURLY' },
  });
  await run();
  await db.esgReport.create({ data: { ...report(key, 7), periodStartTime: instant(7, 16) } });
  expect((await run()).esg?.removed).toBe(1);
  expect((await db.esgDailySummary.findMany({ where: key })).map((r) => r.summaryDate)).toEqual([instant(8)]);
});
test('change audit failure rolls back daily write, retries three times then holds', async () => {
  const key = await seed('retry');
  const r = await db.esgReport.create({ data: report(key, 14) });
  const where = { reportId: r.id };
  await pg.exec('ALTER TABLE esg_summary_changes ADD CONSTRAINT fault CHECK(false) NOT VALID');
  try {
    for (let i = 1; i <= 3; i++) {
      await db.esgSummaryWork.update({ where, data: { retryAt: instant(-800) } });
      const res = await run();
      expect(res.esg?.failed).toBe(1);
      expect(await db.esgDailySummary.count({ where: key })).toBe(0);
      expect(await db.esgSummaryWork.findUnique({ where })).toMatchObject({
        status: i === 3 ? 'REVIEW' : 'RETRY',
        attempts: i,
      });
    }
  } finally {
    await pg.exec('ALTER TABLE esg_summary_changes DROP CONSTRAINT fault');
  }
  await run();
  expect(await db.esgDailySummary.count({ where: key })).toBe(0);
});
test('boundary and outage: from -1ms is recovered, exactly from remains eligible', async () => {
  const key = await seed('boundary');
  const from = win.from.getTime();
  for (const offset of [-1, 0, 1])
    await db.esgReport.create({
      data: {
        ...report(key, 1),
        periodStartTime: new Date(from + offset),
        periodEndTime: new Date(from + offset),
        reportType: 'CYCLE',
        feedingWeightKg: 1,
      },
    });
  await run();
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'DONE' } })).toBe(3);
  expect(Number((await db.esgDailySummary.findFirstOrThrow({ where: key })).feedingWeightKg)).toBe(3);
});

if (process.env.FDP_ESG_LOCAL_SOCKET)
  test('PG16: reversed commits, concurrent consumers, locked claims and abort recovery', async () => {
    const peer = connect!();
    try {
      const one = await seed('pg-1'),
        two = await seed('pg-2');
      const worker = createAggregationWorker({ client: peer, esg: policy });
      await db.$transaction(async (tx) => {
        await tx.esgReport.create({ data: report(one, 8) });
        await peer.esgReport.create({ data: report(two, 8) });
        await worker.recomputeWindow(win);
        expect(await peer.esgDailySummary.count({ where: two })).toBe(1);
        expect(await peer.esgDailySummary.count({ where: one })).toBe(0);
      });
      const row = await db.esgReport.findFirstOrThrow({ where: one });
      await expect(
        db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT report_id FROM esg_summary_work WHERE report_id=${row.id} FOR UPDATE`;
          await worker.recomputeWindow(win);
          expect(await peer.esgDailySummary.count({ where: one })).toBe(0);
          throw Error('worker interrupted');
        }),
      ).rejects.toThrow('worker interrupted');
      await Promise.all([run(), worker.recomputeWindow(win)]);
      expect(await db.esgSummaryWork.findUnique({ where: { reportId: row.id } })).toMatchObject({ status: 'DONE' });
      expect(await db.esgSummaryChange.count({ where: one })).toBe(1);
      expect(await db.esgDailySummary.count({ where: one })).toBe(1);
    } finally {
      await peer.$disconnect();
    }
  }, 30000);

test('a previous ended assignment can own a complete day after reassignment, but a competing assignment blocks it', async () => {
  const key = await seed('ended');
  await db.deviceAssignment.updateMany({ where: key, data: { status: 'ENDED', endedAt: instant(10) } });
  const siteId = 'later-site';
  await db.site.create({ data: { id: siteId, name: siteId, customerId: key.customerId } });
  await db.device.update({ where: { id: key.deviceId }, data: { siteId } });
  await db.deviceAssignment.create({ data: { ...key, siteId, assignedAt: instant(10), assignedBy: 'test' } });
  await db.esgReport.create({ data: report(key, 6) });
  await run();
  expect(await db.esgDailySummary.count({ where: key })).toBe(1);
  await db.deviceAssignment.create({
    data: { ...key, siteId, assignedAt: instant(8, 2), endedAt: instant(8, 4), status: 'ENDED', assignedBy: 'test' },
  });
  await db.esgReport.create({ data: report(key, 8) });
  await run();
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'REVIEW', reason: 'ASSIGNMENT' } })).toBe(1);
  expect(await db.esgDailySummary.count({ where: { deviceId: key.deviceId } })).toBe(1);
});
test('recovery of the trigger records only missing work from the cutover, without a table backfill', async () => {
  const key = await seed('cutover');
  await pg.exec('ALTER TABLE esg_reports DISABLE TRIGGER esg_report_enqueue');
  let reportId: string;
  try {
    reportId = (await db.esgReport.create({ data: report(key, 6) })).id;
  } finally {
    await pg.exec('ALTER TABLE esg_reports ENABLE TRIGGER esg_report_enqueue');
  }
  await run();
  expect(await db.esgDailySummary.count({ where: key })).toBe(0);
  await db.esgSummaryWork.create({ data: { reportId } });
  await db.esgReport.create({ data: report(key, 7) });
  await run();
  expect(await db.esgDailySummary.count({ where: key })).toBe(2);
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'DONE' } })).toBe(2);
});

test('due queue seeds are bounded per run, older keys survive repeated windows and equal timestamps', async () => {
  const key = await seed('bounded');
  for (const day of [5, 6, 7]) await db.esgReport.create({ data: { ...report(key, day), createdAt: instant(-1000) } });
  const small = createAggregationWorker({ client: db, esg: { ...policy, limit: 1 } });
  for (let i = 1; i <= 3; i++) {
    const result = await small.recomputeWindow(win);
    expect(await db.esgDailySummary.count({ where: key })).toBe(i);
    if (i < 3) expect(result.esg?.alert).toBe(true);
  }
});
test('an assignment exception in a neighbouring day blocks every affected change', async () => {
  const key = await seed('propagate', instant(7, 16));
  await db.esgReport.create({
    data: { ...report(key, 7), periodStartTime: instant(7, 15), periodEndTime: instant(7, 17), reportType: 'HOURLY' },
  });
  await db.esgReport.create({ data: { ...report(key, 7), periodStartTime: instant(7, 16) } });
  await run();
  expect(await db.esgSummaryWork.count({ where: { report: key, status: 'REVIEW' } })).toBe(2);
  expect(await db.esgDailySummary.count({ where: key })).toBe(0);
});
