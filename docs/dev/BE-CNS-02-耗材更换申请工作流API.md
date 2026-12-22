# BE-CNS-02 耗材更换申请工作流 API

实现：[apps/cloud-api/src/consumable/request-service.ts](../../apps/cloud-api/src/consumable/request-service.ts) + [request-handler.ts](../../apps/cloud-api/src/consumable/request-handler.ts)；状态机领域规则：[packages/domain/src/consumable.ts](../../packages/domain/src/consumable.ts)；OpenAPI：[contracts/rest/admin-consumable-request-api.json](../../contracts/rest/admin-consumable-request-api.json)；验收测试：[admin-consumable-request.test.ts](../../apps/cloud-api/test/admin-consumable-request.test.ts)。

> 证据治理：当前本地全仓证据命令为 `pnpm verify`；精确快照与整改闭环见 [全面复盘检查报告](../audit/BE-LIC-CON-CFG-CNS-DUSR-ALM-ESG全面复盘检查报告-2026-09-08.md)。目标 AWS 验收必须按 [证据采集说明](../audit/evidence/BE-LIC-CON-CFG-CNS-DUSR-ALM-ESG-AWS验收证据采集说明.md) 生成与待发布提交绑定的回执，并通过 `pnpm check:aws-admin-business-evidence`；缺失回执不得以本地测试替代。

## 1. 范围与事实源

| 项 | 说明 |
|---|---|
| 任务 | BE-CNS-02（P2 / 管理后台后端），依赖 BE-CNS-01、AUTH-01、DOM-03、DEC-008（均已交付） |
| 耗材类型 | CP-04 按[中英文对照表](./DEC-008-耗材名称来源与阈值.md)显示活性碳包和特制活性菌。创建、筛选、详情与汇总均保留 `CARBON_FILTER`、`BIO_ADDITIVE` 编码，历史备注保留原文 |
| 状态机 | 领域层迁移表：PENDING→PROCESSING→COMPLETED，PENDING/PROCESSING→CANCELLED；跳级/重复处理/终态迁移 → 409 CONFLICT（与 DB CHECK 大写枚举一致） |
| 幂等 | 同设备同耗材存在开放申请（PENDING/PROCESSING）时重复创建 → 200 返回现有记录 `replayed=true`（无写入/审计）；部分唯一索引 `consumable_requests_one_open_per_device_type`（migration `20260829110000`）并发兜底（P2002 → 重读幂等） |
| 状态迁移 | If-Match 乐观锁（version 条件更新，漂移 → 409 VERSION_CONFLICT）+ 状态条件（并发漂移 → 409）；complete/cancel 强制备注；DOM-03 审计（create/process/complete/cancel 各一次） |
| 授权 | 创建/处理/完成/取消仅授权角色（device:write = PlatformSuperAdmin/PlatformOperator）；查询 device:read + Customer 租户隔离（跨 Customer 详情 → 404，不泄露存在性） |
| 历史字段 | requestedBy/requestedAt/source（ADMIN 或 DEVICE）/processedBy/stageNotes/processNote/completedAt；终态行保留可查询 |
| 工单位置 | 新工单记录建单时的站点、区域和子区域，列表和详情读回相同快照。历史未知值返回 null，不使用当前归属补齐。设备新工单的申请时间取原事件时间 |
| 功能边界 | 设备端使用独立的 mTLS REST 入口，默认关闭，按设备和构建准入，见 [CMP E/T12](CMP-T12-设备耗材申请.md)。工单派遣、库存、物流及短信联系不在此流程范围内 |

## 2. 端点

| 端点 | 权限 | 说明 |
|---|---|---|
| `POST /api/v1/admin/consumable-requests` | `device:write` | 兼容窗口内创建（201；开放申请重复 → 200 replayed）；设备须存在、已分配 Customer、非 Retired |
| `GET /api/v1/admin/consumable-requests` | `device:read` | 按建单归属、硬件 ID、状态和类型筛选，返回分页列表和分类未结数。Customer 角色强制本客户 |
| `GET .../{requestId}` | `device:read` | 详情（跨 Customer → 404） |
| `POST .../{requestId}/process` | `device:write` | PENDING→PROCESSING（If-Match；记录 processedBy） |
| `POST .../{requestId}/complete` | `device:write` | PROCESSING→COMPLETED（If-Match + 完成备注必填；记录 completedAt） |
| `POST .../{requestId}/cancel` | `device:write` | PENDING/PROCESSING→CANCELLED（If-Match + 强制原因） |

### CP-03 按实际申请展示需求（2026-12-21）

