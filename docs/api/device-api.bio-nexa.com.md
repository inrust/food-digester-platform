# `device-api.bio-nexa.com` API

版本基线：2026-10-01。Base URL：`https://device-api.bio-nexa.com`。

该入口供完成接入后的设备使用。通信设计原始六接口中，证书、同步和退役确认 4 个接口位于本域名；另外，当前生产路由已加入 OTA 下载授权和 Media 上传会话，共 6 个操作。Onboarding 的 2 个接口位于 `onboard-api.bio-nexa.com`。

设备持续上报 Heartbeat、Telemetry、ESG Report、Alarm 等数据，以及接收命令、OTA 和通知，使用 MQTT。完整 Topic、字段、报文示例与联调要求见 [设备 MQTT 联调说明](./iot.bio-nexa.com.md)。

[2026-10-22 真实 CSR 与双通道轮换实测](../audit/2026-10-22-csr-lifecycle-live-test.md) 已用项目 CA 签发的软件隔离设备证书验证本域名的 `POST /api/v1/device/sync`、`POST /api/v1/device/certificate/rotate`：未分配设备 Sync 成功；MQTT→REST 和 REST→MQTT 两种顺序均在双通道完成后确认新证并撤销旧证，旧证 REST 返回 401，后续 AWS IoT 停用及 MQTT 拒绝已核对。此结论不覆盖带客户/License/配置/用户的完整快照、其他四个操作、24 小时超时回退、真实固件或生产验收。

上一轮 [完整 REST Sync 实测](../audit/2026-10-22-rest-sync-live-test.md) 的运行状态大小写契约失败保留；后续 [修复部署与隔离复测](../audit/2026-10-22-rest-sync-status-fix-live-test.md) 已通过 161/161 项检查，15 次成功 Sync 全部符合原响应 Schema，九次业务快照与云端一致。新 Heartbeat 写入 `Active`，历史 `ACTIVE` 读取时映射为 `Active`，恢复规范存储后的 ETag 一致；测试资源已清理。以下 REST 枚举不变，MQTT 仍使用其大写枚举。软件设备仅声明 License `RECEIVED`，生命周期达到 `Licensed`；独立 HMAC 验签、`VERIFIED → Active` 和真实固件仍未验证。

## 认证、请求与错误

- API Gateway Regional 自定义域名启用 mTLS。客户端在 TLS 握手中提供设备 X.509 证书。
- 网关 CA 链验证之后，应用仍按证书 PEM 的 SHA-256 指纹查询 `device_certificates`，验证登记状态、有效期、Device 归属和生命周期。
- 认证身份就是设备；客户端不得通过 Header 或 JSON 自报 `deviceId` 替代证书身份。
- 大多数接口要求证书 `ACTIVE`。Retired 且退役确认待处理的设备只允许调用 Sync 和 Deactivate；其他设备接口拒绝。
- JSON 请求是封闭对象；未知字段返回 `400 VALIDATION_FAILED`。
- UTC 时间戳格式为 `YYYY-MM-DDTHH:mm:ss[.SSS]Z`，日期格式为 `YYYY-MM-DD`。
- 默认 API Gateway `execute-api` Endpoint 应关闭；客户端只使用本自定义域名。

常规 JSON 错误体：

```json
{
  "error": {
    "code": "UNAUTHENTICATED",
    "message": "The request failed",
    "requestId": "api-gateway-request-id"
  }
}
```

稳定错误码集合包括 `VALIDATION_FAILED`、`UNAUTHENTICATED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`DEVICE_STATE_NOT_ALLOWED` 和 `INTERNAL_ERROR`。服务端不会向设备暴露 SQL、堆栈、AWS ARN、密钥或内部错误。

示例 `curl` 只说明 TLS 调用形式；证书、私钥和 CA 路径必须来自安全设备存储：

```bash
curl --cert device-cert.pem --key device-private-key.pem \
  --cacert server-ca.pem https://device-api.bio-nexa.com/api/v1/device/certificate/status
