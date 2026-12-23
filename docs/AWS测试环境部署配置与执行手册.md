# AWS 测试环境部署配置与执行手册

更新日期：2026-09-24。批准人：Anray。当前测试环境已完成 Bootstrap、应用 Stack、数据库初始化和域名接线；后续变更继续以精确源码提交执行 diff、deploy 与验收。

## 1. 账号与域名

版本化配置：`infra/environments/esgiot-test.json`。资源环境名保持 `test`，Stack 为 `fdp-test-app`，账号 `065986019555`，区域 `ap-southeast-1`；使用生产命名不表示已具备生产可用性。

| 入口 | 域名 | 当前接线 |
|---|---|---|
| Device REST | `device-api.bio-nexa.com` | Regional mTLS，固定 CA 对象版本，关闭 execute-api |
| Admin/Customer REST | `api.bio-nexa.com` | Regional TLS，Cognito/IAM，根路径映射保留 `/api/v1/` |
| Onboarding REST | `onboard-api.bio-nexa.com` | Regional TLS，应用层一次性 Token，根路径映射 |
| Admin Web | `admin.bio-nexa.com` | 精确 CORS Origin；Amplify App/域名绑定尚未执行 |
| Device MQTT | `iot.bio-nexa.com` | 此轮不新增 IoT DATA Domain Configuration |
| Customer Web | `platform.bio-nexa.com` | 仅保留，不部署、不加入 CORS |

域名来源：[AWS域名与证书架构评估](AWS域名与证书架构评估.md)。隔离账号仍须使用独立测试 CA、设备证书及测试数据。变更生产命名的 DNS 可能影响现有调用方，必须先核实 DNS 所有权、现有记录及切换影响，并单独批准。

角色：基础设施预检/部署用 `esgiot-infra`；应用工件/手动构建用 `esgiot-dev`；环境检查用 `esgiot-readonly`。已登录身份不等于具备所有部署权限，不在聊天提供密码、密钥或 Session Token。

## 2. 必填输入与失败关闭

本地环境变量仅存非秘密的资源定位信息，未填写时 `node scripts/esgiot-cdk.mjs synth` 会失败，不使用虚构 ARN：

| 输入 | 要求 |
|---|---|
| `FDP_DEVICE_API_CERTIFICATE_ARN` | 同账号、同区域 ACM，ISSUED，覆盖 Device 域名 |
| `FDP_PUBLIC_API_CERTIFICATE_ARN` | 同账号、同区域 ACM，ISSUED，SAN 同时覆盖 `api` 与 `onboard-api` |
| `FDP_TRUSTSTORE_BUCKET_NAME` | 提前创建、版本化、私有且可被 API Gateway 读取的受控 S3 Bucket |
| `FDP_TRUSTSTORE_VERSION` | 已上传测试 CA bundle 的非空 VersionId，非 delete marker |

Key 默认 `truststore/ca-bundle.pem`。先准备 Bucket/对象再创建 mTLS 域名，避免同一 Stack 新建空 Bucket 的首次部署顺序错误。现有 Stack 内 truststore Bucket 保留用于兼容本地测试，但本账号部署使用外部预置 Bucket。CA 内容/链、ACM 覆盖范围与对象存在性需要真实只读预检；本地 ARN 校验不证明其有效。

`scripts/esgiot-cdk.mjs` 只允许 synth/diff/deploy，核对 STS 账号并显式绑定区域，覆盖 `cdk.json` 的 local/insecure 默认值；禁止 destroy/bootstrap。它会先运行全工作区 `pnpm build`，构建失败立即终止，防止 Lambda bundling 读取过期的 `packages/*/dist`。diff 固定使用 `--no-change-set`；deploy 必须显式给出 Stack 名，并固定使用 `--require-approval broadening`。

```bash
node scripts/esgiot-cdk.mjs synth AppDependencies
node scripts/esgiot-cdk.mjs diff AppDependencies
node scripts/esgiot-cdk.mjs deploy AppDependencies
```

