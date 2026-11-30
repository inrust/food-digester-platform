# 管理后台原型差异修复 08 · 执行器状态取证

2026 年 11 月 29 日（Asia/Shanghai）。以本地 `e45b0438` 为实现基线，核对审核第 3 项。五类执行器目前都缺少可核验的独立状态字段和适用固件证据，逐项记为 `OPEN`。两页状态接入为 `BLOCKED`，真机联调为 `NOT_RUN`。本轮提交仅含取证和验证记录。[完整审核](2026-11-29-admin-ui-index19-review.md)

## 逐项核对

| 部件 | 已有字段、来源与时间 | 字段及固件缺口 | 查看／操作接入与真机 |
| --- | --- | --- | --- |
| 搅拌器 | Telemetry 的 `currentAmp` 是电机电流（A），控制台显示最新整点桶的均值、最小、最大值。Heartbeat 的 `machineRunning` 与 `machineMode` 是整机读数。命令目录有正向、反向及停止操作。 | 缺独立的实际转动、停止及方向反馈字段、枚举与采样时间。电流的来源是否专属于搅拌器也未签认。适用固件 `UNKNOWN`。 | 状态上报 `OPEN` · 两页接入 `BLOCKED` · 真机 `NOT_RUN` |
| 热泵 | Telemetry 的 `heatTemperatureC` 是加热器温度（°C），页面标为「热泵温度」。Heartbeat 的 `HEATING` 是整机模式。加热启停命令及回执对应命令生命周期。 | 缺热泵实际运行反馈、枚举、采样时间和机型／固件对应关系。适用固件 `UNKNOWN`。 | 状态上报 `OPEN` · 两页接入 `BLOCKED` · 真机 `NOT_RUN` |
| 排气扇 | 命令目录有 `EXHAUST_ON`／`EXHAUST_OFF`。现有气体传感器值及健康状态随各自 Telemetry 或 Heartbeat 更新。 | 缺独立的排气扇实际转动、停止反馈字段与采样时间。适用固件 `UNKNOWN`。 | 状态上报 `OPEN` · 两页接入 `BLOCKED` · 真机 `NOT_RUN` |
| 入料舱门 | Telemetry 的 `feedingWeightKg` 是输入重量。现网样本有历史 `DOOR_OPEN` 告警，详情的 `component` 为 `MACHINE`。 | 缺能辨认入料门的开闭反馈、缺报语义和采样时间。告警发生时间无法代替门状态采样时间。适用固件 `UNKNOWN`。 | 状态上报 `OPEN` · 两页接入 `BLOCKED` · 真机 `NOT_RUN` |
| 出料舱门 | Telemetry 的 `dischargeWeightKg` 是排出重量。Heartbeat 的 `DISCHARGING` 是整机模式。现网门告警同样只标 `MACHINE`。 | 缺能辨认出料门的开闭反馈、缺报语义和采样时间。适用固件 `UNKNOWN`。 | 状态上报 `OPEN` · 两页接入 `BLOCKED` · 真机 `NOT_RUN` |

协议原稿第 10 页把 `machineRunning`、`machineMode` 定义为整机状态，把 `sensorOverallStatus` 定义为传感器健康。第 11 页给出电流和温度，第 13–15 页分别描述告警、运行审计事件和命令回执。冻结的 Heartbeat 和 Telemetry Schema 均封闭字段集合。Heartbeat 摄取把传感器健康写入 `device_latest_state.sensor_status`，控制台只读取 overall、temperature、humidity、weight、gas 五项。其 `observedAt` 来自最后心跳，连接时效采用 600 秒阈值。Telemetry 整点聚合的 `observedAt` 是桶起点。操作页的摘要来自设备详情的四个状态轴，ACK 归于命令历史。[通信原稿](../Device-Cloud%20Communication%20Design.pdf) · [Heartbeat 契约](../../contracts/mqtt/schemas/heartbeat.schema.json) · [Telemetry 契约](../../contracts/mqtt/schemas/telemetry.schema.json) · [控制台投影](../../apps/cloud-api/src/admin/device-console/service.ts) · [操作页](../../apps/admin-web/src/pages/device-operate/DeviceOperatePage.tsx)

Alarm 的 `component` 是可选字符串。摄取侧的 `CLEARED` 按设备及告警码关闭活动告警，后台的告警工作流也可将告警清除。Event 的 `eventType` 与 `remarks` 是通用事件字段，图片证据测试中的 `DOOR_OPEN` 是测试夹具。ACK 保存命令关联、结果和时序。以上记录各有业务含义，均未提供按具体执行器维护的当前反馈。[Alarm 契约](../../contracts/mqtt/schemas/alarm.schema.json) · [Alarm 摄取](../../apps/ingestion-worker/src/signals/alarm.ts) · [Event 契约](../../contracts/mqtt/schemas/event.schema.json) · [图片证据测试](../../apps/admin-web/e2e/evidence-image.spec.ts) · [ACK 摄取](../../apps/ingestion-worker/src/signals/ack.ts)

