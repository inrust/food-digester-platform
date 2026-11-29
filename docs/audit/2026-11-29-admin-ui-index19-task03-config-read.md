# 任务 03 · 单设备当前配置读取

2026 年 11 月 29 日。任务 01 已确认，平台管理员从已激活样本 A 的管理详情进入“查看当前配置”，浏览器请求 `/api/v1/admin/devices/<A>/configuration`。首次读取和重试均显示 `NOT_FOUND`，初次与重试的 requestId 已留在基线。[任务 01 基线](2026-11-29-admin-ui-index19-task01-baseline.md)

## 结论和上线条件

**当前端调用新路由、API 仍运行最近成功部署候选时，旧版 Lambda 会返回与线上相同的错误。** 基于 `0fefb9fb` 的本地对照用合成管理员身份请求同形状的 GET。旧版能匹配设备详情路由，单设备配置 GET 在已交付操作表中无匹配项，Lambda 返回 HTTP 404、`NOT_FOUND` 和 `The requested resource was not found`。CDK 为 `/api/v1/admin` 配置代理入口，业务路径由 Lambda 路由表识别。[管理 API 代理](../../infra/src/stacks/app-dependencies-stack.ts#L1837) · [路由匹配](../../apps/cloud-api/src/runtime/admin-lambda.ts#L175)

`f92a44eb` 已将单设备配置 GET、受保护的配置读取 Handler 及入网快照列纳入当前源码。`main` 最近一次有记录的成功 API 部署为 `0fefb9fb`。较新的 `39ebd7e9` 在 `pnpm verify` 失败，部署步骤被跳过。管理 API 的 AWS 只读 SSO 已过期，本轮未取得 REST API 映射和 Lambda 工件版本。真正缺失设备时当前 Handler 也返回相同错误码和文案。本轮确认了版本差异可重现该现象，**线上实际运行提交和样本 A 的具体错误来源仍为 `UNKNOWN`**。[引入配置读取的提交](https://github.com/inrust/food-digester-platform/commit/f92a44eb) · [最近成功部署记录](https://github.com/inrust/food-digester-platform/actions/runs/45610814430) · [后续失败记录](https://github.com/inrust/food-digester-platform/actions/runs/46241205708)

本地改动限于回归测试和本记录。待上线条件为采用包含 `f92a44eb` 的 API 版本，并核对数据库已应用新增 `onboarding_configuration` 可空列的迁移。目标复验需在有权限的会话对样本 A 读取配置，留存状态码、来源、版本及请求 ID。[现有 GET 路由](../../apps/cloud-api/src/runtime/delivered-operations.ts#L345) · [数据库迁移](../../packages/database/prisma/migrations/20261129113000_device_onboarding_configuration/migration.sql)

## 验证结果

在当前源码上，通过生产的 Lambda 请求适配、已交付路由及配置 Handler，使用本地签发的管理员测试凭证和 PGlite 数据。下表业务样本均为 `Active`。

| 本地样本                                               | GET 结果                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------- |
| 已生效的设备配置与型号配置并存，另有未来生效的设备版本 | HTTP 200，选当前生效的 `DEVICE` 版本，不提前使用未来版本                |
| 只有当前生效的型号配置                                 | HTTP 200，返回 `MODEL` 版本                                             |
| 无生效配置，保留入网快照的旧设备                       | HTTP 200，`effective: null`，返回 `ONBOARDING` 及快照 JSON              |
| 无生效配置、无入网快照的旧设备                         | HTTP 200，`effective: null`，返回 `POLICY_DEFAULT` 及 DEC-018 默认 JSON |
| 不存在的设备、无配置读取权限的客户角色                 | 分别为 HTTP 404 `NOT_FOUND`、HTTP 403                                   |

- **本地 Vitest PASS。** Lambda 组合、配置服务和配置页三个文件共 32 项通过。旧版路由对照另有 1 项通过。真实本地配置 GET 未生成 Outbox。
- **本地 Playwright PASS。** 配置与设备工作台共 9 项通过。新增用例从设备群进入管理详情，首次读失败时不显示编辑器，重试显示本设备快照。切换设备后显示另一台的策略默认值。测试套件的 API 和发布行为使用本地夹具。
- **路由契约 PASS。** 已交付 REST 路由与 OpenAPI 的双向校验通过（141 个 operation）。
- **目标环境 `NOT_RUN`。** 沿用任务 01 已认证复现结果，匹配版本部署后的读取复验尚未执行。本轮不涉及线上配置发布、推送或部署。

[Lambda 读取回归](../../apps/cloud-api/test/admin-lambda-composition.test.ts) · [浏览器回归](../../apps/admin-web/e2e/cmp-configuration-effective.spec.ts)
