# OTA APP 单文件上传与本地联调

适用范围为 [DEC-022@3.0.0](../../contracts/decisions/changes/DEC-022-freeze-3.0.0.md) 和契约包 0.18.0。管理后台只上传可独立安装的 APK。入库与下发分开，首批仍为一台，最终扩批仍需审批。操作流程见[上位机联调指南](../厨余机云平台与上位机%20OTA%20升级联调操作指南.md)。

## 1　管理员直接上传

1. 打开「APP 升级包管理」并点击「上传 APP」。手动填写目标型号，也可从设备台账提供的候选型号中选择。从设备详情进入时会预填型号。没有候选项也可继续。
2. 选择单个不超过 512 MiB 的 APK，点击「上传并入库」。无需预登记、填写版本和摘要、配置发布公钥或调用 KMS 签名。页面使用登录用户的权限发起上传。
3. 校验通过后查看包名、版本、版本码、型号和「可发布」标记。入库不会自动下发。灰度前核实目标设备应用包名和安装证书，确认版本及型号兼容。

新上传的文件由平台验证 [Android APK 原生签名](https://source.android.com/docs/security/features/apksigning/v2)与内容是否一致。平台记录签名证书 SHA-256，不要求厂商预登记。校验通过不能证明厂商来源、硬件适用性或实际安装成功。管理员应从可信渠道取得原始文件。

校验器支持单签名人的 v2 或 v3 APK。检查主 DEX 条目、Android 二进制清单、直接声明的应用包名、版本字符串及正整数版本码。拆分包、testOnly 和仅 v1 签名的文件不予入库。测试环境（`ENV_NAME=test`）允许调试包，页面会显示「调试包，仅供测试」。其他环境拒绝调试包和相应下发。若版本来自资源引用、使用签名轮换或多签名，请先确认兼容性。

## 2　历史登记包兼容

以下仅用于已有登记记录的制品。此前登记的摘要继续核对原有授权和撤销状态，不会转为普通直传包。首次直接上传无需执行本节。

准备项目锁定的 Node 和 pnpm 依赖，生成 Prisma Client 并构建工作区依赖。受保护的作业需要 Java、Android SDK Build Tools 的 `apksigner` 以及 Android SDK Command-line Tools 的 `apkanalyzer` 在 PATH 中。工具出错、签名未通过、无 v2 及以上有效签名、多签名人、拆分包、调试包和测试包均拒绝登记。工具进程只继承基本运行路径，不传递私钥和登记数据库配置。

| 配置 | 用途 |
| --- | --- |
| `ENV_NAME` | 当前环境。登记端与消费端必须一致。 |
| `OTA_APP_TRUST_JSON` | JSON 数组。每项包含 `keyId`、`publicKey`（SPKI PEM）、`applicationId`、`certificateSha256`（经发布方独立核实的 64 位小写十六进制指纹）及 `models` 字符串数组。 |
| CDK 上下文 `otaAppTrust` | 以环境名为键、上述数组为值。由本地合成配置注入五个消费者。默认为空数组，允许新 APK 直传。已登记制品仍需原配置。 |
| `OTA_APP_KEY_ID`、`OTA_PRIVATE_KEY_FILE`、可选 `OTA_KEY_PASSPHRASE` | 仅签发作业使用。项目专用 RSA-2048 私钥由受控环境挂载。私钥、口令和 APK 均不得写进仓库、CDK 上下文或后台配置。 |
| `OTA_REGISTRY_DATABASE_URL` | 仅登记或撤销时使用的独立 PostgreSQL 登录地址。作业应限制网络访问并保护数据库凭据。 |

[迁移](../../packages/database/prisma/migrations/20261221160000_ota_app_releases/migration.sql)创建发布目录、会话、正式包可空字段、目录行级策略与登记撤销审计。登记使用独立的 `fdp_ota_registrar` 普通登录角色。由数据库管理员在对应环境单独配置登录凭据和权限，不使用数据库超级用户或 BYPASSRLS 角色。登录角色需要目标库连接和 schema 使用权限。以下为历史登记工具的授权参考，直传流程不使用该角色。

```sql
GRANT USAGE ON SCHEMA public TO fdp_ota_registrar;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON public.ota_app_releases TO fdp_ota_registrar;
```

运行账号只需 SELECT 发布目录，不能继承登记角色。迁移撤销表建立者的普通写权限并强制行级策略。上线前以实际 API 账号复查权限，尤其要排除超级用户和可绕过行级策略的角色。保留受控作业的操作人和构建流水记录，目录变更同时进入 `audit_logs`。

在仓库根目录按需运行以下命令。前两条均不连接数据库。自动构建只需对最终 APK 调用一次 `--register`，内部已经包含检查。

```sh
node --import tsx scripts/register-ota-app.mjs "$APK" "$MODEL" --inspect
node --import tsx scripts/register-ota-app.mjs "$APK" "$MODEL" --check
node --import tsx scripts/register-ota-app.mjs "$APK" "$MODEL" --register
```

- `--inspect` 输出本地文件核验所得元数据。应通过可信渠道核对工厂证书及真实型号，不能用首次上传的指纹建立信任。
- `--check` 额外检查签发密钥与环境授权策略。成功只输出检查结果。
- `--register` 写入授权记录并输出 releaseId。同一环境、相同摘要只允许一个型号，重复登记返回原编号。已撤销记录或内容冲突不会被覆盖。
- 紧急撤销用 `node --import tsx scripts/register-ota-app.mjs --revoke "$RELEASE_ID"`。只撤销当前环境的有效记录，保留原签名和审计。按需暂停对应任务。已兑换的短期 S3 地址可能在到期前继续有效，已安装的设备不会自行降级。
- 轮换时先在消费端受控配置中并列新旧公钥和适用的发布证书，再切换构建作业。下线旧公钥会停止使用对应签名的全部包。

## 3　上传、校验和恢复

[接口](../../contracts/rest/admin-ota-package-api.json)沿用管理端登录和权限。写操作和本人会话查询要求 `ota:write`，查询升级包要求 `ota:read`。

| 请求 | 处理 |
| --- | --- |
| POST `/api/v1/admin/ota/app-uploads` | 只接收 model、sizeBytes、sha256、requestId。浏览器按 1 MiB 分块读取文件并计算摘要，最多 512 MiB。首次创建返回 15 分钟直传地址，包名、版本及版本码均为 null，后台校验后由进度和包列表返回。已入库时直接返回原 packageId。 |
| PUT 直传地址 | 仅允许后台来源跨域 PUT。文件长度和 SHA-256 绑定到请求。每次新尝试使用独立对象路径。 |
| POST `/api/v1/admin/ota/app-uploads/{sessionId}/complete` | 固定 S3 VersionId 并核实长度，持久化校验任务后返回 202。同一会话重复提交不会替换已固定的版本。 |
| GET `/api/v1/admin/ota/app-uploads` | 查询最近十条本人会话及可选型号。可用 sessionId 查询单个会话。校验期间页面每三秒查询。 |
| GET `/api/v1/admin/ota/packages` | 兼容历史 APP 及 FIRMWARE。页面只查 APP。仅 VERIFIED APP 在对象版本、成功会话或历史发布授权检查通过时 publishable 为真。 |

[校验任务](../../apps/cloud-api/src/runtime/app-verifier-entry.ts)每分钟调度，单次最多领取八条，使用五分钟租约。按指定版本流式重算摘要，同一数据流写入私有临时文件，关闭即释放。校验器配置 1 GiB 临时盘。只在验证大小、摘要、原生签名和清单成功后，以事务写入正式包、会话结果和审计。校验失败不占用新版本号。服务可接入恶意软件扫描端口，本地与默认基础设施没有配置外部扫描服务。

- 等待上传时地址过期可重新提交。上传已完成但页面丢失响应时，可通过最近会话重新校验。校验进程中断时租约到期后重新领取。临时服务错误可对同一版本重新校验。
- 同版本不同内容、旧 UPLOADED 记录冲突或未绑定 v2 授权的旧包交由发布方核对。禁止直接修改状态、覆盖现有包或把历史固件改成 APP。
- 建任务、扩批、恢复、重试、调度领取、MQTT 发布前、通知重放及设备下载均复核发布资格。已失效的通知以失败结束。下载时固定读取校验过的版本，缺失时不返回其他版本。
- 历史任务可以查询、暂停、取消及接收回执。旧上传写路径已移出可用接口，管理路由收到旧请求时返回 410 和新入口提示，网关也可能直接拒绝旧路径。

## 4　切换前清点与回退

以下为只读盘点示例，只用于后续获得授权的目标环境。另需逐项核实旧 APK 的工厂来源、实际对象版本及当时的下发记录。

```sql
SELECT package_type, status, count(*) FROM firmware_packages GROUP BY 1, 2;
SELECT p.package_type, c.id, c.status, t.status, count(*)
FROM ota_campaigns c JOIN firmware_packages p ON p.id=c.package_id
LEFT JOIN ota_targets t ON t.campaign_id=c.id
WHERE c.status IN ('RUNNING','PAUSED') GROUP BY 1, 2, 3, 4;
SELECT p.package_type, count(*) FROM ota_download_grants g
JOIN firmware_packages p ON p.id=g.package_id
WHERE g.used_at IS NULL AND g.revoked_at IS NULL AND g.expires_at>now() GROUP BY 1;
SELECT event_type, status, count(*) FROM outbox_events
WHERE event_type IN ('OTA_AVAILABLE','OTA_CANCELLED') GROUP BY 1, 2;
```

先停止旧入口，核对在途任务、未使用授权及待发通知。对已安装或安装中的目标等待实际结果。未执行目标经运营核实后再取消，等待已签发下载地址过期。仅在确认会话已终止、地址过期且没有正式包引用的前提下清理临时对象。当前代码不自动删除任何对象。

测试环境按数据库结构、校验任务、API 和页面的顺序联调。异常时暂停任务和新上传，保留数据、存储版本及回执，回退时仍要封闭旧固件写入。首台独立核对应用包名、安装证书、versionName 和 versionCode，成功回执与控制板固件心跳均不足以证明 APP 版本。

## 5　本地验证范围

- 登记脚本使用模拟 Android 工具输出、临时 RSA 密钥和固定验签向量。执行 `node --import tsx --test scripts/register-ota-app.test.mjs` 可复测。
- [接口测试](../../apps/cloud-api/test/admin-ota-package.test.ts)和[调度测试](../../apps/cloud-api/test/ota-dispatch.test.ts)使用 PGlite 执行全部迁移，覆盖数据库角色隔离、内容变化、过期、重试、重复提交、历史固件、授权撤销、设备下载及 ACK。浏览器测试使用模拟 API 与对象存储。
- 本地文件 `kitchen-prod-5.0.60.apk` 有 20990649 字节，SHA-256 为 `590b663dab2d8d4871324e269623c4a6a8315ac894bb0a2dc0b26b549b74ff97`。本地验证使用该文件的实际字节、空信任策略、模拟存储和本地 PGlite。文件标记为 debuggable。对照元数据为 `com.kitchen.digester`、`5.0.60`、`560`。
- 可通过 `FDP_TEST_KITCHEN_APK=/path/to/kitchen-prod-5.0.60.apk pnpm exec vitest run apps/cloud-api/test/ota-dispatch.test.ts -t 'OTA 工厂联调'` 在本地复测。该测试不连接云端或真实设备。默认回归使用临时生成的合成样本，未包含实际 APK。
