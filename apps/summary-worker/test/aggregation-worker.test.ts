/**
 * BE-ESG-01 小时/日聚合 Worker 验收（PGlite 真实 PostgreSQL + 按序应用全部 migration）。
 *
 * 验收基准覆盖：
 * - 固定输入产生确定输出：telemetry_hourly 完整率补齐、telemetry_daily 加权 rollup、
 *   esg_daily_summary 求和/均值 + 计算方法版本，逐字段断言；
 * - 重复执行结果不变：同一窗口二次运行后三张表快照完全一致（upsert 幂等）；
 * - 缺失序号正确反映完整率：完整率 = 已收 / (max(seq)-min(seq)+1)，乱序 receipt 归桶；
 * - 乱序迟到记录在允许窗口内重算后收敛（迟到 receipt/report 纳入同窗口重算）。
 */
import { afterAll, beforeAll, describe, test } from 'vitest';
import { assert } from 'vitest';
import { esgDailyTotals, type PrismaClient } from '@fdp/database';
import { AGGREGATION_CALCULATION_VERSION, createAggregationWorker } from '../src/index.js';
import { createTestDb } from '../../cloud-api/test/helpers.js';
import { summaryOutputSha256 } from '../src/aggregation/worker.js';

let pg: Awaited<ReturnType<typeof createTestDb>>['pg'];
let prisma: InstanceType<typeof PrismaClient>;

beforeAll(async () => {
  ({ pg, prisma } = await createTestDb());
  await pg.exec("SET TIME ZONE 'UTC'");
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
  await pg.close();
});

const WINDOW = {
  from: new Date('2026-08-27T00:00:00.000Z'),
  to: new Date('2026-08-27T23:59:59.999Z'),
};

let receiptSeq = 0;
async function ensureScopedDevice(deviceId: string): Promise<string> {
  const customerId = `cust-${deviceId}`;
  await prisma.customer.upsert({
    where: { id: customerId },
    create: { id: customerId, name: `Aggregation ${deviceId}` },
    update: {},
  });
  await prisma.device.upsert({
    where: { id: deviceId },
    create: {
      id: deviceId,
      serialNumber: `SN-${deviceId}`,
      model: 'BNX-100',
      hardwareVersion: 'HW1.0',
      manufacturer: 'Hiddenjoy',
      manufactureDate: new Date('2026-01-01T00:00:00Z'),
      lifecycleStatus: 'Active',
      customerId,
    },
    update: {},
  });
  const siteId = 'site-' + deviceId;
  await prisma.site.upsert({ where: { id: siteId }, create: { id: siteId, customerId, name: siteId }, update: {} });
  await prisma.deviceAssignment.upsert({
    where: { id: siteId },
    create: { id: siteId, deviceId, siteId, customerId, assignedBy: 'fixture', assignedAt: new Date(0) },
    update: {},
  });
  return customerId;
}

async function plantReceipt(
  deviceId: string,
  seq: number,
  receivedAt: string,
  options: { occurredAt?: string; customerId?: string; siteId?: string | null } = {},
): Promise<void> {
  receiptSeq += 1;
  await prisma.ingestionReceipt.create({
    data: {
      idempotencyKey: `agg|${deviceId}|telemetry|${seq}|${receiptSeq}`,
      deviceId,
      topicType: 'telemetry',
      seq,
      payloadHash: receiptSeq.toString(16).padStart(64, '0'),
      result: 'PROCESSED',
      receivedAt: new Date(receivedAt),
      occurredAt: new Date(options.occurredAt ?? receivedAt),
      customerId: options.customerId ?? `cust-${deviceId}`,
      siteId: options.siteId ?? null,
    },
  });
}

async function plantHourly(
  deviceId: string,
  bucketStart: string,
  sampleCount: number,
  metrics: Record<string, { avg: number; min: number; max: number; count: number }>,
): Promise<void> {
  const customerId = await ensureScopedDevice(deviceId);
  await prisma.telemetryHourly.create({
    data: {
      deviceId,
      customerId,
      bucketStart: new Date(bucketStart),
      sampleCount,
      metrics,
    },
  });
}

