/** 工厂验收第 12 项。使用同一份本地上报核对原始记录、聚合、API、两页渲染与异步 CSV。 */
import { afterAll, assert, beforeAll, test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeAuditHash } from '@fdp/contracts/mqtt/payload-normalization.js';
import type { ActorContext } from '@fdp/auth';
import { createTestDb } from '../../cloud-api/test/helpers.js';
import { createAdminEsgHandlers } from '../../cloud-api/src/admin/esg/handler.js';
import { processEsgExportJob } from '../../cloud-api/src/admin/esg/export-service.js';
import { validateRecord } from '../../ingestion-worker/src/ingest/pipeline.js';
import { createReportHandler } from '../../ingestion-worker/src/report/handler.js';
import { createTelemetryHandler } from '../../ingestion-worker/src/telemetry/handler.js';
import { createAggregationWorker } from '../../summary-worker/src/aggregation/worker.js';
import { aggregationWindow } from '../../summary-worker/src/runtime/summary-entry.js';
import { EsgDevicesPage, deviceReportFilter, type EsgDeviceAppliedQuery } from '../src/pages/esg/EsgDevicesPage.js';
import { EsgOverviewPage } from '../src/pages/esg/EsgOverviewPage.js';
import { aggregateDailySummaries, aggregateDeviceReports, zonedDateRangeToUtc } from '../src/pages/esg/esg-state.js';
import type { EsgCalculationVersionView, EsgDailySummaryView, EsgReportView } from '../src/pages/esg/types.js';

const deviceId = 'ESG-LOCAL';
const from = '2026-08-30T16:00:00.000Z';
const to = '2026-09-01T15:59:59.999Z';
const period = { from: new Date(from), to: new Date(to) };
const customerId = 'esg-local-customer';
const actor: ActorContext = {
  actorId: 'esg-local-admin',
  username: 'esg-local',
  actorType: 'customer',
  roles: ['CustomerAdmin'],
  customerId,
  tokenUse: 'access',
};
const siteId = 'esg-local-site';
const request = { actor, headers: {}, requestId: 'esg-local' };
const source = [
  {
    reportType: 'CYCLE',
    periodStartTime: '2026-08-31T08:00:00Z',
    periodEndTime: '2026-08-31T09:00:00Z',
    feedingWeightKg: 10.123,
    dischargeWeightKg: 3.001,
    reductionWeightKg: 7.122,
    cycleCount: 1,
    processingDurationMinutes: 59.6,
    averagePowerKw: 2.456,
    energyConsumptionKwh: 2.456,
    averageO2Pct: 20.4,
    averageCo2Ppm: 430,
    averageCh4Ppm: 11,
    averageN2oPpm: 1.4,
    carbonReductionKg: 3.456,
    carbonReductionMethod: 'DEFAULT_V1',
    dataCompletenessPct: 98.75,
    missingRecordCount: 1,
  },
  {
    reportType: 'CYCLE',
    periodStartTime: '2026-08-31T23:30:00Z',
    periodEndTime: '2026-09-01T00:30:00Z',
    feedingWeightKg: 4.002,
    dischargeWeightKg: 1.001,
    reductionWeightKg: 3.001,
    energyConsumptionKwh: 1.111,
    carbonReductionKg: 1.111,
    carbonReductionMethod: 'DEFAULT_V1',
    dataCompletenessPct: 90,
    missingRecordCount: 2,
  },
  {
    reportType: 'CYCLE',
    periodStartTime: '2026-09-01T01:00:00Z',
    periodEndTime: '2026-09-01T02:00:00Z',
    feedingWeightKg: 0,
    energyConsumptionKwh: 0,
  },
] as const;
let db: Awaited<ReturnType<typeof createTestDb>>;

async function message(
  type: 'report' | 'telemetry',
  seq: number,
  data: Record<string, unknown>,
  ts = '2026-09-01T03:00:00Z',
) {
  const meta = { id: type.toUpperCase() + '-' + deviceId + '-' + seq, ts, seq };
  return validateRecord(
    { client: db.prisma },
    JSON.stringify({
      iotDeviceId: deviceId,
      iotTopic: 'bnx/device/' + deviceId + '/' + type,
      iotType: type,
      iotReceivedAt: Date.parse(ts),
      iotPrincipal: 'arn:aws:iot:local:0:cert/cert-esg-local',
      meta,
      data,
      audit: { hash: computeAuditHash({ meta, data }) },
    }),
  );
}

