# BE-DEV-02 Device Assignment API

实现：[apps/cloud-api/src/admin/device-assignment](../../apps/cloud-api/src/admin/device-assignment/index.ts)；OpenAPI：[contracts/rest/admin-device-assignment-api.json](../../contracts/rest/admin-device-assignment-api.json)；验收测试：[admin-device-assignment.test.ts](../../apps/cloud-api/test/admin-device-assignment.test.ts)（PGlite 本地 PostgreSQL）。

## 1. 范围与事实源

| 项 | 说明 |
|---|---|
| 任务 | BE-DEV-02（P1 / 管理后台后端），依赖 BE-DEV-01、DOM-01、DOM-03（均已交付） |
| 生命周期 | DOM-01 迁移表为唯一事实源：仅 Onboarded/Assigned 允许分配；首次分配 Onboarded→Assigned 经 `transitionLifecycle`（该迁移仅 PlatformSuperAdmin，Operator 触发领域层 403） |
| 通知 | CT-04 notification-catalog：`ASSIGNMENT_CHANGED`（deviceAction=SYNC），经 Outbox 下发（投递由下行分发器负责，本任务不直接发布 MQTT） |
| 功能边界 | 不自动创建 License（BE-LIC 任务）；不做设备端同步执行 |

## 2. 端点与语义

| 端点 | 权限 | 说明 |
|---|---|---|
| `POST /api/v1/admin/devices/{deviceId}/assignment` | `device:assign`（SuperAdmin/Operator） | 分配或调整归属，或按当前分配 ID 更新客户类型 |
| `GET /api/v1/admin/devices/{deviceId}/assignments` | `device:read` | Assignment 历史（授权窗口），assignedAt 倒序，上限 50；客户角色只读本客户当前设备在本客户名下的记录 |

### CP-11 购买与租赁（2026-12-22 云端本地 PASS）

同一 POST 接口接受下列互斥请求。字段 `customerType` 只属于对应的设备分配记录，新旧记录均允许未设置。使用已有站点或内联新建站点时均可传类型。合约首次关联自动分配时留空。

| 操作 | 示例请求体 |
| --- | --- |
| 新分配 | `{"customerId":"c1","siteId":"s1","customerType":"Purchased"}` |
| 存量补录 | `{"assignmentId":"a1","expectedCustomerType":null,"customerType":"Leased"}` |
| 修改 | `{"assignmentId":"a1","expectedCustomerType":"Leased","customerType":"Purchased"}` |
| 清空 | `{"assignmentId":"a1","expectedCustomerType":"Purchased","customerType":null}` |

- 仅改标记适用于 Assigned、Licensed、Active、Suspended 的当前有效分配。必须使用历史接口返回的当前分配 ID 和原值。仅改标记不允许夹带客户或站点字段。类型仅接受上述两种大小写和 JSON 空值。
- 持有设备锁后核对设备、分配、归属、窗口及原值。记录已失效或原值过期返回 409，刷新后再决定。目标值已生效时按幂等重试处理。实际修改仅更新 `device_assignments.customer_type`，与成功审计 `device.assignment.customer_type` 和一次本机通知同事务提交。
- 换站或转客按原规则新建分配窗口，未指定类型时为 `null`，不继承旧窗口。相同客户和站点的普通请求省略类型时保留原值。要改类型请使用按 ID 更新的请求，直接在重复分配中传入不同类型返回 409。
- 先应用[数据库迁移](../../packages/database/prisma/migrations/20261222114500_customer_type/migration.sql)，再部署服务和页面。上位机按[设备 API](../api/device-api.bio-nexa.com.md)接入。目标环境及实机待验。

### 归属变更规则

- **Authorization Window / 历史**：`device_assignments` 每行即一段授权窗口 `[assignedAt, endedAt)`；再分配闭合当前 ACTIVE 行（ENDED + endedAt）并开启新行；部分唯一索引保证每设备至多一条 ACTIVE；
- **幂等**：目标 customerId+siteId 与当前 ACTIVE 一致，且类型省略或相同 → `replayed=true`、`notification=null`，无写入/通知/审计；并发首次分配撞唯一索引 → 回读胜出记录，同目标重放、异目标 409 CONFLICT；
- **并发状态保护**：设备归属更新携带生命周期条件（Onboarded/Assigned），并发状态变更 → 409；
- **通知**：每次真实变更恰好一个 Outbox 事件（topic `bnx/device/{id}/notification`，data `{type: ASSIGNMENT_CHANGED, action: SYNC}`）。

## 3. 原验收基准与证据（vitest + PGlite，9 项）

| 验收基准 | 测试 | 结果 |
|---|---|---|
| 跨 Customer Site 被拒绝 | B 的 Site + A 的 customerId → 400 VALIDATION_FAILED；Customer/Site/设备不存在 → 404 | ✅ |
| 合法分配更新历史并生成一次通知 | 首次分配：Onboarded→Assigned + 状态历史 + 授权窗口 ACTIVE + Outbox 恰好 1 条 + SUCCESS 审计；再分配：旧窗口闭合、新窗口开启、Outbox 恰好 2 条（每次变更一条） | ✅ |
| 重复请求幂等 | 同目标再请求 → replayed=true、notification=null，分配行/通知/审计数量不变 | ✅ |
| 仅 Onboarded/Assigned 合法 | PendingOnboarding/Licensed/Active/Suspended/Retired → 409 DEVICE_STATE_NOT_ALLOWED | ✅ |
| 角色边界 | Operator 首次分配 → 403（DOM-01）且状态未变；Operator 再分配 → 200；Auditor/Customer → 403；未认证 → 401 | ✅ |
| 附加 | 历史接口 Customer 隔离（跨 Customer 403）；响应字段与 OpenAPI 封闭一致；错误码对齐 CT-05；无 AWS 依赖 | ✅ |

契约测试：`node --import tsx --test contracts/rest/admin-device-assignment-api.test.ts`（3 项）。

## 4. 未决风险

- 首次分配（Onboarded→Assigned）的 DOM-01 角色约束（仅 PlatformSuperAdmin）窄于 API 权限点 `device:assign`（含 PlatformOperator）：当前以领域层为准拒绝并返回 403；若产品确认 Operator 可首分配，需先调整 DOM-01 迁移表（状态机事实源），而非放宽本接口；
- ASSIGNMENT_CHANGED 的 MQTT 实际投递依赖下行分发器（Outbox Publisher 当前仅归档链路）；通知可达性由后续下行链路任务验证；
- 分配不触发设备端 SYNC 执行，仅通知；设备拉取差异由 Sync 接口（BE-SYNC）负责。
