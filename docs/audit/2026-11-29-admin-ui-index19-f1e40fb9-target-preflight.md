# 管理后台 `f1e40fb9` 目标复验准备

2026 年 11 月 29 日（Asia/Shanghai）。候选为 `f1e40fb933002679eb34350d706bc58d1ad45fab`。本轮已完成公开工件和发布记录的只读核对。候选目标签收为 `BLOCKED`，四项认证业务复验均为 `NOT_RUN`。任务 10 的 11 项产品选择继续为 `OPEN`。[任务 11 签收清单](2026-11-29-admin-ui-index19-task11-acceptance.md) · [候选本地回执](evidence/admin-ui-index19-task11-2026-11-29/d01-d05-retest.json) · [本轮只读回执](evidence/admin-ui-index19-f1e40fb9-target-2026-11-29/preflight.json)

## 11 月 30 日 AWS 只读复核

STS 已确认 `esgiot-readonly` 为账号 `065986019555` 的 `FDP-ReadOnlyOps`，并读到 `ap-southeast-1` 中的 `fdp-test-app`。前端和 API 工件均与 `f1e40fb9` 不匹配，当前候选入场为 **`BLOCKED`**。搜索、配置读取、阈值跳转和跨页读数仍为 `NOT_RUN`。[AWS 只读回执](evidence/admin-ui-index19-f1e40fb9-target-2026-11-29/aws-readback-2026-11-30.json)