const stored = new Map<string, string>();
function api() {
  const deps = {
    client: db.prisma,
    now: () => new Date('2026-09-02T00:00:00Z'),
    urlTtlSeconds: 900,
    storage: {
      async put(file: { key: string; body: string }) {
        stored.set(file.key, file.body);
      },
    },
    urlSigner: { sign: () => 'https://local.test/exports' },
  };
  return { ...createAdminEsgHandlers(deps), deps };
}
async function csv(dataset: 'REPORTS' | 'DAILY_SUMMARY', filters: Record<string, string>) {
  const h = api();
  const created = await h.createExport({ ...request, body: { dataset, ...filters } });
  assert.equal(created.status, 202);
  const { exportId } = (created.body as { data: { exportId: string } }).data;
  const job = await processEsgExportJob(h.deps, exportId);
  assert.equal(job.status, 'COMPLETED');
  const file = stored.get('esg-exports/' + exportId + '.csv')!;
  // 本样本只有标识、数值和日期，没有需要转义的字段。
  assert.notInclude(file, '"');
  const [header, ...lines] = file.trimEnd().split('\r\n');
  const fields = header!.split(',');
  assert.lengthOf(lines, job.rowCount!);
  const rows = lines.map((line) => Object.fromEntries(line.split(',').map((value, i) => [fields[i]!, value])));
  return { rows, exportId };
}
async function read(range = { from, to }) {
  const h = api();
  const query = { deviceId, reportType: 'EFFECTIVE', ...range };
  const reports = await h.listReports({ ...request, query });
  const summary = await h.listDailySummary({ ...request, query: { customerId, ...range } });
  const versions = await h.listCalculationVersions(request);
  for (const response of [reports, summary, versions]) assert.equal(response.status, 200);
  return {
    reports: (reports.body as { data: EsgReportView[] }).data.sort((a, b) =>
      a.periodStartTime.localeCompare(b.periodStartTime),
    ),
    summary: (summary.body as { data: EsgDailySummaryView[] }).data.sort((a, b) =>
      a.summaryDate.localeCompare(b.summaryDate),
    ),
    versions: (versions.body as { data: EsgCalculationVersionView[] }).data,
  };
}

function plantDevice(id: string, site: string) {
  return db.prisma.device.create({
    data: {
      id,
      serialNumber: id,
      customerId,
      siteId: site,
      assignments: { create: { customerId, siteId: site, assignedBy: 'fixture', assignedAt: new Date(0) } },
      model: 'BNX-300',
      hardwareVersion: 'HW1',
      manufacturer: 'Local',
      manufactureDate: new Date('2026-01-01Z'),
      lifecycleStatus: 'Active',
    },
  });
}

beforeAll(async () => {
  db = await createTestDb();
  // PGlite 适配器将 Prisma 参数作为无偏移 UTC 写入，显式固定会话并用 epoch 核对。
  await db.pg.exec("SET TIME ZONE 'UTC'");
  const prisma = db.prisma;
  await prisma.customer.create({ data: { id: customerId, name: 'ESG Local' } });
  await prisma.site.create({ data: { id: siteId, customerId, name: 'Local', region: 'East', subregion: 'E1' } });
  await plantDevice(deviceId, siteId);
  await prisma.deviceCertificate.create({
    data: {
      id: 'cert-esg-local',
      deviceId,
      fingerprint: 'd'.repeat(64),
      status: 'ACTIVE',
      notBefore: new Date('2026-01-01Z'),
      notAfter: new Date('2027-01-01Z'),
    },
  });
  const report = createReportHandler({ client: prisma });
  for (const [i, row] of source.entries()) {
    const result = await report(await message('report', i + 1, row));
    assert.equal(result.reportStatus, 'created');
  }
  assert.equal((await report(await message('report', 1, source[0]))).outcome, 'DUPLICATE_SKIPPED');
  assert.equal((await report(await message('report', 4, source[0]))).reportStatus, 'duplicate');
  const telemetry = createTelemetryHandler({ client: prisma });
  for (const [seq, n2oPpm] of [
    [1, 1],
    [3, 2],
  ] as const) {
    await telemetry(
      await message('telemetry', seq, { n2oPpm, powerConsumptionKw: 3 }, '2026-08-31T08:0' + seq + ':00Z'),
    );
  }
  const worker = createAggregationWorker({
    client: prisma,
    esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
  });
  assert.equal((await worker.recomputeWindow(period)).esgUpserted, 2);
  const repeat = await worker.recomputeWindow(period);
  assert.equal(repeat.esgUpserted, 0);
  assert.equal(repeat.esg?.unchanged, 2);
}, 60_000);
afterAll(async () => {
  try {
    if (process.env['FDP_ESG_LOCAL_RECEIPT'] === '1') await compareBoundaries();
  } finally {
    await db.prisma.$disconnect();
    await db.pg.close();
  }
});

