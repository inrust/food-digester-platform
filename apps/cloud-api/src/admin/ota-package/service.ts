import { randomUUID } from 'node:crypto';
import type { ActorContext } from '@fdp/auth';
import {
  APP_POLICY,
  activeAppRelease,
  appTrust,
  audited,
  matchesRelease,
  recordAudit,
  withTransaction,
  normalizeLimit,
  decodeKeysetCursor,
  encodeKeysetCursor,
  verifyAppRelease,
} from '@fdp/database';
import type { DbClient, AppPackage, AppRelease, AppUpload, Page } from '@fdp/database';
import { otaPackageConflict, otaPackageNotFound, otaValidationFailed } from './errors.js';
import {
  buildFirmwareObjectKey,
  FIRMWARE_KEY_SEGMENT_PATTERN,
  MAX_FIRMWARE_PACKAGE_SIZE_BYTES,
  OTA_UPLOAD_URL_TTL_SECONDS,
} from './storage.js';
import type { OtaPackageStorage, OtaUploadUrlSigner } from './storage.js';

export const FIRMWARE_PACKAGE_TYPES = ['APP'] as const;
export const FIRMWARE_PACKAGE_STATUSES = ['UPLOADED', 'VERIFIED', 'RETIRED'] as const;
export interface MalwareScanner {
  scan(input: { key: string; objectVersion: string; sha256: string }): Promise<'CLEAN' | 'INFECTED'>;
}
export interface VerificationDeps {
  client: DbClient;
  storage: OtaPackageStorage;
  now?: () => Date;
  malwareScanner?: MalwareScanner;
}
export interface OtaPackageDeps extends VerificationDeps {
  uploadUrlSigner: OtaUploadUrlSigner;
}
const nowOf = (deps: VerificationDeps) => deps.now?.() ?? new Date();
function view(p: AppPackage, publishable: boolean) {
  return {
    packageId: p.id,
    model: p.model,
    version: p.version,
    packageType: p.packageType,
    sizeBytes: Number(p.sizeBytes),
    sha256: p.sha256,
    status: p.status,
    objectKey: p.s3Key,
    uploadedBy: p.uploadedBy,
    createdAt: p.createdAt.toISOString(),
    applicationId: p.applicationId,
    versionCode: p.versionCode,
    publishable,
  };
}
export type FirmwarePackageView = ReturnType<typeof view>;
export interface CreateFirmwareUploadSessionInput {
  model: string;
  sizeBytes: number;
  sha256: string;
  requestId: string;
}

