# BE-DEV-04 Device Retirement 工作流

实现：[apps/cloud-api/src/admin/device-retirement](../../apps/cloud-api/src/admin/device-retirement/index.ts)；OpenAPI：[contracts/rest/admin-device-retirement-api.json](../../contracts/rest/admin-device-retirement-api.json)；验收测试：[admin-device-retirement.test.ts](../../apps/cloud-api/test/admin-device-retirement.test.ts)与[超时测试](../../apps/cloud-api/test/device-retirement-timeout.test.ts)（PGlite 真实 PostgreSQL）。

## 1. 范围与事实源

| 项 | 说明 |
|---|---|
| 任务 | BE-DEV-04（P1 / 管理后台后端），依赖 BE-DEV-01、DOM-01、BE-SYNC-02、DOM-03（均已交付） |
| 状态机 | DOM-01 迁移表为唯一事实源：仅 Active/Suspended→Retired，仅 PlatformSuperAdmin，强制原因，operational 镜像 Retired；Retired 无出边（永久不可恢复） |
| 退役记录 | `device_retirements`（BE-SYNC-02 建表）：retire 创建 PENDING_CONFIRMATION；设备 deactivate（BE-SYNC-02）或本任务 force-complete 置 CONFIRMED 并完成证书停用 |
| DEC-014 实现 | 72 小时窗口已落地：Retired 默认拒绝，仅 Sync/Deactivate 限时可达；超时评估器自动完成、撤证并审计 `UNCONFIRMED_TIMEOUT` |

## 2. 端点与工作流

| 端点 | 权限 | 说明 |
|---|---|---|
| `POST /api/v1/admin/devices/{deviceId}/retire` | `device:write`（DOM-01 迁移仅 SuperAdmin） | reason + `confirm=true` 强制；事务内：生命周期迁移 + Assignment ACTIVE→ENDED + License 非终态→Revoked + Entitlement 停用 + PENDING_CONFIRMATION 记录 + DEVICE_RETIRED Outbox；**证书保持 ACTIVE** |
| `POST /api/v1/admin/devices/{deviceId}/retire/complete` | `device:write` | force-complete：reason 强制；仅 Retired + 待确认可执行；与 BE-SYNC-02 共享 `completeRetirementStep`（CONFIRMED/FORCE_COMPLETE + 撤销 ACTIVE 证书）；审计 `device.retire.force_complete` |

内部 `evaluateRetirementTimeouts` 以 `initiatedAt+72h` 为截止点批量扫描。精确边界纳入处理；每个候选在事务内条件完成并撤销 ACTIVE 证书，只有胜出者写入一次 `device.retire.timeout` SUCCESS 审计，`reason/completionMethod` 均为 `UNCONFIRMED_TIMEOUT`。重复调度或与设备确认/人工强制并发时，失败竞争者无审计、无重复撤证。

**顺序约束**（验收基准）：retire 不断证 → 设备凭 ACTIVE 证书调用 BE-SYNC-02 deactivate 确认 → 确认同事务完成断证。反向（先断证）会导致设备永远无法确认，由该顺序保证不发生。

**幂等**：已 Retired + 记录存在 → retire 重放（不重复通知）；已 CONFIRMED → force-complete 重放（不重复审计）；并发由生命周期/退役记录条件更新兜底（409）。

## 3. 验收基准与证据（vitest + PGlite）

