# 厨余机云平台 OTA 升级联调操作指南

本文适用于 APP 单文件上传版本。历史 FIRMWARE 记录可查，已停止新增和下发。管理员可直接上传 APK，无需预登记。详见[校验规则](dev/OTA-APP.md)。

## OTA 升级完整业务流程

一个升级任务（Campaign）使用一个安装包，可以分多批发布。每台入选设备在任务中对应一个升级目标（Target）。管理员在任务详情查看各目标的进度，在上位机应用详情核对实际运行版本。

### 从首台灰度到全量发布

假设同一型号当前有 A、B、C 三台合格设备，计划将 APP 从 `3.1.0` 升至 `3.1.1`。先用 A 验证，再分批覆盖 B 和 C。

| 阶段 | 业务处理 | 后台结果与下一步 |
| --- | --- | --- |
| 1. 确定范围 | 管理员核对升级组件、型号、目标版本、设备状态和 OTA 权益，记录设备上安装的 APP 版本号和签名证书指纹。 | 确认 A 为首台，B、C 暂不加入任务。 |
| 2. 校验安装包 | 管理员选择型号和单个 APK，点击「上传并入库」。平台校验 APK 原生签名和文件内容，从清单读取包名与版本。 | 显示「已入库」后，在升级包列表核对「可发布」标记。任务另行创建。 |
| 3. 创建灰度任务 | 管理员选择已校验的包和 A。首批必须恰好一台。 | 任务进入 `RUNNING`，A 的目标为 `PENDING`。记录任务编号和首批设备编号。 |
| 4. 定向下发 | 调度服务复核设备资格，为 A 生成一次性下载授权，经 AWS IoT 向 A 的 `ota` 主题发布任务。有计划时间的目标到期后才下发。 | 发布成功后 A 变为 `NOTIFIED`。此时只确认云端已下发，B、C 不会收到该任务。 |
| 5. 下载与安装 | 平台校验设备身份和授权，通过 HTTP 307 返回临时下载地址。设备下载、校验摘要并安装，云平台通过 `ack` 接收阶段回执。 | A 的目标依次进入 `DOWNLOADING`、`INSTALLING`、`SUCCEEDED`。失败或回退时停止扩批，按下表处理。 |
| 6. 核对首台版本 | 确认 A 重启后重新在线，并在上位机应用详情中核对 APP 版本为 `3.1.1` 及对应的 versionCode。 | 版本一致后才继续扩批。若只验证 A，可在此结束联调，任务仍为 `RUNNING`。 |
| 7. 逐批扩大范围 | 管理员在原任务中加入 B。每批可选 1 至 500 台，新增目标从 `PENDING` 开始，重复第 4 至 6 步。 | B 成功后，A、B 均为 `SUCCEEDED`。仍有合格设备 C 未加入，任务继续运行。 |
| 8. 批准最终批次 | 加入 C 将累计覆盖该型号全部合格设备。平台检查已有目标是否全部成功，由平台超级管理员核对范围并明确批准。 | 审批通过后 C 才进入下发队列。此时任务仍为 `RUNNING`，等待 C 的结果。 |
| 9. 核对整批结果 | 最终批次获批后，最后一条成功回执使所有目标都达到 `SUCCEEDED`。平台自动将任务置为 `COMPLETED` 并记录审计日志。 | 管理员逐台核对新心跳和实际应用版本，按任务编号、批次及设备编号记录结果。缺少版本证据的设备单独记录为待核实。 |

**任务完成与版本核实**　平台自动结束任务时不等待新心跳。管理员仍需核实升级组件的实际版本。`firmwareVersion` 仍用于记录设备上报的固件信息。APP 版本以设备应用详情或厂商提供的独立证据为准。

### 异常与中止处理