test('原始上报、重复投递和计算方法可核对，遥测与报告分开统计', async () => {
  const prisma = db.prisma;
  const rows = await prisma.esgReport.findMany({ where: { deviceId }, orderBy: { periodStartTime: 'asc' } });
  const archives = await prisma.outboxEvent.findMany({ where: { aggregateId: deviceId, eventType: 'ARCHIVE' } });
  const raw = archives.map((event) => event.payload as Record<string, unknown>).filter((p) => p.topicType === 'report');
  const epochs = await db.pg.query<{ ms: string }>(
    'SELECT (extract(epoch FROM period_start_time) * 1000)::bigint::text AS ms FROM esg_reports ORDER BY period_start_time',
  );
  assert.deepEqual(
    epochs.rows.map((r) => Number(r.ms)),
    source.map((r) => Date.parse(r.periodStartTime)),
  );
  assert.lengthOf(raw, 3);
  assert.lengthOf(rows, 3);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.sourceMessageId, 'REPORT-ESG-LOCAL-' + (i + 1));
    const archive = raw.find((p) => (p.columns as Record<string, unknown>).sourceMessageId === row.sourceMessageId)!;
    const original = JSON.parse(String(archive.rawBody));
    assert.deepEqual(original.data, source[i]);
    assert.equal(archive.auditHash, computeAuditHash(original));
    assert.equal(archive.attestation, 'NONE');
  }
  const daily = await prisma.telemetryDaily.findFirstOrThrow({ where: { deviceId } });
  assert.equal(daily.sampleCount, 2);
  assert.equal(daily.completenessPct?.toNumber(), 66.67);
  assert.equal(daily.missingRecordCount, 1);
  assert.deepEqual((daily.metrics as Record<string, unknown>).n2oPpm, { avg: 1.5, min: 1, max: 2, count: 2 });
  const { reports, summary, versions } = await read();
  assert.include(reports[0], {
    reportId: rows[0]!.id,
    processingMinutes: 60,
    avgN2oPpm: 1.4,
    carbonReductionMethod: 'DEFAULT_V1',
    calculationVersionId: null,
  });
  const version = versions.find((v) => v.versionId === summary[0]!.calculationVersionId);
  assert.equal(version?.version, 'aggregator@3.0.0');
  assert.equal(summary[1]!.calculationVersionId, version?.versionId);
});

test('CP-06 监控页隐藏 N₂O 后，小时与日历史仍可查到两次上报的聚合值', async () => {
  const h = api();
  for (const list of [h.listHourly, h.listDaily]) {
    const result = await list({ ...request, query: { deviceId, from, to } });
    assert.equal(result.status, 200);
    const { data } = result.body as { data: { metrics: Record<string, unknown> }[] };
    assert.lengthOf(data, 1);
    assert.deepEqual(data[0]!.metrics.n2oPpm, { avg: 1.5, min: 1, max: 2, count: 2 });
  }
});