## 3. 自定义 Bootstrap

Bootstrap 模板位于 `infra/bootstrap/fdp-test-bootstrap-template.yaml`，Stack 名为 `fdp-test-bootstrap`，qualifier 为 `fdptest01`。模板创建固定资产 Bucket/ECR、SSM 版本参数以及 deploy、CloudFormation execution、file publishing、image publishing、lookup 五个角色；五个角色都必须挂载 `FDP-DeploymentBoundary`，应用 Stack 创建的服务角色必须挂载 `FDP-ServiceBoundary`。

部署前必须先创建：

- `FDP-ServiceBoundary`
- `FDP-DeploymentBoundary`
- `FDP-CloudFormationExecutionPolicy`

`FDP-InfraSetup` 当前权限只允许管理小写 `policy/fdp-*`，并把角色边界固定为既有 `FDP-PermissionsBoundary`，无法创建上述三份策略或使用新部署边界。IAM Identity Center 管理员须把 `infra/iam/FDP-InfraSetup-bootstrap-additions.json` 合并到该 Permission Set；该补充仅允许三个精确策略 ARN、五个精确角色 ARN及向 CloudFormation 传递 execution role。应用后须重新登录 SSO，再执行 Bootstrap。

### 3.1 OTA 下载与 IoT 投递日志

以下配置仅用于测试账号 `065986019555` 的 `ap-southeast-1`。常规发布只部署 `AppDependencies`，权限边界和独立日志栈分别维护。

| 配置 | 仓库来源 | 变更前后核对 |
|---|---|---|
| 设备下载与 APP 校验 | [FDP-ServiceBoundary](../infra/iam/FDP-ServiceBoundary.json) | 比对线上默认版本的全部声明。该边界仅对 `fdp-test-device-api-role` 和 `fdp-test-app-verifier-role` 放行 `s3:GetObjectVersion`，范围为 `arn:aws:s3:::fdp-test-ota-065986019555/firmware-packages/*/APP/uploads/*`。保留已有 QA09 等授权。 |
| IoT 投递日志 | [fdp-test-ota-iot-logging](../infra/ota/fdp-test-ota-iot-logging.template.json) | 沿用同名 CloudFormation 栈、执行角色 `fdp-test-cloudformation-execution-role` 和标签 `Environment=test`、`Purpose=OTA-DeliveryLogs`。默认级别为 `DISABLED`，全局关停开关 `disableAllLogs` 为 `false`。仅为独立参数 `OtaLogClientId` 指定的单个客户端开启 `INFO`。 |
| 日志保留期 | [CloudWatch Logs 保留策略输入](../infra/ota/fdp-test-ota-iot-retention.json) | 复用栈外的 `AWSIotLogsV2` 日志组，保留 7 天。该文件是 `logs put-retention-policy` 的 `--cli-input-json` 输入。日志组由同区域的 IoT 日志共享，变更前先核对其他使用方。 |

设备下载服务对校验时固定的 S3 对象版本执行 HEAD，再为同一版本生成预签名 GET 地址，供设备下载。应用栈已通过 `grantRead` 为设备角色配置身份策略，另需上表中的权限边界允许版本读取。只校验普通的 `s3:GetObject` 会漏掉这个条件。

本轮只同步日志模板，保留已部署的独立栈。将来更新时，先核对日志组和保留期，再对独立栈检查变更集。保留 `DeliveryLogRole`、`IoTLogging`、`CanaryClientLogging` 三个逻辑 ID，避免在应用栈重复声明账号级日志配置、角色或日志组。更换 `TargetName` 涉及资源替换，须单独审核。日志级别控制观测范围，不会创建升级任务。

### 3.2 设备标识与非公开参数

仓库只保存参数路径、启用状态和版本。下列参数在测试账号的 `ap-southeast-1` 分别维护。设备标识使用 IAM 控制访问的 SSM `String`。有权限的人员仍可查看参数及解析后的资源配置。不得将密码、凭据或私钥存入这两个参数。