| 遇到的情况 | 处理方式 | 后续流程 |
| --- | --- | --- |
| 下发未成功 | 目标仍为 `PENDING` 时，检查任务状态、计划时间、设备资格及下发服务。 | 排除问题后等待调度，无需重复创建任务。 |
| 目标为 `FAILED` | 保存失败码和脱敏原因。排除故障后，在运行中的任务里勾选失败目标重试。 | 原目标从 `FAILED` 回到 `PENDING`，平台再次下发时签发新授权。重新核对回执和版本。 |
| 版本不符或已回退 | 停止扩批，按设备编号核对版本来源、心跳时间和厂商反馈。 | 版本不符时先查明原因。`ROLLED_BACK` 表示本轮已回退，不能使用「失败重试」。确认恢复结果后再决定是否重新发布。 |
| 需要暂停 | 管理员暂停任务，平台停止新下发并撤销尚未使用的下载授权。已下发目标仍可能返回回执。 | 恢复后继续调度 `PENDING` 目标。已撤销的授权不会恢复，按各目标最新状态处理。 |
| 决定终止 | 管理员取消任务。平台将任务及未完成目标置为 `CANCELLED`，撤销未用授权，向已通知且未完成的目标发送 `OTA_CANCELLED` 通知。 | 任务不能恢复。取消不会自动回退已安装的版本，已开始安装的设备仍需核实最终版本。 |

## OTA 升级业务时序图

```mermaid
sequenceDiagram
    participant Admin as 平台管理员
    participant Cloud as 云平台
    participant Device as 上位机设备

    Note over Admin,Device: 1　安装包校验与首台灰度
    Admin->>Cloud: 选择型号，上传单个 APK
    Cloud->>Cloud: 固定对象版本，重算摘要，校验 APK 原生签名与清单
    Cloud-->>Admin: 校验通过，安装包可发布
    Admin->>Cloud: 创建 OTA 任务，首批仅选 A

    Note over Admin,Device: 2　任务下发与下载授权
    Cloud->>Device: 通过 MQTT 向 A 下发 OTA 任务
    Device->>Cloud: ACK 上报下载中（DOWNLOADING）
    Device->>Cloud: 凭设备证书和一次性令牌申请下载
    Cloud-->>Device: HTTP 307 返回临时下载地址
    Device->>Device: 下载升级包并校验 SHA-256

    Note over Admin,Device: 3　安装、重启与版本回读
    Device->>Cloud: ACK 上报安装中（INSTALLING）
    Device->>Device: 安装、重启并自检
    Device->>Cloud: ACK 上报升级成功（SUCCEEDED）
    Device->>Cloud: 重启后上报心跳
    Cloud-->>Admin: 显示升级结果和新心跳
    Admin->>Device: 核对实际 APP 版本 3.1.1

    Note over Admin,Device: 4　分批升级与最终审批
    Admin->>Cloud: 核实 A 的版本后，将 B 加入任务
    Cloud->>Device: 向 B 下发任务，重复第 2、3 阶段
    Admin->>Cloud: A、B 成功后，超级管理员批准全量
    Cloud->>Device: 向 C 下发任务，重复第 2、3 阶段
    Cloud-->>Admin: 全部成功，任务转为 COMPLETED
```

## 管理员后台操作

在「设备管理 → 设备群管理」找到目标设备，点击「管理」。在「设备管理详情 → OTA 升级」可查看固件版本和来源，进入「管理 APP 升级包」或「查看升级任务」。

### 发布前检查

| 核对项 | 后台检查内容 |
| --- | --- |
| 操作权限 | 平台超级管理员和平台运营人员可操作，审计人员只读。最终全量审批仅限平台超级管理员。 |
| 设备资格 | 设备型号与安装包匹配，设备状态为 Active 或 Maintenance。License 在有效期内，状态为 Active 或 ExpiringSoon，且已启用 OTA 权益。 |
| 当前版本 | 记录原 APP 的包名、证书、版本和 versionCode，另记最后心跳时间。 |

### 上传并校验安装包

1. 在「APP 升级包管理」点击「上传 APP」。在「目标设备型号」中直接输入型号，也可从候选列表选择。列表为空或加载失败时仍可手填。从设备详情进入时可核对或修改预填型号。选择一个可独立安装的 APK，文件上限 512 MiB。
2. 点击「上传并入库」。页面自动计算摘要。服务端校验文件并从 APK 内部读取版本，无需额外签名或填写版本。标注「调试包，仅供测试」的文件仅限测试环境。已入库的相同文件直接返回原包编号。
3. 进入「正在校验」后可以离开页面。重新打开页面可查看近期进度或包列表。上传完成但提交中断时点击「重新校验」。若会话过期，重新选择原文件提交。
4. 入库后核对包编号、应用包名、版本及型号。只有带「可发布」标记的 APP 能用于升级，入库不会自动创建设备任务。

### 创建首批升级任务