test('按上海起点归日，跨日不拆分，字段缺省与显式零分开，周和月由相同输入重算', async () => {
  const { summary, reports } = await read();
  assert.lengthOf(reports, 3);
  assert.lengthOf(summary, 2);
  assert.include(summary[0], {
    summaryDate: '2026-08-31T00:00:00.000Z',
    feedingWeightKg: 10.123,
    dischargeWeightKg: 3.001,
    reductionWeightKg: 7.122,
    powerConsumptionKwh: 2.456,
    carbonReductionKg: 3.456,
    dataCompletenessPct: 98.75,
    missingRecordCount: 1,
  });
  assert.include(summary[1], {
    summaryDate: '2026-09-01T00:00:00.000Z',
    feedingWeightKg: 4.002,
    dischargeWeightKg: 1.001,
    reductionWeightKg: 3.001,
    powerConsumptionKwh: 1.111,
    carbonReductionKg: 1.111,
    dataCompletenessPct: 90,
    missingRecordCount: 2,
  });
  assert.include(reports[2], { feedingWeightKg: 0, powerConsumptionKwh: 0, carbonReductionKg: null });
  assert.isNull(reports[2]!.missingRecordCount);
  const [august, september] = aggregateDailySummaries(summary, 'month');
  assert.equal(august!.carbonReductionKg, 3.456);
  assert.equal(september!.carbonReductionKg, 1.111);
  const week = aggregateDeviceReports(reports, 'week');
  assert.lengthOf(week, 1);
  assert.include(week[0], { bucket: '2026-W36', avgN2oPpm: 1.4, avgCompletenessPct: 94.375 });
  assert.closeTo(week[0]!.carbonReductionKg!, 4.567, 1e-9);
  assert.equal(aggregateDailySummaries(summary, 'week')[0]!.avgCompletenessPct, 94.375);
});

function renderPages(
  { summary, reports, versions }: Awaited<ReturnType<typeof read>>,
  scope: EsgDeviceAppliedQuery['scope'] = { region: null, subregion: null, siteId: null, deviceId },
  range = { from, to },
) {
  const common = {
    role: 'CustomerAdmin',
    period: 'day',
    versions,
    exportJob: null,
    onPeriodChange: () => {},
    onRefresh: () => {},
    onApply: () => {},
    onCheckExport: () => {},
    onExport: async () => {},
  } as const;
  const overview = renderToStaticMarkup(
    <EsgOverviewPage
      {...common}
      rows={summary}
      appliedQuery={{ customerId, ...range }}
      isCustomerRole
      customerOptions={[]}
    />,
  );
  const devices = renderToStaticMarkup(
    <EsgDevicesPage
      {...common}
      rows={reports}
      scopeOptions={{ regions: [], subregions: [], sites: [], devices: [] }}
      applied={{ scope, ...range }}
    />,
  );
  return { overview, devices };
}

test('相同上报经过两页渲染与异步 CSV，逐字段复核明细和日汇总，记录展示精度', async () => {
  const data = await read();
  const { overview, devices } = renderPages(data);
  for (const markup of [overview, devices]) {
    assert.include(markup, '非第三方核证');
    for (const cell of ['4.002千克', '10.123千克', '2.456 kWh', '3.456千克', '98.75%', '1.111 kWh', 'Asia/Shanghai'])
      assert.include(markup, cell);
  }
  assert.include(overview, 'aggregator@3.0.0');
  assert.include(devices, 'N2O');
  assert.include(devices, '>1.40 ppm<');
  const reports = await csv('REPORTS', { deviceId, reportType: 'EFFECTIVE', from, to });
  const summary = await csv('DAILY_SUMMARY', { customerId, from, to });
  for (const [result, list, key] of [
    [reports, data.reports, 'periodStartTime'],
    [summary, data.summary, 'summaryDate'],
  ] as const) {
    result.rows.sort((a, b) => a[key]!.localeCompare(b[key]!));
    assert.deepEqual(
      result.rows,
      list.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([field, value]) => {
            if (value === null) return [field, ''];
            if (typeof value === 'number' && /(Kg|Kw|Kwh)$/.test(field)) return [field, value.toFixed(3)];
            if (typeof value === 'number' && /(Pct|Ppm)$/.test(field)) return [field, value.toFixed(2)];
            return [field, String(value)];
          }),
        ),
      ),
    );
  }
  assert.include(reports.rows[0], {
    avgN2oPpm: '1.40',
    carbonReductionMethod: 'DEFAULT_V1',
    carbonReductionKg: '3.456',
  });
  assert.include(summary.rows[0], {
    powerConsumptionKwh: '2.456',
    carbonReductionKg: '3.456',
    dataCompletenessPct: '98.75',
  });
  assert.include(reports.rows[2], { powerConsumptionKwh: '0.000', carbonReductionKg: '', dataCompletenessPct: '' });
  if (process.env['FDP_ESG_LOCAL_RECEIPT'] === '1') {
    process.stdout.write(
      'ESG_LOCAL_RECEIPT ' +
        JSON.stringify({
          deviceId,
          reportIds: data.reports.map((r) => r.reportId),
          versionId: data.summary[0]!.calculationVersionId,
          reportsCsv: reports.exportId,
          summaryCsv: summary.exportId,
          shanghaiDailyKg: data.summary.map((row) => row.feedingWeightKg),
        }) +
        '\n',
    );
  }
});

