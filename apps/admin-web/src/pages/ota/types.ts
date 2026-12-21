/**
 * FE-13 OTA 数据类型：镜像 admin-ota-package-api.json（BE-OTA-01）与
 * admin-ota-campaign-api.json（BE-OTA-02）。
 */

// ---------- Firmware Package（BE-OTA-01） ----------

export type FirmwarePackageType = 'APP' | 'FIRMWARE';

/** 保留历史 UPLOADED。新包入库即 VERIFIED，发布还需通过授权检查。 */
export type FirmwarePackageStatus = 'UPLOADED' | 'VERIFIED' | 'RETIRED';

export interface FirmwareUploadSessionCreate {
  model: string;
  sizeBytes: number;
  sha256: string;
  requestId: string;
}
export interface UploadProgress {
  applicationId?: string | null;
  version?: string | null;
  versionCode?: number | null;
  debuggable?: boolean;
  sessionId: string;
  status: 'WAITING' | 'VERIFYING' | 'FAILED' | 'EXPIRED' | 'SUCCEEDED';
  packageId: string | null;
  model: string;
  sizeBytes: number;
  sha256: string;
  failure: string | null;
  expiresAt: string;
}
export interface AppUploadList {
  models: string[];
  sessions: UploadProgress[];
}
export interface FirmwareUploadSessionView extends UploadProgress {
  applicationId: string | null;
  version: string | null;
  versionCode: number | null;
  uploadUrl: string | null;
}

export interface FirmwarePackageView {
  readonly publishable: boolean;
  readonly debuggable?: boolean;
  readonly applicationId: string | null;
  readonly versionCode: number | null;
  readonly packageId: string;
  readonly model: string;
  readonly version: string;
  readonly packageType: FirmwarePackageType;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly status: FirmwarePackageStatus;
  readonly objectKey: string;
  /** 身份上下文取得（不信任客户端声明）。 */
  readonly uploadedBy: string;
  readonly createdAt: string;
}

// ---------- OTA Campaign（BE-OTA-02） ----------

/** Campaign 状态机：创建即 RUNNING；最终全量已审批且全部 target SUCCEEDED 后才 COMPLETED。 */
export type OtaCampaignStatus = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';

/** Target 状态机（DB-01 封闭集合）。 */
export type OtaTargetStatus =
  'PENDING' | 'NOTIFIED' | 'DOWNLOADING' | 'INSTALLING' | 'SUCCEEDED' | 'FAILED' | 'ROLLED_BACK' | 'CANCELLED';

export interface OtaCampaignView {
  readonly campaignId: string;
  readonly name: string;
  readonly packageId: string;
  readonly targetModel: string;
  /** 创建为 CANARY；通过最终全量审批后切换为 BATCH。 */
  readonly strategy: 'CANARY' | 'BATCH';
  readonly status: OtaCampaignStatus;
  readonly createdBy: string;
  readonly finalRolloutApprovedAt: string | null;
  readonly finalRolloutApprovedBy: string | null;
  readonly finalRolloutEligibleCount: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OtaTargetCounts {
  readonly total: number;
  readonly PENDING: number;
  readonly NOTIFIED: number;
  readonly DOWNLOADING: number;
  readonly INSTALLING: number;
  readonly SUCCEEDED: number;
  readonly FAILED: number;
  readonly ROLLED_BACK: number;
  readonly CANCELLED: number;
}

export interface OtaCampaignDetailView extends OtaCampaignView {
  readonly targetCounts: OtaTargetCounts;
}

export interface OtaTargetView {
  readonly targetId: string;
  readonly campaignId: string;
  readonly deviceId: string;
  /** 1 = 灰度批次。 */
  readonly batchNo: number;
  readonly status: OtaTargetStatus;
  /** 设备回报的结构化失败码；仅 FAILED 非空。 */
  readonly failureCode: string | null;
  /** 经服务端脱敏、最长 500 字符的失败原因；仅 FAILED 可能非空。 */
  readonly failureReason: string | null;
  readonly scheduledTime: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OtaBatchExpandResult {
  readonly campaignId: string;
  readonly batchNo: number;
  readonly addedCount: number;
  /** 已在 Campaign 中幂等跳过的设备数。 */
  readonly skippedExistingCount: number;
  readonly addedTargets: readonly OtaTargetView[];
  readonly finalRolloutApproved: boolean;
  readonly approvedBy: string | null;
}

export interface OtaRetryResult {
  readonly campaignId: string;
  readonly retriedCount: number;
  readonly retriedTargetIds: readonly string[];
}

// ---------- 页面通用 ----------

export interface OtaListState<T> {
  readonly rows: readonly T[] | null;
  readonly loading?: boolean;
  readonly error?: unknown;
  readonly nextCursor?: string | null;
}
