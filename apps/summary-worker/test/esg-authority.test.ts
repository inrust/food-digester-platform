import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { certificateFingerprintFromPem } from '../../../packages/auth/src/device/mtls-context.js';
import { summaryStore, withLiveImageReadTransaction } from '@fdp/database';
import { PostgresLiveImageAuthorization } from '../../cloud-api/src/live-image/postgres-authorization.js';
import { createLiveImageLeaseHandlers, createLiveImageFrameHandler } from '../../cloud-api/src/live-image/handler.js';
import { createHeartbeatHandler } from '../../ingestion-worker/src/heartbeat/handler.js';
import { scanPendingMediaEvidence } from '../../ingestion-worker/src/media/evidence-worker.js';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { withLiveImageAuthority } from '@fdp/aws-clients';
import { TestControlStore } from '../../cloud-api/test/live-image-fixtures.js';
import { createEsgDb } from './esg-test-db.js';
import { createAggregationWorker } from '../src/aggregation/worker.js';
import { aggregationWindow } from '../src/runtime/summary-entry.js';

let fixture: Awaited<ReturnType<typeof createEsgDb>>;
const now = new Date('2026-12-24T12:00:00Z');
const window = aggregationWindow(now);
const esg = { mode: 'observe' as const, fromDay: '2026-12-23', limit: 100 };
const store = new TestControlStore();
const key = { customerId: 'factory', deviceId: 'camera', siteId: 'site' };
const streamId = '10000000-0000-4000-8000-000000000001';
beforeAll(async () => {
  fixture = await createEsgDb();
  const db = fixture.prisma;
  await db.customer.create({ data: { id: key.customerId, name: 'test' } });
  await db.site.create({ data: { id: key.siteId, customerId: key.customerId, name: 'test' } });
  store.now = () => now.getTime();
  for (const deviceId of [key.deviceId, 'other']) {
    const { customerId, siteId } = key;
    await db.device.create({
      data: {
        id: deviceId,
        serialNumber: deviceId,
        customerId,
        siteId,
        model: 'M',
        hardwareVersion: '1',
        manufacturer: 'F',
        manufactureDate: now,
        lifecycleStatus: 'Active',
      },
    });
    await db.deviceAssignment.create({
      data: { deviceId, customerId, siteId, assignedAt: new Date('2026-12-01Z'), assignedBy: 'test' },
    });
    await db.deviceLatestState.create({ data: { deviceId, customerId, operationalStatus: 'Active' } });
    await db.ingestionReceipt.create({
      data: {
        ...key,
        deviceId,
        topicType: 'telemetry',
        seq: 1,
        idempotencyKey: deviceId + ':telemetry:1',
        payloadHash: 'a'.repeat(64),
        result: 'PROCESSED',
        occurredAt: now,
        receivedAt: now,
      },
    });
    await db.telemetryHourly.create({ data: { ...key, deviceId, bucketStart: now, sampleCount: 1, metrics: {} } });
    await db.esgReport.create({
      data: {
        ...key,
        deviceId,
        reportType: 'HOURLY',
        periodStartTime: new Date('2026-12-24T09:00Z'),
        periodEndTime: new Date('2026-12-24T10:00Z'),
        feedingWeightKg: 10,
      },
    });
    store.controls.set(deviceId, {
      deviceId,
      customerId,
      enabled: true,
      streamId,
      revision: 1,
      authEpoch: 1,
      viewers: [{ actorId: 'viewer', viewerId: 'lease', expiresAtMs: now.getTime() + 30000 }],
      latestCapturedAtMs: null,
      lastNewFrameAtMs: null,
    });
  }
}, 60000);
afterAll(async () => {
  await fixture?.prisma.$disconnect();
  await fixture?.pg.close();
});

test('scheduled ESG and unchanged reports leave active streams untouched across devices', async () => {
  const controlBefore = structuredClone(store.controls);
  const read = vi.spyOn(store, 'readControl');
  try {
    const worker = createAggregationWorker({ client: withLiveImageAuthority(fixture.prisma, store), esg });
    expect((await worker.recomputeWindow(window)).esg).toMatchObject({ completed: 2, failed: 0, backlog: 0 });
    expect((await worker.recomputeWindow(window)).esg).toMatchObject({ unchanged: 2, failed: 0 });
    expect(read).not.toHaveBeenCalled();
    expect(store.writes).toBe(0);
    expect(store.controls).toEqual(controlBefore);
  } finally {
    read.mockRestore();
  }
}, 30000);

