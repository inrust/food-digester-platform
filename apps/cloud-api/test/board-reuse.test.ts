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
    // A has completed assignment and activation before the board is recovered.
    const customer = await prisma.customer.create({ data: { name: 'Old customer' } });
    const site = await prisma.site.create({ data: { name: 'Old site', customerId: customer.id } });
    await prisma.device.update({
      where: { id: old.deviceId },
      data: { lifecycleStatus: 'Active', customerId: customer.id, siteId: site.id },
    });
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
    const release = {
      ...req,
      body: {
        productionRecord: 'BUILD-B-01',
        reason: 'Verified new unit and its public key',
        publicKeyFingerprint: inspectCsr(b.csrPem).fingerprint,
      },
    };
    expect((await submit(b.csrPem, '2026-12-01')).status).toBe(409);
    expect((await retirement.retire({ ...req, body: { reason: 'Dismantled', confirm: true } })).status).toBe(200);
    expect((await retirement.releaseBoard(release)).status).toBe(409);
    expect((await retirement.forceComplete({ ...req, body: { reason: 'Board removed' } })).status).toBe(500);
    expect((await retirement.releaseBoard(release)).status).toBe(409);
    failDeactivation = false;
    expect((await retirement.forceComplete({ ...req, body: { reason: 'Board removed' } })).status).toBe(200);
    expect(certificateStatuses.get(old.certificateId)).toBe('INACTIVE');

    expect(
      (await retirement.releaseBoard({ ...release, actor: { ...admin, roles: ['PlatformOperator'] } })).status,
    ).toBe(403);
    expect(
      (
        await retirement.releaseBoard({
          ...release,
          body: { ...release.body, publicKeyFingerprint: inspectCsr(a.csrPem).fingerprint },
        })
      ).status,
    ).toBe(409);
    const initialRelease = await retirement.releaseBoard({
      ...release,
      body: { ...release.body, publicKeyFingerprint: 'f'.repeat(64) },
    });
    expect(initialRelease.status).toBe(200);
    expect((await submit(b.csrPem, '2026-12-01')).status).toBe(409);
    const released = await retirement.releaseBoard(release);
    expect(released).toMatchObject({ status: 200, body: { data: { eligible: true, release: { claimedAt: null } } } });
    assertOpenApiResponse('releaseDeviceBoard', released.status, released.body);
    expect((await retirement.releaseBoard(release)).status).toBe(200);
    expect((await submit(a.csrPem, '2026-12-01')).status).toBe(409);
    const submissions = await Promise.all([submit(b.csrPem, '2026-12-01'), submit(b.csrPem, '2026-12-01')]);
    expect(submissions.map((result) => result.status).sort()).toEqual([201, 409]);
    const bRequest = (submissions.find((item) => item.status === 201)?.body as { requestId: string }).requestId;
    expect((await poll(bRequest, a)).status).toBe(401);
    expect((await poll(bRequest, b)).body).toEqual({ status: 'PENDING' });
    expect((await Promise.all([approve(bRequest), approve(bRequest)])).map((result) => result.status).sort()).toEqual([
      200, 409,
    ]);
    expect((await poll(aRequest, a)).body).toEqual({ status: 'REJECTED', reason: 'DEVICE_RETIRED' });
    const replacement = await issueAndClaim(bRequest, b, aRequest);
    expect(replacement.deviceId).not.toBe(old.deviceId);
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
