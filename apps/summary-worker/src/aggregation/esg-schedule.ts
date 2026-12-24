import {
  Prisma,
  type esgSourceComponent,
  type SummaryGroup,
  summaryStore,
  type DbClient,
  type DailyTotals,
} from '@fdp/database';
import { createHash, randomUUID } from 'node:crypto';
import type { AggregationWindow } from './worker.js';

export interface EsgPolicy {
  mode: 'active' | 'observe' | 'paused';
  fromDay: string;
  limit: number;
}
export function esgPolicy(env: NodeJS.ProcessEnv): EsgPolicy {
  const mode = env.ESG_SUMMARY_MODE,
    fromDay = env.ESG_SUMMARY_FROM_DAY ?? '',
    limit = Number(env.ESG_SUMMARY_LIMIT);
  if (
    (mode !== 'active' && mode !== 'observe' && mode !== 'paused') ||
    !/^\d{4}-\d\d-\d\d$/.test(fromDay) ||
    !Number.isFinite(Date.parse(fromDay)) ||
    new Date(fromDay).toISOString().slice(0, 10) !== fromDay ||
    (env.ENV_NAME === 'test' && fromDay < '2026-12-23') ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new Error('INVALID_ESG_POLICY');
  return { mode, fromDay, limit };
}
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function dailyKey(t: DailyTotals) {
  const { deviceId, customerId, siteId, summaryDate } = t;
  return { deviceId, customerId, siteId, summaryDate };
}
export function dailyValues(t: DailyTotals, calculationVersionId: string) {
  return {
    feedingWeightKg: t.feedingWeightKg,
    dischargeWeightKg: t.dischargeWeightKg,
    reductionWeightKg: t.reductionWeightKg,
    powerConsumptionKwh: t.powerConsumptionKwh,
    carbonReductionKg: t.carbonReductionKg,
    dataCompletenessPct: t.dataCompletenessPct,
    missingRecordCount: t.missingRecordCount,
    calculationVersionId,
  };
}
export async function lockSources(tx: DbClient, deviceId: string, siteId: string, ids: string[]) {
  // Same ordering as the report handler. Lock all assignments, including other customers.
  await tx.$queryRaw`SELECT id FROM devices WHERE id=${deviceId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM device_assignments WHERE device_id=${deviceId} ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM sites WHERE id=${siteId} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM esg_reports WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
}
type Candidate = { id: string; deviceId: string; siteId: string; attempts: number | null; recent: boolean };
type Component = Awaited<ReturnType<typeof esgSourceComponent>>;
function blockReason(rows: Component, fromDay: string) {
  if (rows.some((x) => x.status === 'REVIEW')) return 'REVIEW_HELD';
  if (rows.some((x) => !x.attributed)) return 'ASSIGNMENT';
  if (rows.some((x) => x.day < fromDay)) return 'PROTECTED_DAY';
  return null;
}
const image = (row: unknown) => (row ? JSON.parse(JSON.stringify(row)) : Prisma.DbNull);
async function processGroup(
  tx: SummaryGroup,
  rows: Component,
  seed: Candidate,
  policy: EsgPolicy,
  version: { id: string; version: string },
  runId: string,
) {
  const ids = rows.map((row) => row.id);
  const open = rows.filter((r) => r.status === 'PENDING' || r.status === 'RETRY');
  if (open.some((r) => !r.due) || (!seed.recent && !open.length)) return;
  const sourceDigest = digest(rows.map((r) => r.source));
  const preview = !seed.recent && policy.mode === 'observe';
  const summary = {
    ids,
    preview,
    inserted: 0,
    updated: 0,
    removed: 0,
    unchanged: 0,
    completed: 0,
    reason: null as string | null,
  };
  const openIds = open.map((x) => x.id);
  let reason = blockReason(rows, policy.fromDay);
  const plans = [];
  if (!reason) {
    for (const t of await tx.totals()) {
      const key = dailyKey(t);
      const before = await tx.find(key);
      const day = t.summaryDate.toISOString().slice(0, 10);
      if (
        day < policy.fromDay ||
        !rows.some((x) => x.day === day) ||
        (before && before.calculationVersionId !== version.id)
      ) {
        reason = 'PROTECTED_ROW';
        break;
      }
      plans.push({ t, key, before });
    }
  }
  if (reason) {
    summary.reason = reason;
    if (!preview && open.length) await tx.mark(openIds, { status: 'REVIEW', reason, runId, digest: sourceDigest });
    return summary;
  }
  for (const { t, key, before } of plans) {
    const values = dailyValues(t, version.id);
    if (
      t.reportCount === 0
        ? !before
        : before &&
          Object.entries(values).every(
            ([k, v]) => JSON.stringify(v) === JSON.stringify(before[k as keyof typeof before]),
          )
    ) {
      summary.unchanged++;
      continue;
    }
    if (!t.reportCount) summary.removed++;
    else if (before) summary.updated++;
    else summary.inserted++;
    if (preview) continue;
    let after = null;
    // No effective source is distinct from an effective report with all null measures.
    if (!t.reportCount) {
      await tx.remove(before!.id);
    } else {
      after = await tx.save(key, values, before?.id);
    }
    await tx.audit({
      ...key,
      runId,
      sourceDigest,
      version: version.version,
      before: image(before),
      after: image(after),
    });
  }
  if (!preview && open.length) {
    summary.completed = (
      await tx.mark(openIds, { status: 'DONE', reason: null, runId, digest: sourceDigest, finishedAt: new Date() })
    ).count;
  }
  return summary;
}

export async function scheduledEsg(
  client: DbClient,
  window: AggregationWindow,
  policy: EsgPolicy,
  version: { id: string; version: string },
  runId: string = randomUUID(),
  deadline = Date.now() + 240000,
) {
  const stats = {
    mode: policy.mode,
    version: version.version,
    discovered: 0,
    inserted: 0,
    updated: 0,
    removed: 0,
    completed: 0,
    unchanged: 0,
    review: 0,
    failed: 0,
    skipped: 0,
    previewChanges: 0,
    oldestSeconds: 0,
    backlog: 0,
    alert: false,
    reasons: {} as Record<string, number>,
  };
  if (policy.mode === 'paused') return stats;
  const summaries = summaryStore(client);
  const queued = await client.$queryRaw<Candidate[]>`
 SELECT r.id,r.device_id AS "deviceId",r.site_id AS "siteId",w.attempts,
   r.period_start_time BETWEEN ${window.from} AND ${window.to} AS recent
 FROM esg_summary_work w JOIN esg_reports r ON r.id=w.report_id
 WHERE w.status IN ('PENDING','RETRY') AND w.retry_at<=statement_timestamp()
 AND r.period_start_time<=${window.to}
 ORDER BY w.queued_at,w.report_id LIMIT ${policy.limit}`;
  const recent = await client.$queryRaw<Candidate[]>`
 SELECT r.id,r.device_id AS "deviceId",r.site_id AS "siteId",w.attempts,true AS recent
 FROM esg_reports r LEFT JOIN esg_summary_work w ON w.report_id=r.id
 WHERE r.period_start_time BETWEEN ${window.from} AND ${window.to}
 AND (w.status IS NULL OR w.status='DONE' OR (w.status='PENDING' AND w.retry_at<=statement_timestamp()))
 ORDER BY (w.status='DONE') ASC NULLS FIRST, w.queued_at, r.id LIMIT ${policy.limit}`;
  const seen = new Set<string>();
  // Normal work wins over a dry observation for the same connected dates.
  const candidates = policy.mode === 'observe' ? [...recent, ...queued] : [...queued, ...recent];
  for (const seed of candidates) {
    if (seen.has(seed.id)) continue;
    if (Date.now() >= deadline) {
      stats.alert = true;
      break;
    }
    seen.add(seed.id);
    stats.discovered++;
    try {
      const group = await summaries.withGroup(seed, (tx, rows) => processGroup(tx, rows, seed, policy, version, runId));
      if (!group) {
        stats.skipped++;
        continue;
      }
      for (const id of group.ids) seen.add(id);
      if (group.reason) {
        stats.review++;
        stats.reasons[group.reason] = (stats.reasons[group.reason] ?? 0) + 1;
      }
      if (group.preview) stats.previewChanges += group.inserted + group.updated + group.removed;
      else for (const k of ['inserted', 'updated', 'removed', 'completed', 'unchanged'] as const) stats[k] += group[k];
    } catch (err) {
      stats.failed++;
      const failure = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : 'PROCESSING_ERROR';
      stats.reasons[failure] = (stats.reasons[failure] ?? 0) + 1;
      if (seed.attempts === null || (!seed.recent && policy.mode === 'observe')) continue;
      // The previous transaction rolled back. Never demote a concurrent success.
      const attempts = seed.attempts + 1;
      await summaries.retry(seed.id, seed.attempts, {
        status: attempts >= 3 ? 'REVIEW' : 'RETRY',
        attempts,
        retryAt: new Date(Date.now() + 60000),
        reason: failure,
        runId,
      });
    }
  }
  const [q] = await client.$queryRaw<{ count: number; age: number }[]>`
 SELECT count(*)::int AS count, coalesce(extract(epoch FROM statement_timestamp()-min(queued_at)),0)::int AS age
 FROM esg_summary_work WHERE status IN ('PENDING','RETRY')`;
  stats.backlog = q.count;
  stats.oldestSeconds = Math.max(0, q.age);
  stats.alert ||= stats.failed > 0 || stats.review > 0 || stats.oldestSeconds >= 7200;
  return stats;
}
