import { Button, Input } from '../../components/ui.js';
import { translate } from '../../i18n/i18n.js';
/**
 * FE-04 Onboarding 审批面板（原型“设备群管理 → 新增设备请求”区域，FE-06 嵌入 /devices/groups）。
 *
 * - 列表：状态筛选与游标分页（CursorTable）；
 * - 详情：设备资料 + 申请信息（录入来源与证书发放状态来自 BE-ONB-02；不显示私钥/Token）；
 * - 审批与重置仅对 PlatformSuperAdmin 开放，重置需要新 CSR 公钥指纹及核验说明；
 *   If-Match 并发冲突经 ErrorNotice(version-conflict) 提示刷新；提交期间按钮禁用防重复点击；
 * - 批准后按申请关联的整机 ID 跳转，兼容只返回序列号的旧接口；
 * - 页面不渲染任何 privateKey/Token 字段（契约已排除，测试快照为 0）。
 */
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { CursorTable } from '../../components/CursorTable.js';
import { classifyError, ErrorNotice } from '../../components/ErrorNotice.js';
import { Modal } from '../../components/Modal.js';
import { TimeText } from '../../components/TimeText.js';
import { isReviewable, ONBOARDING_STATUS_LABELS } from './onboarding-state.js';
import type { OnboardingRequestView, OnboardingStatus } from './types.js';
export type DetailState =
  | {
      readonly kind: 'none';
    }
  | {
      readonly kind: 'loading';
    }
  | {
      readonly kind: 'error';
      readonly error: unknown;
      readonly requestId: string;
    }
  | {
      readonly kind: 'ready';
      readonly request: OnboardingRequestView;
    };
export interface OnboardingReviewPanelProps {
  readonly activeStatus: OnboardingStatus;
  readonly onFilterStatus: (status: OnboardingStatus) => void;
  readonly list: {
    readonly rows: readonly OnboardingRequestView[] | null;
    readonly loading?: boolean;
    readonly error?: unknown;
    readonly nextCursor?: string | null;
    readonly stale?: boolean;
    readonly dataUpdatedAt?: string;
    readonly hasPrevPage?: boolean;
  };
  readonly onLoadMore: (cursor: string) => void;
  readonly onLoadPrevious?: () => void;
  readonly onRefresh: () => void;
  readonly detail: DetailState;
  readonly onSelect: (requestId: string) => void;
  readonly onCloseDetail: () => void;
  /** 仅 PlatformSuperAdmin 为 true（前端隐藏按钮不替代后端授权，BE-ONB-02 强制 onboarding:approve）。 */
  readonly canReview: boolean;
  readonly onApprove: (request: OnboardingRequestView) => Promise<OnboardingRequestView>;
  /** 控制器在成功时关闭匹配的详情并刷新列表。 */
  readonly onReject: (request: OnboardingRequestView, reason: string) => Promise<OnboardingRequestView>;
  readonly onReset: (request: OnboardingRequestView, reason: string, fingerprint: string) => Promise<void>;
  /** 批准成功后跳转设备详情。 */
  readonly onNavigate: (path: string) => void;
}
type ReviewAction = 'approve' | 'reject' | 'reset';

function assignmentPath(request: OnboardingRequestView): string {
  const params = new URLSearchParams({ serialNumber: request.serialNumber });
  if (request.deviceId) params.set('deviceId', request.deviceId);
  return `/devices/manage?${params}`;
}