| 用途 | 参数路径 | 值与使用范围 |
|---|---|---|
| CP-02 耗材申请 | `/fdp/test/cp02/device-ids` | 单个已核准设备 UUID 组成的 JSON 数组。由 CloudFormation 在部署时解析固定版本，只有 Device API 接收 `DEVICE_CONSUMABLE_REQUEST_TARGETS`。 |
| OTA 日志 | `/fdp/test/ota/log-client-id` | 单个 MQTT 客户端 UUID。日后单独更新日志栈时，在私有操作环境读取已批准版本，向无默认值的 `OtaLogClientId` 传参。模板使用 `NoEcho`，不在输出或标签中引用。 |

1. 第 03-3 项仅做离线验证。[测试环境配置](../infra/environments/esgiot-test.json)的 `deviceConsumableRequestParameterVersion` 暂定为首版 1。第 03-6 项按授权分别创建和回读参数，核对证书归属、实际 MQTT 客户端及两个版本。版本不符时停止发布，另行更新候选配置并复验。不要删除重建同名参数来复用版本号。
2. 首次发布前，在私有环境按两个指定版本读取 SSM，将 `GetParameters` 的 JSON 回执直接通过标准输入传给 `node scripts/check-device-parameters.mjs <已批准的OTA版本号>`。脚本只检查输入，不访问 AWS。校验账号、区域、参数路径、类型、两个版本、单机名单及本批两项标识一致性。另行核对真实设备身份。非零退出或缺少验收记录时停止发布。
3. 此检查由发布人员在非公开环境完成。GitHub Actions、PR、CDK 上下文及合成模板均不接收设备原值。避免把回执、真实值或未脱敏差异带入命令行、日志、制品和截图。普通应用发布不更新 OTA 独立栈。
4. `enableDeviceConsumableRequests` 为 `true` 时必须同时配置批准路径和正整数版本。省略开关或设为 `false` 时须移除路径和版本，设备申请入口默认关闭。回退时按审批恢复上一个有效引用或关闭入口并重新部署，保留原参数版本以备回滚。仅修改 SSM 内容不会切换已发布的 Lambda 环境变量。

## 4. CORS 行为与验收

仅 `/api/v1/admin/*`、`/api/v1/customer/*` 开放 `https://admin.bio-nexa.com`。允许 GET/POST/PUT/PATCH/DELETE/OPTIONS，以及 Authorization、Content-Type、If-Match、Idempotency-Key、X-Request-Id；不使用 `*`、不开放 cookie credentials。

