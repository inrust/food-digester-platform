import { Prisma } from './generated/client.js';
import type { EsgDailySummary } from './generated/client.js';
import type { DbClient } from './transaction.js';

// 只比较同一历史归属。首尾相接不重叠，零时长报告按其起点判断。
type Alias = 'r' | 'daily' | 'hourly' | 'parent';
function overlaps(left: Alias, right: Alias) {
  const a = Prisma.raw(left);
  const b = Prisma.raw(right);
  return Prisma.sql`
    (${a}.device_id, ${a}.customer_id, ${a}.site_id) = (${b}.device_id, ${b}.customer_id, ${b}.site_id)
    AND (${a}.period_start_time, ${a}.period_end_time) OVERLAPS (${b}.period_start_time, ${b}.period_end_time)`;
}

function noDaily(row: 'r' | 'hourly') {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM esg_reports daily WHERE daily.report_type = 'DAILY' AND ${overlaps('daily', row)}
  )`;
}

// 较低粒度仅与已选报告比较。被日报淘汰的小时报不能再排除其它时段的周期报。
// 竞争报告不限于当前查询日期或游标，避免跨日或翻页后重新计入被覆盖的数据。
const effective = Prisma.sql`(
  r.report_type = 'DAILY' OR (
    ${noDaily('r')} AND (r.report_type = 'HOURLY' OR NOT EXISTS (
      SELECT 1 FROM esg_reports hourly
      WHERE hourly.report_type = 'HOURLY' AND ${overlaps('hourly', 'r')} AND ${noDaily('hourly')}
    ))
  )
)`;

export async function effectiveEsgReportIds(
  client: DbClient,
  filter: {
    customerId: string | undefined;
    siteIds: readonly string[] | undefined;
    deviceId: string | undefined;
    from: Date | undefined;
    to: Date | undefined;
    page: { after: string | null; take: number } | undefined;
  },
) {
  const { customerId, siteIds, deviceId, from, to, page } = filter;
  if (siteIds?.length === 0) return [];
  const ids = await client.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT r.id FROM esg_reports r WHERE ${effective}
    ${customerId === undefined ? Prisma.empty : Prisma.sql`AND r.customer_id = ${customerId}`}
    ${siteIds === undefined ? Prisma.empty : Prisma.sql`AND r.site_id IN (${Prisma.join([...siteIds])})`}
    ${deviceId === undefined ? Prisma.empty : Prisma.sql`AND r.device_id = ${deviceId}`}
    ${from ? Prisma.sql`AND r.period_start_time >= ${from.toISOString()}::timestamptz` : Prisma.empty}
    ${to ? Prisma.sql`AND r.period_start_time <= ${to.toISOString()}::timestamptz` : Prisma.empty}
    ${page?.after ? Prisma.sql`AND r.id > ${page.after}` : Prisma.empty}
    ORDER BY r.id
    ${page ? Prisma.sql`LIMIT ${page.take}` : Prisma.empty}
  `);
  return ids.map((row) => row.id);
}

type DailyTotals = Omit<EsgDailySummary, 'id' | 'calculationVersionId' | 'createdAt' | 'updatedAt'> & {
  reportCount: number;
};

/** 窗口只决定要更新的历史归属和统计日。按上海日界读齐报告，遥测日表仍使用 UTC。 */
export function esgDailyTotals(client: DbClient, from: Date, to: Date) {
  return client.$queryRaw<DailyTotals[]>(Prisma.sql`
    WITH RECURSIVE affected AS (
      SELECT device_id, customer_id, site_id, report_type, period_start_time, period_end_time
      FROM esg_reports WHERE period_start_time BETWEEN ${from.toISOString()}::timestamptz AND ${to.toISOString()}::timestamptz
      UNION
      -- 迟到的高优先级报告可能改变相邻日取舍。只向低优先级传播，最多两层。
      SELECT r.device_id, r.customer_id, r.site_id, r.report_type, r.period_start_time, r.period_end_time
      FROM affected parent JOIN esg_reports r ON ${overlaps('parent', 'r')}
      WHERE (parent.report_type = 'DAILY' AND r.report_type IN ('HOURLY','CYCLE'))
         OR (parent.report_type = 'HOURLY' AND r.report_type = 'CYCLE')
    ), days AS (
      SELECT device_id, customer_id, site_id,
        (period_start_time AT TIME ZONE 'Asia/Shanghai')::date AS day
      FROM affected
      UNION
      -- 只有已存在的 v2 UTC 旧桶需要随本次命中重算，避免迁到次日后旧值仍在。
      SELECT s.device_id, s.customer_id, s.site_id, s.summary_date
      FROM affected a JOIN esg_daily_summary s ON
        (s.device_id, s.customer_id, s.site_id) = (a.device_id, a.customer_id, a.site_id)
        AND s.summary_date = (a.period_start_time AT TIME ZONE 'UTC')::date
      JOIN esg_calculation_versions v ON v.id = s.calculation_version_id AND v.version = 'aggregator@2.0.0'
    )
    SELECT d.device_id AS "deviceId", d.customer_id AS "customerId", d.site_id AS "siteId",
      d.day AS "summaryDate", count(r.id)::int AS "reportCount",
      sum(r.feeding_weight_kg) AS "feedingWeightKg", sum(r.discharge_weight_kg) AS "dischargeWeightKg",
      sum(r.reduction_weight_kg) AS "reductionWeightKg", sum(r.power_consumption_kwh) AS "powerConsumptionKwh",
      sum(r.carbon_reduction_kg) AS "carbonReductionKg",
      round(avg(r.data_completeness_pct), 2) AS "dataCompletenessPct",
      coalesce(sum(r.missing_record_count), 0)::int AS "missingRecordCount"
    FROM days d LEFT JOIN esg_reports r ON
      (r.device_id, r.customer_id, r.site_id) = (d.device_id, d.customer_id, d.site_id)
      AND r.period_start_time >= (d.day::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND r.period_start_time < ((d.day + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND ${effective}
    GROUP BY d.device_id, d.customer_id, d.site_id, d.day
    ORDER BY d.device_id, d.customer_id, d.site_id, d.day
  `);
}