const STATUS_TABS: readonly OnboardingStatus[] = ['PENDING', 'APPROVED', 'REJECTED', 'TIMED_OUT', 'RESET'];
export function OnboardingReviewPanel({
  activeStatus,
  onFilterStatus,
  list,
  onLoadMore,
  onLoadPrevious,
  onRefresh,
  detail,
  onSelect,
  onCloseDetail,
  canReview,
  onApprove,
  onReject,
  onReset,
  onNavigate,
}: OnboardingReviewPanelProps) {
  const [confirmation, setConfirmation] = useState<{ action: ReviewAction; detail: DetailState } | null>(null);
  const [actionFailure, setActionFailure] = useState<{
    action: ReviewAction;
    detail: DetailState;
    error: unknown;
  } | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [newFingerprint, setNewFingerprint] = useState('');
  const request = detail.kind === 'ready' ? detail.request : null;
  const pendingAction = confirmation?.detail === detail ? confirmation.action : null;
  const failure = actionFailure?.detail === detail ? actionFailure : null;
  const versionConflict = failure !== null && classifyError(failure.error).variant === 'version-conflict';
  const fingerprint = newFingerprint.trim().toLowerCase();
  const fingerprintValid =
    /^[0-9a-f]{64}$/.test(fingerprint) && fingerprint !== request?.publicKeyFingerprint?.toLowerCase();
  const resettable =
    request?.status === 'PENDING' ||
    request?.status === 'REJECTED' ||
    (request?.status === 'RESET' && request.resetAwaitingSubmission === true);
  const runAction = async (action: ReviewAction, reason: string) => {
    // 防重复点击：在途请求直接忽略（后端 If-Match 兜底）
    if (inFlight.current || request === null || !canReview || versionConflict) return;
    const allowed = action === 'reset' ? resettable && fingerprintValid : isReviewable(request.status);
    if (!allowed) return;
    inFlight.current = true;
    setBusy(true);
    setConfirmation(null);
    setActionFailure(null);
    try {
      if (action === 'approve') {
        const approved = await onApprove(request);
        onNavigate(assignmentPath(approved));
      } else if (action === 'reject') {
        await onReject(request, reason);
      } else {
        await onReset(request, reason, fingerprint);
      }
    } catch (err) {
      setActionFailure({ action, detail, error: err });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="onboarding-review" data-testid="onboarding-review">
      <div className="status-tabs" role="tablist" aria-label={translate('page.8a6d566d7686')}>
        {STATUS_TABS.map((status) => (
          <Button
            key={status}
            type="button"
            role="tab"
            aria-selected={status === activeStatus}
            data-testid={`tab-${status}`}
            onClick={() => onFilterStatus(status)}
          >
            {ONBOARDING_STATUS_LABELS[status]}
          </Button>
        ))}
      </div>

      <CursorTable
        ariaLabel={translate('page.ac8962435f91')}
        columns={[
          { key: 'serialNumber', header: translate('device.hardwareId'), render: (r) => r.serialNumber },
          { key: 'model', header: translate('page.0132ce7298ec'), render: (r) => r.model },
          { key: 'manufacturer', header: translate('page.0c131e3964eb'), render: (r) => r.manufacturer },
          {
            key: 'createdAt',
            header: translate('page.2c346345746e'),
            render: (r) => <TimeText iso={r.createdAt} />,
          },
          {
            key: 'status',
            header: translate('page.62e951a692ff'),
            render: (r) => <span data-testid={`status-${r.requestId}`}>{ONBOARDING_STATUS_LABELS[r.status]}</span>,
          },
          {
            key: 'actions',
            header: translate('page.f3ea6d345e2a'),
            render: (r) => (
              <Button type="button" data-testid={`detail-${r.requestId}`} onClick={() => onSelect(r.requestId)}>
                {translate('page.b6e664d7362f')}
              </Button>
            ),
          },
        ]}
        rows={list.rows === null ? null : [...list.rows]}
        rowKey={(r) => r.requestId}
        {...(list.loading !== undefined ? { loading: list.loading } : {})}
        {...(list.error !== undefined ? { error: list.error } : {})}
        {...(list.nextCursor !== undefined ? { nextCursor: list.nextCursor } : {})}
        {...(list.stale !== undefined ? { stale: list.stale } : {})}
        {...(list.dataUpdatedAt !== undefined ? { dataUpdatedAt: list.dataUpdatedAt } : {})}
        {...(list.hasPrevPage !== undefined ? { hasPrevPage: list.hasPrevPage } : {})}
        onNextPage={onLoadMore}
        {...(onLoadPrevious !== undefined ? { onPrevPage: onLoadPrevious } : {})}
        onRefresh={onRefresh}
        emptyText={translate('page.d7aaf21534d7')}
      />

      <Modal
        open={detail.kind !== 'none'}
        title={translate('page.647fd881044d')}
        testid="onboarding-detail-modal"
        onClose={onCloseDetail}
      >
        {detail.kind === 'loading' ? (
          <div role="status" data-testid="detail-loading">
            {translate('page.300ee3dee4dc')}
          </div>
        ) : null}
        {detail.kind === 'error' ? (
          <>
            <ErrorNotice error={detail.error} />
            <div className="dialog-actions">
              <Button type="button" onClick={() => onSelect(detail.requestId)}>
                {translate('onboarding.detail.retry')}
              </Button>
            </div>
          </>
        ) : null}
        {request !== null ? (
          <div className="request-detail" data-testid="request-detail">
            <h4>{translate('page.1075726d7859')}</h4>
            <dl>
              <dt>{translate('device.hardwareId')}</dt>
              <dd>{request.serialNumber}</dd>
              <dt>{translate('page.0132ce7298ec')}</dt>
              <dd>{request.model}</dd>
              <dt>{translate('page.ebc803567778')}</dt>
              <dd>{request.hardwareVersion}</dd>
              <dt>{translate('page.0c131e3964eb')}</dt>
              <dd>{request.manufacturer}</dd>
              <dt>{translate('page.8579e19406d9')}</dt>
              <dd>{request.manufactureDate}</dd>
            </dl>
            <h4>{translate('page.0822b2ec02ac')}</h4>
            <dl>
              <dt>{translate('page.e85ad6ea52fd')}</dt>
              <dd>
                <TimeText iso={request.createdAt} />
              </dd>
              <dt>{translate('page.09dd3737f0c0')}</dt>
              <dd data-testid="detail-submitted-by">{request.submittedBy}</dd>
              {request.boardReuse ? (
                <>
                  <dt>{translate('boardReuse.sourceDevice')}</dt>
                  <dd>{request.boardReuse.sourceDeviceId}</dd>
                  {request.boardReuse.productionRecord ? (
                    <>
                      <dt>{translate('boardReuse.production')}</dt>
                      <dd>{request.boardReuse.productionRecord}</dd>
                    </>
                  ) : null}
                </>
              ) : null}
              {request.publicKeyFingerprint ? (
                <>
                  <dt>{translate('page.d35c11f5fa20')}</dt>
                  <dd data-testid="detail-csr-fingerprint">{request.publicKeyFingerprint}</dd>
                </>
              ) : null}
              <dt>{translate('page.fe8993b21fdb')}</dt>
              <dd data-testid="detail-certificate-status">{request.certificateProvisioningStatus}</dd>
              <dt>{translate('page.62e951a692ff')}</dt>
              <dd data-testid="detail-status">
                {ONBOARDING_STATUS_LABELS[request.status]}
                {request.resetAwaitingSubmission ? ` · ${translate('onboarding.reset.awaitingSubmission')}` : null}
              </dd>
              {request.rejectReason !== null ? (
                <>
                  <dt>
                    {request.status === 'TIMED_OUT' ? translate('page.ad7273034ec1') : translate('page.30cf083a31c8')}
                  </dt>
                  <dd data-testid="detail-reject-reason">{request.rejectReason}</dd>
                </>
              ) : null}
              {request.reviewedBy !== null ? (
                <>
                  <dt>{translate('page.9b446de32478')}</dt>
                  <dd>{request.reviewedBy}</dd>
                </>
              ) : null}
              {request.reviewedAt !== null ? (
                <>
                  <dt>{translate('page.8df1c00436b1')}</dt>
                  <dd>
                    <TimeText iso={request.reviewedAt} />
                  </dd>
                </>
              ) : null}
            </dl>

            {failure !== null ? (
              <ErrorNotice error={failure.error} onRefresh={() => onSelect(request.requestId)} />
            ) : null}

            {canReview && request.status === 'APPROVED' ? (
              <Button
                type="button"
                data-testid="onboarding-business-assignment"
                onClick={() => onNavigate(assignmentPath(request))}
              >
                {translate('siteFlow.businessAssignment')}
              </Button>
            ) : null}
            {canReview && resettable ? (
              <div className="dialog-actions">
                {isReviewable(request.status) ? (
                  <>
                    <Button
                      type="button"
                      className="primary-button"
                      data-testid="approve-button"
                      disabled={busy || versionConflict}
                      onClick={() => setConfirmation({ action: 'approve', detail })}
                    >
                      {translate('page.62e26d21413f')}
                    </Button>
                    <Button
                      type="button"
                      className="danger-button"
                      data-testid="reject-button"
                      disabled={busy || versionConflict}
                      onClick={() => setConfirmation({ action: 'reject', detail })}
                    >
                      {translate(failure?.action === 'reject' ? 'onboarding.reject.retry' : 'page.03e210a66d07')}
                    </Button>
                  </>
                ) : null}
                <Button
                  type="button"
                  className="danger-button"
                  data-testid="reset-onboarding-button"
                  disabled={busy || versionConflict}
                  onClick={() => {
                    setNewFingerprint('');
                    setConfirmation({ action: 'reset', detail });
                  }}
                >
                  {translate('onboarding.reset.action')}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={pendingAction === 'approve'}
        title={translate('page.2208b8361b84')}
        {...(request !== null
          ? {
              description: translate('page.8783a79f7155') + request.serialNumber,
            }
          : {})}
        confirmText={translate('page.14399a781b56')}
        onConfirm={() => void runAction('approve', '')}
        onCancel={() => setConfirmation(null)}
      />
      <ConfirmDialog
        open={pendingAction === 'reject'}
        title={translate('page.01c92b795c11')}
        danger
        requireReason
        reasonLabel={translate('page.30cf083a31c8')}
        confirmText={translate('page.a25b138fcd8a')}
        onConfirm={(reason) => void runAction('reject', reason)}
        onCancel={() => setConfirmation(null)}
      />
      <ConfirmDialog
        open={pendingAction === 'reset'}
        title={translate('onboarding.reset.action')}
        description={translate('onboarding.reset.description', { serial: request?.serialNumber ?? '' })}
        danger
        requireReason
        reasonLabel={translate('onboarding.reset.reason')}
        confirmText={translate('onboarding.reset.confirm')}
        confirmDisabled={!fingerprintValid}
        onConfirm={(reason) => void runAction('reset', reason)}
        onCancel={() => setConfirmation(null)}
      >
        <div className="dialog-field">
          <label htmlFor="onboarding-reset-fingerprint">{translate('onboarding.reset.fingerprint')}</label>
          <Input
            id="onboarding-reset-fingerprint"
            value={newFingerprint}
            onChange={(event) => setNewFingerprint(event.target.value)}
            aria-describedby="onboarding-reset-fingerprint-hint"
            autoComplete="off"
            spellCheck={false}
            required
          />
          <p id="onboarding-reset-fingerprint-hint" className="field-hint">
            {translate(
              fingerprint && !fingerprintValid
                ? 'onboarding.reset.invalidFingerprint'
                : 'onboarding.reset.fingerprintHint',
            )}
          </p>
        </div>
      </ConfirmDialog>
    </section>
  );
}
