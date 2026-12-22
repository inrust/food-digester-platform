# CMP E/T12 · R20 与 CP-02 设备耗材申请

## V1 协议与上位机操作

2026-12-21 云平台本地验收通过。设备接口 `POST /api/v1/device/consumable-requests` 已进入[正式 OpenAPI](../../contracts/rest/device-consumable-request-api.json)和[交付清单](../../contracts/rest/delivered-openapi-manifest.json)，默认关闭。已支持原 R20 V1 报文，旧管理端创建能力保留。

1. 操作员选择 DEC-008 的两种类型之一。客户、设备、站点、区域、版本、流水号和时间均无需输入。
2. [上位机本地参考实现](../../scripts/device-simulator/consumable-requests.ts)按本机隔离持久化队列。每次新申请调用 `enqueue(type)`，一次性写入 V1、类型、唯一标识和原始 UTC 时间。联网后按 `pending()` 取出标识，调用 `deliver(key)`，自动补上当前构建的 `clientVersion`。上位机应绑定本机 mTLS 连接，应用升级后也沿用已入队的申请。禁止把旧队列转给其他设备。
3. 网关和 AUTH-03 从证书验证设备。设备须为 Active，设备、客户、站点和当前有效分配必须一致，客户和站点均须启用。申请发生时间须在本次分配生效至收件时间之间，含两端。正文不得携带客户或设备 ID，禁止以补报时间替换发生时间。
4. 工单来源为 `DEVICE` 时，新单 `requestedAt` 为原事件时间，回执另记收件时间。管理端 API 返回首次建单时的 `siteId`、`siteName`、`region`、`subregion`，未知值为空。站点后续变更不改历史。发生与收件之间若同一分配下的站点资料被编辑，保存收件建单时的资料。

**CP-04 名称与申请值（2026-12-22）**

| 上位机中文选项 | 上位机英文选项 | `consumableType` |
| --- | --- | --- |
| 活性碳包 | Activated Carbon Bag | `CARBON_FILTER` |
| 特制活性菌 | Special Active Bacteria | `BIO_ADDITIVE` |

切换语言只更新选项文案。发送申请和重试时使用原编码，传入展示名称会返回 400。原有离线队列、申请标识和备注无需转换。上位机实机显示待验。

以下示例由客户端自动形成。构建标识仅供本地测试，原协议中的 `note` 仍可选。

```json
{
  "schemaVersion": 1,
  "clientVersion": "t12-controlled-uplink.1",
  "requestKey": "offline-id",
  "consumableType": "CARBON_FILTER",
  "occurredAt": "2026-08-28T12:00:00.000Z"
}
```

设备端应持久化申请标识与申请内容。离线补报、重启恢复、超时或 5xx 重试沿用该标识及原始内容。服务器按设备和申请标识去重，比较标准化后的协议版本、类型、发生时间及备注。构建版本仅用于准入。即使工单已完成，同一有效归属下的合法重试仍返回原工单 ID。完成或取消后如需新的同类耗材，使用新标识。

| 响应 | 设备端处理 |
| --- | --- |
| 201 `CREATED` | 保存返回的工单 ID 并结束上报。 |
| 200 `LINKED_OPEN` / `REPLAYED` | 保存返回的工单 ID 并结束上报。同设备、同客户、同耗材已有待处理或处理中工单时关联该单，保留其来源和阶段备注。 |
| 超时、5xx 或回执不匹配 | 保留原申请，稍后重试。只在成功状态、结果、申请标识和工单 ID 校验通过并保存回执后移出队列。 |
| 400 | 记录请求错误，修正格式或版本后再提交。 |
| 401 / 403 / 404 | 记录认证、准入或入口可用性问题，等待条件恢复。 |
| 409 `IDEMPOTENCY_CONFLICT` | 核对已保存的申请内容。新业务申请使用新标识。 |
| 409 `CONFLICT` | 核对设备生命周期、当前分配及工单状态。历史事件和前客户未结单须隔离，不得自动改时间或换标识转给新客户。 |

设备新建工单记录 `DEVICE` 来源，申请备注写入 T05 的申请阶段。关联已有开放工单时，关联事件及设备备注写入该次操作审计。处理、完成、取消仍沿用 T05 的 If-Match、状态机和阶段备注。既有 ADMIN 工单继续支持查询、处理、完成和取消。

## 本地验证、启用与回退

- [本地回归](../../apps/cloud-api/test/admin-consumable-request.test.ts)使用网关证书夹具、真实 Lambda 路由和 PGlite。另用 [CDK 合成测试](../../infra/test/deployment-config.test.ts)验证名单只传入 Device API，用 [Playwright](../../apps/admin-web/e2e/cmp-consumable-esg.spec.ts)模拟管理端接口验证工单处理和兼容切换。没有验证真实 TLS 握手或实际 APP。
- 后续发布先应用[新增位置字段的迁移](../../packages/database/prisma/migrations/20261221230000_consumable_request_location/migration.sql)，保留存量工单、处理历史和设备申请回执。空位置信息不得从设备当前归属推断。
- 仅在确定受控设备与构建后，使用 CDK 上下文 `deviceConsumableRequestTargets` 指定设备 ID 到构建版本的 JSON 映射。例如本地测试值 `{"device-test-01":"cp02-test.1"}`。合成时拒绝无效项，服务端读取 `DEVICE_CONSUMABLE_REQUEST_TARGETS`，缺失、空映射或无效配置时关闭入口并返回 404。启用时设备 ID 和构建版本必须同时精确匹配。构建版本是客户端声明值，不能替代设备身份认证。
- 实际 APP、设备与部署环境均为 `NOT_RUN`。使用已分配设备验证首次提交、断网重启后补报、丢回包重试、转客隔离和后台逐阶段读回。保留脱敏设备编号、APP 版本、申请标识、工单 ID 和请求编号。签收后再确认开放批次和旧入口兼容窗口。
- 本轮未设置管理端截止时间。兼容窗口确定后，旧管理 API 可通过 `ADMIN_CONSUMABLE_REQUEST_CREATE_UNTIL` 设置 UTC 截止时间。该配置生效后页面隐藏发起入口，旧 API 在截止时间前仍可创建，此后拒绝新建。
- 回退时清除管理端截止时间，恢复平台发起入口及旧端 API。清除设备准入名单可停止设备受理，保留工单和回执。重新开放后在原有效归属下使用原标识重试。