1. 点击「查看升级任务」进入 `/ota/campaigns`，选择「创建 Campaign」，填写任务名称并选择已校验的安装包。
2. 核对设备编号和型号，首批只选一台，点击「创建（首批 1 台灰度）」。记录任务编号。
3. 在任务列表点击「详情」，按批次或状态筛选，刷新查看每台设备的状态、失败原因、计划时间、完成时间及更新时间。

### 失败重试、暂停与扩批

> **重试前先勾选目标**　先记录失败码和脱敏原因。在运行中的任务详情页点击「失败重试」，勾选本次要重试的设备再提交。若不勾选，将重试全部失败目标。重试后旧失败信息会清空。

**暂停与取消**　暂停后停止下发，恢复后继续调度。取消未完成目标不会回退已安装的版本。

**扩大批次**　首台版本核对通过后，点击「扩大批次」并核对名单。选中全部剩余候选设备会触发最终审批。已有目标全部成功后，超级管理员按提示输入 `APPROVE_FINAL_ROLLOUT:{campaignId}`，将占位符替换为实际任务编号。最终获批且所有目标成功后，任务变为 `COMPLETED`。

## 通信协议与任务下载

### MQTT 连接与主题

接入地址取自 `mqtt.endpoint`。MQTT over TLS 使用 X.509 设备证书，默认端口 8883。Client ID 与 `deviceId` 一致，SNI 与主机名一致。下表以云平台为准，QoS 为 1，Retain 为 false。

| MQTT 主题 | 方向 | 消息内容 |
| --- | --- | --- |
| bnx/device/{deviceId}/ota | 下发 | 正式升级任务、目标版本和下载地址 |
| bnx/device/{deviceId}/notification | 下发 | 升级可用或取消通知 |
| bnx/device/{deviceId}/ack | 接收 | OTA 状态回执，与命令回执共用主题 |
| bnx/device/{deviceId}/heartbeat | 接收 | 在线状态与设备固件版本 |

`OTA_AVAILABLE` 仅表示有可用升级，正式任务通过 `ota` 主题下发。`OTA_CANCELLED` 表示取消待执行的升级。

### 升级任务下发示例

```json
{
  "meta": {"id": "OTA-TGT-A1", "ts": "2026-12-20T08:00:00Z"},
  "data": {
    "version": "3.1.1",
    "packageType": "APP",
    "downloadUrl": "https://d.invalid/api/v1/device/ota/targets/tgt-A1/download?token=DEMO_ONLY",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "mandatory": false,
    "scheduledTime": "2026-12-20T08:00:00Z"
  }
}
```

`packageType` 必填，固定为 `APP`。当前平台下发 `mandatory=false`，计划时间可省略。时间戳使用 UTC。示例中的域名、令牌和摘要仅供说明。

> **目标编号区分大小写**　回执中的 `otaTargetId` 对应下载地址中 `/targets/{targetId}/download` 经 URL 解码后的目标编号，本例为 `tgt-A1`。下行 `meta.id` 已转为大写，无法据此还原目标编号。

### HTTPS 下载授权

下载接口使用 mTLS，凭设备证书和一次性令牌校验目标归属。以下为请求与响应示例。

```http
GET /api/v1/device/ota/targets/tgt-A1/download?token=DEMO_ONLY HTTP/1.1
Host: d.invalid
```

```http
HTTP/1.1 307 Temporary Redirect
Location: https://storage.invalid/DEMO_ONLY
Cache-Control: no-store
```

HTTP 307 表示授权已兑换，`Location` 指向临时下载地址。下载和安装结果需查看后续状态回执。共享日志应移除令牌、完整链接、证书和密钥。

## OTA 状态回执

回执主题为 `bnx/device/DEV001/ack`。平台通过 `objectType=OTA_TARGET` 识别升级回执，通过 `otaTargetId` 关联目标。命令回执与 OTA 回执共用 ACK 序号，心跳单独计数。

### 成功路径

**开始下载**　平台下发后先将目标标记为 `NOTIFIED`，收到以下回执后更新为 `DOWNLOADING`。

```json
{
  "meta": {"id": "ACK-DEV001-501", "ts": "2026-12-20T08:00:04Z", "seq": 501},
  "data": {"objectType": "OTA_TARGET", "otaTargetId": "tgt-A1",
           "status": "DOWNLOADING", "errorCode": null}
}
```

**开始安装**　下载并校验完成后，目标进入 `INSTALLING`。协议没有单独的 `DOWNLOADED` 状态。