function progress(s: AppUpload, now: Date) {
  const status = s.status === 'WAITING' && s.expiresAt <= now ? 'EXPIRED' : s.status;
  return {
    sessionId: s.id,
    status,
    model: s.model,
    sha256: s.sha256,
    sizeBytes: s.sizeBytes,
    packageId: s.packageId,
    failure: s.failure,
    expiresAt: s.expiresAt.toISOString(),
  };
}
export async function listAppUploads(deps: OtaPackageDeps, actor: ActorContext, id?: string) {
  const rows = await deps.client.otaAppUpload.findMany({
    where: { actorId: actor.actorId, ...(id ? { id } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
  if (id && !rows.length) throw otaPackageNotFound();
  return {
    models: [...new Set(appTrust().flatMap((t) => t.models))].sort(),
    sessions: rows.map((s) => progress(s, nowOf(deps))),
  };
}
async function duplicate(client: DbClient, r: AppRelease) {
  const row = await client.firmwarePackage.findFirst({
    where: { OR: [{ sha256: r.sha256 }, { model: r.model, version: r.version, packageType: 'APP' }] },
  });
  if (row && !matchesRelease(row, r)) throw otaPackageConflict('APP_VERSION_CONFLICT');
  return row;
}
export async function createFirmwareUploadSession(
  deps: OtaPackageDeps,
  actor: ActorContext,
  input: CreateFirmwareUploadSessionInput,
) {
  const { model, sizeBytes, requestId, sha256 } = input;
  if (
    !FIRMWARE_KEY_SEGMENT_PATTERN.test(model) ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !/^[\w-]{8,80}$/.test(requestId) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > MAX_FIRMWARE_PACKAGE_SIZE_BYTES
  )
    throw otaValidationFailed('INVALID_APP_UPLOAD');
  const now = nowOf(deps);
  const r = await activeAppRelease(deps.client, sha256);
  if (!r || r.model !== model || r.sizeBytes !== sizeBytes) {
    const reason = !r ? 'APP_RELEASE_UNAVAILABLE' : r.model !== model ? 'APP_MODEL_MISMATCH' : 'APP_SIZE_MISMATCH';
    await recordAudit(deps.client, {
      actorId: actor.actorId,
      actorRole: actor.roles[0],
      customerId: null,
      action: 'ota.package.upload_session.create',
      result: 'FAILURE',
      reason,
      objectType: 'ota_app_upload',
      objectId: requestId,
      afterValue: { model, sha256, sizeBytes },
    });
    throw otaValidationFailed(reason);
  }
  const { actorId } = actor;
  const where = { actorId_requestId: { actorId, requestId } };
  const id = randomUUID();
  const existing = await duplicate(deps.client, r);
  const create = {
    id,
    requestId,
    model,
    sizeBytes,
    sha256,
    actorId,
    actorRole: actor.roles[0],
    releaseId: r.id,
    status: existing ? 'SUCCEEDED' : 'WAITING',
    packageId: existing?.id ?? null,
    createdAt: now,
    expiresAt: new Date(now.getTime() + OTA_UPLOAD_URL_TTL_SECONDS * 1000),
    s3Key: buildFirmwareObjectKey({ model, version: r.version, packageType: 'APP', packageId: id }),
  };
  let row = await deps.client.otaAppUpload.findUnique({ where });
  if (!row) {
    try {
      row = await audited(
        deps.client,
        {
          objectType: 'ota_app_upload',
          objectId: id,
          action: 'ota.package.upload_session.create',
          actorId,
          actorRole: actor.roles[0],
          customerId: null,
          reason: 'APP ' + model + ' ' + r.version,
          afterValue: { model, sha256, releaseId: r.id },
        },
        (tx) => tx.otaAppUpload.create({ data: create }),
      );
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
      row = await deps.client.otaAppUpload.findUniqueOrThrow({ where });
    }
  }
  if (row.releaseId !== r.id || row.sha256 !== sha256 || row.model !== model || row.sizeBytes !== sizeBytes)
    throw otaPackageConflict('REQUEST_ID_REUSED');
  const state = progress(row, now);
  const url =
    state.status === 'WAITING'
      ? await deps.uploadUrlSigner.signUpload({ key: row.s3Key, expiresAt: row.expiresAt, sha256, sizeBytes })
      : null;
  return { ...state, applicationId: r.applicationId, version: r.version, versionCode: r.versionCode, uploadUrl: url };
}
export type FirmwareUploadSessionView = Awaited<ReturnType<typeof createFirmwareUploadSession>>;

/** 将对象版本固定在持久会话中。完成请求可安全重放，不能改变已领取的版本。 */
export async function completeFirmwareUpload(deps: OtaPackageDeps, actor: ActorContext, id: string) {
  const where = { id, actorId: actor.actorId };
  const s = await deps.client.otaAppUpload.findFirst({ where });
  if (!s) throw otaPackageNotFound();
  const now = nowOf(deps);
  if (s.status === 'FAILED' && s.failure === 'APP_VERIFY_ERROR' && s.objectVersion) {
    await deps.client.otaAppUpload.updateMany({
      where: { ...where, status: 'FAILED', failure: 'APP_VERIFY_ERROR' },
      data: { status: 'VERIFYING', failure: null },
    });
    return progress(await deps.client.otaAppUpload.findUniqueOrThrow({ where: { id } }), now);
  }
  if (progress(s, now).status !== 'WAITING') return progress(s, now);
  const stat = await deps.storage.statObject(s.s3Key);
  if (!stat?.objectVersion || stat.objectVersion === 'null') throw otaValidationFailed('APP_UPLOAD_MISSING');
  const valid = stat.sizeBytes === s.sizeBytes;
  await withTransaction(deps.client, async (tx) => {
    const updated = await tx.otaAppUpload.updateMany({
      where: { ...where, status: 'WAITING', expiresAt: { gt: now } },
      data: {
        objectVersion: stat.objectVersion,
        status: valid ? 'VERIFYING' : 'FAILED',
        failure: valid ? null : 'APP_SIZE_MISMATCH',
      },
    });
    if (!valid && updated.count)
      await recordAudit(tx, {
        actorId: s.actorId,
        actorRole: s.actorRole,
        customerId: null,
        action: 'ota.package.verify',
        result: 'FAILURE',
        reason: 'APP_SIZE_MISMATCH',
        objectType: 'ota_app_upload',
        objectId: s.id,
      });
  });
  return progress(await deps.client.otaAppUpload.findUniqueOrThrow({ where: { id } }), now);
}

const MAX_TRIES = 3;
async function registerPackage(tx: DbClient, s: AppUpload) {
  const r = await activeAppRelease(tx, s.sha256);
  if (!r || s.releaseId !== r.id || s.sizeBytes !== r.sizeBytes || s.model !== r.model)
    throw otaValidationFailed('APP_RELEASE_UNAVAILABLE');
  const existing = await duplicate(tx, r);
  if (existing) return existing;
  return tx.firmwarePackage.create({
    data: {
      id: s.id,
      model: s.model,
      packageType: 'APP',
      version: r.version,
      versionCode: r.versionCode,
      applicationId: r.applicationId,
      sha256: s.sha256,
      sizeBytes: s.sizeBytes,
      signature: r.signature,
      signingKeyId: r.keyId,
      releaseId: r.id,
      policyVersion: APP_POLICY,
      s3Key: s.s3Key,
      objectVersion: s.objectVersion,
      uploadedBy: s.actorId,
      status: 'VERIFIED',
    },
  });
}

/** 数据库租约允许超时后由下一轮调度接管，不在 S3 读取期间持有事务。 */
export async function verifyNextAppUpload(deps: VerificationDeps) {
  const now = nowOf(deps);
  const waiting = { status: 'VERIFYING', OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] };
  const s = await deps.client.otaAppUpload.findFirst({ where: waiting, orderBy: { createdAt: 'asc' } });
  if (!s) return false;
  const leaseToken = randomUUID();
  const claimed = await deps.client.otaAppUpload.updateMany({
    where: { id: s.id, ...waiting },
    data: { leaseToken, leaseUntil: new Date(now.getTime() + 300000) },
  });
  if (!claimed.count) return false;
  const where = { id: s.id, status: 'VERIFYING', leaseToken };
  const audit = {
    actorId: s.actorId,
    actorRole: s.actorRole,
    customerId: null,
    action: 'ota.package.verify',
    reason: 'APP ' + s.model + ' ' + s.sha256,
  };
  try {
    if (!s.objectVersion || s.objectVersion === 'null') throw otaValidationFailed('APP_UPLOAD_MISSING');
    const digest = await deps.storage.computeSha256(s.s3Key, s.objectVersion);
    if (!digest || digest.toLowerCase() !== s.sha256) throw otaValidationFailed('APP_HASH_MISMATCH');
    if (
      deps.malwareScanner &&
      (await deps.malwareScanner.scan({ key: s.s3Key, objectVersion: s.objectVersion, sha256: s.sha256 })) !== 'CLEAN'
    )
      throw otaValidationFailed('APP_REJECTED');
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      try {
        await withTransaction(deps.client, async (tx) => {
          const won = await tx.otaAppUpload.updateMany({
            where,
            data: { status: 'SUCCEEDED', leaseToken: null, leaseUntil: null },
          });
          if (!won.count) return;
          const pkg = await registerPackage(tx, s);
          await tx.otaAppUpload.update({ where: { id: s.id }, data: { packageId: pkg.id } });
          await recordAudit(tx, {
            ...audit,
            result: 'SUCCESS',
            objectType: 'firmware_package',
            objectId: pkg.id,
            afterValue: { sessionId: s.id, model: s.model, version: pkg.version, sha256: s.sha256, status: 'VERIFIED' },
          });
        });
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002' || attempt === MAX_TRIES - 1) throw e;
      }
    }
  } catch (e) {
    const failure = e instanceof Error && /^APP_[A-Z_]+$/.test(e.message) ? e.message : 'APP_VERIFY_ERROR';
    await withTransaction(deps.client, async (tx) => {
      const updated = await tx.otaAppUpload.updateMany({
        where,
        data: { status: 'FAILED', failure, leaseToken: null, leaseUntil: null },
      });
      if (updated.count)
        await recordAudit(tx, {
          ...audit,
          result: 'FAILURE',
          reason: failure,
          objectType: 'ota_app_upload',
          objectId: s.id,
        });
    });
  }
  return true;
}

export interface ListFirmwarePackagesFilter {
  model?: string;
  version?: string;
  packageType?: string;
  status?: string;
  cursor?: string;
  limit?: string | number;
}
async function packageViews(client: DbClient, rows: AppPackage[]) {
  const records = await client.otaAppRelease.findMany({
    where: { id: { in: rows.flatMap((p) => (p.releaseId ? [p.releaseId] : [])) } },
  });
  const valid = new Map(records.filter(verifyAppRelease).map((r) => [r.id, r]));
  return rows.map((p) => {
    const r = valid.get(p.releaseId ?? '');
    return view(p, !!r && matchesRelease(p, r));
  });
}
export async function listFirmwarePackages(
  deps: OtaPackageDeps,
  filter: ListFirmwarePackagesFilter = {},
): Promise<Page<FirmwarePackageView>> {
  const { model, version, packageType, status } = filter;
  if (packageType && !['APP', 'FIRMWARE'].includes(packageType)) throw otaValidationFailed('Invalid packageType');
  if (status && !(FIRMWARE_PACKAGE_STATUSES as readonly string[]).includes(status))
    throw otaValidationFailed('Invalid status');
  const limit = normalizeLimit(filter.limit ?? null);
  const after = decodeKeysetCursor(filter.cursor ?? null);
  const rows = await deps.client.firmwarePackage.findMany({
    where: {
      ...(model ? { model } : {}),
      ...(version ? { version } : {}),
      ...(status ? { status } : {}),
      ...(packageType ? { packageType } : {}),
      ...(after ? { id: { gt: after } } : {}),
    },
    orderBy: { id: 'asc' },
    take: limit + 1,
  });
  return {
    items: await packageViews(deps.client, rows.slice(0, limit)),
    nextCursor: rows.length > limit ? encodeKeysetCursor(rows[limit - 1].id) : null,
  };
}
export async function getFirmwarePackage(deps: OtaPackageDeps, packageId: string) {
  const pkg = await deps.client.firmwarePackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw otaPackageNotFound();
  return (await packageViews(deps.client, [pkg]))[0];
}
