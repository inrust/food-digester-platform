# 管理后台原型差异任务 01 基线

核对时间为 2026 年 11 月 29 日 17:43–17:45（Asia/Shanghai）。工作分支为 `codex/admin-ui-index19-audit-20261129`，开工提交 `94c1b15f0530f4f65317086bfe418fe3648023b8`，其中业务源码与 `39ebd7e9` 一致。本轮已取得公开前端工件、API 入口响应、CI/CD 记录和本地回归结果。浏览器访问设备群时被重定向至登录页，四条需要管理员会话的界面复验当前均为 `NOT_RUN`。下表将初审的实测现象与本轮新证据分别列出。[执行计划](../管理后台原型差异修复顺序与提示词-20261129.md) · [初审记录](2026-11-29-admin-ui-index19-review.md)

## 部署基线

| 对象 | 本轮取得的证据 | 版本结论 |
| --- | --- | --- |
| 管理后台 `admin.bio-nexa.com` | 设备群跳转到 `/login?returnTo=%2Fdevices%2Fgroups`。该页引用 `/assets/index-QqxoGQIO.js` 和 `/assets/index-Br5mOpa0.css`。线上 JS 的 SHA-256 为 `c8cc2a7999a8826d9b1dc63628b6a143b361e240d97e5876133b5ac1b711a5da`。工件包含将设备群筛选值写入 `serialNumber`、请求单设备配置、阈值按钮跳到 `/configurations` 三处实现。 | 工件指纹已确认。HTML 未声明发布 SHA。Amplify 只读查询因 AWS SSO 会话过期未返回部署记录，线上 Git SHA 为 `UNKNOWN`。 |
| 管理 API `api.bio-nexa.com` | GitHub Actions 的 `main` 分支最近一次有记录的成功 `Deploy test API` 为 `0fefb9fb645427dd06e31ca7dac4c9ba227dfc13`，2026-11-25 20:39 完成。更新的 `39ebd7e90401cec5fdebf1dec55b6c58eaff6036` 在 2026-11-29 16:10 结束，`pnpm verify` 失败，`AppDependencies` 部署步骤被跳过。 | 已有记录的部署候选为 `0fefb9fb`。CloudFormation 只读查询因同一 SSO 会话过期未返回结果，当前实际服务 SHA 为 `UNKNOWN`。 |
| API 无凭证对照 | 17:44:31 的 `GET /api/v1/admin/devices` 和 17:44:32 的 `GET /api/v1/admin/devices/{syntheticDeviceId}/configuration` 均返回 HTTP 401 `UnauthorizedException`。第二个请求使用全零 UUID，没有引用实际设备。两次响应均无 `x-build-sha` 或 `x-version`。 | 仅确认公开入口返回认证错误。这两个 401 无法区分 API Gateway 已注册的业务处理器，也无法替代管理员业务响应。 |