test('两个上海自然日分别核对明细、日表与 CSV，跨午夜报告只归入起点所在日', async () => {
  for (const [date, kg, count] of [
    ['2026-08-31', 10.123, 1],
    ['2026-09-01', 4.002, 2],
  ] as const) {
    const range = zonedDateRangeToUtc(date, date, 'Asia/Shanghai')!;
    const label = date + 'T00:00:00.000Z';
    const { reports, summary } = await read(range);
    assert.lengthOf(reports, count);
    assert.deepEqual(
      summary.map((row) => row.summaryDate),
      [label],
    );
    assert.equal(summary[0]!.feedingWeightKg, kg);
    assert.equal(aggregateDeviceReports(reports, 'day')[0]!.feedingWeightKg, kg);
    const detail = await csv('REPORTS', { deviceId, reportType: 'EFFECTIVE', ...range });
    const daily = await csv('DAILY_SUMMARY', { customerId, ...range });
    assert.sameMembers(
      detail.rows.map((r) => r.reportId),
      reports.map((r) => r.reportId),
    );
    assert.deepEqual(
      daily.rows.map((r) => [r.summaryDate, Number(r.feedingWeightKg)]),
      [[label, kg]],
    );
  }
});

test('上海 9 月 1 日只含 B、C 以及一个统计日，日表不再误收 8 月 31 日', async () => {
  const range = zonedDateRangeToUtc('2026-09-01', '2026-09-01', 'Asia/Shanghai')!;
  assert.deepEqual(range, { from: '2026-08-31T16:00:00.000Z', to: '2026-09-01T15:59:59.999Z' });
  const { reports, summary } = await read(range);
  assert.deepEqual(
    reports.map((row) => row.periodStartTime),
    ['2026-08-31T23:30:00.000Z', '2026-09-01T01:00:00.000Z'],
  );
  assert.deepEqual(
    summary.map((r) => r.summaryDate),
    ['2026-09-01T00:00:00.000Z'],
  );
  const reportFile = await csv('REPORTS', { deviceId, reportType: 'EFFECTIVE', ...range });
  const summaryFile = await csv('DAILY_SUMMARY', { customerId, ...range });
  assert.sameMembers(
    reportFile.rows.map((r) => r.reportId),
    reports.map((r) => r.reportId),
  );
  assert.sameMembers(
    summaryFile.rows.map((r) => r.summaryDate),
    summary.map((r) => r.summaryDate),
  );
});

