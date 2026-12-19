import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createTestDb } from './helpers.js';
import { expireDueLicenses } from '../src/admin/license/service.js';
import { handler } from '../src/runtime/command-timeout-entry.js';

let db: Awaited<ReturnType<typeof createTestDb>>;
vi.mock('@fdp/aws-clients', () => ({
  createPreviewAwarePrismaClient: () => db.prisma,
  resolveDatabaseUrl: async () => 'local-only',
}));

beforeEach(async () => {
  db = await createTestDb();
  vi.stubEnv('AWS_REGION', 'local');
  vi.stubEnv('DB_SECRET_ARN', 'local-only');
}, 60000);
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.prisma.$disconnect();
  await db.pg.close();
});

const end = new Date('2025-06-01T00:00:00Z');
async function seed(id: string, status: string) {
  const customer = await db.prisma.customer.create({ data: { name: id } });
  await db.prisma.device.create({
    data: {
      id,
      serialNumber: id,
      model: 'test',
      hardwareVersion: '1',
      manufacturer: 'test',
      manufactureDate: end,
      customerId: customer.id,
    },
  });
  return db.prisma.license.create({
    data: {
      deviceId: id,
      customerId: customer.id,
      status,
      validFrom: new Date(end.getTime() - 1000),
      validTo: end,
      createdBy: 'fixture',
    },
  });
}

test('CP-01 only the expiry schedule evaluates licenses and retries cannot duplicate notifications', async () => {
  const due = ['Issued', 'Active', 'ExpiringSoon', 'Renewed'];
  const untouched = ['Draft', 'Revoked', 'Expired'];
  for (const status of [...due, ...untouched]) await seed(status, status);
  expect(await handler()).toEqual({ timedOut: [] });
  expect(await db.prisma.licenseHistory.count()).toBe(0);
  expect(await expireDueLicenses(db.prisma, new Date(end.getTime() - 1))).toEqual({ expired: 0 });
  expect(await handler({ task: 'license-expiry' })).toEqual({ expired: 4 });
  expect(await handler({ task: 'license-expiry' })).toEqual({ expired: 0 });
  const history = await db.prisma.licenseHistory.findMany({ where: { toStatus: 'Expired' } });
  expect(history.map((h) => h.fromStatus).sort()).toEqual(due.sort());
  expect(await db.prisma.outboxEvent.count({ where: { eventType: 'LICENSE_CHANGED' } })).toBe(4);
  expect(await db.prisma.outboxEvent.count({ where: { eventType: 'ARCHIVE' } })).toBe(4);
  for (const status of untouched) {
    expect((await db.prisma.license.findFirstOrThrow({ where: { deviceId: status } })).status).toBe(status);
  }
});

test('CP-01 failure to persist an expiry notification rolls back that license and retries only the missing change', async () => {
  const failed = await seed('first', 'Issued');
  const other = await seed('second', 'Active');
  await db.pg.exec(`
    CREATE FUNCTION reject_expiry_notice() RETURNS trigger AS $$
    BEGIN
      IF NEW.aggregate_id = '${failed.id}' AND NEW.event_type = 'LICENSE_CHANGED' THEN
        RAISE EXCEPTION 'test notification failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER reject_expiry_notice BEFORE INSERT ON outbox_events
    FOR EACH ROW EXECUTE FUNCTION reject_expiry_notice();`);
  try {
    await expect(expireDueLicenses(db.prisma, end)).rejects.toThrow('License expiry evaluation failed');
    expect((await db.prisma.license.findUniqueOrThrow({ where: { id: failed.id } })).status).toBe('Issued');
    expect(await db.prisma.licenseHistory.count({ where: { licenseId: failed.id } })).toBe(0);
    expect((await db.prisma.license.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('Expired');
  } finally {
    await db.pg.exec('DROP TRIGGER reject_expiry_notice ON outbox_events; DROP FUNCTION reject_expiry_notice();');
  }
  expect(await expireDueLicenses(db.prisma, end)).toEqual({ expired: 1 });
  for (const aggregateId of [failed.id, other.id]) {
    expect(await db.prisma.outboxEvent.count({ where: { aggregateId, eventType: 'LICENSE_CHANGED' } })).toBe(1);
    expect(await db.prisma.auditLog.count({ where: { objectId: aggregateId, result: 'SUCCESS' } })).toBe(1);
  }
});