async function plantReport(
  deviceId: string,
  periodStartTime: string,
  values: {
    feeding: number;
    discharge: number;
    reduction: number;
    power: number;
    carbon: number;
    completeness: number;
    missing: number;
  },
): Promise<void> {
  const customerId = await ensureScopedDevice(deviceId);
  await prisma.esgReport.create({
    data: {
      deviceId,
      customerId,
      siteId: 'site-' + deviceId,
      reportType: 'HOURLY',
      periodStartTime: new Date(periodStartTime),
      periodEndTime: new Date(Date.parse(periodStartTime) + 3_600_000),
      feedingWeightKg: values.feeding,
      dischargeWeightKg: values.discharge,
      reductionWeightKg: values.reduction,
      powerConsumptionKwh: values.power,
      carbonReductionKg: values.carbon,
      dataCompletenessPct: values.completeness,
      missingRecordCount: values.missing,
    },
  });
}

/** 表快照（Decimal/Date 序列化为可 deepEqual 的 plain 结构）。 */
async function snapshot(deviceId: string): Promise<unknown> {
  const [hourly, daily, esg] = await Promise.all([
    prisma.telemetryHourly.findMany({ where: { deviceId }, orderBy: { bucketStart: 'asc' } }),
    prisma.telemetryDaily.findMany({ where: { deviceId } }),
    prisma.esgDailySummary.findMany({ where: { deviceId } }),
  ]);
  return JSON.parse(JSON.stringify({ hourly, daily, esg }));
}