test('迟到日报按归属跨上海日界重选，分页、设备页和两种 CSV 与日表同源', async () => {
  const prisma = db.prisma;
  const worker = createAggregationWorker({
    client: prisma,
    esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
  });
  const id = 'ESG-MIXED';
  await plantDevice(id, siteId);
  await prisma.customer.create({ data: { id: 'other-customer', name: 'Other' } });
  await prisma.site.create({ data: { id: 'other-site', customerId, name: 'Other' } });
  const scope = { deviceId: id, siteId, customerId };
  const at = (time: string) => new Date('2026-10-01T' + time + ':00Z');
  const add = (type: string, start: string, end: string, kg: number, site = siteId, customer = customerId) =>
    prisma.esgReport.create({
      data: {
        ...scope,
        siteId: site,
        customerId: customer,
        reportType: type,
        periodStartTime: at(start),
        periodEndTime: at(end),
        feedingWeightKg: kg,
        carbonReductionKg: kg,
        missingRecordCount: 1,
      },
    });
  // 小时报跨上海午夜，日报到达后它将被整条排除，前一天的周期报恢复。
  const early = await add('CYCLE', '15:30', '16:00', 2);
  await add('HOURLY', '15:30', '16:30', 100);
  await add('CYCLE', '16:30', '17:30', 500);
  const hour = await add('HOURLY', '17:00', '18:00', 3);
  await add('CYCLE', '17:30', '18:00', 500);
  const late = await add('CYCLE', '18:00', '19:00', 4);
  await add('DAILY', '15:00', '19:00', 999, 'other-site');
  await add('DAILY', '15:00', '19:00', 999, siteId, 'other-customer');
  const window = { from: at('15:00'), to: at('19:00') };
  const summary = async () =>
    (await prisma.esgDailySummary.findMany({ where: scope, orderBy: { summaryDate: 'asc' } })).map((r) => [
      r.summaryDate.toISOString().slice(0, 10),
      Number(r.feedingWeightKg),
      Number(r.carbonReductionKg),
      r.missingRecordCount,
    ]);
  await worker.recomputeWindow(window);
  assert.deepEqual(await summary(), [
    ['2026-10-01', 100, 100, 1],
    ['2026-10-02', 7, 7, 2],
  ]);
  const daily = await add('DAILY', '16:00', '17:00', 10);
  for (let i = 0; i < 2; i++) {
    await worker.recomputeWindow({ from: at('16:00'), to: at('16:00') });
    assert.deepEqual(await summary(), [
      ['2026-10-01', 2, 2, 1],
      ['2026-10-02', 17, 17, 3],
    ]);
  }
  const range = zonedDateRangeToUtc('2026-10-01', '2026-10-02', 'Asia/Shanghai')!;
  const filter = { ...scope, ...range, reportType: 'EFFECTIVE' };
  const selected: EsgReportView[] = [];
  let cursor: string | null = null;
  do {
    const response = await api().listReports({
      ...request,
      query: { ...filter, limit: '1', ...(cursor ? { cursor } : {}) },
    });
    assert.equal(response.status, 200);
    const page = response.body as { data: EsgReportView[]; meta: { nextCursor: string | null } };
    assert.lengthOf(page.data, 1);
    selected.push(...page.data);
    cursor = page.meta.nextCursor;
    assert.isAtMost(selected.length, 4);
  } while (cursor);
  const ids = [early.id, daily.id, hour.id, late.id].sort();
  assert.deepEqual(
    selected.map((r) => r.reportId),
    ids,
  );
  assert.deepEqual(
    aggregateDeviceReports(selected, 'day').map((r) => r.feedingWeightKg),
    [2, 17],
  );
  const summaryResponse = await api().listDailySummary({ ...request, query: { ...scope, ...range } });
  assert.equal(summaryResponse.status, 200);
  const pages = renderPages(
    { reports: selected, summary: (summaryResponse.body as { data: EsgDailySummaryView[] }).data, versions: [] },
    { region: null, subregion: null, siteId, deviceId: id },
    range,
  );
  for (const markup of [pages.overview, pages.devices]) {
    for (const text of ['2.000千克', '17.000千克', '2026-10-01 · 2.000', '2026-10-02 · 17.000'])
      assert.include(markup, text);
  }
  const detail = await csv('REPORTS', filter);
  assert.deepEqual(
    detail.rows.map((r) => r.reportId),
    ids,
  );
  const dailyFile = await csv('DAILY_SUMMARY', { ...scope, ...range });
  assert.sameMembers(
    dailyFile.rows.map((r) => r.feedingWeightKg),
    ['2.000', '17.000'],
  );
  const original = await csv('REPORTS', { ...scope, ...range });
  assert.lengthOf(original.rows, 7);
  const previous = await csv('REPORTS', {
    ...filter,
    ...zonedDateRangeToUtc('2026-10-01', '2026-10-01', 'Asia/Shanghai')!,
  });
  assert.deepEqual(
    previous.rows.map((r) => r.reportId),
    [early.id],
  );
  if (process.env['FDP_ESG_LOCAL_RECEIPT'] === '1')
    process.stdout.write(
      'ESG_MIXED_RECEIPT ' +
        JSON.stringify({
          raw: original.rows.length,
          selected: ids,
          totals: await summary(),
          reportsCsv: detail.exportId,
          summaryCsv: dailyFile.exportId,
        }) +
        '\n',
    );
});

