# `onboard-api.bio-nexa.com` API

Base URL：`https://onboard-api.bio-nexa.com`。本文以 [可执行 OpenAPI](../../contracts/rest/device-onboarding-api.json) 为准，描述设备只有印刷序列号、没有预置 Token 时的首次接入流程。设备无需取得、预置或写入平台 Token。

审批后连接返回的 MQTT endpoint、发布首个 Heartbeat 及后续数据上报，见 [设备 MQTT 联调说明](./iot.bio-nexa.com.md)。

## 联调前提与职责

设备方负责在设备本地生成并持久保存 **RSA 2048 位或更强的私钥**，生成 PKCS#10 PEM CSR，且私钥始终留在设备；设备还须能使用该私钥作 RSA-SHA256 签名、保存 `requestId` 和安装返回的证书。首次申请不要求预先登记设备库存；管理员批准后，系统按申请资料创建设备台账。管理员按照双方认可的线下管理制度核对实物、安装记录、申请时间和 CSR 公钥指纹后审批；**序列号与 CSR 本身不证明实物身份**。

审批通过后，云端对已申请的 CSR 公钥签发证书并注册 AWS IoT Core。新流程下发 `certificatePem` 与 `certificateChain`，云端不生成或返回设备私钥。设备用证书连接 IoT Core、发送首个合法 Heartbeat 后才完成接入；审批通过不等于接入完成。证书包 24 小时有效，超时按既有撤证及 `REJECTED/ONBOARDING_TIMEOUT` 规则收敛。目标 AWS 的软件隔离设备接入与后续 Sync 已有 [实测回执](../audit/2026-10-22-rest-sync-status-fix-live-test.md)；真实固件和 24 小时超时回退仍为 **NOT RUN**。

## `POST /api/v1/device/onboarding/request`

无需 `Authorization` 请求头。请求体为 JSON，未知字段拒绝；CSR 上限 8192 字符，必须是签名有效且 RSA 公钥至少 2048 位的 PEM PKCS#10 请求；CSR 签名仅允许 RSA-SHA256/384/512。Subject 属性不得包含控制字符，单项不超过 128 字符。跨设备复用公钥在管理员批准并绑定时返回 `409 CONFLICT`，审批及新台账创建均回滚。最终证书 CN 与 URI SAN 由服务器按批准后生成的 `deviceId` 设置，不复制 CSR 自报身份。

```http
POST /api/v1/device/onboarding/request HTTP/1.1
Host: onboard-api.bio-nexa.com
Content-Type: application/json
```

```json
{
  "serialNumber": "BNX202600001",
  "model": "BNX-100",
  "hardwareVersion": "1.0",
  "manufacturer": "Bio-Nexa",
  "manufactureDate": "2026-07-01",
  "csrPem": "-----BEGIN CERTIFICATE REQUEST-----\n...\n-----END CERTIFICATE REQUEST-----"
}
```

首次提交该序列号返回 `201`；设备应持久保存响应中的申请 ID：

```json
{ "requestId": "9cb7774e-9f10-48df-8d01-364c24023bc5", "status": "PENDING" }
```

同序列号的旧申请为 `TIMED_OUT` 且云端撤证已完成时，设备可以重新提交资料和 CSR。服务端在同一事务中把已超时申请移出当前申请占用，创建新的 `PENDING` 申请并返回 `201` 和新 `requestId`。旧申请及签发任务保留，旧申请继续返回 `ONBOARDING_TIMEOUT`。后续轮询须使用新 ID 和本次 CSR 对应的私钥。已有的设备台账、撤销证书和审计记录保留，新申请仍需管理员核验和批准。

当旧私钥无法恢复时，平台超级管理员可在「设备群管理 → 新增设备请求 → 详细信息」重置未开始发证的待审批或已拒绝申请。管理员先核验实物、序列号及上位机当前的 CSR 公钥指纹，填写核验和重置原因。已有台账须处于待接入，且没有在用、待领取或待撤销证书。操作保留旧申请和审计记录。设备重提前，如需更正指纹，可在「已重置」标签中重新核验并提交。重置后，上位机保留现有私钥，点击「申请接入」，提交与核验指纹匹配的 CSR，保存 `201` 返回的新申请 ID，再使用该私钥查询新申请。新申请仍需审批。