- `status=OPEN` 包含 `PENDING` 和 `PROCESSING`。可指定单一状态，省略状态时包含历史。保留 `customerId`、`deviceId`、`consumableType` 和硬件 ID `serialNumber` 筛选，新增 `region`、`subregion`、`siteId`。位置精确匹配工单快照，硬件 ID 按入网序列号做忽略大小写的字面包含匹配。
- 按 `requestedAt` 和 `id` 降序。每页默认 50 条，`limit` 范围 1～100。使用 `meta.nextCursor` 请求下一页，末页为 null。格式错误、越权或无效游标返回 400。上一页末单结单后仍可定位，翻页不会因此跳过下一单。
- `meta.openCounts` 按当前筛选与租户范围分别返回 `CARBON_FILTER`、`BIO_ADDITIVE` 的未结工单数，独立于页码。一次列表查询在同一数据库快照中读取明细和汇总。按工单计数，多次上报关联同一张工单只算一次。仅查终态时两项均为 0。
- 硬件 ID 随列表返回。转客或迁站不改写工单归属，历史位置缺失保持 null。总览和控制台的 `consumableDemand` 只返回当前设备和客户匹配的未结类型、状态。兼容字段 `consumables` 仍保留。
- 发布前在 CP-02 迁移之后执行[分页索引迁移](../../packages/database/prisma/migrations/20261221232000_consumable_request_paging/migration.sql)。该迁移只增加两个索引，已有设备外键无需重建。先升级服务，再发布管理页。

## 3. 验收基准与证据（vitest + PGlite）

| 验收基准 | 测试 | 结果 |
|---|---|---|
| “未处理→正在处理→完成处理”完整可复验 | 创建 PENDING（source=ADMIN/requestedBy/requestedAt）→ process（processedBy）→ complete（stageNotes.completion/completedAt）；版本递增；终态可再查询 | ✅ |
| 跳级、重复处理失败 | PENDING→COMPLETED 409；COMPLETED→PROCESSING/重复完成 409；终态不可迁移 409 | ✅ |
| 重复申请幂等 | 开放申请重复创建 200 replayed=true 返回现有记录（无新行/新审计）；PROCESSING 仍幂等；不同耗材互不影响；完成后可再申请 | ✅ |
| If-Match | 缺失 400；漂移 409 VERSION_CONFLICT；写被拒无审计污染 | ✅ |
| 跨 Customer / 未授权角色失败 | CustomerAdmin 创建/处理 403（无 device:write）；跨 Customer 详情 404、列表隔离；Auditor 只读；未认证 401 | ✅ |
| 完成后保留完整历史 | 终态行含全部历史字段；审计 create/process/complete/cancel 各恰好一次 | ✅ |
| CP-03 分页与归属 | 两区域、多设备、两类耗材、同时间翻页、前页末单结单、203 条取消历史、跨客户与缺失位置 | ✅ |
| 附加 | 非法类型 400；设备不存在 404；未分配 Customer/Retired 409；DTO 与契约一致；无 AWS 依赖 | ✅ |

领域单测：`packages/domain/test/consumable.test.ts`（状态机回归）。契约测试：`node --import tsx --test contracts/rest/admin-consumable-request-api.test.ts`。

## 4. 未决风险

- 设备端 V1 载荷、实际联调及切换前提见 [CMP E/T12](CMP-T12-设备耗材申请.md)。
- 阶段备注使用 `stageNotes`，同时兼容原 `processNote`。审计 reason 继续记录单次操作的备注。
- 无独立状态历史表（历史 = 终态行 + 审计日志，与 DEC-009 审计模型一致）。

### CMP A/T05（R20）分阶段备注

- 创建后的 `stageNotes.request` 属于申请。处理选填 `processing`，完成必填 `completion`，取消必填 `cancellation`。状态、版本、阶段备注与原审计在同一事务更新。旧字段 `processNote` 继续提供最近一次实际填写的备注，用于旧客户端读回。
- 新操作保存 `RECORDED`。迁移只从唯一匹配的成功审计恢复阶段备注，标记 `AUDIT` 并保留审计 ID。旧创建审计用同一事务的精确数据库时间及客户、设备、耗材、申请人匹配，旧迁移审计用工单 ID、状态及前后版本匹配。空白、失败、冲突或无法唯一对应的证据不分配阶段。旧字段中尚未在阶段备注出现的文本保留在 `stageNotes.legacy`，标记为阶段未确认。
- 版本切换先加列和回填，再上新版 API 与前端。旧 API 仅写旧字段时仍保留旧审计，新 API 读回该字段作为未确认历史备注，并在下一次新阶段写入前保存它。相同迁移中的数据回填可重跑以恢复旧写入的可靠审计，已有阶段记录优先。
- 管理创建提交 `ADMIN` 来源。T12 在设备认证及申请标识校验之后复用工单持久化、阶段备注与处理权限。
