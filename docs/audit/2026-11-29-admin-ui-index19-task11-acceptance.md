# 管理后台原型差异修复 11 · 候选版本签收清单

2026 年 11 月 29 日（Asia/Shanghai）。按初审第 1–30 项及同设备跨页读数核对。签收结论只覆盖各行列明的环境和断言。本地可签收的批次、任务 10 保留问题和待定项分别记录。[初审报告](2026-11-29-admin-ui-index19-review.md) · [执行计划](../管理后台原型差异修复顺序与提示词-20261129.md#L106) · [任务 10 原始结论](2026-11-29-admin-ui-index19-task10-business-regression.md)

后续本地候选已修复 D01–D05，当前状态见文末的逐项复验。下方原签收按候选 C 保留。[后续回执](evidence/admin-ui-index19-task11-2026-11-29/d01-d05-retest.json)

## 候选版本与证据范围

| 代号 | 前端 | API / 数据 | 结果范围 |
| --- | --- | --- | --- |
| C · 本地同源候选 | 源码 `8f74ad1a`，管理端最后实现提交 `ac77c45f`。本地 Vite 测试构建产出 `index-BRe186mt.js` 与 `index-D69tAfEy.css`。 | 源码 `8f74ad1a`，Cloud API 最后目录变更 `365d67c2`。本地编译及组合根、PGlite、摄取或服务夹具使用相同源码，与本分支 REST 契约匹配。 | `8f74ad1a` 相对 `ac77c45f` 只增加任务 10 报告和回执。任务 10 的同代码证据可按原范围引用。完整 SHA、源码树与编译工件指纹见回执。 |
| T · 目标环境 | 20:52:53 匿名读取公开登录页返回 200。JS `index-QqxoGQIO.js` 的 SHA-256 与任务 01 一致，CSS `index-Br5mOpa0.css` 可读。实际部署源码 SHA 为 `UNKNOWN`。 | 当前运行的管理 API 源码及迁移版本为 `UNKNOWN`。任务 01 保存的 `0fefb9fb` 是当时最近成功的部署记录。 | 匿名静态工件取证完成。C 的目标身份未确认，认证业务复验与写操作均为 `NOT_RUN`。任务 01 的失败现象按历史证据保留。 |
| H · 真机 | 设备、固件及上位机候选未绑定，实际版本为 `UNKNOWN`。 | 本轮无真实设备回包、配置应用回执、命令 ACK、图片、轮换或工单读回。 | 依赖物理设备的验证均为 `NOT_RUN`。设备状态接入和设备耗材入口切换按原条件保留。 |

[候选回执](evidence/admin-ui-index19-task11-2026-11-29/candidate-receipt.json) · [任务 01 目标基线](2026-11-29-admin-ui-index19-task01-baseline.md) · [历史迁移回执](evidence/cmp-t14-20261124/target-migration-success-20261125.json#L124)

本轮 C 通过 601 项 Vitest、58 项 Playwright、24 项 QA08 和 50 项契约测试。Playwright 先执行 02–05 的 20 项，再执行 06–09 与权限的 38 项。QA08 对 12 页的 375px、1440px 已有快照逐一比对。管理端及 API 类型检查、本地 API 编译和 141 条已交付 REST 路由校验通过。

`PASS_LOCAL` 表示 C 上实际运行的本地断言通过，或明确引用任务 10 的同运行代码证据。S、O、A、CA、CV 分别为平台管理员、平台运维人员、审计员、客户管理员、客户只读账号。下表的 `—` 表示没有独立真机验收动作。T 栏的历史记录来自相应任务，候选 C 的目标复验始终单独登记。

## 按审核项签收

| 编号与项目 | 候选／实施来源 | 角色与样本 | 验收预期 | 本地结果与可复核证据 | T／H |
| --- | --- | --- | --- | --- | --- |
| 1 · 设备群搜索 | C · 02 `4dc1f32c`，API 自 `737ced35` 支持 | S、CA；硬件 ID 唯一前缀、同别名设备、无匹配值 | 仅按硬件 ID 过滤，刷新保留结果，重置回首个结果页 | `PASS_LOCAL` 前缀命中、同别名排除、空表、刷新、重置和游标清除通过。旧 API 忽略 `serialNumber` 的版本对照引用 02。 [浏览器](../../apps/admin-web/e2e/cmp-device-workbenches.spec.ts#L5) · [API](../../apps/cloud-api/test/admin-device.test.ts) · [版本对照](2026-11-29-admin-ui-index19-task02-search.md) | `NOT_RUN`，任务 01 历史实得均为 12 行，当前根因为 `UNKNOWN` ／ — |
| 2 · 设备群关联合约及期限 | C · 06 `365d67c2` | S、A、CV；有/无关联、两份同名合约、失效游标 | 按 ID 打开详情和关联设备，返回保留筛选与可恢复页。列表用合约服务期，关联清单用设备绑定期 | `PASS_LOCAL` 独立 ID、静态权限状态、直达、两种返回、游标失效退首页及服务期/绑定期通过。旧 API 仅返回 `endAt` 时起始日 `OPEN`，以配套 API 返回 `startAt` 为关闭条件。 [浏览器](../../apps/admin-web/e2e/cmp-contract-device-access.spec.ts#L99) · [日期依据](2026-11-29-admin-ui-index19-task06-contract-navigation.md#租期核对) | `NOT_RUN` ／ — |
| 3 · 五类执行器状态 | C · 08 `4686fad0` 取证 | S；离线史、缺字段、旧 Schema、心跳与 ACK 夹具 | 搅拌器、热泵、排气扇、入料门和出料门各自使用权威反馈 | 现有传感器、心跳、历史刷新、兼容解析和命令回执断言 `PASS_LOCAL`。五类实际反馈均 `OPEN`，两页接入 `BLOCKED`，有值正向用例 `NOT_RUN`。MQTT 契约及摄取源码自 08 取证基线无变更。 [08 逐件缺口](2026-11-29-admin-ui-index19-task08-actuator-status.md) · [历史刷新](../../apps/admin-web/e2e/cmp-device-query.spec.ts#L14) · [摄取用例](../../apps/ingestion-worker/test/heartbeat-handler.test.ts) | `NOT_RUN`，历史门告警仅标 `MACHINE` ／ `NOT_RUN`，适用固件 `UNKNOWN` |
| 4 · 温度阈值跳转 | C · 04 `560922c7`、09 `ac77c45f` | S；已查询 A、切到未提交 B、失去 B 访问 | 沿已应用设备进入配置，草稿切换时禁用，刷新保留对象 | `PASS_LOCAL` A/B 先后应用、返回与刷新保留，B 的 404 和重试不显示 A，导航零命令和配置写入。 [浏览器](../../apps/admin-web/e2e/cmp-device-query.spec.ts#L200) · [请求检查](../../apps/admin-web/e2e/admin-button-intent.spec.ts#L118) | `NOT_RUN`，任务 01 跳转曾缺 `deviceId` ／ — |
| 5 · 三处趋势 | C · 07 `e45b0438` | S；A/B、零值、缺点、整桶缺失、空范围 | 查看七日趋势、ESG 概览及设备五指标与表格时区、筛选和周期一致 | `PASS_LOCAL` 三页数值、真零保留、缺点断线、空态、迟到响应、设备及日/周/月切换和 375px 通过。 [三页浏览器](../../apps/admin-web/e2e/cmp-consumable-esg.spec.ts#L15) · [字段及时间口径](2026-11-29-admin-ui-index19-task07-esg-trends.md) | `NOT_RUN` ／ — |
| 6 · 单设备配置工作台 | C · `f92a44eb`、03 `d0053692`、09 `ac77c45f` | S、A、CV；现行版本、只读入口和历史行 | 同设备读取或进入工作台。仅四个 V1 字段，写依赖权限及显式发布 | `PASS_LOCAL` 读取、JSON 校验、草稿、历史和模拟发布通过，只读门槛通过。任务 10 D05 仍为本地测试不稳定。 [浏览器](../../apps/admin-web/e2e/cmp-configuration-effective.spec.ts#L87) · [配置服务](../../apps/cloud-api/test/admin-configuration.test.ts) · [冻结字段](../../contracts/decisions/changes/DEC-018-freeze-1.0.0.md) | `NOT_RUN` ／ 应用到上位机 `NOT_RUN` |
| 7 · 查看当前配置 | C · 03 `d0053692`、API `f92a44eb` | S；已激活、入网快照、策略默认值、404 后重试 | 已授权设备 GET 返回相应来源，旧数据依规则回退 | `PASS_LOCAL` 页面读取与重试、配置来源及实际本地 Lambda 路由通过，读取未生成 Outbox。版本差异复现沿用 03。 [浏览器](../../apps/admin-web/e2e/cmp-configuration-effective.spec.ts#L29) · [组合根](../../apps/cloud-api/test/admin-lambda-composition.test.ts) · [版本对照](2026-11-29-admin-ui-index19-task03-config-read.md) | `NOT_RUN`，任务 01 两次 `NOT_FOUND`，现网错误层为 `UNKNOWN` ／ — |
| 8 · 语言、账号、告警与审计 | C · 10 `8f74ad1a` 回执，保留 CMP R01/R06、DEC-012 | 五角色，已验证或缺失邮箱，设备范围和审计详情 | 语言、本人资料、告警与审计入口按角色。审计无写入 | `PASS_LOCAL` 五角色路由、审计 GET、设备告警范围及脱敏复验。语言持久化和账号详情沿用 10 同代码浏览器证据。铃铛及未读 `OPEN`。 [权限](../../apps/admin-web/e2e/qa05-workflows.spec.ts) · [工作台入口](../../apps/admin-web/e2e/cmp-device-workbenches.spec.ts#L107) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ — |
| 9 · 工具栏及主操作样式 | C · 09 `ac77c45f` | S、CA；375px/1440px，中英文、长站点、键盘 | 硬件 ID、搜索及重置可达，收起仍见已应用条件 | `PASS_LOCAL` 四组布局、Tab、回车、空格、折叠摘要和分页重置通过，375px 表格位置仍为中文 428px、英文 464px。主色和动作图标 `OPEN`。 [键盘和布局](../../apps/admin-web/e2e/admin-button-intent.spec.ts#L14) · [同尺寸证据](2026-11-29-admin-ui-index19-task09-button-intent.md) | `NOT_RUN` ／ — |
| 10 · 概览指标及告警 | C · 05 `0f1fa871`、10 `8f74ad1a` 回执 | S、客户角色；空租户、十分钟边界、多页卡片和部分故障 | 范围、UTC 日、有效合约、设备上报授权分布和 ACTIVE 告警口径稳定 | `PASS_LOCAL` 汇总复算、五条告警、分页及区块降级通过。D02 文档偏差保留，昨日对比、峰值功率、月累计 `OPEN`。 [聚合测试](../../apps/cloud-api/test/admin-dashboard.test.ts) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ — |
| 11 · 概览设备卡动作 | C · 09 `ac77c45f` | S、CV；允许升级、离线、缺授权的设备卡 | 设备命令显式确认，升级入口进入任务列表，禁用有说明 | `PASS_LOCAL` OTA 导航零写入、拒绝原因、命令权限和取消通过。按钮顺序 `OPEN`。 [导航](../../apps/admin-web/e2e/admin-button-intent.spec.ts#L118) · [服务能力](../../apps/cloud-api/test/admin-dashboard.test.ts) | `NOT_RUN` ／ 真实命令及 OTA `NOT_RUN` |
| 12 · 查看设备遥测与静态信息 | C · 05 `0f1fa871`、07 `e45b0438`、08 `4686fad0` | S、CV；已应用/草稿对象、离线、缺报、受限设备 | 仅显示已应用对象，区分遥测时间、台账、硬件版本和固件来源 | `PASS_LOCAL` 选机、错误重试、竞争、遥测与时间显示、五页映射通过。五类执行器及真实固件采样时间按第 3 项及跨页条目保留。 [选机](../../apps/admin-web/e2e/cmp-device-query.spec.ts) · [页面单测](../../apps/admin-web/test/device-view.test.tsx) | `NOT_RUN` ／ 遥测真机对照 `NOT_RUN` |
| 13 · 图片预览与归档 | C · 09 `ac77c45f`、DEC-009 2.1.0 | S、CV；实时租约夹具、归档、签名失效、403 | 显式打开预览才创建会话，归档刷新只读，权限受限失败关闭 | `PASS_LOCAL` 两种入口、预览开启与关闭、过期刷新、权限中止和归档 GET 通过。D03 旧白名单说明保留。 [预览](../../apps/admin-web/e2e/live-image-preview.spec.ts) · [归档与审计](../../apps/admin-web/e2e/qa05-workflows.spec.ts#L319) | `NOT_RUN` ／ 实机采集 `NOT_RUN` |
| 14 · 控制按钮与风险 | C · 09 `ac77c45f`、命令目录 | S、CV；高风险及混合组、错误确认、离线门槛 | 风险标注明确，正确确认后才可提交，取消与导航不发命令 | `PASS_LOCAL` 高风险提示、确认、取消、权限及模拟终态通过。模拟命令成功无法证明设备已执行。 [命令用例](../../apps/admin-web/e2e/qa05-workflows.spec.ts#L264) · [操作页权限](../../apps/admin-web/test/device-operate.test.tsx) | `NOT_RUN` ／ 真实指令与 ACK `NOT_RUN` |
| 15 · 策略与别名 | C · 保留 BE-DEV-06、DEC-018；10 回执 | S、CA；别名元数据、有权与无权 | 别名在管理详情维护，M/N 采用 V1 已确认边界 | `PASS_LOCAL` 别名保存、清除、长度、乐观锁输入和权限复验。M/N 未纳入 V1。 [管理页单测](../../apps/admin-web/test/device-manage.test.tsx#L387) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ — |
| 16 · 命令状态与操作日志 | C · 保留 BE-DEV-05、CT-04、Part2 | S；含不同状态/级别、失败与 ACK 的日志夹具 | 命令状态与活动日志独立筛选，操作页沿用 CSV 入口取舍 | `PASS_LOCAL` 命令状态、ACK、异常和活动筛选通过，操作页不提供 CSV，导出 API 契约保留。 [命令查询](../../apps/cloud-api/test/admin-command-query.test.ts) · [控制台测试](../../apps/cloud-api/test/admin-device-console.test.ts) · [原型追踪](../../contracts/prototype-traceability.yaml#L90) | `NOT_RUN` ／ 真机 ACK `NOT_RUN` |
| 17 · 设备群四轴和站点 | C · 02 `4dc1f32c`、05 `0f1fa871`、09 `ac77c45f` | S、CA、CV；站点、四轴、分页和租户 | 已应用条件决定范围，四轴独立，重置保留客户范围 | `PASS_LOCAL` 地域联动、站点、四轴、组合搜索及客户范围回首个结果页。 [筛选回归](../../apps/admin-web/e2e/cmp-filter-layout.spec.ts#L401) · [四轴依据](../dev/DEC-010-设备状态映射.md) | `NOT_RUN` ／ — |
| 18 · 新增设备审批 | C · 保留 BE-ONB-02、CMP R02/R16；10 回执 | S、O、A；待办、已通过、拒绝与超时 | 详情按权限审批，拒绝须说明原因，审批与业务分配分步 | `PASS_LOCAL` 详情按钮、取消与拒绝必填复验，幂等、拒绝后原因读回及服务审计沿用 10。 [QA08](../../apps/admin-web/e2e/qa08-prototype.spec.ts#L224) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ 实际入网及接入激活 `NOT_RUN` |
| 19 · 管理详情与生命周期 | C · 05 `0f1fa871`、06 `365d67c2`、09 `ac77c45f` | S、O、A、CV；设备详情、历史、旧直达 | 四轴与固件有出处，媒体、告警、授权和账号作用域正确，按状态及权限提供生命周期动作 | `PASS_LOCAL` 管理入口、固定设备范围和失败关闭通过。分配、挂起、恢复、退役使用本地夹具。 [跨页](../../apps/admin-web/e2e/cmp-device-readouts.spec.ts) · [管理详情](../../apps/admin-web/test/device-manage.test.tsx) | `NOT_RUN` ／ 实际退役确认 `NOT_RUN` |
| 20 · 固件入口 | C · 09 `ac77c45f` | S、A、CV；有/无 `ota:read` | 「管理固件包」「查看升级任务」到既有工作台，明确实际提交点 | `PASS_LOCAL` 两路由、角色门槛与导航零写入通过，按钮不触发上传或新任务。 [导航与请求](../../apps/admin-web/e2e/admin-button-intent.spec.ts#L118) · [角色门槛](../../apps/admin-web/test/device-manage.test.tsx#L623) | `NOT_RUN` ／ 实际 OTA `NOT_RUN` |
| 21 · 证书摘要及轮换 | C · 保留 DEC-026、BE-CERT-03；10 回执 | S、O；证书有值、缺失、非 ACTIVE | 权限和设备条件满足才请求轮换；确认窗口和证书有效期各自表达 | `PASS_LOCAL` 展示、门槛、模拟请求和双通道回执范围沿用。证书起止上屏 `OPEN`，依据 `notBefore/notAfter`。 [设备管理](../../apps/admin-web/test/device-manage.test.tsx#L451) · [任务 10 双通道证据](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ 真机换证与实际旧证退场 `NOT_RUN` |
| 22 · 耗材筛选与联系人 | C · 保留 BE-CNS-01、DEC-008；10 D01/D04 | S、CA、CV；用本客户设备及同设备两角色对照 | 硬件 ID 检索，授权后按需查联系人，列表零预载 | `PASS_LOCAL` 搜索、未知值、授权读取和零预载。D01 原 `FAIL_LOCAL` 保留，CV 能激活入口但 GET 403、联系人未显示。D04 文档偏差保留，别名和申请行联系人 `OPEN`。 [QA08](../../apps/admin-web/e2e/qa08-prototype.spec.ts#L279) · [任务 10 实得和建议](2026-11-29-admin-ui-index19-task10-business-regression.md#有证据的偏差与定点建议) | `NOT_RUN` ／ 真机耗材读数 `NOT_RUN` |
| 23 · 耗材工单 | C · CMP R20/T12、10 回执 | S、O、A；ADMIN/DEVICE 夹具、旧单据及兼容窗口 | 按状态处理、完成或取消，分阶段备注保留并可读回 | `PASS_LOCAL` 备注、状态、历史及兼容窗口切换夹具通过。实际停用平台发起仍按任务 10 条件 `BLOCKED`。 [窗口和处理](../../apps/admin-web/e2e/cmp-consumable-esg.spec.ts#L426) · [T12](../dev/CMP-T12-设备耗材申请.md) | `NOT_RUN` ／ 设备发起、去重和处理闭环 `NOT_RUN` |
| 24 · 合约列表 | C · 06 `365d67c2`、09 `ac77c45f` | S、A、CV；同名合约、已有客户与详情直达 | 按客户/状态筛选，行内按钮按 ID 进详情，权限与详情内可用动作一致 | `PASS_LOCAL` 路由、详情与客户权限，双尺寸列表结构通过。 [按钮](../../apps/admin-web/e2e/admin-button-intent.spec.ts#L118) · [合约权限](../../apps/admin-web/e2e/cmp-contract-device-access.spec.ts) | `NOT_RUN` ／ — |
| 25 · 合约新建与关联 | C · 06 `365d67c2` 守护、10 回执 | S；已有客户、新客户、同名客户和草稿 | 客户明确后保存草稿，再自详情关联，取消可离开 | `PASS_LOCAL` 草稿、设置站点、关联、取消和详情复验。新/旧客户及重试保留 10 同代码证据。 [QA08 合约新建](../../apps/admin-web/e2e/qa08-prototype.spec.ts#L376) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ — |
| 26 · 解绑与授权摘要 | C · 06 `365d67c2`、DEC-007 | S、A；活动/历史关联和有效 License | 只选可解绑的关联，解绑后保留授权摘要及独立 License | `PASS_LOCAL` PGlite 读回解绑与不撤销授权，浏览器只读角色及详情回归通过。 [绑定及解绑服务测试](../../apps/cloud-api/test/admin-contract-device.test.ts#L285) · [浏览器](../../apps/admin-web/e2e/cmp-contract-device-access.spec.ts#L159) | `NOT_RUN` ／ 实际 License 应用 `NOT_RUN` |
| 27 · ESG 筛选、统计及导出 | C · 07 `e45b0438`、BE-ESG-02 | S、CA；日/周/月、客户作用域、异步导出 | 图表与已应用范围一致，表格保留估算值、完整率、计算版本，导出按范围和权限 | `PASS_LOCAL` 切换、空态、日期口径、导出快照和限时下载夹具通过。 [ESG 工作流](../../apps/admin-web/e2e/qa05-workflows.spec.ts#L196) · [ESG 服务](../../apps/cloud-api/test/admin-esg.test.ts) | `NOT_RUN` ／ 真实测量值对照 `NOT_RUN` |
| 28 · 单设备账号 | C · CMP R10/R17、10 回执 | S、CV；同客户两个设备及跨客户直达 | 账号入口限定已选设备，设备解除分配与全局停用分别执行 | `PASS_LOCAL` 归属、分配重试、移除和只读边界通过。跨设备检索 `OPEN`。 [账号浏览器用例](../../apps/admin-web/e2e/cmp-contract-device-access.spec.ts#L194) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | `NOT_RUN` ／ 设备账号同步 `NOT_RUN` |
| 29 · 固定权限矩阵 | C · DEC-012、CMP R18、10 回执 | S、O、A、CA、CV；历史角色 | 平台矩阵只读，两类新增平台角色按权相容原会话 | `PASS_LOCAL` 可见性与只读结构复验，权限单元逐项比对和历史角色读写证据沿用 10。 [权限](../../apps/admin-web/e2e/qa05-workflows.spec.ts#L33) · [设置测试](../../apps/admin-web/test/settings.test.tsx) | `NOT_RUN` ／ — |
| 30 · 账号生命周期 | C · CMP R07/R08/R18、10 回执 | S、A、CV；邀请、存量停用/启用与重置 | 平台由 Cognito 交付，角色、Scope、重置与状态操作受权限约束；设备账号保留独立流程 | `PASS_LOCAL` 显示、确认、禁止写入口和会话夹具通过。启停后读回、适配器、失败重试与审计沿用 10。 [设置](../../apps/admin-web/test/settings.test.tsx) · [设备账号](../../apps/admin-web/test/device-users.test.tsx) · [任务 10](2026-11-29-admin-ui-index19-task10-business-regression.md) | 真实 Cognito 读回、邮件与重新登录 `NOT_RUN` ／ — |
| 跨页 · 授权与固件 | C · 05 `0f1fa871` | S、CV；同设备有上报、离线、台账回退、缺失、跨租户 | 同一云端授权和同一固件来源规则，显示时间含义、权限边界和缺失状态 | `PASS_LOCAL`。详见下表。 [五页浏览器](../../apps/admin-web/e2e/cmp-device-readouts.spec.ts) · [PGlite 聚合与权限](../../apps/cloud-api/test/admin-dashboard.test.ts#L602) | `NOT_RUN`，任务 01 显示有差异，字段独立采样时间 `UNKNOWN` ／ `NOT_RUN` |

## 同设备五页读数

C 的离线样本为合成设备。S 在五页均读到云端授权有效与 `5.0.31（历史上报）`。同一用例组另复验在线 `7.1.0（上报记录）`、台账 `6.0.2（台账记录）` 和无授权、无固件场景。CV 外租户直达失败关闭，浏览器无该设备读数，服务端也保留既有权限响应。下表历史值是 T 的任务 01 证据。

| 页面 | C 本地授权／固件来源 | 任务 01 历史读数（授权／固件） | C 在 T／H |
| --- | --- | --- | --- |
| 概览 | 卡片 `cloudLicenseStatus`／`firmware`，查询聚合时间为 `generatedAt` | —／`5.0.31` | `NOT_RUN`／`NOT_RUN` |
| 设备群 | 列表 `license.status`／`firmware`，响应时间由 `meta.timestamp` 表示 | 授权有效／— | `NOT_RUN`／`NOT_RUN` |
| 查看设备 | 同设备详情 `license.status`／控制台 `device.firmware`，控制台聚合有 `generatedAt` | —／当时页面无固件字段 | `NOT_RUN`／`NOT_RUN` |
| 操作设备 | 已应用设备详情 `license.status`／`firmware` | 授权有效／当时页面无固件字段 | `NOT_RUN`／`NOT_RUN` |
| 管理详情 | 设备详情 `license.status`／`firmware`，心跳单独显示 | 授权有效／— | `NOT_RUN`／`NOT_RUN` |

授权取当前归属内的云端持久化状态，固件优先使用同归属的最近保留上报，再回退台账。最后心跳、响应时间和聚合时间各自记录，无法据此确定固件字段的独立采样时间或台账单独更新时间。样本 A 的真实授权生效时间、固件实际采样时间与当前目标回包仍为 `UNKNOWN`。[来源及时间规则](2026-11-29-admin-ui-index19-task05-readouts.md) · [任务 01 原始观测](2026-11-29-admin-ui-index19-task01-baseline.md)

## 本地签收与剩余输入

- **可签收范围。** 02 搜索、03 配置读取、04 阈值跳转、05 五页映射、06 合约往返及配套 API 日期、07 三处趋势、09 按钮和窄屏行为均已在 C 复验。08 已完成证据与缺报边界复评，五项真实状态接入仍为 `BLOCKED`。QA08 采用仓库已有双尺寸快照，差异沿用 05 的云端授权轴、07 的趋势标题及 09 的按钮文字与折叠入口说明。[05 快照依据](2026-11-29-admin-ui-index19-task05-readouts.md) · [07 快照依据](2026-11-29-admin-ui-index19-task07-esg-trends.md) · [09 快照依据](2026-11-29-admin-ui-index19-task09-button-intent.md)
- **任务 10 原状态。** D01 联系人按钮为 `FAIL_LOCAL`，D02 总览指南、D03 预览指南、D04 联系人追踪为文档偏差，D05 为本地测试不稳定。保留 11 项 `OPEN`，包括主色、动作图标、概览按钮顺序、铃铛与未读、三项概览统计、证书有效期、别名检索、申请行联系人和跨设备账号。沿用任务 10 的选项、影响和定点建议。[任务 10 偏差及产品待定](2026-11-29-admin-ui-index19-task10-business-regression.md)
- **目标签收输入。** 发布负责人提供同一候选的前端构建与资源指纹对应、管理 API 运行版本和所需迁移回执。验收负责人提供可用的管理员、审计员及两租户只读样本和可读取的已激活设备。先验 1、7、4、跨页，再按本清单验其他条目。需实际写入的流程依授权窗口和受控对象验收。
- **真机签收输入。** 设备及上位机负责人提供机型、软件构建和可授权设备。第 3 项五类状态逐项补 Topic、原始字段、枚举、物理含义和采样时间，入料门与出料门需可独立识别。重点业务另留实际命令 ACK、配置版本应用、实机图片、换证或设备工单回执。回执须能对应设备、版本与操作窗口。
- **产品和缺陷处置。** 产品方确认任务 10 的 11 项选择。前端负责人按 D01 定点建议处理可操作的无权按钮，测试负责人按 D05 用稳定版本键重跑。文档负责人按 D02–D04 更新说明，保留历史回执原样。

## D01–D05 后续复验

基线为任务 11 签收提交 `b825f66b`。本轮回执固定前端、Cloud API 测试和契约的 Git 树；Cloud API 运行源码树与基线一致。下表的结论适用于本轮本地候选。[本地复验回执](evidence/admin-ui-index19-task11-2026-11-29/d01-d05-retest.json)

| 编号 | 修复与实得 | 当前结果 |
| --- | --- | --- |
| D01 · 耗材联系人权限 | 客户只读账号显示「无权限查看联系方式」，没有可操作按钮，联系人请求为零。平台管理员、平台运维人员、客户管理员加载表格时请求均为零，激活按钮后各发出一次 GET 并展开联系人。独立 API 夹具仍验证只读角色 403、客户管理员越界及设备不存在均 404，列表 DTO 无联系人字段。 [浏览器四角色对照](../../apps/admin-web/e2e/cmp-consumable-esg.spec.ts#L16) · [服务权限](../../apps/cloud-api/test/admin-consumable.test.ts#L349) | `PASS_LOCAL` |
| D02 · 总览分页和时间口径 | 现行指南写明硬件 ID 升序、每页十台、`devicePage` 与 `deviceCardPage` 及 `generatedAt` 的时间用途。早期 CMP-02 记录保留并链接现行指南。浏览器和服务回归验证翻页、租户边界及聚合。 [总览指南](../BE-DASH-01-管理后台总览聚合API.md) · [分页浏览器](../../apps/admin-web/e2e/cmp-account-dashboard.spec.ts#L7) · [聚合用例](../../apps/cloud-api/test/admin-dashboard.test.ts) | `PASS_LOCAL` |
| D03 · 预览准入说明 | DEV 指南以 DEC-009 2.1.0 记录设备本地启用、服务端准入和查看租约，保留 2.0.0 的历史链接。决策引用、无查看者的 `IDLE`、共享流、失权和归档读取夹具通过。 [摄像头指南](../dev/DEC-009-摄像头交互语义.md) · [租约服务测试](../../apps/cloud-api/test/live-image-leases.test.ts) · [共享查看者](../../apps/admin-web/e2e/live-image-shared-viewers.spec.ts) | `PASS_LOCAL` |
| D04 · 联系人接口追踪 | 原型追踪表改指 `getConsumableContact`。BE-CNS-01 同步列表零预载、许可角色按需读取、403 和 404 的含义。追踪表、OpenAPI 和服务回归一致。 [原型追踪表](../../contracts/prototype-traceability.yaml#L157) · [耗材指南](../dev/BE-CNS-01-耗材状态投影与查询API.md) · [OpenAPI](../../contracts/rest/admin-consumable-api.json#L84) | `PASS_LOCAL` |
| D05 · 配置历史版本定位 | 固定夹具让型号 v1 排在设备 v1 前。恢复测试使用设备 v1 的 `versionId`，校验恢复阈值 72.5，随后发布并经本地 Sync 读回。完整 Sync 套件 19 项通过，定向用例另独立重跑三次，均通过。 [Sync 断言](../../apps/cloud-api/test/device-sync.test.ts#L815) · [回执](evidence/admin-ui-index19-task11-2026-11-29/d01-d05-retest.json) | `PASS_LOCAL` |

本轮通过 594 项 Vitest、33 项 Playwright、2 项耗材页 QA08 和 48 项契约与追踪测试。前端与浏览器测试类型检查通过。11 项产品选择继续为 `OPEN`，目标环境及真机复验仍为 `NOT_RUN`。[任务 10 产品待定项](2026-11-29-admin-ui-index19-task10-business-regression.md#待用户确认的产品选择)