```json
{
  "meta": {"id": "ACK-DEV001-502", "ts": "2026-12-20T08:01:00Z", "seq": 502},
  "data": {"objectType": "OTA_TARGET", "otaTargetId": "tgt-A1",
           "status": "INSTALLING", "errorCode": null}
}
```

**升级成功**　`SUCCEEDED` 表示平台收到了成功回执。实际 APP 版本仍需从上位机核实。

```json
{
  "meta": {"id": "ACK-DEV001-503", "ts": "2026-12-20T08:03:00Z", "seq": 503},
  "data": {"objectType": "OTA_TARGET", "otaTargetId": "tgt-A1",
           "status": "SUCCEEDED", "errorCode": null}
}
```

### 失败回执

另一目标 `tgt-B2` 在下载中断后返回失败码和脱敏原因。管理员可在任务详情查看。

```json
{
  "meta": {"id": "ACK-DEV001-505", "ts": "2026-12-20T09:02:00Z", "seq": 505},
  "data": {"objectType": "OTA_TARGET", "otaTargetId": "tgt-B2",
           "status": "FAILED", "errorCode": "DOWNLOAD_INTERRUPTED",
           "message": "Download interrupted"}
}
```

| 当前目标状态 | 云平台接受的下一状态 |
| --- | --- |
| NOTIFIED | DOWNLOADING 或 FAILED |
| DOWNLOADING | INSTALLING 或 FAILED |
| INSTALLING | SUCCEEDED、FAILED 或 ROLLED_BACK |
| SUCCEEDED | 实际回退后可变为 ROLLED_BACK |
| FAILED / ROLLED_BACK | 本轮终止。FAILED 可由管理员在任务运行期间发起重试。 |

相同回执的重复投递不会重复生成成功记录。迟到的下载回执不会覆盖已成功的状态。

## 版本回读与异常排查

### 在后台核对升级结果

1. 进入「查看升级任务 → 详情」，按设备编号找到目标，核对状态是否为 `SUCCEEDED`。首台灰度成功后，未完成最终审批的任务仍可能显示 `RUNNING`。
2. 返回「设备管理详情」，核对最后心跳时间是否晚于本次重启。确认上位机已重新上线。
3. 打开上位机应用详情，对照 APP 包名、目标版本及 versionCode。仅有心跳和成功回执时，将应用版本记录为待核实。

### 心跳报文示例

主题为 `bnx/device/DEV001/heartbeat`。本例中，升级 APP 后控制板固件版本保持不变。

```json
{
  "meta": {"id": "HB-DEV001-881", "ts": "2026-12-20T08:03:10Z", "seq": 881},
  "data": {
    "deviceStatus": "ONLINE",
    "uptimeSeconds": 42,
    "firmwareVersion": "3.1.0",
    "operationalStatus": "ACTIVE",
    "machineRunning": false,
    "machineMode": "IDLE",
    "licenseStatus": "ACTIVE",
    "networkType": "4G",
    "networkStatus": "CONNECTED",
    "sensorOverallStatus": "NORMAL"
  }
}
```

### 常见问题

| 现象 | 核查内容 | 后台处理 |
| --- | --- | --- |
| 无法创建任务 | 权限、包状态、型号、设备状态、License 和 OTA 权益 | 更正不符合条件的项目，刷新后重新选择设备。 |
| 停在 PENDING | 任务运行状态、计划时间、下发服务 | 等待计划时间或核对调度日志，避免重复建任务。 |
| 停在 NOTIFIED | 在线状态、下发记录、目标编号及 ACK 序号 | 对照收发日志核实回执。已下发不代表已下载。 |
| HTTP 403 / 409 | 403 核对证书、目标归属和任务状态。409 核对授权是否过期、已用或已撤销。 | 记录错误和目标编号。排除原因后，对失败目标定向重试。 |
| 下载中断或摘要不符 | 失败码、下载日志、安装包与下发摘要 | 暂停扩批，核实原包和摘要。确认问题已解决再重试。 |
| 成功后显示旧版本 | 新心跳时间、版本来源、升级组件 | 暂停扩批，排查心跳延迟、版本字段不匹配或实际回退。 |

> **重试记录**　重试可能沿用下行消息 ID 和目标 ID，但会换发下载授权。排查时需同时核对下发时间、回执序号和目标状态。
