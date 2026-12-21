import { createSign, randomBytes, X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { expect, test } from 'vitest';
import {
  createLocalTestKeyProvider,
  SecurePackageService,
  CERTIFICATE_PACKAGE_RETENTION_SECONDS,
  verifyDeviceCertificate,
  type ActorContext,
} from '@fdp/auth';
import { completeOnboardingOnFirstHeartbeat, resolveDeviceContext } from '../../ingestion-worker/src/index.js';
import {
  createAdminDeviceRetirementHandlers,
  createAdminOnboardingHandlers,
  createOnboardingRequestHandler,
  createOnboardingStatusHandler,
} from '../src/index.js';
import { ProvisioningService, processOnboardingProvisioningJobs } from '../src/provisioning/index.js';
import { inspectCsr } from '../src/onboarding/csr-proof.js';
import { certificateForCsr, csrFixture } from './certificate-fixtures.js';
import { createTestDb } from './helpers.js';
import { assertOpenApiResponse } from './openapi-response.js';

const admin: ActorContext = {
  actorId: 'board-reuse-checker',
  username: 'reviewer',
  actorType: 'platform',
  roles: ['PlatformSuperAdmin'],
  customerId: null,
  tokenUse: 'access',
};

test('retire A, authorize the board, and onboard B with its own certificate and identity', async () => {
  const { pg, prisma } = await createTestDb();
  try {
    const now = () => new Date('2026-12-05T00:00:00Z');
    const keyProvider = createLocalTestKeyProvider('board-reuse');
    const certificateStatuses = new Map<string, 'ACTIVE' | 'INACTIVE'>();
    const revokeCertificate = async (id: string) => {
      certificateStatuses.set(id, 'INACTIVE');
    };
    const provisioner = new ProvisioningService({
      client: prisma,
      now,
      keyProvider,
      config: { region: 'ap-southeast-1', accountId: '123456789012', certificateValiditySeconds: 86400 },
      iot: {
        async issueAndRegisterCertificateFromCsr(csr, deviceId) {
          const certificateId = randomBytes(32).toString('hex');
          const certificateArn = `arn:aws:iot:ap-southeast-1:123456789012:cert/${certificateId}`;
          certificateStatuses.set(certificateId, 'ACTIVE');
          return { certificateId, certificateArn, ...certificateForCsr(csr, deviceId) };
        },
        ensureThing: async () => {},
        ensurePolicy: async () => {},
        attachPolicy: async () => {},
        attachThingPrincipal: async () => {},
        revokeCertificate,
      },
    });
    const securePackage = new SecurePackageService({
      db: prisma,
      keyProvider,
      config: { retentionSeconds: CERTIFICATE_PACKAGE_RETENTION_SECONDS, maxClaims: 1, now },
    });
    const serialNumber = 'BOARD-REUSE-0001';
    const a = csrFixture(serialNumber);
    const b = csrFixture(serialNumber);
    const form = { serialNumber, model: 'BNX-100', hardwareVersion: '1', manufacturer: 'Bio-Nexa' };
    const request = createOnboardingRequestHandler({ client: prisma, now });
    const submit = (csrPem: string, manufactureDate: string) =>
      request({ headers: {}, body: { ...form, csrPem, manufactureDate }, requestId: 'submit' });
    const approve = (requestId: string) =>
      createAdminOnboardingHandlers({ client: prisma, now }).approve({
        headers: { 'If-Match': '1' },
        actor: admin,
        params: { requestId },
        requestId: 'approve',
      });
    const query = createOnboardingStatusHandler({
      client: prisma,
      now,
      securePackage,
      deliveryRecovery: provisioner,
      mqttEndpoint: 'test.iot',
      restEndpoint: 'https://rest.test',
    });
    const poll = (requestId: string, fixture: typeof a) => {
      const timestamp = String(now().getTime());
      const nonce = randomBytes(24).toString('base64url');
      const signature = createSign('sha256')
        .update(`GET\n/api/v1/device/onboarding/status\n${requestId}\n${timestamp}\n${nonce}`)
        .sign(forge.pki.privateKeyToPem(fixture.pair.privateKey), 'base64');
      return query({
        headers: {
          'x-onboarding-timestamp': timestamp,
          'x-onboarding-nonce': nonce,
          'x-onboarding-signature': signature,
        },
        query: { requestId },
        requestId: 'poll',
      });
    };
    async function issueAndClaim(requestId: string, fixture: typeof a, previousRequestId?: string) {
      expect(await processOnboardingProvisioningJobs({ client: prisma, now, provisioner })).toMatchObject({
        completed: 1,
      });
      const job = await prisma.onboardingProvisioningJob.findUniqueOrThrow({ where: { requestId } });
      const certificateId = job.issuedCertificateId!;
      if (previousRequestId) {
        await expect(
          provisioner.recoverExpiredPackage({ id: previousRequestId, serialNumber }, certificateId),
        ).rejects.toThrow('证书与本次接入申请不匹配');
        expect(certificateStatuses.get(certificateId)).toBe('ACTIVE');
      }
      const polled = await poll(requestId, fixture);
      expect(polled.body).toMatchObject({ status: 'APPROVED', deviceId: expect.any(String) });
      await polled.onCommitted?.();
      const { deviceId, certificate } = polled.body as { deviceId: string; certificate: { certificatePem: string } };
      const leaf = new X509Certificate(certificate.certificatePem);
      expect(leaf.subject).toBe(`CN=${deviceId}`);
      expect(leaf.publicKey.export({ type: 'spki', format: 'pem' }).toString().replaceAll(/\s/g, '')).toBe(
        forge.pki.publicKeyToPem(fixture.pair.publicKey).replaceAll(/\s/g, ''),
      );
      const identity = { iotPrincipal: certificateId, iotDeviceId: deviceId };
      const device = await resolveDeviceContext(prisma, identity, now());
      expect(
        await completeOnboardingOnFirstHeartbeat(
          { client: prisma, now, securePackage, certificateRevoker: { revokeCertificate } },
          { deviceId, certificateFingerprint: device.certificateFingerprint },
        ),
      ).toMatchObject({ transitioned: true });
      const restIdentity = { clientCertPem: certificate.certificatePem };
      await expect(
        verifyDeviceCertificate(prisma, restIdentity, { requestedDeviceId: deviceId, now: now() }),
      ).resolves.toMatchObject({ deviceId, certificateId });
      return { deviceId, certificateId, identity, restIdentity };
    }

    const initial = await submit(a.csrPem, '2026-04-01');
    expect(initial.status).toBe(201);
    const aRequest = (initial.body as { requestId: string }).requestId;
    expect((await approve(aRequest)).status).toBe(200);
    const old = await issueAndClaim(aRequest, a);
    const readAccounts = (fixedDeviceId: string) =>
      prisma.deviceUser.findMany({ where: { fixedDeviceId }, orderBy: { username: 'asc' } });
    const initialPair = await readAccounts(old.deviceId);
    expect(initialPair.map((u) => u.username)).toEqual(['admin', 'operator']);
    // A has completed assignment and activation before the board is recovered.
    const customer = await prisma.customer.create({ data: { name: 'Old customer' } });
    const site = await prisma.site.create({ data: { name: 'Old site', customerId: customer.id } });
    await prisma.device.update({
      where: { id: old.deviceId },
      data: { lifecycleStatus: 'Active', customerId: customer.id, siteId: site.id },
    });
    expect((await readAccounts(old.deviceId)).map((u) => u.id)).toEqual(initialPair.map((u) => u.id));
    const priorState = await prisma.deviceLatestState.update({
      where: { deviceId: old.deviceId },
      data: { customerId: customer.id, operationalStatus: 'Active' },
    });
    const assignment = await prisma.deviceAssignment.create({
      data: {
        deviceId: old.deviceId,
        customerId: customer.id,
        siteId: site.id,
        status: 'ACTIVE',
        assignedBy: admin.actorId,
      },
    });
    const license = await prisma.license.create({
      data: {
        deviceId: old.deviceId,
        customerId: customer.id,
        status: 'Active',
        validFrom: new Date('2026-01-01'),
        validTo: new Date('2027-01-01'),
        createdBy: admin.actorId,
      },
    });

    let failDeactivation = true;
    const retirement = createAdminDeviceRetirementHandlers({
      client: prisma,
      now,
      iot: {
        async deactivateCertificate(id) {
          if (failDeactivation) throw new Error('local deactivation failure');
          await revokeCertificate(id);
        },
      },
    });
    const req = { actor: admin, headers: {}, params: { deviceId: old.deviceId }, requestId: 'retire' };
    expect((await submit(b.csrPem, '2026-12-01')).status).toBe(409);
    expect((await retirement.retire({ ...req, body: { reason: 'Dismantled', confirm: true } })).status).toBe(200);
    expect((await retirement.releaseBoard(req)).status).toBe(409);
    expect((await retirement.forceComplete({ ...req, body: { reason: 'Board removed' } })).status).toBe(500);
    expect((await retirement.releaseBoard(req)).status).toBe(409);
    failDeactivation = false;
    expect((await retirement.forceComplete({ ...req, body: { reason: 'Board removed' } })).status).toBe(200);
    expect(certificateStatuses.get(old.certificateId)).toBe('INACTIVE');

    expect((await retirement.releaseBoard({ ...req, actor: { ...admin, roles: ['PlatformOperator'] } })).status).toBe(
      403,
    );
    expect((await retirement.boardReuse(req)).body).toMatchObject({ data: { eligible: true, release: null } });
    expect((await submit(b.csrPem, '2026-12-01')).status).toBe(409);
    // Never silently ignore a fingerprint sent by an outdated admin client.
    expect((await retirement.releaseBoard({ ...req, body: { publicKeyFingerprint: 'f'.repeat(64) } })).status).toBe(
      400,
    );
    const released = await retirement.releaseBoard(req);
    expect(released).toMatchObject({
      status: 200,
      body: {
        data: {
          serialNumber,
          eligible: false,
          release: {
            sourceDeviceId: old.deviceId,
            releasedBy: admin.actorId,
            productionRecord: null,
            publicKeyFingerprint: null,
            reason: null,
            claimedAt: null,
            requests: [],
          },
        },
      },
    });
    assertOpenApiResponse('releaseDeviceBoard', released.status, released.body);
    expect(await retirement.releaseBoard({ ...req, body: {} })).toEqual(released);
    expect((await submit('invalid CSR', '2026-12-01')).status).toBe(400);
    expect((await submit(a.csrPem, '2026-12-01')).status).toBe(409);
    expect((await retirement.boardReuse(req)).body).toMatchObject({
      data: { release: { claimedAt: null, requests: [] } },
    });
    const submissions = await Promise.all([submit(b.csrPem, '2026-12-01'), submit(b.csrPem, '2026-12-01')]);
    expect(submissions.map((result) => result.status).sort()).toEqual([201, 409]);
    const bRequest = (submissions.find((item) => item.status === 201)?.body as { requestId: string }).requestId;
    const pending = await createAdminOnboardingHandlers({ client: prisma, now }).detail({
      actor: admin,
      headers: {},
      params: { requestId: bRequest },
      requestId: 'read-pending',
    });
    expect(pending).toMatchObject({
      status: 200,
      body: {
        data: {
          status: 'PENDING',
          publicKeyFingerprint: inspectCsr(b.csrPem).fingerprint,
          boardReuse: { sourceDeviceId: old.deviceId, productionRecord: null },
          certificateProvisioningStatus: 'NOT_STARTED',
        },
      },
    });
    assertOpenApiResponse('getOnboardingRequest', pending.status, pending.body);
    expect(await prisma.device.count({ where: { serialNumber } })).toBe(1);
    expect((await retirement.releaseBoard(req)).body).toMatchObject({
      data: { eligible: false, release: { requests: [{ id: bRequest, status: 'PENDING' }] } },
    });
    expect(
      await prisma.auditLog.count({
        where: { action: 'device.retire.board_reuse_release', objectId: old.deviceId, result: 'SUCCESS' },
      }),
    ).toBe(1);
    expect((await poll(bRequest, a)).status).toBe(401);
    expect((await poll(bRequest, b)).body).toEqual({ status: 'PENDING' });
    const reviews = await Promise.all([approve(bRequest), approve(bRequest)]);
    expect(reviews.map((result) => result.status).sort()).toEqual([200, 409]);
    const approved = reviews.find((result) => result.status === 200)!;
    assertOpenApiResponse('approveOnboardingRequest', approved.status, approved.body);
    expect((await poll(aRequest, a)).body).toEqual({ status: 'REJECTED', reason: 'DEVICE_RETIRED' });
    const replacement = await issueAndClaim(bRequest, b, aRequest);
    expect(approved.body).toMatchObject({ data: { deviceId: replacement.deviceId } });
    expect(replacement.deviceId).not.toBe(old.deviceId);
    const freshPair = await readAccounts(replacement.deviceId);
    expect(freshPair.map((u) => u.username)).toEqual(['admin', 'operator']);
    expect(
      freshPair.every((u) => !u.passwordHash && !u.customerId && !initialPair.some((oldUser) => oldUser.id === u.id)),
    ).toBe(true);
    expect((await readAccounts(old.deviceId)).every((u) => u.status === 'DISABLED' && !u.passwordHash)).toBe(true);
    expect(replacement.certificateId).not.toBe(old.certificateId);
    expect(certificateStatuses.get(replacement.certificateId)).toBe('ACTIVE');

    const reloaded = await retirement.boardReuse(req);
    assertOpenApiResponse('getDeviceBoardReuse', reloaded.status, reloaded.body);
    expect(reloaded).toMatchObject({
      status: 200,
      body: { data: { eligible: false, release: { requests: [{ id: bRequest, deviceId: replacement.deviceId }] } } },
    });
    await expect(resolveDeviceContext(prisma, old.identity, now())).rejects.toMatchObject({
      errorType: 'IDENTITY_VIOLATION',
    });
    await expect(
      resolveDeviceContext(prisma, { ...old.identity, iotDeviceId: replacement.deviceId }, now()),
    ).rejects.toMatchObject({ errorType: 'IDENTITY_VIOLATION' });
    await expect(
      verifyDeviceCertificate(prisma, old.restIdentity, { retiredAccess: 'SYNC', now: now() }),
    ).rejects.toMatchObject({ httpStatus: 401 });
    expect((await poll(aRequest, a)).body).toEqual({ status: 'REJECTED', reason: 'DEVICE_RETIRED' });

    expect(await prisma.device.count({ where: { serialNumber } })).toBe(2);
    expect(await prisma.device.findFirst({ where: { serialNumber, boardReleasedAt: null } })).toMatchObject({
      id: replacement.deviceId,
      customerId: null,
      siteId: null,
      lifecycleStatus: 'Onboarded',
    });
    expect(await prisma.device.findUnique({ where: { id: old.deviceId } })).toMatchObject({
      lifecycleStatus: 'Retired',
      boardReleasedAt: now(),
      customerId: customer.id,
      siteId: site.id,
    });
    expect(await prisma.deviceAssignment.findUnique({ where: { id: assignment.id } })).toMatchObject({
      deviceId: old.deviceId,
      status: 'ENDED',
    });
    expect(await prisma.license.findUnique({ where: { id: license.id } })).toMatchObject({ deviceId: old.deviceId });
    expect(await prisma.deviceCertificate.findUnique({ where: { id: old.certificateId } })).toMatchObject({
      deviceId: old.deviceId,
      status: 'REVOKED',
      onboardingRequestId: aRequest,
    });
    expect(await prisma.onboardingRequest.findUnique({ where: { id: aRequest } })).toMatchObject({
      deviceId: old.deviceId,
      status: 'APPROVED',
      supersededAt: now(),
    });
    expect(await prisma.onboardingProvisioningJob.findUnique({ where: { requestId: aRequest } })).toMatchObject({
      issuedCertificateId: old.certificateId,
      status: 'COMPLETED',
    });
    expect(await prisma.deviceLatestState.findUnique({ where: { deviceId: old.deviceId } })).toMatchObject({
      deviceId: priorState.deviceId,
      customerId: customer.id,
      operationalStatus: priorState.operationalStatus,
    });
    expect(await prisma.deviceStateHistory.count({ where: { deviceId: old.deviceId } })).toBeGreaterThanOrEqual(3);
  } finally {
    await prisma.$disconnect();
    await pg.close();
  }
}, 60_000);

test('an existing unclaimed release retains its verified key and production record', async () => {
  const { pg, prisma } = await createTestDb();
  try {
    const serialNumber = 'BOARD-LEGACY-0001';
    const form = { serialNumber, model: 'BNX-100', hardwareVersion: '1', manufacturer: 'Bio-Nexa' };
    const expected = csrFixture(serialNumber);
    const evidence = {
      productionRecord: 'BUILD-B-01',
      publicKeyFingerprint: inspectCsr(expected.csrPem).fingerprint,
      reason: 'Verified before upgrade',
      releasedBy: admin.actorId,
      releasedAt: new Date('2026-12-05'),
    };
    const source = await prisma.device.create({
      data: {
        ...form,
        id: 'legacy-unit',
        manufactureDate: new Date('2026-01-01'),
        lifecycleStatus: 'Retired',
        boardReleasedAt: evidence.releasedAt,
        boardReuseRelease: { create: { ...evidence, serialNumber } },
      },
    });
    const handler = createOnboardingRequestHandler({ client: prisma });
    const submit = (csrPem: string) =>
      handler({ headers: {}, body: { ...form, csrPem, manufactureDate: '2026-01-01' }, requestId: 'apply' });
    expect((await submit(csrFixture(serialNumber).csrPem)).status).toBe(409);
    expect((await submit(expected.csrPem)).status).toBe(201);
    expect(await prisma.boardReuseRelease.findUnique({ where: { sourceDeviceId: source.id } })).toMatchObject({
      ...evidence,
      claimedAt: expect.any(Date),
    });
  } finally {
    await prisma.$disconnect();
    await pg.close();
  }
}, 60_000);