| 核对项 | 11 月 30 日实得 | 候选状态 |
| --- | --- | --- |
| 前端 | `admin.bio-nexa.com` 已验证绑定 Amplify app `d29sdr89i4zl0` 的 `main` 分支。活跃构建为 `179`，源码 `39ebd7e90401cec5fdebf1dec55b6c58eaff6036`，11 月 29 日 16:11 成功。自定义域名与 Amplify 默认域名均引用相同的 JS/CSS，名称及 SHA-256 与 11 月 29 日记录一致。 | `MISMATCH` |
| 管理 API | `api.bio-nexa.com` 映射到 REST API `ldark4ozek` 的 `test` stage，deployment `qvt8rj`。stage 导出里的 `/api/v1/admin/{proxy+}` 指向无别名的 `fdp-test-api`，运行版本 `$LATEST`，`CodeSha256` 为 `5zdTvgRADLXtfYjVbSpLlulAV+e4BElUmHAsVoyvOV8=`。指纹和更新时间均与 11 月 24 日 `3df54942` 的已发布回执一致。11 月 29 日查到的最近成功发布记录 `0fefb9fb` 和 `3df54942` 的非文档内容相同，Cloud API 源码树均为 `aa3294eee8a2f13b81cbcc8bf132038e4857e684`。候选源码树为 `e32c247c10c967fd2ac26488d284d618ff471db9`。 [历史工件回执](evidence/cmp-t14-20261124/target-hardware-preflight-20261125.json#L16) | `MISMATCH` |
| 数据库迁移 | RDS `fdp-test-db / fdp` 为 `available`，引擎 PostgreSQL 16.13，实例为私网且 IAM 数据库认证关闭。最近已存在的迁移 runner 构建为 11 月 25 日 `eedd7362…`，绑定 `3df54942`。本轮从该次构建的 CloudWatch 日志重读到 49 条完成、0 条未完成，候选有 51 条。现有数据库只读 runner 的最近快照早于该次迁移。 | 当前 `_prisma_migrations` 为 `UNKNOWN`。当前没有已授权的 PostgreSQL 只读连接，候选的两条新增迁移及表列尚未实时读回。 |

11 项产品选择继续为 `OPEN`。本轮只读 AWS 元数据、公开工件与既有回执，业务复验和实际回退均为 `NOT_RUN`。释放数据库版本缺口所需的最小证据为 DBA 从目标库提供的候选迁移名、校验值、完成／回滚状态和两条迁移涉及的表列读回。

## 11 月 29 日版本核对基线

| 对象 | 本轮只读实得 | 版本结论与缺口 |
| --- | --- | --- |
| 前端 `admin.bio-nexa.com` | 21:11 公开登录页 HTTP 200，引用 `index-QqxoGQIO.js` 和 `index-Br5mOpa0.css`。两项 SHA-256 与任务 11 的目标观察一致。公开 JS 仍含「选择固件文件」「同步更新」，缺少候选的「查看升级任务」「打开温度阈值配置」等文字。附查询参数和 `no-cache` 的复查仍获相同引用，CDN 标为缓存命中。 | 公开入口仍返回之前的工件，前端源码 SHA `UNKNOWN`。候选入场需要 Amplify `main` 的成功工作号、源码 SHA 与实际域名读取的 JS/CSS 指纹相互对应。 [任务 01 基线](2026-11-29-admin-ui-index19-task01-baseline.md) |
| 管理 API `api.bio-nexa.com` | 匿名设备列表和全零 UUID 的单设备配置 GET 均返回 HTTP 401，响应没有构建标识。GitHub Actions 的 `main` 最近成功部署仍为 `0fefb9fb`，11 月 25 日 20:39 完成，`AppDependencies` 部署步骤成功。11 月 29 日 16:10 结束的 `39ebd7e9` 在 `pnpm verify` 失败，部署步骤跳过。 | Lambda 实际运行源码 SHA `UNKNOWN`。当前 401 只确认鉴权入口可达，无法验证单设备配置业务路由。需把域名映射、API stage、部署 ID、Admin Lambda 版本或别名、`CodeSha256` 与发布工件所对应的源码提交连起来。 [最近成功部署](https://github.com/inrust/food-digester-platform/actions/runs/45610814430) · [最近失败运行](https://github.com/inrust/food-digester-platform/actions/runs/46241205708) |
| 迁移 `fdp-test-db / fdp` | 11 月 25 日的历史回执显示已应用 49 条、未完成 0，来源 `3df54942`。候选仓库包含 51 条迁移，较该历史来源多下表两条。现有 AWS 只读 SSO 返回过期，当前数据库未获得只读连接。 | 当前数据库迁移 `UNKNOWN`。历史回执支持当时的状态。候选入场需在确认 API 所连数据库身份后，读取目标 `_prisma_migrations` 的迁移名、校验值、完成及回滚状态，并核对关键表列。 [历史迁移回执](evidence/cmp-t14-20261124/target-migration-success-20261125.json#L101) |

| 候选较历史多出的迁移 | 候选 SQL SHA-256 | 只读读回应核对 |
| --- | --- | --- |
| `20261129090000_contract_sites_and_terms` | `82956bd4547aac048da202392d42186d58f958a82407efa619f99d5e21795684` | 迁移完成且未回滚。核对 `contract_terms`、`sites.contract_id` 和 `contract_devices.site_id/term_id`。 |
| `20261129113000_device_onboarding_configuration` | `679c53e11845c789b6b78fc5690dbdc6a8ca2f9d3e0471b12f46b1c3f023561b` | 迁移完成且未回滚，`devices.onboarding_configuration` 存在且为 JSONB。该列用于区分入网快照与策略默认值。 |

有新的 `esgiot-readonly` 会话时，先通过 STS 核实账号 `065986019555`、区域 `ap-southeast-1` 及栈 `fdp-test-app`。只读获取该栈的 Amplify 资源、API 域名映射、stage 与 Lambda 工件信息。迁移优先从已有授权的 PostgreSQL 只读连接读取并与候选清单逐条对照。若只有既存迁移运行回执，可核对相同数据库、源码、构建及完成记录，实时迁移状态单独留为 `UNKNOWN`。此轮未启动 CodeBuild、读取数据库密码、修改账号或写入业务数据。[只读迁移对照逻辑](../../scripts/qa09-db-readonly-probe.mjs#L33)

## 账号和样本登记

下列为复验所需的既有账号和样本代号，当前可用性为 `NOT_RUN`。验收负责人可提供已创建的受控账号和对象，沿用真实登录及「我的账号」核对角色；租户范围用只读列表或已授权直达确认。回执仅保存代号、时间、状态码、请求 ID 和最小字段。历史走查的账号与租户记录只用于定位，复用前确认仍归本轮使用。[历史账号与样本回执](evidence/cmp-t14-20261124/target-fixtures-auth-smoke-20261125.json)

| 账号 | 所需范围 | 用途 |
| --- | --- | --- |
| S · `PlatformSuperAdmin` | 目标后台现有验收账号，可见 A/B | 主跑四项。具备配置及命令写权限，复验动作限定在读取、切换和导航。 |
| AU · `Auditor` | 能读取 A/B 配置和设备详情 | 核对配置 GET 与只读工作台，验证无草稿／发布入口及操作设备路由受限。 |
| CV-A · `CustomerViewer` | 仅客户甲，A 属于客户甲 | 核对客户甲的搜索、设备列表／概览／查看／管理详情可读范围和外租户直达边界。配置／操作入口受限。 |
| CV-B · `CustomerViewer` | 仅客户乙，与客户甲隔离 | 复核另一侧列表，只读确认 A 不进入客户乙的结果。客户乙的受控设备用作外租户对照。 |
| OP／CA · `PlatformOperator`／`CustomerAdmin` | 仅在后续扩角色时使用已存在的账号 | 可补运维入口和客户管理员的本租户视图；首批四项以 S、AU、CV-A/B 完成。 |

| 样本 | 选择条件 | 对应复验 |
| --- | --- | --- |
| A | 已激活、归属明确、S 和 CV-A 可读的受控设备。记稳定 UUID、入网硬件 ID 的唯一前缀、当前客户/站点和最近心跳。优先选有云端授权和固件记录的设备。 | 搜索唯一命中，读取配置，阈值 A，五页授权与固件读数。可使用任务 01 的受控样本 A，经重新确认后复用。 |
| B | 与 A 不同的已激活受控设备，S 可读，并可先独立确认配置 GET 的预期来源。若改用客户乙的设备，另记其所属客户及 CV-B 的可读性。 | 阈值 A/B 切换，配置成功对照，必要时覆盖另一个客户。 |
| P／L | 从既有设备中确认 P 有入网快照，L 为无入网快照的旧设备。测纯回退时选无当前生效版本的 L。可与 A/B 重合。 | 比对 `initial.source` 的 `ONBOARDING`／`POLICY_DEFAULT`；存在生效版本的样本另验 `effective`。 |
| H／I／N | 分别选择已有历史固件且离线、仅有台账固件、以及经查询确认无授权／无固件的现有受控设备。只使用可以验证来源的样本。 | 补五页历史、台账回退和确实缺失。缺其中任一样本时，该分支为 `NOT_RUN`。 |
| K | 一个经基准列表确认无匹配的合成硬件 ID 检索词。 | 搜索空表及刷新，无需创建或编辑设备。 |

## 首批四项复验顺序

确认目标版本和使用范围后，在同一验证窗口按下表执行。每条保存候选前端及 API 身份、数据库回执、角色、样本代号、时间、动作、脱敏 URL／查询参数、状态码／应用错误码、requestId 和实得值。前后各读回一次版本。保留任务 01 的历史失败作为单独对照。

| 顺序 | 操作与预期 | 记录与失败判断 |
| --- | --- | --- |
| 1 · 设备群搜索（审核 1，任务 02） | S 记初始行数和筛选，输入 A 的唯一硬件 ID 前缀并提交。响应与页面只有 A。用 K 搜索时响应为空数组，页面为空表。分别刷新验证条件及结果，重置恢复首个结果页。若有多页样本，补查新搜索清除旧游标。 | 捕获 GET `/api/v1/admin/devices` 的 `serialNumber`、页游标、结果数和状态。前缀返回别的设备、K 仍见初始行或响应与表格不一致均为 `FAIL`。CV-A/B 的查询范围另核对，外租户行出现时立即停测。 |
| 2 · 查看当前配置（审核 7，任务 03） | S 从 A 的「管理 → 查看当前配置」进入，核对配置页及 GET 的同一 `deviceId`，预期 HTTP 200。使用 P、L 覆盖快照与默认值；如有生效版本，另核对其来源及版本。AU 重跑读取与只读门槛，CV-A 核对无配置权限。 | 保留 GET `/api/v1/admin/devices/{id}/configuration` 的设备代号、返回状态、`initial.source`、生效版本号与 requestId。已确认可见且已激活设备持续 `NOT_FOUND` 时失败，留证区分路由无匹配、目标不可见、数据缺失。遇问题可做一次只读重试。 |
| 3 · 温度阈值跳转（审核 4，任务 04） | S 先查询 A，入口应打开带 A 的 `/configurations?deviceId=…`。返回操作页后改选 B，暂不点查询，入口禁用且无 B 配置请求。查询 B 后进入 B 的配置页，确认刷新及浏览器后退保留目标。 | 分别记录跳转正确与配置 GET 结果。配置无法读取时可单独判定导航，保留配置失败原因。导航不得产生设备命令、配置草稿或发布请求，观察到写请求立即停测。 |
| 4 · 跨页授权与固件（任务 05） | S 用同一设备在概览、设备群、查看、操作和管理详情逐页读数。授权按云端 `license.status`／`cloudLicenseStatus`，固件记录字段值和来源，覆盖有值、离线历史、台账回退及缺失。CV-A/B 核对所属租户范围，受权限限制的页面按实际守卫结果留证。 | 分开记响应时间、聚合 `generatedAt`、最后心跳和独立采样时间。未提供的采样时间为 `UNKNOWN`。同来源同时间口径出现不一致、旧对象覆盖当前对象、跨租户泄露均为 `FAIL`。概览设备上报授权分布和卡片云端状态分别核对。 [五页映射](2026-11-29-admin-ui-index19-task05-readouts.md) |

## 停测与回退条件

- **入场拦截。** 目标入口仍提供旧前端、前端和 API 版本配对未证实、关键迁移缺失／未完成／校验不符、目标账号或租户身份不明时，相关候选验收为 `BLOCKED`。单个缺测样本记 `NOT_RUN`，可独立验证的其他分支继续按已证实版本执行。目标记录只有仓库提交时，补齐实际工件身份。
- **执行中止。** 出现越权、任何非预期写请求、A/B 设备串位、版本中途漂移，停止相关业务复验，保留原始错误及 requestId，恢复浏览器到设备群默认筛选。前缀／空表或配置读取重现已知故障时，冻结该条结果及其依赖步骤，其余可独立只读采证。结论按 `PASS`、`FAIL`、`BLOCKED`、`NOT_RUN` 或 `UNKNOWN` 登记。
- **应用回退预案。** 发布负责人在实际变更前需记录同环境上一可读的前端构建及 JS/CSS 指纹、Admin Lambda 版本或别名及 `CodeSha256`、API stage、数据库迁移回执，并确认前后端可成对恢复以及旧应用可读当前库。11 月 30 日已识别现网工件，仍需指定兼容的回退组合并验其业务行为。应用回退验证为 `NOT_RUN`。
- **数据库与真实业务记录。** 本轮没有业务写入需要撤销。如果后续确需回退，先评估应用回退与现有 schema 的兼容性，保留已应用迁移、已有业务或审计记录。合约范围数据补偿、DB 恢复、配置发布及设备动作各自需要明确窗口与授权。此次不执行任何回退、迁移或部署。[既有回退边界](../CMP管理后台联合验收与项目方走查-20261124.md#L85)