test('the report callback cannot issue arbitrary SQL or reach authority writers', async () => {
  const client = withLiveImageAuthority(fixture.prisma, store);
  const report = await fixture.prisma.esgReport.findFirstOrThrow({ where: key });
  const repo = summaryStore(client);
  expect(repo).not.toHaveProperty('$transaction');
  const visited = await repo.withGroup(report, async (group) => {
    for (const member of ['$executeRaw', '$queryRaw', '$transaction', 'device', 'user', 'deviceCertificate']) {
      expect(group).not.toHaveProperty(member);
    }
    return true;
  });
  expect(visited).toBe(true);
});

if (process.env.FDP_ESG_LOCAL_SOCKET) {
  test('PG16: concurrent summary holds only report locks during actual polling, frame upload, heartbeat, evidence and revocation', async () => {
    const db = fixture.prisma;
    const peers = Array.from({ length: 4 }, () => fixture.connect!());
    const [device, ingest, media, admin] = peers.map((p) => withLiveImageAuthority(p, store));
    const client = withLiveImageAuthority(db, store);
    const { customerId, deviceId } = key;
    const pem = generateKeyPairSync('rsa', { modulusLength: 1024 })
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString()
      .replaceAll('PUBLIC KEY', 'CERTIFICATE');
    const fingerprint = certificateFingerprintFromPem(pem);
    const identity = { clientCertPem: pem };
    const deps = { store, authorization: new PostgresLiveImageAuthorization(device, () => now), now: () => now };
    const { getDeviceState } = createLiveImageLeaseHandlers(deps);
    const poll = () => getDeviceState({ identity, requestId: 'poll-test' });
    const report = await db.esgReport.findFirstOrThrow({ where: key });
    const scope = { customerId, deviceId };
    const source = { ...scope, kind: 'EVENT', messageId: 'joint-event' };
    try {
      await db.deviceCertificate.create({
        data: {
          id: 'joint-cert',
          deviceId,
          fingerprint,
          status: 'ACTIVE',
          notBefore: new Date('2026-01-01Z'),
          notAfter: new Date('2027-01-01Z'),
        },
      });
      const trigger = await db.mediaTrigger.create({
        data: { ...source, fileName: 'frame.jpg', sizeBytes: 100, sizeKb: 1, sha256Normalized: '1'.repeat(64) },
      });
      const upload = await db.mediaUploadSession.create({
        data: {
          ...scope,
          triggerId: trigger.id,
          mediaType: 'IMAGE',
          fileName: trigger.fileName,
          declaredSha256: trigger.sha256Normalized,
          sizeBytes: trigger.sizeBytes,
          sizeKb: trigger.sizeKb,
          createdAt: now,
          completedAt: now,
          status: 'COMPLETED',
          presignedUrlExpiresAt: new Date(now.getTime() + 900000),
        },
      });
      const picture = await db.mediaObject.create({
        data: {
          ...scope,
          uploadSessionId: upload.id,
          sha256: trigger.sha256Normalized,
          mediaType: 'IMAGE',
          captureTime: now,
          fileName: 'frame.jpg',
          objectPath: 'local/frame.jpg',
          sizeKb: 1,
        },
      });
      await db.mediaEvidence.create({
        data: {
          ...source,
          triggerId: trigger.id,
          mediaId: picture.id,
          registeredAt: now,
          updatedAt: now,
          nextAttemptAt: now,
          deadlineAt: new Date(now.getTime() + 86400000),
        },
      });
      await db.deviceEvent.create({
        data: { ...scope, sourceMessageId: source.messageId, eventType: 'START', occurredAt: now },
      });
      const payload = { meta: { id: 'beat', seq: 1, ts: now.toISOString() }, data: { operationalStatus: 'Active' } };
      const heartbeat = createHeartbeatHandler({
        client: ingest,
        securePackage: {} as Parameters<typeof createHeartbeatHandler>[0]['securePackage'],
        certificateRevoker: {
          revokeCertificate: async () => {
            throw Error('unexpected revocation');
          },
        },
        now: () => now,
      });
      // The full scheduler must complete even while an independent client owns the reader barrier.
      await withLiveImageReadTransaction(device, async () => {
        const result = await createAggregationWorker({ client, esg }).recomputeWindow(window);
        expect(result).toMatchObject({
          hourlyEnriched: 2,
          dailyUpserted: 2,
          esg: { failed: 0, skipped: 0, discovered: 2, backlog: 0 },
        });
      });
      // Hold the real scheduled report transaction open until all four independent operations finish.
      const completed = await summaryStore(client).withGroup(report, async (group) => {
        expect(await group.totals()).toHaveLength(1);
        const [state, frame, beat, scan] = await Promise.all([
          poll(),
          createLiveImageFrameHandler(deps)({
            identity,
            requestId: 'frame-test',
            headers: { 'content-type': 'application/json' },
            body: {
              streamId,
              frameId: '20000000-0000-4000-8000-000000000001',
              capturedAt: now.toISOString(),
              mimeType: 'image/jpeg',
              imageBase64: readFileSync(
                new URL('../../../contracts/rest/fixtures/device-images/capture.jpg', import.meta.url),
              ).toString('base64'),
            },
          }),
          heartbeat({
            envelope: {
              iotDeviceId: deviceId,
              iotReceivedAt: now.getTime(),
              iotTopic: 'bnx/device/camera/heartbeat',
              iotType: 'heartbeat',
              iotPrincipal: 'local',
              payload,
            },
            device: {
              ...key,
              lifecycleStatus: 'Active',
              certificateId: 'joint-cert',
              certificateFingerprint: fingerprint,
            },
            rawBody: '{}',
            normalizedPayload: payload,
            rawPayload: payload,
            audit: null,
            messageId: 'beat',
            occurredAt: now.toISOString(),
            data: payload.data,
          }),
          scanPendingMediaEvidence({ client: media, now: () => now }),
        ]);
        expect(state).toMatchObject({ status: 200, body: { data: { state: 'ACTIVE', streamId } } });
        expect(frame.status).toBe(200);
        expect(beat).toMatchObject({ outcome: 'PROCESSED', stateApplied: 'updated' });
        expect(scan).toMatchObject({ linked: 1, failed: 0, diagnostics: { lockRetries: 0 } });
        return true;
      });
      expect(completed).toBe(true);
      expect(store.frameWrites).toBe(1);
      expect(store.controls.get(deviceId)).toMatchObject({ authEpoch: 1, enabled: true, streamId });
      expect(store.controls.get('other')?.revision).toBe(1);
      // A genuine authority writer still blocks preview, with a safe timeout response and diagnostic.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await admin.$transaction(async () => {
          const result = await poll();
          expect(result).toMatchObject({ status: 503, body: { error: { code: 'TEMPORARILY_UNAVAILABLE' } } });
          const messages = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
          expect(messages).toContainEqual(
            expect.objectContaining({
              event: 'live-image.lock.timeout',
              requestId: 'poll-test',
              mode: 'read',
              operation: 'getDeviceLiveImageState',
              waitMs: expect.any(Number),
            }),
          );
          expect(JSON.stringify(messages)).not.toContain(fingerprint);
        });
      } finally {
        warn.mockRestore();
      }
      expect((await poll()).status).toBe(200);
      let revocation: Promise<unknown> | undefined;
      await summaryStore(client).withGroup(report, async () => {
        revocation = admin.deviceCertificate
          .update({ where: { id: 'joint-cert' }, data: { status: 'REVOKED', revokedAt: now } })
          .then((r) => r);
        // Wait for the writer to actually queue behind the source row, without relying on a sleep.
        await vi.waitFor(
          async () => {
            const [row] = await peers[1].$queryRaw<
              { blocked: boolean }[]
            >`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0) AS blocked`;
            expect(row.blocked).toBe(true);
          },
          { interval: 10, timeout: 800 },
        );
        expect(store.controls.get(deviceId)?.enabled).toBe(true);
      });
      await revocation;
      expect(store.controls.get(deviceId)?.enabled).toBe(false);
      expect((await poll()).status).toBe(401);
      expect(store.controls.get('other')?.enabled).toBe(true);
    } finally {
      await Promise.all(peers.map((p) => p.$disconnect()));
    }
  }, 30000);
}