describe('createAggregationWorker（BE-ESG-01）', () => {
  test('上海午夜前一毫秒与零点分属两日，窄窗口读齐当天', async () => {
    const deviceId = 'dev-esg-midnight';
    const values = { feeding: 1, discharge: 0, reduction: 1, power: 1, carbon: 1, completeness: 1, missing: 0 };
    await plantReport(deviceId, '2026-08-31T15:59:59.999Z', values);
    // 首尾相接的两个小时报分别归日。
    await prisma.esgReport.updateMany({
      where: { deviceId },
      data: { periodEndTime: new Date('2026-08-31T16:00:00Z') },
    });
    await plantReport(deviceId, '2026-08-31T16:00:00Z', { ...values, feeding: 2 });
    await plantReport(deviceId, '2026-09-01T07:00:00Z', { ...values, feeding: 3, completeness: 1.01 });
    const result = await createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    }).recomputeWindow({
      from: new Date('2026-08-31T15:59:59.999Z'),
      to: new Date('2026-08-31T16:00:00Z'),
    });
    assert.equal(result.esgUpserted, 2);
    const rows = await prisma.esgDailySummary.findMany({ where: { deviceId }, orderBy: { summaryDate: 'asc' } });
    assert.deepEqual(
      rows.map((row) => [
        row.summaryDate.toISOString().slice(0, 10),
        Number(row.feedingWeightKg),
        Number(row.dataCompletenessPct),
      ]),
      [
        ['2026-08-31', 1, 1],
        ['2026-09-01', 5, 1.01],
      ],
    );
  });

  test('旧 UTC 日值仍能预览上海日迁移，但定时任务不得删除受保护的 v2 日值', async () => {
    const deviceId = 'dev-esg-utc';
    const customerId = await ensureScopedDevice(deviceId);
    const old = await prisma.esgCalculationVersion.create({
      data: {
        version: 'aggregator@2.0.0',
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const at = new Date('2026-11-09T19:00:00Z');
    await prisma.esgReport.create({
      data: {
        deviceId,
        customerId,
        siteId: 'site-' + deviceId,
        reportType: 'CYCLE',
        periodStartTime: at,
        periodEndTime: new Date('2026-11-09T20:00:00Z'),
        feedingWeightKg: 0,
      },
    });
    await prisma.esgDailySummary.create({
      data: {
        deviceId,
        customerId,
        siteId: 'site-' + deviceId,
        summaryDate: new Date('2026-11-09T00:00:00Z'),
        calculationVersionId: old.id,
        feedingWeightKg: 0,
      },
    });
    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    const result = await worker.recomputeWindow({ from: at, to: at });
    const rows = await prisma.esgDailySummary.findMany({ where: { deviceId } });
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]!.summaryDate.toISOString().slice(0, 10), '2026-11-09');
    assert.equal(rows[0]!.calculationVersionId, old.id);
    assert.equal(result.esg?.reasons.PROTECTED_ROW, 1);
    const [expired, next] = await esgDailyTotals(prisma, at, at);
    assert.equal(expired.reportCount, 0);
    assert.equal(next.summaryDate.toISOString().slice(0, 10), '2026-11-10');
    assert.equal(next.feedingWeightKg?.toNumber(), 0);
    assert.isNull(next.carbonReductionKg);
    assert.isNull(next.dataCompletenessPct);
    assert.equal(next.missingRecordCount, 0);
  });

  test('迟到日报跨日覆盖唯一小时报时清除失效日值，保留两条原始报告', async () => {
    const deviceId = 'dev-esg-superseded';
    const customerId = await ensureScopedDevice(deviceId);
    const from = new Date('2026-11-01T15:30:00Z');
    const to = new Date('2026-11-01T16:00:00Z');
    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    await plantReport(deviceId, from.toISOString(), {
      feeding: 20,
      discharge: 0,
      reduction: 20,
      power: 1,
      carbon: 1,
      completeness: 100,
      missing: 0,
    });
    await worker.recomputeWindow({ from, to });
    assert.equal(await prisma.esgDailySummary.count({ where: { deviceId } }), 1);
    await prisma.esgReport.create({
      data: {
        deviceId,
        customerId,
        siteId: 'site-' + deviceId,
        reportType: 'DAILY',
        periodStartTime: to,
        periodEndTime: new Date('2026-11-02T16:00:00Z'),
        feedingWeightKg: 50,
      },
    });
    await worker.recomputeWindow({ from: to, to });
    const rows = await prisma.esgDailySummary.findMany({ where: { deviceId } });
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]!.summaryDate.toISOString().slice(0, 10), '2026-11-02');
    assert.equal(Number(rows[0]!.feedingWeightKg), 50);
    assert.equal(await prisma.esgReport.count({ where: { deviceId } }), 2);
  });

  test('滑动回看只更新命中的历史归属，日汇总保留窗前窗后数据并只计一次迟到报告', async () => {
    const deviceId = 'dev-esg-window';
    const customerId = await ensureScopedDevice(deviceId);
    const times = [8, 14, 15].map((hour) => new Date(Date.UTC(2026, 9, 4, hour)));
    const input = (feeding: number) => ({
      feeding,
      discharge: 0,
      reduction: feeding,
      power: 1,
      carbon: 2,
      completeness: 90,
      missing: 1,
    });
    for (const [i, time] of times.entries()) {
      await plantReport(deviceId, time.toISOString(), input(i + 1));
      await plantHourly(deviceId, time.toISOString(), 1, {});
      await plantReceipt(deviceId, i + 1, time.toISOString());
    }
    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    await worker.recomputeWindow({ from: times[0]!, to: times[2]! });
    const baseline = await snapshot(deviceId);
    // 同一设备的其他历史站点仅有窗口外记录，不应产生新汇总。
    await prisma.esgReport.create({
      data: {
        deviceId,
        customerId,
        siteId: 'other-site',
        reportType: 'HOURLY',
        periodStartTime: times[0]!,
        periodEndTime: new Date('2026-10-04T09:00:00Z'),
        feedingWeightKg: 100,
      },
    });
    const partial = { from: new Date('2026-10-04T13:00:00Z'), to: new Date('2026-10-04T14:59:59.999Z') };
    const result = await worker.recomputeWindow(partial);
    assert.equal(result.esgUpserted, 0);
    assert.equal(result.esg?.unchanged, 1);
    assert.equal(result.dailyUpserted, 1);
    assert.deepEqual(await snapshot(deviceId), baseline);
    await plantReport(deviceId, '2026-10-04T10:00:00Z', input(5));
    for (let i = 0; i < 2; i++) {
      await worker.recomputeWindow(partial);
      const row = await prisma.esgDailySummary.findFirstOrThrow({ where: { deviceId } });
      assert.equal(Number(row.feedingWeightKg), 11);
      assert.equal(Number(row.powerConsumptionKwh), 4);
      assert.equal(row.missingRecordCount, 4);
    }
  });

  test('固定输入产生确定输出：hourly 完整率（缺失序号）、daily 加权 rollup、ESG 日汇总 + 计算版本', async () => {
    const deviceId = 'dev-agg-a';
    // hour10 桶：seq {1,2,3,5,6,9,10} → 期望 10，已收 7 → 70.00%（缺失 4,7,8 共 3 条）
    for (const [i, seq] of [1, 2, 3, 5, 6, 9, 10].entries()) {
      await plantReceipt(deviceId, seq, `2026-08-27T10:0${i}:00.000Z`);
    }
    // hour11 桶：seq {11,12} → 期望 2，已收 2 → 100.00%
    await plantReceipt(deviceId, 11, '2026-08-27T11:00:00.000Z');
    await plantReceipt(deviceId, 12, '2026-08-27T11:01:00.000Z');

    await plantHourly(deviceId, '2026-08-27T10:00:00.000Z', 4, {
      chamberTempC: { avg: 50, min: 45, max: 55, count: 4 },
      powerKw: { avg: 2, min: 1, max: 3, count: 4 },
    });
    await plantHourly(deviceId, '2026-08-27T11:00:00.000Z', 6, {
      chamberTempC: { avg: 60, min: 55, max: 65, count: 6 },
      powerKw: { avg: 3, min: 2, max: 4, count: 6 },
    });

    await plantReport(deviceId, '2026-08-27T08:00:00.000Z', {
      feeding: 10.5,
      discharge: 8,
      reduction: 2.5,
      power: 12.5,
      carbon: 5.25,
      completeness: 90,
      missing: 2,
    });
    await plantReport(deviceId, '2026-08-27T15:00:00.000Z', {
      feeding: 20.5,
      discharge: 16,
      reduction: 4.5,
      power: 17.5,
      carbon: 8.75,
      completeness: 80,
      missing: 1,
    });

    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    const result = await worker.recomputeWindow(WINDOW);
    assert.deepEqual(
      { hourlyEnriched: result.hourlyEnriched, dailyUpserted: result.dailyUpserted, esgUpserted: result.esgUpserted },
      { hourlyEnriched: 2, dailyUpserted: 1, esgUpserted: 1 },
    );

    // hourly 完整率补齐（缺失序号正确反映完整率）
    const hourly = await prisma.telemetryHourly.findMany({ where: { deviceId }, orderBy: { bucketStart: 'asc' } });
    assert.equal(Number(hourly[0]?.completenessPct), 70, 'seq {1,2,3,5,6,9,10}/期望10 → 70%');
    assert.equal(Number(hourly[1]?.completenessPct), 100, 'seq {11,12}/期望2 → 100%');

    // telemetry_daily：sampleCount 求和 + 当日 receipt 完整率 + 按 count 加权 metrics
    const daily = await prisma.telemetryDaily.findFirst({ where: { deviceId } });
    assert.ok(daily);
    assert.equal(daily.bucketDate.toISOString(), '2026-08-27T00:00:00.000Z');
    assert.equal(daily.sampleCount, 10);
    // 当日 receipt seq {1,2,3,5,6,9,10,11,12}：期望 12，已收 9 → 75.00%
    assert.equal(Number(daily.completenessPct), 75);
    assert.deepEqual(daily.metrics, {
      chamberTempC: { avg: 56, min: 45, max: 65, count: 10 }, // (50*4 + 60*6) / 10
      powerKw: { avg: 2.6, min: 1, max: 4, count: 10 }, // (2*4 + 3*6) / 10
    });

    // esg_daily_summary：求和/均值 + 计算方法版本
    const summary = await prisma.esgDailySummary.findFirst({ where: { deviceId } });
    assert.ok(summary);
    assert.equal(summary.summaryDate.toISOString(), '2026-08-27T00:00:00.000Z');
    assert.equal(Number(summary.feedingWeightKg), 31);
    assert.equal(Number(summary.dischargeWeightKg), 24);
    assert.equal(Number(summary.reductionWeightKg), 7);
    assert.equal(Number(summary.powerConsumptionKwh), 30);
    assert.equal(Number(summary.carbonReductionKg), 14);
    assert.equal(Number(summary.dataCompletenessPct), 85, '(90 + 80) / 2');
    assert.equal(summary.missingRecordCount, 3);
    assert.equal(summary.calculationVersionId, result.calculationVersionId);
    const version = await prisma.esgCalculationVersion.findFirst({ where: { id: result.calculationVersionId } });
    assert.equal(version?.version, AGGREGATION_CALCULATION_VERSION);
    assert.equal(version?.status, 'ACTIVE');
  });

  test('重复执行结果不变（upsert 幂等）', async () => {
    const deviceId = 'dev-agg-b';
    await plantReceipt(deviceId, 1, '2026-08-27T10:00:00.000Z');
    await plantReceipt(deviceId, 3, '2026-08-27T10:01:00.000Z');
    await plantHourly(deviceId, '2026-08-27T10:00:00.000Z', 2, {
      chamberTempC: { avg: 50, min: 45, max: 55, count: 2 },
    });
    await plantReport(deviceId, '2026-08-27T08:00:00.000Z', {
      feeding: 10,
      discharge: 8,
      reduction: 2,
      power: 12,
      carbon: 5,
      completeness: 90,
      missing: 2,
    });

    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    await worker.recomputeWindow(WINDOW);
    const first = await snapshot(deviceId);
    await worker.recomputeWindow(WINDOW);
    const second = await snapshot(deviceId);

    assert.deepEqual(second, first, '同一窗口二次运行三张表快照完全一致');
    // 注：窗口内可能包含其他测试设备的行，upsert 幂等以本设备行数断言
    assert.equal(await prisma.telemetryDaily.count({ where: { deviceId } }), 1, '二次运行覆盖同键，不新增行');
    assert.equal(await prisma.esgDailySummary.count({ where: { deviceId } }), 1);
  });

  test('乱序迟到记录在允许窗口内重算后收敛', async () => {
    const deviceId = 'dev-agg-c';
    await plantReceipt(deviceId, 1, '2026-08-27T10:00:00.000Z');
    await plantReceipt(deviceId, 2, '2026-08-27T10:01:00.000Z');
    await plantReceipt(deviceId, 4, '2026-08-27T10:02:00.000Z'); // seq 3 缺口
    await plantHourly(deviceId, '2026-08-27T10:00:00.000Z', 3, {
      chamberTempC: { avg: 50, min: 45, max: 55, count: 3 },
    });
    await plantReport(deviceId, '2026-08-27T08:00:00.000Z', {
      feeding: 10,
      discharge: 8,
      reduction: 2,
      power: 12,
      carbon: 5,
      completeness: 90,
      missing: 1,
    });

    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    await worker.recomputeWindow(WINDOW);
    const before = await prisma.telemetryHourly.findFirst({ where: { deviceId } });
    assert.equal(Number(before?.completenessPct), 75, 'seq {1,2,4}/期望4 → 75%（缺 seq 3）');
    const esgBefore = await prisma.esgDailySummary.findFirst({ where: { deviceId } });
    assert.equal(Number(esgBefore?.feedingWeightKg), 10);

    // 迟到 receipt（seq 3）与迟到 report 进入同窗口后重算
    await plantReceipt(deviceId, 3, '2026-08-27T10:45:00.000Z');
    await plantReport(deviceId, '2026-08-27T12:00:00.000Z', {
      feeding: 5.5,
      discharge: 4,
      reduction: 1.5,
      power: 6,
      carbon: 2.5,
      completeness: 70,
      missing: 0,
    });
    await worker.recomputeWindow(WINDOW);

    const after = await prisma.telemetryHourly.findFirst({ where: { deviceId } });
    assert.equal(Number(after?.completenessPct), 100, '缺口 seq 3 补到后完整率收敛为 100%');
    const daily = await prisma.telemetryDaily.findFirst({ where: { deviceId } });
    assert.equal(Number(daily?.completenessPct), 100);
    const esgAfter = await prisma.esgDailySummary.findFirst({ where: { deviceId } });
    assert.equal(Number(esgAfter?.feedingWeightKg), 15.5);
    assert.equal(Number(esgAfter?.dataCompletenessPct), 80, '(90 + 70) / 2');
    assert.equal(esgAfter?.missingRecordCount, 1);
  });

  test('计算方法版本 ensure 幂等：重复运行不产生重复版本行', async () => {
    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    const run1 = await worker.recomputeWindow(WINDOW);
    const run2 = await worker.recomputeWindow(WINDOW);
    assert.equal(run1.calculationVersionId, run2.calculationVersionId);

    const versions = await prisma.esgCalculationVersion.findMany({
      where: { version: AGGREGATION_CALCULATION_VERSION },
    });
    assert.equal(versions.length, 1, '同一计算方法版本全局仅一行');
    const formula = versions[0]?.formula as Record<string, unknown>;
    assert.equal(formula.dailyRollup, 'weighted-avg by sample count; min-of-min; max-of-max');
    assert.equal(formula.completeness, 'event-time sequence epochs with first=1 and adjacent-window boundaries');
  });

  test('按 event time 而非 received time 入桶，并保存小时/日缺失数', async () => {
    const deviceId = 'dev-agg-event-time';
    await plantReceipt(deviceId, 1, '2026-08-28T01:00:00.000Z', { occurredAt: '2026-08-27T10:00:00.000Z' });
    await plantReceipt(deviceId, 3, '2026-08-28T01:01:00.000Z', { occurredAt: '2026-08-27T10:01:00.000Z' });
    await plantHourly(deviceId, '2026-08-27T10:00:00.000Z', 2, {
      chamberTempC: { avg: 50, min: 49, max: 51, count: 2 },
    });
    await createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    }).recomputeWindow(WINDOW);
    const hourly = await prisma.telemetryHourly.findFirst({ where: { deviceId } });
    const daily = await prisma.telemetryDaily.findFirst({ where: { deviceId } });
    assert.equal(Number(hourly?.completenessPct), 66.67);
    assert.equal(hourly?.missingRecordCount, 1);
    assert.equal(Number(daily?.completenessPct), 66.67);
    assert.equal(daily?.missingRecordCount, 1);
  });

  test('同日 Customer/Site 变更保持两个历史维度结果；并发重算使用数据库原子 upsert', async () => {
    const deviceId = 'dev-agg-history';
    const customerA = await ensureScopedDevice(deviceId);
    const customerB = 'cust-dev-agg-history-b';
    await prisma.customer.create({ data: { id: customerB, name: 'Aggregation history B' } });
    await plantReceipt(deviceId, 1, '2026-08-27T08:00:00.000Z', { customerId: customerA, siteId: 'site-a' });
    await plantReceipt(deviceId, 1, '2026-08-27T18:00:00.000Z', { customerId: customerB, siteId: 'site-b' });
    await prisma.telemetryHourly.createMany({
      data: [
        {
          deviceId,
          customerId: customerA,
          siteId: 'site-a',
          bucketStart: new Date('2026-08-27T08:00:00Z'),
          sampleCount: 1,
          metrics: {},
        },
        {
          deviceId,
          customerId: customerB,
          siteId: 'site-b',
          bucketStart: new Date('2026-08-27T18:00:00Z'),
          sampleCount: 1,
          metrics: {},
        },
      ],
    });
    const worker = createAggregationWorker({
      client: prisma,
      esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
    });
    await Promise.all([worker.recomputeWindow(WINDOW), worker.recomputeWindow(WINDOW)]);
    const rows = await prisma.telemetryDaily.findMany({ where: { deviceId }, orderBy: { customerId: 'asc' } });
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => [row.customerId, row.siteId]),
      [
        [customerA, 'site-a'],
        [customerB, 'site-b'],
      ],
    );
  });
});