## 现网样本和固件边界

- 约 19:54 使用已登录的平台管理员会话，只读查询任务 01 的离线样本 A。查看页最后心跳为 11 月 27 日 13:25:52。五项传感器均显示「历史状态（正常）」，可见热泵温度 0 °C 与马达电流 0 A。操作页显示离线、已激活、运行、授权有效，活动记录与查看页对上同三条门告警。
- 三条 `DOOR_OPEN` 告警发生于 11 月 11 日 10:24:13、11:02:35、17:24:35。逐条打开告警详情，均为已清除，部件均为 `MACHINE`，描述均为 `Door Open`。这确认了云端有通用告警历史。原始上行报文、具体舱门、告警当时的设备构建及当前门状态仍为 `UNKNOWN`。
- 任务 01 概览曾显示样本 A 的版本 `5.0.31`。该读数无法绑定到 11 月 11 日告警时的固件，也未提供该版本对五项状态的支持矩阵。任务 01 保存的部署候选 `0fefb9fb` 与本地基线的 MQTT Schema 及 DEC-013 转换程序一致，现网实际服务提交仍沿用任务 01 的 `UNKNOWN`。[任务 01 只读基线](2026-11-29-admin-ui-index19-task01-baseline.md)
- `1.0.5`、`1.0.6` 是仓库 Heartbeat 示例／夹具版本。DEC-013 在 `2026-12-03T09:46:26Z` 前兼容旧嵌套 Heartbeat、`DISCHARING` 拼写及电流字段别名 `motorCurrentAmp`。兼容规则按报文格式与接收时间判断。已存的 QA-09 固件准备回执是不可物理执行、未签名的测试材料，11 月 25 日联调回执也缺少已签认的实机/上位机构建，两者均不能充当五项的固件支持证据。[旧格式契约](../../contracts/decisions/changes/DEC-013-freeze-1.0.0.md) · [Heartbeat 夹具](../../contracts/mqtt/fixtures/heartbeat.fixtures.json) · [固件准备回执](evidence/qa-09-a2-a5-2026-10-13/a2-firmware-preparation-summary.json) · [实机前置记录](evidence/cmp-t14-20261124/target-r19-r20-20261125.md)

## 验证结果

| 场景 | 已验证 | 五项实际状态验收 |
| --- | --- | --- |
| 有值 | 本地夹具验证整机模式落库、传感器健康及遥测正常摄取和展示。命令成功 ACK 进入命令详情。现网可读到有值的历史传感器和门告警。 | 五项正向用例 `NOT_RUN`，缺独立状态样本。 |
| 缺失 | 缺运行时数据的控制台响应验证为空的五项传感器、无观测时间、遥测为空。页面有缺失和无观测状态，设备固件可回退台账。 | 缺字段边界已核对，五项适配 `BLOCKED`。 |
| 离线历史 | 现网样本与本地 Chromium 验证历史传感器显示。PGlite 覆盖 600 秒边界、历史值保留与新心跳恢复。两页均未把历史告警或命令回执映射为部件状态。 | 五项历史状态与恢复 `NOT_RUN`。 |
| 旧固件 | 已通过 DEC-013 兼容期内转换、冲突拒绝和截止边界测试。已验证旧 API 缺状态或来源时的现有页面逻辑。 | 旧固件的五项实际支持范围 `UNKNOWN`，实机 `NOT_RUN`。 |

本地通过 98 项摄取、查询与页面 Vitest，40 项 MQTT／REST 契约测试和 11 项 Playwright。线上操作限于查询和打开三条历史告警详情。样本用代号表示，未下发设备命令。[摄取用例](../../apps/ingestion-worker/test/heartbeat-handler.test.ts) · [控制台用例](../../apps/cloud-api/test/admin-device-console.test.ts) · [命令用例](../../apps/ingestion-worker/test/signals-ack.test.ts) · [浏览器历史用例](../../apps/admin-web/e2e/cmp-device-query.spec.ts)

五项关闭各自 `OPEN` 所需的最小证据是设备方确认的机型与固件／上位机构建、上行 Topic 与原始字段、每个状态码的物理含义及采样时间，以及可对应到同一设备和构建的脱敏上行样本。门状态样本需能分别标识入料门与出料门。若现有设备只具备整机告警或命令回执，驱动反馈、正式协议及云端投影属于待确认的扩展。
