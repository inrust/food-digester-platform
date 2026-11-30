# 管理后台原型差异任务 01 基线

2026 年 11 月 29 日（Asia/Shanghai）。17:43–17:45 核对部署记录和本地测试。18:01–18:03 使用已登录的简体中文平台管理员会话，逐项完成四条线上只读复验，**原问题均复现**。工作分支为 `codex/admin-ui-index19-audit-20261129`。前一阶段记录于 `deb7af6c`。对照业务源码仍为 `39ebd7e9`。[执行计划](../管理后台原型差异修复顺序与提示词-20261129.md) · [初审记录](2026-11-29-admin-ui-index19-review.md)

## 部署基线

| 对象 | 本轮取得的证据 | 版本结论 |
| --- | --- | --- |
| 管理后台 `admin.bio-nexa.com` | 设备群跳转到 `/login?returnTo=%2Fdevices%2Fgroups`。该页引用 `/assets/index-QqxoGQIO.js` 和 `/assets/index-Br5mOpa0.css`。线上 JS 的 SHA-256 为 `c8cc2a7999a8826d9b1dc63628b6a143b361e240d97e5876133b5ac1b711a5da`。18:01–18:03 已认证设备群仍载入同一 JS。工件包含将设备群筛选值写入 `serialNumber`、请求单设备配置、阈值按钮跳到 `/configurations` 三处实现。 | 工件指纹已确认。HTML 未声明发布 SHA。Amplify 只读查询因 AWS SSO 会话过期未返回部署记录，线上 Git SHA 为 `UNKNOWN`。 |
| 管理 API `api.bio-nexa.com` | GitHub Actions 的 `main` 分支最近一次有记录的成功 `Deploy test API` 为 `0fefb9fb645427dd06e31ca7dac4c9ba227dfc13`，2026-11-25 20:39 完成。更新的 `39ebd7e90401cec5fdebf1dec55b6c58eaff6036` 在 2026-11-29 16:10 结束，`pnpm verify` 失败，`AppDependencies` 部署步骤被跳过。 | 已有记录的部署候选为 `0fefb9fb`。CloudFormation 只读查询因同一 SSO 会话过期未返回结果，当前实际服务 SHA 为 `UNKNOWN`。 |
| API 无凭证对照 | 17:44:31 的 `GET /api/v1/admin/devices` 和 17:44:32 的 `GET /api/v1/admin/devices/{syntheticDeviceId}/configuration` 均返回 HTTP 401 `UnauthorizedException`。第二个请求使用全零 UUID，没有引用实际设备。两次响应均无 `x-build-sha` 或 `x-version`。 | 仅确认公开入口返回认证错误。这两个 401 无法区分 API Gateway 已注册的业务处理器，也无法替代管理员业务响应。 |