test('业务摘要关联绑定持久化日报和当前自然调度请求', async () => {
  const deviceId = 'summary-proof-own';
  await ensureScopedDevice(deviceId);
  await plantReceipt(deviceId, 1, '2026-08-27T10:01:00.000Z');
  await plantHourly(deviceId, '2026-08-27T10:00:00.000Z', 1, { weight: { avg: 2, min: 1, max: 3, count: 1 } });
  const rows: Record<string, unknown>[] = [];
  await createAggregationWorker({
    client: prisma,
    esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
  }).recomputeWindow(WINDOW, {
    lambdaRequestId: 'request-own',
    eventId: 'event-own',
    eventTime: WINDOW.to.toISOString(),
    source: 'aws.events',
    ruleName: 'fdp-test-summary',
    observe: (row) => rows.push(row),
  });
  const proof = rows.filter((row) => row.deviceId === deviceId);
  assert.equal(proof.length, 1);
  const saved = await prisma.telemetryDaily.findFirstOrThrow({ where: { deviceId } });
  assert.equal(
    proof[0]?.outputSha256,
    summaryOutputSha256({
      sampleCount: saved.sampleCount,
      completenessPct: saved.completenessPct === null ? null : Number(saved.completenessPct),
      missingRecordCount: saved.missingRecordCount,
      metrics: saved.metrics,
    }),
  );
  assert.equal(proof[0]?.lambdaRequestId, 'request-own');
  assert.equal(proof[0]?.eventId, 'event-own');
  assert.equal(proof[0]?.customerId, saved.customerId);
  assert.equal(proof[0]?.bucketDate, saved.bucketDate.toISOString());
  assert.ok(!('metrics' in proof[0]!));
});