部署记录可查于 [11 月 25 日成功运行](https://github.com/inrust/food-digester-platform/actions/runs/45610814430) · [11 月 29 日失败运行](https://github.com/inrust/food-digester-platform/actions/runs/46241205708) · [部署工作流](../../.github/workflows/deploy-test.yml)。

## 四条复现路径

样本 A 为初审中可见、已激活且在五个页面对照过的同一台设备。记录只使用样本代号。初审管理员会话的浏览器证据可用于建立预期和历史实得，当前会话尚无样本可见性。已知配置可正常读取的对照样本 B 为 `NOT_RUN`。

| 后续任务 | 路径与预期 | 初审线上实得（约 16:52–16:58） | 本轮新证据与状态 |
| --- | --- | --- | --- |
| 02 · 设备群搜索 | `/devices/groups` 记录重置后行数。输入 A 的唯一硬件 ID 前缀，预期只有 A。再输 `zz-ui-audit-nomatch-2948` 并刷新，预期空表且保留条件。 | 基准 12 行，前缀查询保留其他设备。不存在的值进入 URL `?keyword=…` 与输入框，提交和刷新后仍为 12 行。管理员 GET 的 HTTP 状态未留存。 | 浏览器 `NOT_RUN`（登录）。已确认线上 JS 将筛选值从页面的 `keyword` 转为请求的 `serialNumber`。候选 `0fefb9fb` 后端在该列表处理器和查询条件只处理 `keyword`，`737ced35` 才接入 `serialNumber`。如果实际服务仍是该候选，这个参数差异足以解释全表返回。根因继续标 `UNKNOWN`，待核对一次已认证 GET 的查询参数、状态、行数与发布版本。 |
| 03 · 配置读取 | 从 A 的“管理 → 查看当前配置 → 重试”进入 `/configurations?deviceId=<A>`。预期能看到 A 的生效版本，或按契约展示入网快照／策略默认值。 | 进入 A 的配置页后出现 `NOT_FOUND`，重试同样失败。此为页面错误码，初审未独立捕获该次请求的 HTTP 状态。 | 浏览器 `NOT_RUN`（登录）。线上 JS 构造 `GET /api/v1/admin/devices/{deviceId}/configuration`，候选 `0fefb9fb` 的已交付路由表没有这条 GET，`f92a44eb` 才加入。它为版本漂移提供了可检验的解释。缺少 A 的当前管理员请求及云端路由记录，根因仍为 `UNKNOWN`。 |
| 04 · 阈值跳转 | 在 `/devices/operate` 选择 A，点“查询设备”，确认当前状态面板指向 A，再点“更新阈值（温度阈值）”。预期配置工作台沿用 `deviceId=<A>`。 | 已应用 A 后跳到 `/configurations`，无 `deviceId`，页面要求再选设备。 | 浏览器 `NOT_RUN`（登录）。线上 JS 和本地源码均确认按钮直接导航到 `/configurations`，无设备参数，足以解释初审行为。04 可先使用这一证据。目标配置内容能否读取由 03 单独验收。 |
| 05 · 跨页读数 | 用同一管理员、同一设备和相近时间读概览、设备群、查看、操作、管理详情。预期在相同来源与时间口径下读数一致。 | A 的授权在设备群、操作、管理详情显示有效，在概览、查看页显示“—”。概览显示固件 `5.0.31`，设备群和管理详情显示“—”。查看和操作页没有记录到可比较的固件值。 | 浏览器 `NOT_RUN`（登录）。本地源码确认台账与工作台的取值有差异，见下表。实际回包、读数的独立采样时间、当前设备状态均为 `UNKNOWN`。 |

[设备群查询组装](../../apps/admin-web/src/app/controllers.tsx#L335) · [设备列表服务端条件](../../apps/cloud-api/src/admin/device/repository.ts#L390) · [配置客户端](../../apps/admin-web/src/pages/configuration/configuration-api.ts#L12) · [配置路由登记](../../apps/cloud-api/src/runtime/delivered-operations.ts#L347) · [阈值入口](../../apps/admin-web/src/pages/device-operate/DeviceOperatePage.tsx#L359)

### 样本 A 的跨页字段映射

下表的读数来自初审同一轮会话。字段来源由当前本地源码确认。概览与查看页各有页面数据基准，实际固件与授权字段的独立观测时间没有留存，无法用页面基准代替。

| 页面 | 初审授权 | 初审固件 | 当前本地的来源 |
| --- | --- | --- | --- |
| 概览 `/dashboard` | — | `5.0.31` | 卡片授权取设备最新状态 `licenseStatus`，固件优先取最新状态，缺失时回退至设备台账。 |
| 设备群 `/devices/groups` | 授权有效 | — | 列表使用设备当前授权摘要 `license.status` 与台账 `firmwareVersion`。 |
| 查看设备 `/devices/view` | — | 未记录可比较的固件值 | 控制台 API 里的授权取设备最新状态。API 提供最新状态优先的固件字段，查看页静态信息区未呈现该字段。 |
| 操作设备 `/devices/operate` | 授权有效 | 未记录可比较的固件值 | 当前运行状态区取已应用设备的 `license.status`。 |
| 管理详情 `/devices/manage?deviceId=<A>` | 授权有效 | — | 详情使用设备授权摘要和台账固件字段。 |

[概览聚合](../../apps/cloud-api/src/admin/dashboard/service.ts#L324) · [设备控制台聚合](../../apps/cloud-api/src/admin/device-console/service.ts#L391) · [设备台账映射](../../apps/cloud-api/src/admin/device/repository.ts#L255) · [设备群固件列](../../apps/admin-web/src/pages/devices/DeviceGroupsPage.tsx#L247) · [管理详情固件](../../apps/admin-web/src/pages/device-manage/DeviceManagePage.tsx#L424)

## 本地结果及后续所需证据

在业务源码 `39ebd7e9` 上运行了设备群、配置、设备操作、设备查看、概览等五个前端测试文件，以及设备列表、配置、设备控制台、概览四个服务端测试文件，共 **9 个文件、90 个测试通过**。命令使用仓库自带 Vitest、`--cache=false --configLoader runner`。默认配置加载器先因工作区权限无法写入临时编译文件，切换到 runner 后通过。用例覆盖本地硬件 ID 过滤、配置来源及阈值入口的既有行为。测试结果只适用于当前源码和受控夹具。

- **02、03** 在登录后的同一会话，采集脱敏的浏览器地址、管理 GET 方法和路径、白名单参数、HTTP 状态、应用错误码和时间。另核验管理 API 当前 AWS 路由或运行工件，判断是否为所见部署候选。
- **04** 已有线上前端工件可定位入口。管理员复验需要对照已应用设备与跳转后的 `deviceId`，然后记录配置页是否可读。
- **05** 核对同一设备五页的实际读数、时间和字段语义。只有在有证据时才能区分业务授权摘要与最新上报状态，或判断固件出自台账还是最近上报。
- **08** 此基线仅记录页面可见的授权和固件，五类执行器的真实上报与固件适用范围需要单独证据。

本次动作限于查看页面、读取元数据、两次无凭证 GET 和本地现有测试。配置发布、设备命令、审批、推送和部署均未执行。