```

## 接口总览

| Method | Path | 成功状态 | operationId |
|---|---|---:|---|
| GET | `/api/v1/device/certificate/status` | 200 | `getCertificateStatus` |
| POST | `/api/v1/device/certificate/rotate` | 200 | `rotateCertificate` |
| POST | `/api/v1/device/sync` | 200 | `syncDevice` |
| POST | `/api/v1/device/deactivate` | 200 | `confirmDeactivation` |
| GET | `/api/v1/device/ota/targets/{targetId}/download?token=...` | 307 | `redeemOtaDownloadGrant` |
| POST | `/api/v1/device/media/upload-sessions` | 201 | `createMediaUploadSession` |

## GET `/api/v1/device/certificate/status`

返回当前 mTLS 身份证书的状态，不返回 PEM 或私钥。建议每日调用。

```json
{
  "certificateId": "CERT002",
  "status": "ACTIVE",
  "expiryDate": "2028-01-01",
  "daysRemaining": 365,
  "mqttVerifiedAt": "2026-10-01T03:00:00Z",
  "restVerifiedAt": "2026-10-01T03:00:10Z",
  "rotationDeadlineAt": null,
  "rotationConfirmedAt": null
}
```

| 字段 | 约束 |
|---|---|
| `certificateId` | 当前 mTLS 身份对应证书 ID |
| `status` | `ACTIVE`、`EXPIRING`、`EXPIRED`、`REVOKED` |
| `expiryDate` | UTC `YYYY-MM-DD` |
| `daysRemaining` | 非负 UTC 整日差；过期或撤销时为 0 |
| `mqttVerifiedAt` / `restVerifiedAt` | 当前证书首次合法 Heartbeat / 成功 Sync 的服务器验证时间；未知为 `null` |
| `rotationDeadlineAt` | 新轮换证书双通道确认截止时间；普通证书为 `null` |
| `rotationConfirmedAt` | 双通道确认提交时间；未完成为 `null` |

`EXPIRING` 阈值由部署参数控制，默认 30 天。响应状态：`200`、`401 UNAUTHENTICATED`、`403 FORBIDDEN`、`500 INTERNAL_ERROR`。

## POST `/api/v1/device/certificate/rotate`

以当前 Active 证书申请替换证书。设备收到管理员轮换通知或接近到期时调用。

请求：

```json
{
  "currentCertificateId": "CERT001",
  "csrPem": "-----BEGIN CERTIFICATE REQUEST-----\n...\n-----END CERTIFICATE REQUEST-----"
}
```

`currentCertificateId` 必须等于当前 mTLS 身份证书 ID。设备先在本地安全存储生成新的 RSA 2048 位或更强密钥并提交签名有效的 PKCS#10 `csrPem`（最多 8192 字符，RSA-SHA256/384/512）。私钥始终留在设备。拒绝与当前证书相同的公钥；跨设备复用公钥返回 `409 CONFLICT`。未知字段或缺失 CSR 返回 `400 VALIDATION_FAILED`。

成功响应：

```json
{
  "certificateId": "CERT002",
  "certificatePem": "-----BEGIN CERTIFICATE-----...",
  "certificateChain": "-----BEGIN CERTIFICATE-----\n<issuing CA and remaining chain>\n-----END CERTIFICATE-----",
  "effectiveDate": "2027-01-01",
  "expiryDate": "2028-01-01"
}
```

响应只包含公开证书，不返回私钥。`certificateChain` 顺序为签发 CA → 上级 CA → 根 CA，不含叶证书。证书 CN/SAN 由服务端绑定 `deviceId`。设备核对新证书公钥与本地新私钥匹配，保存完整链，再用同一张新叶证书执行：

1. 连接 AWS IoT（设置正确 SNI）并发布合法 Heartbeat。
2. 向本 REST 域名调用 `POST /api/v1/device/sync` 并成功取得快照。

两项可任意顺序到达。新旧证书在原证书各自有效期内并行，新证书从签发记录创建时起最多有 24 小时确认窗口；截止时间可用新证调用证书状态接口查询。仅一项成功不会撤销旧证。两项服务器验证完成且在截止前，事务撤销旧证、完成管理员轮换请求并登记 AWS `INACTIVE` 意图；Sweeper 持续重试 AWS 停用，状态摘要显示确认时间。数据库撤销立即阻止旧证的应用请求，AWS 停用存在异步延迟。

恰好到达截止时间时，未确认的新证即在 REST 和 MQTT 应用认证层被拒绝；Sweeper 撤销新证并重试 AWS 停用，旧证保留原状态与原有效期。设备应保留旧密钥直到确认成功；超时后用旧证及另一份新 CSR 重试，旧证本已过期或被撤销时需运维恢复。

相同 CSR 在尚未交付的请求中可恢复一次性公开证书包；交付结果不确定时撤销替换证并有界重签。已提交交付且双通道未完成时，重复 Rotate 返回 `409 CONFLICT`，不同 CSR 也不能覆盖进行中的轮换。服务端提交响应代表完成序列化和状态提交，无法证明客户端已收到网络响应；丢失已提交响应需运维恢复。未知、不确定或过期包不重新下载。
响应状态：`200`、`400 VALIDATION_FAILED`、`401 UNAUTHENTICATED`、`403 FORBIDDEN`、`409 CONFLICT`、`500 INTERNAL_ERROR`。

## POST `/api/v1/device/sync`

返回 Assignment、Device、License、Device Users、Configuration 和 Operational Status 的完整事实快照。成功响应完成序列化后，服务器按当前 mTLS 证书记录 `restVerifiedAt`；认证、参数校验或快照构建失败不记录。该时间证明服务器成功处理此证书请求，不是设备收包 ACK。若新证已有 MQTT 验证且仍在轮换窗口内，本次 Sync 同时触发轮换确认。V1 不做增量裁剪，不返回 `304`；`lastSyncTime` 回显设备上次成功取得的快照时点，并用于确认此前已交付的设备用户版本，不代表设备已经应用内容。

请求体可省略。普通请求使用 `lastSyncTime`，旧客户端的可选 `licenseConfirmation` 保留结构兼容。

```json
{
  "lastSyncTime": "2026-08-01T10:00:00Z"
}
```

首次同步也可使用 `{ "lastSyncTime": null }`。受控配置交付的候选客户端可按 Schema 提供 `configurationProtocol` 和 `configurationReceipt`，详见 [D/T11 配置交付](../dev/CMP-T11-上位机配置交付.md)。设备身份、客户和站点均由服务器确认。

**CP-11 客户类型（本地契约 0.22.0，目标环境与实机待验）**

目标环境支持后，需要显示购买或租赁信息的上位机在每次 Sync 请求中声明 `customerTypeVersion` 为整数 `1`。该能力可独立使用，也可与热线一起请求。首次同步示例如下。

```json
{ "lastSyncTime": null, "customerTypeVersion": 1, "serviceHotlineVersion": 1 }
```

| 顶层字段 | “关于”页和缓存处理 |
| --- | --- |
| `"customerType": "Purchased"` | 本台设备在当前分配下为购买。 |
| `"customerType": "Leased"` | 本台设备在当前分配下为租赁。 |
| `"customerType": null` | 当前分配未设置、无有效分配或设备已退役。清除旧值，可显示“未设置”。 |
| 无 `customerType` | 本次没有交付该字段。旧版请求保持原快照结构及 ETag。不得把历史类型沿用到其他分配。 |

按设备和分配记录隔离缓存。同一客户的两台设备可能分别为购买和租赁。收到 `ASSIGNMENT_CHANGED` 后重新 Sync，离线重连时主动拉取并以完整快照为准。声明能力时类型计入 ETag。上位机不能自行写入类型，禁止据此判断 License、合同、计费或运行权限。能力版本错误、上送类型或 A/B/C 均返回 400。

**CP-10 服务热线（本地契约 0.21.0，目标环境与实机待验）**

待目标环境支持该版本后，需要在“关于”页展示热线的上位机应在每次 Sync 请求体中增加 `"serviceHotlineVersion": 1`，首次可发送 `{ "serviceHotlineVersion": 1 }`。该字段可与 `lastSyncTime` 同时使用，独立于配置交付协议。传入其他版本或字符串 `"1"` 会返回 400。不要在请求中传客户 ID 或电话号码。

| 成功快照的顶层字段 | 上位机处理 |
| --- | --- |
| `"serviceHotline": "+12025550123"`（示例） | 用返回的 E.164 号码替换缓存并在“关于”页展示。云端已按当前客户覆盖优先、全局默认兜底计算。 |
| `"serviceHotline": null` | 删除持久化号码并隐藏热线。重启时也不能恢复旧号。 |
| 未包含 `serviceHotline` | 本次未交付热线，不能据此判断号码已清空。未声明能力的旧版请求继续使用原响应结构和 ETag 计算规则。 |

接到 `CONFIG_CHANGED` 或 `ASSIGNMENT_CHANGED` 的 `SYNC` 通知以及离线重连后，重新拉取完整快照。通知不含号码。仅声明热线能力的请求把实际生效号码计入 ETag。上位机无需拼接站点联系人号码。

2026-11-11 按已确认的 DEC-027@1.0.0 简化激活流程。管理员在现有流程中激活有效 License 时，云端在同一事务中将满足当前客户/站点分配条件的 Assigned/Licensed 设备激活为 Active，记录运行状态和云端来源审计。App 使用普通 Sync 获取最新状态和 License，继续执行本地 License 检查。

历史设备已有生效的 Active/ExpiringSoon/Renewed License 时，下一次普通 Sync 会幂等补齐设备激活。云端会重新检查授权有效期、签名存在性、证书和当前归属，保留 Suspended/Retired 状态。

旧客户端的可选 `licenseConfirmation` 字段继续进行结构校验，兼容原请求；云端激活统一以服务器 License 和分配事实为依据。新客户端只需 `lastSyncTime`，无需额外发送 RECEIVED 或 VERIFIED。历史验签与同步测试记录保留原候选和测试结论。

成功响应示例：

```json
{
  "deviceId": "DEV001",
  "snapshotAt": "2026-09-24T03:00:00Z",
  "lastSyncTime": "2026-08-01T10:00:00Z",
  "etag": "sha256-hex-value",
  "assignment": {
    "assignmentId": "ASN001",
    "customerId": "CUS001",
    "customerName": "ABC Hotel",
    "siteId": "SITE001",
    "siteName": "Hotel A Kitchen",
    "region": "APAC",
    "subregion": null,
    "assignedAt": "2026-01-01T00:00:00Z",
    "endedAt": null
  },
  "device": {
    "deviceId": "DEV001",
    "alias": "Kitchen Processor 01",
    "serialNumber": "BNX202600001",
    "model": "BNX-100",
    "firmwareVersion": "1.2.3"
  },
  "license": {
    "licenseId": "LIC001",
    "status": "ACTIVE",
    "validFrom": "2026-01-01",
    "validTo": "2027-12-31",
    "entitlements": ["REMOTE_CONTROL", "OTA", "ESG_REPORTING"],
    "signature": "...",
    "version": 1,
    "signaturePayload": {
      "licenseId": "LIC001",
      "deviceId": "DEV001",
      "customerId": "CUS001",
      "validFrom": "2026-01-01T00:00:00.000Z",
      "validTo": "2027-12-31T00:00:00.000Z",
      "entitlements": ["ESG_REPORTING", "OTA", "REMOTE_CONTROL"]
    },
    "effective": true
  },
  "deviceUsers": [
    {
      "userId": "USR001",
      "username": "operator01",
      "displayName": "Kitchen Operator",
      "passwordHash": "$argon2id$v=19$m=32768,t=3,p=1$...$...",
      "status": "ACTIVE"
    }
  ],
  "configuration": {
    "heartbeatInterval": 60,
    "telemetryInterval": 30,
    "cameraRefreshInterval": 1,
    "temperatureThreshold": 80
  },
  "operationalStatus": {
    "lifecycleStatus": "Active",
    "operationalStatus": "Active",
    "connectivity": "ONLINE",
    "lastHeartbeatAt": "2026-09-24T02:59:30Z",
    "syncIntervalSeconds": 300
  }
}
```

必填顶层域是 `assignment`、`device`、`license`、`deviceUsers`、`configuration`、`operationalStatus`。未分配、未许可或无配置时，对应域为 `null`；无设备用户时为 `[]`。`deviceId`、`snapshotAt`、`lastSyncTime`、`etag` 是兼容元数据。

关键约束：

- 收到 `ASSIGNMENT_CHANGED` 或 `LICENSE_CHANGED` 通知后重新拉取全量快照。仅在设备、客户、站点与当前有效分配一致时，才会下发该设备在该客户名下的 License。转客后若 `license` 为 `null`，上位机应清除缓存的旧授权、签名和权益。若认证后归属发生变化，Sync 返回 `409 CONFLICT`，应重新请求完整快照。
- 同一客户的历史授权可能随快照返回。撤销后或达到 `signaturePayload.validTo` 时，`effective` 为 `false`，即使定时任务尚未把状态更新为 `EXPIRED`，也应停止使用该授权。重复收到通知时按最新快照覆盖本地状态。
- License 状态：`NO_LICENSE`、`DRAFT`、`ISSUED`、`ACTIVE`、`EXPIRING_SOON`、`RENEWED`、`EXPIRED`、`REVOKED`；Entitlement 仅为 `REMOTE_CONTROL`、`OTA`、`ESG_REPORTING`。
- `operationalStatus.operationalStatus` 仅返回 `Active`、`Maintenance`、`Suspended`、`Retired` 或 `null`。Heartbeat 的 MQTT `ACTIVE` / `SUSPENDED` / `RETIRED` 在写入最新态时映射为 REST/领域规范值；读取历史大写记录时同样映射。该归一不更改设备生命周期、License 状态或 MQTT 报文。修复后，同一稳定快照使用历史值或规范值时 ETag 一致；修复前大写响应对应的旧 ETag 可发生一次变化，服务仍返回完整快照。
- Device User `passwordHash` 是设备本地专用 Argon2id PHC 值，不是 Cognito 或云端账号密码 Hash。当前服务仅下发本 Customer 下 `ACTIVE` 且有效分配到本设备的用户；已停用、未分配或其他客户用户不进入快照。验证材料不得写入通用日志或公开审计附件。
- 服务器记录用户版本进入快照的 `servedAt`；后续 `lastSyncTime` 覆盖该时间后记录 `acknowledgedAt`。管理端 `snapshotStatus=ACKNOWLEDGED` 仍不代表设备已应用，`deviceApplyStatus` 保持 `NOT_REPORTED`。
- License 的 `signaturePayload` 提供实际签名所用的 UTC 时间戳、设备/客户绑定及排序后的 wire Entitlement；不能用显示用的日期字段重建签名载荷。
- Configuration V1 固定四字段：Heartbeat 10～900 秒，Telemetry 5～3600 秒，Camera Refresh 1～1440 分钟，Temperature Threshold 0～120 °C。
- `etag` 是稳定域内容的 SHA-256 内容版本；`snapshotAt`、连接状态和最后心跳等易变域不参与。
- 同步节奏：Active 300 秒、Suspended 900 秒、Maintenance 900 秒；重新连接或收到同步类 MQTT Notification 后立即调用。

响应状态：`200`、`400 VALIDATION_FAILED`、`401 UNAUTHENTICATED`、`403 FORBIDDEN`、`409 CONFLICT`、`500 INTERNAL_ERROR`。

## POST `/api/v1/device/deactivate`

确认管理员已发起的设备退役，并完成证书停用。**请求必须完全无 Body**；发送 `{}` 也返回 `400 VALIDATION_FAILED`。

成功响应示例：

```json
{
  "data": {
    "deviceId": "DEV001",
    "lifecycleStatus": "Retired",
    "retirement": {
      "retirementId": "RET001",
      "status": "CONFIRMED",
      "reason": "Device replaced",
      "initiatedBy": "administrator-id",
      "initiatedAt": "2026-09-23T00:00:00Z",
      "confirmedAt": "2026-09-24T03:00:00Z",
      "completionMethod": "DEVICE_CONFIRM",
      "certificateRevokedAt": "2026-09-24T03:00:00Z"
    },
    "certificates": [
      {
        "certificateId": "CERT001",
        "fingerprint": "sha256-fingerprint",
        "status": "REVOKED",
        "revokedAt": "2026-09-24T03:00:00Z"
      }
    ],
    "replayed": false
  },
  "meta": {
    "requestId": "api-gateway-request-id",
    "timestamp": "2026-09-24T03:00:00Z"
  }
}
```

重复确认幂等返回 `200`，`data.replayed=true`。`completionMethod` 枚举为 `DEVICE_CONFIRM`、`FORCE_COMPLETE`、`UNCONFIRMED_TIMEOUT`。响应不含 PEM、私钥或证书包。

响应状态：`200`、`400 VALIDATION_FAILED`、`401 UNAUTHENTICATED`、`404 NOT_FOUND`、`409 DEVICE_STATE_NOT_ALLOWED/CONFLICT`、`500 INTERNAL_ERROR`。

## GET `/api/v1/device/ota/targets/{targetId}/download`

兑换设备通过 MQTT 获得的、一次性且目标绑定的 OTA 下载授权。

| 参数 | 位置 | 约束 |
|---|---|---|
| `targetId` | Path | 必填，非空 |
| `token` | Query | 必填，32～128 字符；服务端只保存 SHA-256 |

```http
GET /api/v1/device/ota/targets/OTATGT001/download?token=random-download-grant HTTP/1.1
Host: device-api.bio-nexa.com
```

成功时原子消费 grant 并返回：

```http
HTTP/1.1 307 Temporary Redirect
Location: https://signed-s3-url.example/...
Cache-Control: no-store
```

客户端只应跟随 HTTPS `Location`，且不得缓存或复用 token。校验包括 mTLS deviceId、targetId、packageId、有效期、未消费和未撤销。响应状态：`307`、`400`、`401`、`403`、`404`、`409`、`500`。

## POST `/api/v1/device/media/upload-sessions`

创建设备专属 S3 对象前缀下的短期预签名上传会话。该接口只签发上传会话，不采集、转码或提供实时流媒体。

请求：

```json
{
  "mediaType": "IMAGE",
  "fileName": "capture-001.jpg",
  "sizeKb": 120,
  "sizeBytes": 122880,
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

| 字段 | 约束 |
|---|---|
| `mediaType` | `IMAGE` 或 `VIDEO` |
| `fileName` | 1～128 字符，仅 `[A-Za-z0-9._-]`；禁止路径分隔符和穿越 |
| `sizeKb` | 正整数；必须等于 `ceil(sizeBytes/1024)`；IMAGE 最大 10240，VIDEO 最大 204800 |
| `sizeBytes` | 正整数，绑定到预签名 PUT 的 `Content-Length` |
| `sha256` | 64 位十六进制；上传后服务端重算 |

成功返回 `201`：

```json
{
  "data": {
    "sessionId": "MEDSES001",
    "mediaType": "IMAGE",
    "fileName": "capture-001.jpg",
    "sizeKb": 120,
    "sizeBytes": 122880,
    "objectPath": "media/CUS001/DEV001/MEDSES001/capture-001.jpg",
    "uploadUrl": "https://signed-s3-upload-url.example/...",
    "uploadUrlExpiresAt": "2026-09-24T03:15:00Z",
    "createdAt": "2026-09-24T03:00:00Z"
  },
  "meta": {
    "requestId": "api-gateway-request-id",
    "timestamp": "2026-09-24T03:00:00Z"
  }
}
```

上传 URL 有效期 900 秒。`objectPath` 由服务端生成，设备后续 Media 元数据必须逐字符使用该值，不能指定任意 Bucket/Key。响应状态：`201`、`400`、`401`、`403`、`409`、`500`。

## 可执行契约与实现

- 证书：`contracts/rest/device-certificate-api.json`
- 同步：`contracts/rest/device-sync-api.json`
- 退役确认：`contracts/rest/device-deactivate-api.json`
- OTA 下载：`contracts/rest/device-ota-api.json`
- Media 上传：`contracts/rest/device-media-api.json`
- 生产路由：`apps/cloud-api/src/runtime/delivered-operations.ts`
- Lambda 适配器：`apps/cloud-api/src/runtime/device-lambda.ts`