// 对 12.3 的筛选、跨日、混合报告做联合复验。
// 在全部常规断言结束后，使用即将销毁的本地数据库复测边界，输出可与方案逐项核对的实际值。
async function compareBoundaries() {
  const prisma = db.prisma;
  const worker = createAggregationWorker({
    client: prisma,
    esg: { mode: 'observe', fromDay: '2026-01-01', limit: 100 },
  });
  const baseline = await read();
  const localDay = await read(zonedDateRangeToUtc('2026-09-01', '2026-09-01', 'Asia/Shanghai')!);
  const window = aggregationWindow(new Date('2026-09-02T12:00:00Z'));
  await worker.recomputeWindow(window);
  const afterWindow = await read();
  assert.deepEqual(afterWindow.summary, baseline.summary);
  await worker.recomputeWindow(period);
  const restored = await read();
  const report = createReportHandler({ client: prisma });
  const hourly = await report(await message('report', 5, { ...source[0], reportType: 'HOURLY' }));
  assert.equal(hourly.reportStatus, 'created');
  await worker.recomputeWindow(period);
  const mixed = await read();

  // 加三台设备的日报覆盖首日，次日继续用未重叠的周期报。
  const siteB = await prisma.site.create({ data: { customerId, name: 'North', region: 'North', subregion: 'N1' } });
  for (const [id, site] of [
    [deviceId, siteId],
    ['PEER', siteId],
    ['NORTH', siteB.id],
  ] as const) {
    if (id !== deviceId) await plantDevice(id, site);
    await prisma.esgReport.create({
      data: {
        deviceId: id,
        siteId: site,
        customerId,
        reportType: 'DAILY',
        periodStartTime: new Date(from),
        periodEndTime: new Date('2026-08-31T16:00:00Z'),
        feedingWeightKg: 1,
      },
    });
  }
  const devices = (ids: string[]) => [...new Set(ids)].sort();
  const both = { siteId, deviceId, from, to };
  const filtered = await api().listReports({ ...request, query: both });
  assert.equal(filtered.status, 200);
  const scope = { region: 'East', subregion: null, siteId: null, deviceId: null };
  const region = deviceReportFilter({
    scope,
    from,
    to,
  });
  const wire = Object.fromEntries(
    Object.entries(region).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
  );
  const regionalList = await api().listReports({ ...request, query: wire });
  assert.equal(regionalList.status, 200);
  const regionRows = (regionalList.body as { data: EsgReportView[] }).data;
  const regionalPage = renderPages({ ...mixed, reports: regionRows }, scope).devices;
  const shown = devices(regionRows.map((r) => r.deviceId)).filter((id) =>
    regionalPage.includes('data-testid="esg-device-row-' + id + '-'),
  );
  assert.deepEqual(shown, [deviceId, 'PEER']);
  const receipt = {
    shanghaiSep1: {
      reportStarts: localDay.reports.map((r) => r.periodStartTime),
      summaryDays: localDay.summary.map((r) => r.summaryDate),
      reportsKg: aggregateDeviceReports(localDay.reports, 'day').map((r) => r.feedingWeightKg),
      summaryKg: localDay.summary.map((r) => r.feedingWeightKg),
    },
    aug31FeedingKg: {
      full: baseline.summary[0]!.feedingWeightKg,
      windowFrom: window.from,
      partial: afterWindow.summary[0]!.feedingWeightKg,
      restored: restored.summary[0]!.feedingWeightKg,
      cyclePlusHourly: mixed.summary[0]!.feedingWeightKg,
    },
    siteAndDevice: {
      requested: deviceId,
      list: devices((filtered.body as { data: EsgReportView[] }).data.map((r) => r.deviceId)),
      csv: devices((await csv('REPORTS', both)).rows.map((r) => r.deviceId!)),
    },
    regionOnly: { shown, wire, csv: devices((await csv('REPORTS', wire)).rows.map((r) => r.deviceId!)) },
  };
  assert.deepEqual(receipt.siteAndDevice.list, [deviceId]);
  assert.deepEqual(receipt.siteAndDevice.csv, [deviceId]);
  assert.deepEqual(receipt.regionOnly.csv, shown);
  assert.sameMembers(
    regionRows.map((r) => r.reportType),
    ['DAILY', 'DAILY', 'CYCLE', 'CYCLE'],
  );
  assert.equal(mixed.summary[0]!.feedingWeightKg, 10.123);
  assert.equal(mixed.reports[0]!.reportType, 'HOURLY');
  assert.deepEqual(receipt.shanghaiSep1.reportsKg, [4.002]);
  assert.deepEqual(receipt.shanghaiSep1.summaryKg, [4.002]);
  process.stdout.write('ESG_LOCAL_COMPARISON ' + JSON.stringify(receipt) + '\n');
}

