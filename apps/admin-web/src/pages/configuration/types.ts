/**
 * FE-09 Configuration 数据类型：镜像 admin-configuration-api.json（BE-CFG-01）。
 */

export interface ConfigurationPayloadView {
  readonly heartbeatInterval: number;
  readonly telemetryInterval: number;
  readonly cameraRefreshInterval: number;
  readonly temperatureThreshold: number;
}

export interface ConfigurationVersionView {
  readonly versionId: string;
  readonly configurationId: string;
  readonly version: number;
  readonly payload: ConfigurationPayloadView;
  readonly status: 'DRAFT' | 'PUBLISHED';
  readonly effectiveAt: string | null;
  readonly changeNote: string | null;
  readonly createdAt: string;
}

/** 派生只读上下文：从业务实体读取，只读展示，不得随配置提交。 */
export interface ConfigurationDerivedContextView {
  readonly alias: string | null;
  readonly site: string | null;
  readonly region: string | null;
  readonly subregion: string | null;
  readonly contract: { readonly contractNumber: string; readonly name: string } | null;
}

interface ScopedConfigurationVersionView extends ConfigurationVersionView {
  readonly source: 'DEVICE' | 'MODEL';
}

export interface DeviceConfigurationEditorView {
  readonly deviceId: string;
  readonly canEdit: boolean;
  readonly initial: {
    readonly source: 'ONBOARDING' | 'POLICY_DEFAULT';
    readonly payload: ConfigurationPayloadView;
  };
  readonly effective: ScopedConfigurationVersionView | null;
  readonly versions: readonly ScopedConfigurationVersionView[];
  readonly derivedContext: ConfigurationDerivedContextView;
}

export interface ConfigurationPublishResultView {
  readonly version: ConfigurationVersionView;
  readonly notifiedDeviceIds: readonly string[];
}

export interface ConfigurationDeliveryEvidenceView {
  readonly deliveryId: string;
  readonly servedAt: string;
  readonly receivedAt: string | null;
  readonly appliedAt: string | null;
}

export interface ConfigurationSyncStatusTargetView {
  readonly deviceId: string;
  readonly notificationStatus: 'PENDING' | 'PUBLISHED' | 'FAILED' | 'NOT_QUEUED';
  readonly delivery?: ConfigurationDeliveryEvidenceView;
}

export interface ConfigurationSyncStatusView {
  readonly configurationId: string;
  readonly version: number;
  readonly status: 'DRAFT' | 'PUBLISHED';
  readonly effectiveAt: string | null;
  readonly targets: readonly ConfigurationSyncStatusTargetView[];
}