OPTIONS 是显式未认证的 Lambda 代理方法，在冷启动 Secret/DB/认证之前返回；未知 Origin、方法、请求头及 Internal 路径预检返回 403。普通请求仍执行原认证，成功及应用错误返回精确 Origin 和 Vary。网关默认 4xx/5xx 使用固定批准 Origin，不反射请求头。Lambda 代理集成须由后端返回 CORS 头。[AWS CORS 文档](https://docs.aws.amazon.com/apigateway/latest/developerguide/how-to-cors.html)

上线前从实际 Amplify 页面验收预检、401/403/409/500 和写操作；当前仅有本地测试及模板证明，不是目标浏览器回执。

## 5. Migration Runner 操作边界

CodeBuild 项目只按需运行，无自动触发、无自动重试、并发上限 1、超时 20 分钟；使用现有私有 egress 子网/NAT，独立无入站 SG，RDS 5432 单独授权。IAM 只读取当前 DB Secret/对应 KMS 和迁移源码 Bucket，不授予应用管理权限。CodeBuild 私有 VPC 访问公网依赖 NAT。[AWS CodeBuild VPC 文档](https://docs.aws.amazon.com/codebuild/latest/userguide/vpc-support.html)

使用 Ubuntu standard:7.0、Node 24、pnpm 10.20.0 和 frozen lockfile。Node 24 在此镜像受支持。[AWS Runtime 文档](https://docs.aws.amazon.com/codebuild/latest/userguide/available-runtimes.html)

批准真实部署及数据库初始化后，按以下顺序执行（本轮未执行）：

1. 提交并批准准确 40 字符 SHA。运行 `node scripts/package-migration-source.mjs <SHA> /private/tmp/fdp-migration-<SHA>.zip`；只打包 Git 已提交树，工作区修改/本地凭据不进入工件。临时解包目录包含源码而非凭据，按本地清理策略移除。
2. 对 ZIP 计算 SHA-256并保存；通过 `esgiot-dev` 上传到输出 `MigrationSourceBucketName` 的 `migration/source.zip`，记录 S3 VersionId。上传权限应仅限该前缀；CodeBuild 的读取授权并不自动授予人员上传权限。
3. 使用 `aws codebuild start-build --profile esgiot-dev --region ap-southeast-1 --project-name <MigrationRunnerProjectName> --source-version <S3-VersionId> --environment-variables-override name=FDP_EXPECTED_SOURCE_COMMIT,value=<SHA>,type=PLAINTEXT`。批准的对象版本和 SHA 必须一起记录；禁止不指定版本使用 latest。
4. 构建先核对 `migration-source-commit.txt`，不匹配批准 SHA 时在安装/读取 Secret 前失败。生产授权者还须核验工件 SHA-256 与批准打包记录；源码声明本身不是防篡改签名。
5. Runner 在内存中读取 Secrets Manager，使用 RDS CA bundle 校验 TLS，执行 `prisma migrate deploy`；日志不转发 Prisma/驱动错误，防止连接 URL 泄漏。随后事务执行幂等 `seed.sql`，仅五角色字典与 ESG 基线版本，不创建客户/设备/账号样本。迁移非跨文件总事务；失败不自动回滚/resolve/retry，先只读诊断并重新批准。
6. 保存 BuildId、CodeBuild 整体状态、S3 VersionId、ZIP SHA-256、源码 SHA、脱敏输出和 `_prisma_migrations` 验证结果；确认无失败/未完成迁移并检查关键表。JSON 成功输出仅代表迁移/字典步骤，不代表整套 AWS 环境验收。
7. 测试完成后按批准清理计划移除 Runner/SG 授权和受 RETAIN 保护的迁移源码 Bucket；不自动删除数据。

## 6. 前端配置及下一审批包

Amplify 使用 `apps/admin-web/dist/web`、SPA fallback，并从输出填入 Cognito region/pool/client。管理 API 的 API Gateway 资源根为 `/api/v1`，因此设置 `VITE_ADMIN_API_BASE_URL=https://api.bio-nexa.com/api/v1`；另填 `VITE_COGNITO_REGION`、`VITE_COGNITO_USER_POOL_ID`、`VITE_COGNITO_CLIENT_ID`。不要填写密钥/JWT。

两个 ACM 证书和版本化 CA 对象已于 2026-09-17 实时核验，真实参数 synth/diff 已通过。SES/Webhook 业务通知及其配置要求已从当前部署范围移除，后续有明确需求时重新立项接入。RDS 当前为测试级 Single-AZ、无备份/删除保护，不可凭域名直接作为生产环境。

测试环境设备证书采用单一项目 CA：Secrets Manager Secret `fdp-test-device-ca` 保存 `caCertificatePem` 与 `caPrivateKeyPem`，仅签发/轮换 Lambda 可读取。Onboarding 在内存生成私钥和项目 CA 叶证书，以 `RegisterCertificateWithoutCA` 注册到 AWS IoT，并将同一证书包交付设备；设备使用它连接 MQTT 和 `device-api.bio-nexa.com`。CA 私钥不得进入仓库、CloudFormation 参数、Lambda 环境变量或日志。

Migration 使用 Prisma schema engine 的 `sslmode=require`、`sslaccept=strict` 和 CA 路径；Seed 使用 pg 的 `rejectUnauthorized=true`。不能将 libpq 的 `verify-full` 参数直接当作 Prisma 校验策略。[Prisma TLS 参数](https://docs.prisma.io/docs/orm/v6/overview/databases/postgresql)。实际证书错误/主机名不匹配负测仍须在目标执行。

当前公共 truststore 已上传；Bootstrap 因 `iam:CreatePolicy` 权限边界阻断而未部署。应用部署、Migration、DNS 切换与目标验收均为 **NOT RUN / NO RECEIPT**。

## 9. 首个平台管理员 Bootstrap Runner

首个 `PlatformSuperAdmin` 不能依赖管理 API 创建，因为系统尚无可调用 `user:write` 的身份。测试环境使用独立的 `fdp-test-admin-bootstrap-runner` CodeBuild 项目执行一次性初始化；后续用户必须从管理后台邀请，不再运行该 Runner。

控制边界：

- Runner 位于私有 egress 子网，独立无入站安全组，仅允许连接 RDS 5432。
- CodeBuild 并发上限 1、自动重试 0、超时 10 分钟，没有自动触发器。
- 源码来自版本化 S3 对象 `bootstrap/source.zip`；执行时同时绑定对象 VersionId 和 40 位提交 SHA。
- 输入只有管理员邮箱和显示名，不接收、生成或记录永久密码；Cognito 发送 7 天有效的临时密码。
- 确认串绑定规范化邮箱的 SHA-256，格式为 `CREATE_FIRST_PLATFORM_SUPER_ADMIN:<email-sha256>`。
- Cognito 和数据库任一侧已有用户时，Runner 在任何写入前失败；它仅允许初始化完全空的用户系统。
- Cognito 创建成功但 Group 或数据库提交失败时删除新身份；删除失败则保留 `COGNITO_ADMIN_RECONCILIATION` PENDING 意图并写失败审计。
- 成功时同一数据库事务创建 `users`、`user_roles(PlatformSuperAdmin)`、`user.bootstrap` 审计并关闭对账意图。输出只包含 userId、邮箱 SHA-256、BuildId 与源码 SHA，不输出密码或 Cognito `sub`。

执行顺序：

1. 将包含 Runner 的提交通过 GitHub Desktop 推送，并部署更新后的 `AppDependencies`。
2. 使用精确提交创建工件：`node scripts/package-admin-bootstrap-source.mjs <FULL_SHA> /tmp/fdp-admin-bootstrap-source.zip`。
3. 上传到 `s3://fdp-test-migration-source-065986019555-ap-southeast-1/bootstrap/source.zip`，记录返回的 VersionId 和本地 ZIP SHA-256。
4. 使用 `adminBootstrapSourceVersion`、`adminBootstrapSourceCommit`、`adminBootstrapEmail`、`adminBootstrapDisplayName` 四个 context synth/diff `AdminBootstrapExecution`；审核后部署该一次性 Stack。
5. 等待输出 BuildId 完成，保存 CodeBuild 状态、脱敏日志、S3 VersionId、ZIP SHA-256 和源码 SHA。
6. 只读验证 Cognito 用户处于 `FORCE_CHANGE_PASSWORD`、属于 `PlatformSuperAdmin`，并验证 PostgreSQL 中对应 `users`、`user_roles` 和 `user.bootstrap` 审计记录。
7. 管理员使用邮件中的临时密码登录 `https://admin.bio-nexa.com/` 并设置符合策略的永久密码。
8. 验收完成后删除 `AdminBootstrapExecution` Stack；保留 Runner 项目用于灾难恢复审阅，但其默认环境变量保持 `NOT_APPROVED`，不得再次执行。

禁止直接覆盖 CodeBuild buildspec、源码地址或数据库/Cognito 标识。任何失败重试必须先核对 Cognito、`users`、对账意图和审计状态，不能盲目重复启动。