| 验收基准 | 测试 | 结果 |
|---|---|---|
| 顺序正确，不能先断证导致设备无法确认 | 跨模块集成：retire 后证书 ACTIVE → 设备 deactivate 200 确认 → 断证；Retired 的普通接入仍为 403 | ✅ |
| 退役后业务命令全部拒绝 | Retired 后 suspend 409、assign 409、设备端 verifyDeviceCertificate 403 | ✅ |
| 仅 Active/Suspended→Retired；永久不可恢复 | 其余 4 种生命周期 409；Retired 无记录 409 CONFLICT；Retired 无出边由 DOM-01 表保证 | ✅ |
| 强制原因和确认 | 缺 reason/confirm 非 true → 400；Operator 退役 403（DOM-01 仅 SuperAdmin）；Auditor 403；未认证 401 | ✅ |
| 撤销 Assignment/Entitlement/License + DEVICE_RETIRED + 待确认记录 | 窗口闭合 ENDED、License Revoked、Entitlement enabled=false、PENDING_CONFIRMATION、Outbox 恰好 1 条、审计 SUCCESS | ✅ |
| force-complete 领域接口和审计 | 离线强制完成：CONFIRMED/FORCE_COMPLETE + 断证 + 审计；重复幂等；非法上下文 409/404/400 | ✅ |
| DEC-014 认证窗口 | 通用设备接入默认拒绝 Retired；仅待确认且 72h 内的 Sync 放行；精确边界 fail closed；Deactivate 保持专用确认/重放通道 | ✅ |
| DEC-014 超时完成 | 72h 前不处理；精确边界 CONFIRMED/UNCONFIRMED_TIMEOUT + 撤证 + 单次稳定审计；重复调度零副作用 | ✅ |
| 附加 | 重复 retire 不重复通知；响应字段与 OpenAPI 封闭一致；错误码对齐 CT-05；无 AWS 依赖 | ✅ |

契约测试：`node --import tsx --test contracts/rest/admin-device-retirement-api.test.ts`（3 项）。

## 4. 接线边界与风险

- force-complete 权限为 `device:write`（SuperAdmin/Operator 均可），任务未指定更严角色；如需 SuperAdmin 限定，一处权限点调整即可；
- DEVICE_RETIRED 通知的实际 MQTT 投递依赖下行分发器（Outbox 当前仅归档链路）；
- `evaluateRetirementTimeouts` 已提供可重复调用的领域入口；生产调度频率、告警和运行凭据属于部署接线，不在本仓库框架无关 Service 内硬编码；
- 应用层已阻断超时后的 Sync，因此调度短暂延迟不会延长临时认证能力；超时完成本身将在下一次调度执行。


## 主板复用上线顺序

1. 用仅包含 `20261205090000_board_reuse_expand` 新迁移的提交制作迁移包。扩展迁移回填申请与证书关联，旧版本继续受序列号全表唯一约束。兼容触发器在滚动升级期间为旧写入补齐关联。
2. 从完整功能提交部署接入 API、管理 API、证书签发和恢复任务、心跳消费端及管理员后台。此时放行入口受旧唯一索引约束。确认所有旧版本及在途任务已退出，存量请求仍能使用新链路领证。
3. 以完整功能提交再运行迁移 runner。切换迁移再次核对存量关联，缺失的已批准申请、超时待处理申请或待领取证书需要核实后重试。迁移成功后移除旧索引和临时触发器，现有退役详情才允许放行。
4. 用受控样机验证同一主板的 A 完成停证，B 提交、审批、领证、重启后使用新身份连接，并记录旧证书在 MQTT 和 REST 的真实拒绝结果。保留 A/B 的整机 ID、两张证书、退役与放行审计及 A 原有台账。
5. 若需要暂停新放行，在管理 API 配置 `BOARD_REUSE_DISABLED=true`。已有放行可继续提交和审批。产生双台账后，服务需保留按申请关联设备与证书的版本。

## 一键放行升级

在已完成上述切换的环境，先应用 `20261221193000_board_reuse_one_click` 迁移，保留旧版放行证据。更新设备接入 API 后，再更新管理 API 和后台页面。迁移前新版管理 API 不开放按钮，旧版接入 API 无法处理未预填指纹的放行记录。

超级管理员调用 `POST /api/v1/admin/devices/{deviceId}/retire/board-reuse` 时无需请求体。平台读取原设备的序列号，记录操作人、时间和审计日志。重复请求只返回原放行状态。旧版页面提交核验资料会返回 400，刷新至新版后再操作。

上位机按正常流程提交 CSR。平台在占用放行记录前检查新公钥，旧版已登记的指纹仍须匹配。首次有效申请在同一事务内创建为 `PENDING` 并关联放行记录，审批通过后再绑定公钥并进入发证流程。详见[主板复用放行操作说明](../主板复用放行操作说明.md)。