部署记录可查于 [11 月 25 日成功运行](https://github.com/inrust/food-digester-platform/actions/runs/45610814430) · [11 月 29 日失败运行](https://github.com/inrust/food-digester-platform/actions/runs/46241205708) · [部署工作流](../../.github/workflows/deploy-test.yml)。

## 四条复现路径

样本 A 为初审使用的同一台已激活设备，本轮页面均显示离线、已激活、运行。样本名称、硬件 ID 和设备 UUID 均按代号记录。已知可成功读取配置的对照样本 B 为 `NOT_RUN`。下表时间均为 Asia/Shanghai。浏览器资源清单证实请求 URL 与查询参数，但未提供已认证响应的 HTTP 状态或响应体。

| 后续任务 | 路径与预期 | 已认证线上实得 | 对后续修复的证据 |
| --- | --- | --- | --- |
| 02 · 设备群搜索 | 在 `/devices/groups` 输入 A 的唯一硬件 ID 前缀，预期只有 A。输入 `zz-ui-audit-nomatch-2948`，预期空表。刷新后保留条件和对应结果。 | **复现，18:01:51–18:03:31。** 基准 12 行，其中 1 行匹配前缀。前缀提交与整页刷新后均为 12 行，其中仍只有 1 行匹配。无匹配值提交与整页刷新后也为 12 行。地址栏 `?keyword=…` 与输入框均保留已应用的值，重置后恢复无参数的 12 行。 | 页面资源清单看到列表请求 `/api/v1/admin/devices?serialNumber=…&limit=50`，前缀请求含 `serialNumber`，无匹配请求核对了该字段的实际值。候选 `0fefb9fb` 的列表处理器只接收 `keyword`，`737ced35` 才接入 `serialNumber`。参数版本漂移与实测吻合，当前服务提交、HTTP 状态和可最终归因的响应证据仍为 `UNKNOWN`。 |
| 03 · 配置读取 | 从 A 的“管理 → 查看当前配置 → 重试”进入 `/configurations?deviceId=<A>`。预期能读到 A 的生效版本或按契约显示回退来源。 | **复现，18:02:29、18:02:47。** 两次均定位 A，均显示“操作失败”及 `NOT_FOUND`。页面关联的两次 requestId 分别为 `d624136c-6fc3-4c60-933a-5ce90c55766a`、`c90d102f-ce09-4875-bad7-aab0d850b3be`。 | 页面资源清单确认了 `/api/v1/admin/devices/<A>/configuration`。客户端发起 GET。候选 `0fefb9fb` 的已交付路由表缺少这条 GET，`f92a44eb` 才加入。两次的 `NOT_FOUND` 为应用可见错误码，实际 HTTP 状态及产生错误的服务层仍为 `UNKNOWN`。可用 requestId 查证。 |
| 04 · 阈值跳转 | 在 `/devices/operate` 选择 A，点“查询设备”并确认状态面板指向 A，再点“更新阈值（温度阈值）”。预期配置页沿用 `deviceId=<A>`。 | **复现，18:02:52。** 当前运行状态面板确认指向 A。点阈值按钮后进入 `/configurations`，URL 无 `deviceId`，设备选择框值为空，页面要求选设备。 | 线上 JS 和本地源码的按钮均直接导航到 `/configurations`。该路径的设备上下文丢失已确认，配置读取问题由 03 单独处理。 |
| 05 · 跨页读数 | 同一管理员、同一设备在相近时间读取五页。预期相同来源和口径的字段一致。 | **复现，18:02:25–18:03:12。** 设备群、操作页、管理详情显示授权有效，概览、查看页显示“—”。概览有固件版本，设备群和管理详情显示“—”。五页对照如下。 | 当前本地的台账和聚合读数使用不同来源。当前线上回包字段值、实际固件和授权状态、字段的独立采样时间仍为 `UNKNOWN`。 |

[设备群查询组装](../../apps/admin-web/src/app/controllers.tsx#L335) · [设备列表服务端条件](../../apps/cloud-api/src/admin/device/repository.ts#L390) · [配置客户端](../../apps/admin-web/src/pages/configuration/configuration-api.ts#L12) · [配置路由登记](../../apps/cloud-api/src/runtime/delivered-operations.ts#L347) · [阈值入口](../../apps/admin-web/src/pages/device-operate/DeviceOperatePage.tsx#L359)

### 样本 A 的跨页字段映射

页面时间为本轮浏览器读取时间。概览页面基准为 18:03:09，查看页页面基准为 18:03:07。查看与管理详情均显示最后心跳为 2026-11-27 13:25:52。页面基准与最后心跳只用于标注观测背景。

| 页面 | 读取时间 | 授权读数 | 固件读数 | 当前本地的字段来源 |
| --- | --- | --- | --- | --- |
| 设备群 `/devices/groups` | 18:02:25 | 授权有效 | — | `license.status` 与台账 `firmwareVersion`。 |
| 管理详情 `/devices/manage?deviceId=<A>` | 18:02:27 | 授权有效 | — | 设备授权摘要和台账固件字段。 |
| 操作设备 `/devices/operate` | 18:02:52 | 授权有效 | 页面无固件字段 | 当前运行状态区取已应用设备的 `license.status`。 |
| 查看设备 `/devices/view` | 18:03:08 | — | 静态信息区无固件字段 | 控制台 API 里的授权取设备最新状态。API 可返回最新状态优先的固件字段。 |
| 概览 `/dashboard` | 18:03:12 | — | `5.0.31` | 卡片授权取设备最新状态 `licenseStatus`，固件优先取最新状态，缺失时回退至台账。 |

[概览聚合](../../apps/cloud-api/src/admin/dashboard/service.ts#L324) · [设备控制台聚合](../../apps/cloud-api/src/admin/device-console/service.ts#L391) · [设备台账映射](../../apps/cloud-api/src/admin/device/repository.ts#L255) · [设备群固件列](../../apps/admin-web/src/pages/devices/DeviceGroupsPage.tsx#L247) · [管理详情固件](../../apps/admin-web/src/pages/device-manage/DeviceManagePage.tsx#L424)

## 本地结果及后续所需证据

在业务源码 `39ebd7e9` 上运行了设备群、配置、设备操作、设备查看、概览等五个前端测试文件，以及设备列表、配置、设备控制台、概览四个服务端测试文件，共 **9 个文件、90 个测试通过**。命令使用仓库自带 Vitest、`--cache=false --configLoader runner`。默认配置加载器先因工作区权限无法写入临时编译文件，切换到 runner 后通过。用例覆盖本地硬件 ID 过滤、配置来源及阈值入口的既有行为。测试结果只适用于当前源码和受控夹具。

- **02、03** 已有线上浏览器的复现结果、查询参数、请求路径和应用错误码。后续可核验 API 当前 AWS 路由、运行工件及对应日志，确认是否存在前后端版本漂移。
- **04** 设备参数丢失已复现。回归需覆盖已应用 A、改变选择但尚未应用、切换到 B，以及目标配置可读状态。
- **05** 五页显示差异已复现。后续依据可追溯的业务授权摘要、最新状态和台账字段确定显示语义，并澄清各自更新时间。
- **08** 本基线覆盖页面可见的授权和固件。五类执行器的真实上报与固件适用范围需单独取证。

本轮只读核对完成后，浏览器已恢复到设备群管理的默认列表。配置发布、设备命令、审批、推送和部署均未执行。