退役整机完成云端停证后，平台超级管理员在退役详情中[一键放行主板](../主板复用放行操作说明.md)。上位机沿用主板序列号，生成并保存新的本地私钥，按首次接入格式提交 CSR，无需预先向管理员提供公钥指纹。平台只接受首个有效申请，返回 `201` 和 `PENDING`。使用旧设备公钥或已绑定的公钥会返回 `409`，不会占用放行机会。旧版放行已登记公钥指纹的，仍须使用与该指纹匹配的 CSR。申请获批后按新的 `requestId` 领证，将返回的 `deviceId` 与证书一起保存，重启后使用这套身份连接 REST 和 MQTT。旧整机的已释放申请在签名查询时返回 `REJECTED`，原因为 `DEVICE_RETIRED`。

旧申请为 `PENDING`、`APPROVED` 或 `REJECTED` 时，同序列号重复提交返回 `409 CONFLICT`。重置后提交的 CSR 与核验指纹不匹配时也返回 `409`。已超时但撤证尚未完成时也返回 `409`，提示稍后重试。并发重提只有一个请求成功。首次申请无需预先登记设备库存。字段或 CSR 无效返回 `400 VALIDATION_FAILED`，限流返回 `429 RATE_LIMITED`。管理员需拒绝可疑申请，不能仅凭正确序列号审批。

重复提交示例：

```json
{"error":{"code":"CONFLICT","message":"An onboarding request has already been submitted for this serial number; do not submit again","requestId":"<HTTP请求追踪ID>"}}
```

错误响应中的 `error.requestId` 仅用于追踪 HTTP 请求，不能用于查询原 onboarding 申请。

## `GET /api/v1/device/onboarding/status`

设备使用上述 `requestId` 定位申请，用申请 CSR 对应的本地私钥签名每次轮询。`requestId` 只是定位符，不是凭据。建议约每 30 秒轮询，`429` 时退避。

```http
GET /api/v1/device/onboarding/status?requestId=9cb7774e-9f10-48df-8d01-364c24023bc5 HTTP/1.1
Host: onboard-api.bio-nexa.com
X-Onboarding-Timestamp: 1780000000000
X-Onboarding-Nonce: <本次新生成的至少16字节随机数的base64url编码>
X-Onboarding-Signature: <Base64编码的RSA-SHA256签名>
```

签名原文为 UTF-8 字节，**不带末尾换行**，字段间为单个 LF（`\n`）：

```text
GET
/api/v1/device/onboarding/status
<requestId>
<Unix毫秒时间戳>
<nonce>
```

使用 RSA PKCS#1 v1.5 + SHA-256 签名，签名结果采用标准 Base64（非 URL 编码）。时间戳与服务端偏差须在 300 秒内；每次使用新随机数，已使用随机数的重放返回 `401 UNAUTHENTICATED`。客户端应有可靠时钟；设备时钟未同步时需先完成时间同步。此签名只证明轮询者持有申请时的私钥，不能替代线下实物核验。

响应仅有以下三类：

```json
{ "status": "PENDING" }
```

```json
{ "status": "REJECTED", "reason": "REJECTED" }
```

```json
{
  "status": "APPROVED",
  "deviceId": "device-id",
  "certificate": {
    "certificatePem": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
    "certificateChain": "-----BEGIN CERTIFICATE-----\n<issuing CA>\n-----END CERTIFICATE-----\n<remaining CA chain>"
  },
  "mqtt": { "endpoint": "example-ats.iot.ap-southeast-1.amazonaws.com" },
  "rest": { "endpoint": "https://device-api.bio-nexa.com" },
  "configuration": { "heartbeatInterval": 60 }
}
```

