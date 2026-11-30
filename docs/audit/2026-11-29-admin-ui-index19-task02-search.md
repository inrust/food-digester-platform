# 任务 02 · 设备群硬件 ID 搜索

2026 年 11 月 29 日。任务 01 已在平台管理员会话确认，线上设备群发出带 `serialNumber` 的列表请求。唯一硬件 ID 前缀与无匹配查询都返回原有 12 行，整页刷新后亦如此。[任务 01 线上基线](2026-11-29-admin-ui-index19-task01-baseline.md)

## 版本核对

本轮重查 GitHub Actions。最近记录的成功 API 部署提交是 `0fefb9fb`。较新的 `39ebd7e9` 在 `pnpm verify` 失败，部署步骤被跳过。AWS 只读 SSO 仍已过期，线上正在运行的 API 提交为 `UNKNOWN`。[成功记录](https://github.com/inrust/food-digester-platform/actions/runs/45610814430) · [失败记录](https://github.com/inrust/food-digester-platform/actions/runs/46241205708)

从两份 Git 源码分别运行设备列表处理器，各自使用对应版本的 Prisma Schema、迁移和本地 PGlite。以同一平台角色、客户、站点和生命周期条件，向两版提交同样的请求。两台夹具设备硬件 ID 不同，其中第二台的别名刻意包含第一台硬件 ID 的前缀。各次本地响应均为 HTTP 200。

| 请求 | 最近部署候选 `0fefb9fb` | 当前业务源码 `39ebd7e9` |
| --- | --- | --- |
| 无硬件 ID 参数 | 2 台 | 2 台 |
| `serialNumber=T02-ALPHA` | 2 台 | 仅第一台 |
| `serialNumber=zz-ui-audit-nomatch-2948` | 2 台 | 0 台 |
| `keyword=T02-ALPHA` | 2 台，包含别名匹配 | 2 台，包含别名匹配 |
| 移除搜索条件 | 恢复 2 台 | 恢复 2 台 |

**版本差异已在受控环境复现，足以解释线上现象。** `0fefb9fb` 的列表处理器忽略 `serialNumber`。`737ced35` 已接入该参数并限制为硬件 ID 匹配，当前源码包含这项修复。旧版 `keyword` 也匹配别名和内部 ID，直接换用会改变搜索范围。此次交付补充浏览器回归；目标 API 运行版本仍待云端证据确认。[引入修复的提交](https://github.com/inrust/food-digester-platform/commit/737ced35) · [请求组装](../../apps/admin-web/src/app/controllers.tsx#L335) · [服务端参数](../../apps/cloud-api/src/admin/device/handler.ts#L115) · [查询条件](../../apps/cloud-api/src/admin/device/repository.ts#L390)

## 验证及状态

- **本地服务端对照 PASS。** 两版各一项受控测试通过，验证了序列号参数的兼容边界。
- **本地浏览器 PASS。** 新增用例覆盖前缀命中、排除同别名设备、无匹配时显示空态、两种查询整页刷新、重置，以及从第二页搜索时清除游标。也核对客户、站点和生命周期参数，确认后到的旧响应不覆盖新查询。运行设备工作台套件共 3 项通过。[浏览器用例](../../apps/admin-web/e2e/cmp-device-workbenches.spec.ts)
- **本地既有回归 PASS。** `device-groups.test.tsx` 与 `admin-device.test.ts` 共 17 项通过。
- **目标环境。** 现行界面问题沿用任务 01 的实测；包含硬件 ID 查询支持的 API 部署后复验为 `NOT_RUN`。本轮仅本地提交。
