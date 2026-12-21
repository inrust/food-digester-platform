/** DEC-022@3.0.0 APK 直接校验和历史发布记录兼容策略。 */
export type OtaSignaturePolicyStatus = 'provisional' | 'frozen';

export type OtaSignaturePayloadField =
  | 'format'
  | 'id'
  | 'environment'
  | 'keyId'
  | 'model'
  | 'packageType'
  | 'applicationId'
  | 'version'
  | 'versionCode'
  | 'sizeBytes'
  | 'sha256'
  | 'certificateSha256';

export interface OtaPackageSignaturePolicy {
  readonly policyVersion: string;
  readonly status: OtaSignaturePolicyStatus;
  readonly directUpload: {
    readonly registrationRequired: false;
    readonly signatureSource: 'ANDROID_APK';
    readonly metadataSource: 'ANDROID_MANIFEST';
    readonly requireVerifiedSession: true;
    readonly debuggableEnvironment: 'test';
  };
  readonly verification: {
    /** 服务端验签强制，锁定为 true。 */
    readonly serverSide: true;
    /** 验签失败一律拒绝（失败关闭），锁定为 true。 */
    readonly failClosed: true;
    readonly consumers: readonly string[];
    readonly note: string;
  };
  readonly payload: {
    /** 签名覆盖的规范载荷字段与顺序（锁定）。 */
    readonly fields: readonly OtaSignaturePayloadField[];
    readonly consumers: readonly string[];
    readonly note: string;
  };
  readonly signature: {
    readonly algorithm: string;
    readonly trustRoot: string;
    readonly encoding: string;
    readonly consumers: readonly string[];
    readonly note: string;
  };
  readonly trust: {
    readonly rootDistribution: 'out-of-band';
    /** 禁止从上传请求/包内元数据获取信任根，锁定为 false。 */
    readonly embeddedTrustRootAllowed: false;
    readonly consumers: readonly string[];
    readonly note: string;
  };
  readonly pendingParameters: readonly string[];
  readonly frozenUpgradePath: string;
}

/**
 * DEC-022 历史登记包冻结值：项目 RSA-2048 + RSASSA PKCS#1 v1.5 SHA-256 + base64。
 */
export const OTA_PACKAGE_SIGNATURE_POLICY: OtaPackageSignaturePolicy = {
  policyVersion: '3.0.0',
  status: 'frozen',
  directUpload: {
    registrationRequired: false,
    signatureSource: 'ANDROID_APK',
    metadataSource: 'ANDROID_MANIFEST',
    requireVerifiedSession: true,
    debuggableEnvironment: 'test',
  },
  verification: {
    serverSide: true,
    failClosed: true,
    consumers: ['BE-OTA-01'],
    note: '直传包核验不可变对象、大小、摘要、APK 签名和清单，发布时复核入库会话。历史登记包继续验签和检查撤销状态。',
  },
  payload: {
    fields: [
      'format',
      'id',
      'environment',
      'keyId',
      'model',
      'packageType',
      'applicationId',
      'version',
      'versionCode',
      'sizeBytes',
      'sha256',
      'certificateSha256',
    ],
    consumers: ['BE-OTA-01'],
    note: 'FDP-OTA-APP-v2。按字段顺序将类型化值编码为 UTF-8 的紧凑 JSON 数组，类型固定 APP，两个摘要均用小写十六进制。',
  },
  signature: {
    algorithm: 'RSASSA_PKCS1_V1_5_SHA_256',
    trustRoot: 'PROJECT_RSA_PUBLIC_KEY',
    encoding: 'base64',
    consumers: ['BE-OTA-01'],
    note: '独立发布作业使用 RSA-2048 PKCS#1 v1.5 SHA-256，Base64 编码。平台只持有受信任公钥。',
  },
  trust: {
    rootDistribution: 'out-of-band',
    embeddedTrustRootAllowed: false,
    consumers: ['BE-OTA-01'],
    note: '部署配置绑定环境、密钥编号、型号、应用包名及 Android 签名证书摘要。上传请求无权指定信任材料。',
  },
  pendingParameters: [],
  frozenUpgradePath: '载荷或密钥策略变更必须提升 DEC-022 和本策略版本并同步回归。',
} as const;

/** 签名算法标识。 */
export function getOtaSignatureAlgorithm(): string {
  return OTA_PACKAGE_SIGNATURE_POLICY.signature.algorithm;
}

/** 冻结的信任根类型（项目公钥从受控配置读取）。 */
export function getOtaSignatureTrustRoot(): string {
  return OTA_PACKAGE_SIGNATURE_POLICY.signature.trustRoot;
}

/** 冻结的签名编码。 */
export function getOtaSignatureEncoding(): string {
  return OTA_PACKAGE_SIGNATURE_POLICY.signature.encoding;
}

/** 签名覆盖的规范载荷字段与顺序（锁定规则），供验签构造载荷。 */
export function getOtaSignaturePayloadFields(): readonly OtaSignaturePayloadField[] {
  return OTA_PACKAGE_SIGNATURE_POLICY.payload.fields;
}

/** 服务端验签是否强制：恒为 true（锁定规则）。 */
export function isServerSideSignatureVerificationRequired(): boolean {
  return OTA_PACKAGE_SIGNATURE_POLICY.verification.serverSide;
}

/** 验签是否失败关闭：恒为 true（锁定规则）。 */
export function isSignatureVerificationFailClosed(): boolean {
  return OTA_PACKAGE_SIGNATURE_POLICY.verification.failClosed;
}

/** 是否允许内嵌信任根：恒为 false（锁定规则，信任根带外分发）。 */
export function isEmbeddedTrustRootAllowed(): boolean {
  return OTA_PACKAGE_SIGNATURE_POLICY.trust.embeddedTrustRootAllowed;
}

/** 策略当前状态；当前为 DEC-022@3.0.0 frozen，若登记异常回退则消费方必须失败关闭。 */
export function getOtaSignaturePolicyStatus(): OtaSignaturePolicyStatus {
  return OTA_PACKAGE_SIGNATURE_POLICY.status;
}