审批已通过但发证尚未完成时仍返回 `PENDING`。设备安装前必须核对证书公钥与本地私钥匹配。证书一次性领取；响应提交后服务端销毁待领包。丢包或未确认领取按既有撤证重签恢复，设备继续以新随机数签名轮询。`REJECTED` 的 `reason` 可为管理员拒绝原因、`ONBOARDING_TIMEOUT`、`ONBOARDING_RESET` 或 `DEVICE_RETIRED`。

统一错误体为 `{ "error": { "code": "...", "message": "...", "requestId": "<网关请求ID>" } }`。状态接口签名错误、过期、重放或申请不可定位统一返回 `401 UNAUTHENTICATED`；限流返回 `429 RATE_LIMITED`。

首次接入接口不接受 `Authorization: Bearer`；申请时携带该请求头返回 `400 VALIDATION_FAILED`，状态轮询携带该请求头返回 `401 UNAUTHENTICATED`。

## 同一证书用于 MQTT 和 REST

`certificatePem` 是项目 CA 签发的叶证书，包含 `digitalSignature`、`clientAuth`、CN=`deviceId` 和 URI SAN=`urn:fdp:device:<deviceId>`。`certificateChain` 是 PEM 字符串，按签发 CA → 上级 CA → 自签根 CA 顺序排列，不包含叶证书。设备安装叶证书、客户端 CA chain 和原本地私钥；同一张叶证书用于 AWS IoT MQTT 和 Device REST mTLS。

AWS IoT 使用 `RegisterCertificateWithoutCA` 注册该叶证书，设备必须向实际 MQTT Host 发送 TLS SNI。此路径不要求在 AWS IoT 注册项目 CA；REST Truststore 必须信任项目 CA。客户端 CA chain 不能代替用于验证 MQTT/REST 服务端主机名和服务端证书的信任根。

首次领取后先用新证书发送合法 Heartbeat，按 DEC-017 完成 Onboarding；随后向 `rest.endpoint` 调用 `POST /api/v1/device/sync`。平台分别记录 `mqttVerifiedAt` 与 `restVerifiedAt`，首次接入不等待 REST 验证才激活。轮换的双通道确认要求见 [Device API](./device-api.bio-nexa.com.md)。

## 2026-10-22 限定实测

[真实 CSR 与双通道轮换实测](../audit/2026-10-22-csr-lifecycle-live-test.md) 已验证：软件设备本地生成私钥/CSR，经本域名提交申请、管理员 API 审批、定时 Worker 使用项目 CA 签发、私钥签名轮询领取，再用同一叶证书发送 MQTT 首 Heartbeat 激活并调用 REST Sync。重复 nonce 返回 401；证书 CN/SAN、用途、签名链和 CSR 公钥匹配已核对。审批自动创建未分配设备台账，没有通过数据库预置证书或改写生命周期。

该次证据限于共享 test 环境内的一台软件设备；设备方真实固件、安全存储、实际运行许可、首次接入超时/丢包恢复和生产验收未执行。返回的 MQTT Host 仍为默认 AWS Data-ATS，本轮实际连接使用运维指定的 `iot.bio-nexa.com`；未修改 Onboarding 返回配置。

首次接入后，带客户/站点分配、License、配置及设备用户的 [完整 REST Sync 首轮实测](../audit/2026-10-22-rest-sync-live-test.md) 保留枚举大小写契约失败；后续 [修复部署与隔离复测](../audit/2026-10-22-rest-sync-status-fix-live-test.md) 已通过 161/161 项检查、15 次成功 Sync 的 Schema 与九次业务快照核对，并清理测试资源。此结论不扩展到其他 REST 操作、真实固件或独立 License `VERIFIED → Active` 业务激活。

[独立 License HMAC 与业务激活前置核验](../audit/2026-10-22-license-hmac-activation-preflight.md)确认运营尚未提供获权通道；独立验签及 `VERIFIED → Active` 保持 **BLOCKED / NOT_RUN**。本轮未创建新的申请、设备或证书；CSR 首次 Heartbeat 的 `Onboarded` 接入激活不等于 License 业务激活。
