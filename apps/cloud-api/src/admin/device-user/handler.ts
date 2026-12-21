/**
 * BE-DUSR-01 Device User 管理 API Handler（框架无关）。
 *
 * 接线：AUTH-01 withAuthorization（device-user:write = PlatformSuperAdmin/CustomerAdmin
 * （DEC-012 矩阵：Operator 无 device-user 权限；CustomerAdmin 租户强制）；
 * device-user:read = SuperAdmin/Auditor/CustomerAdmin/CustomerViewer + Customer 租户隔离）→ Service。
 * CP-08: GET 列表/详情，按设备 PATCH 密码。旧管理动作只保留鉴权及拒绝响应。
 * 响应契约对齐 CT-05：data + meta{requestId,timestamp}；错误 {error{code,message,requestId}}。
 */
import { AuthError, hasPermission, withAuthorization } from '@fdp/auth';
import type { ActorContext } from '@fdp/auth';
import { mapDbErrorToHttp } from '@fdp/database';
import type { AdminHttpRequest, AdminHttpResponse } from '../onboarding/handler.js';
import { AdminDeviceUserError, deviceUserConflict, deviceUserValidationFailed } from './errors.js';
import { VerifierError } from './verifier.js';
import { getDeviceUser, listDeviceUsers, updateDeviceUser } from './service.js';
import type { DeviceUserDeps } from './service.js';
import { parseStrictObject } from '../shared/strict-object.js';

export type AdminDeviceUserHandlerDeps = DeviceUserDeps;

export interface AdminDeviceUserHandlers {
  create(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  list(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  detail(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  update(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  disable(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  assign(req: AdminHttpRequest): Promise<AdminHttpResponse>;
  revoke(req: AdminHttpRequest): Promise<AdminHttpResponse>;
}

const SENSITIVE_LEAK_PATTERN = /(stack|sql|select |insert |update |delete from|aws|arn:aws|access ?key|secret)/i;

function headerOf(req: AdminHttpRequest, name: string): string | undefined {
  return req.headers[name] ?? req.headers[name.toLowerCase()];
}

function parseIfMatch(value: string | undefined): number {
  if (value === undefined || value === '') {
    throw deviceUserValidationFailed('The If-Match header is required for this operation');
  }
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) {
    throw deviceUserValidationFailed('The If-Match header must be a positive integer version');
  }
  return version;
}

function requireUserId(req: AdminHttpRequest): string {
  const deviceUserId = req.params?.deviceUserId;
  if (!deviceUserId) throw deviceUserValidationFailed('deviceUserId path parameter is required');
  return deviceUserId;
}

function bodyOf(req: AdminHttpRequest, allowedKeys: readonly string[]): Record<string, unknown> {
  return parseStrictObject(req.body ?? {}, allowedKeys, deviceUserValidationFailed);
}

function requireReason(body: Record<string, unknown>): string {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 500) throw deviceUserValidationFailed('The reason must be 1 to 500 characters');
  return reason;
}

function toErrorResponse(err: unknown, req: AdminHttpRequest): AdminHttpResponse {
  if (err instanceof AuthError || err instanceof AdminDeviceUserError || err instanceof VerifierError) {
    const message = SENSITIVE_LEAK_PATTERN.test(err.message) ? 'The request failed' : err.message;
    return { status: err.httpStatus, body: { error: { code: err.code, message, requestId: req.requestId } } };
  }
  const mapped = mapDbErrorToHttp(err);
  if (mapped.status !== 500) {
    return {
      status: mapped.status,
      body: { error: { code: mapped.code, message: 'The request failed validation', requestId: req.requestId } },
    };
  }
  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: req.requestId } },
  };
}

export function createAdminDeviceUserHandlers(deps: AdminDeviceUserHandlerDeps): AdminDeviceUserHandlers {
  const now = deps.now ?? (() => new Date());
  const meta = (req: AdminHttpRequest) => ({ requestId: req.requestId, timestamp: now().toISOString() });
  const actorOf = (req: AdminHttpRequest) => req.actor as ActorContext;
  const deviceScopeOf = (req: AdminHttpRequest) => {
    const id = req.query?.scopeDeviceId;
    if (id === undefined) return {};
    if (!id.trim() || id.includes(',')) throw deviceUserValidationFailed('Invalid device user scope');
    return { deviceId: id };
  };
  const retiredAction = (keys: readonly string[]) =>
    withAuthorization<AdminHttpRequest, AdminHttpResponse>({ permission: 'device-user:write' }, async (req) => {
      bodyOf(req, keys);
      throw deviceUserConflict('Device accounts are provisioned and bound automatically');
    });

  const list = withAuthorization<AdminHttpRequest, AdminHttpResponse>(
    { permission: 'device-user:read' },
    async (req) => {
      const q = req.query ?? {};
      const { deviceId: scopeDeviceId } = deviceScopeOf(req);
      const eligible = q.eligible === 'true';
      if (q.eligible !== undefined && (!scopeDeviceId || !['true', 'false'].includes(q.eligible))) {
        throw deviceUserValidationFailed('Eligibility requires a device scope');
      }
      if (eligible && !actorOf(req).roles.some((role) => hasPermission(role, 'device-user:write'))) {
        throw new AuthError('FORBIDDEN');
      }
      const items = await listDeviceUsers(deps, actorOf(req), {
        ...(scopeDeviceId !== undefined ? { scopeDeviceId, eligible } : {}),
        ...(q.customerId !== undefined ? { customerId: q.customerId } : {}),
        ...(q.region !== undefined ? { region: q.region } : {}),
        ...(q.subregion !== undefined ? { subregion: q.subregion } : {}),
        ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}),
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.keyword !== undefined ? { keyword: q.keyword } : {}),
      });
      return { status: 200, body: { data: items, meta: meta(req) } };
    },
  );

  const detail = withAuthorization<AdminHttpRequest, AdminHttpResponse>(
    { permission: 'device-user:read' },
    async (req) => {
      const view = await getDeviceUser(deps, actorOf(req), requireUserId(req), deviceScopeOf(req).deviceId);
      return { status: 200, body: { data: view, meta: meta(req) } };
    },
  );

  const update = withAuthorization<AdminHttpRequest, AdminHttpResponse>(
    { permission: 'device-user:write' },
    async (req) => {
      const body = bodyOf(req, ['password', 'reason']);
      const { deviceId } = deviceScopeOf(req);
      if (!deviceId) throw deviceUserValidationFailed('scopeDeviceId is required');
      if (typeof body.password !== 'string') throw deviceUserValidationFailed('password is required');
      const view = await updateDeviceUser(deps, actorOf(req), {
        deviceId,
        deviceUserId: requireUserId(req),
        password: body.password,
        ifMatchVersion: parseIfMatch(headerOf(req, 'If-Match')),
        reason: requireReason(body),
      });
      return { status: 200, body: { data: view, meta: meta(req) } };
    },
  );

  const wrap =
    (fn: (req: AdminHttpRequest) => Promise<AdminHttpResponse>) =>
    async (req: AdminHttpRequest): Promise<AdminHttpResponse> => {
      try {
        return await fn(req);
      } catch (err) {
        return toErrorResponse(err, req);
      }
    };

  return {
    create: wrap(retiredAction(['customerId', 'username', 'displayName', 'password', 'reason'])),
    list: wrap(list),
    detail: wrap(detail),
    update: wrap(update),
    disable: wrap(retiredAction(['reason'])),
    assign: wrap(retiredAction(['deviceIds', 'reason'])),
    revoke: wrap(retiredAction(['deviceIds', 'reason'])),
  };
}