test('07-4 超窗日报的五项空业务量在日表、两页、日周月趋势及 CSV 中保持为空', async () => {
  const prisma = db.prisma;
  const id = 'late-empty-measures';
  await plantDevice(id, siteId);
  const scope = { deviceId: id, customerId, siteId };
  const range = zonedDateRangeToUtc('2026-11-05', '2026-11-05', 'Asia/Shanghai')!;
  const filters = { ...scope, ...range };
  const report = await prisma.esgReport.create({
    data: {
      ...scope,
      reportType: 'DAILY',
      periodStartTime: new Date('2026-11-05T00:00:00Z'),
      periodEndTime: new Date('2026-11-05T23:59:59Z'),
      dataCompletenessPct: 100,
    },
  });
  const detail = () => csv('REPORTS', { ...filters, reportType: 'EFFECTIVE' });
  const original = await detail();
  assert.lengthOf(original.rows, 1);
  assert.equal(original.rows[0]!.reportId, report.id);
  const worker = createAggregationWorker({
    client: prisma,
    esg: { mode: 'active', fromDay: '2026-11-01', limit: 100 },
  });
  await worker.recomputeWindow(aggregationWindow(new Date('2026-11-11T02:37:00Z')));
  const h = api();
  const daily = await h.listDailySummary({ ...request, query: filters });
  const effective = await h.listReports({ ...request, query: { ...filters, reportType: 'EFFECTIVE' } });
  assert.equal(daily.status, 200);
  assert.equal(effective.status, 200);
  const summary = (daily.body as { data: EsgDailySummaryView[] }).data;
  const reports = (effective.body as { data: EsgReportView[] }).data;
  assert.lengthOf(summary, 1);
  assert.lengthOf(reports, 1);
  assert.include(summary[0], { missingRecordCount: 0, dataCompletenessPct: 100 });
  assert.include(reports[0], { missingRecordCount: null, calculationVersionId: null });
  const output = await csv('DAILY_SUMMARY', filters);
  assert.lengthOf(output.rows, 1);
  assert.include(output.rows[0], { missingRecordCount: '0', dataCompletenessPct: '100.00' });
  for (const metric of [
    'feedingWeightKg',
    'dischargeWeightKg',
    'reductionWeightKg',
    'powerConsumptionKwh',
    'carbonReductionKg',
  ] as const) {
    assert.isNull(summary[0]![metric]);
    assert.equal(output.rows[0]![metric], '');
    for (const interval of ['day', 'week', 'month'] as const) {
      assert.isNull(aggregateDailySummaries(summary, interval)[0]![metric]);
      assert.isNull(aggregateDeviceReports(reports, interval)[0]![metric]);
    }
  }
  const pages = renderPages(
    { reports, summary, versions: [] },
    { region: null, subregion: null, siteId, deviceId: id },
    range,
  );
  for (const markup of [pages.overview, pages.devices]) {
    assert.isAtLeast(markup.split('<td>—</td>').length - 1, 5);
    assert.notInclude(markup, ' · 0.000');
    assert.include(markup, '100.00%');
  }
  assert.deepEqual((await detail()).rows, original.rows);
});
