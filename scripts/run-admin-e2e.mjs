#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ROLES = ['PlatformSuperAdmin', 'PlatformOperator', 'Auditor', 'CustomerAdmin', 'CustomerViewer'];
const platform = ROLES.slice(0, 3);
export const ROUTES = Object.fromEntries([
  ...[
    '/dashboard',
    '/devices/view',
    '/devices/groups',
    '/devices/manage',
    '/sites',
    '/alarms',
    '/media',
    '/esg/overview',
    '/esg/devices',
  ].map((p) => [p, ROLES]),
  ...[
    '/customers',
    '/licenses',
    '/configurations',
    '/contracts',
    '/contracts/detail',
    '/ota/packages',
    '/ota/campaigns',
  ].map((p) => [p, platform]),
  ['/devices/operate', ['PlatformSuperAdmin', 'PlatformOperator', 'CustomerAdmin']],
  ['/device-users', ['PlatformSuperAdmin', 'Auditor', 'CustomerAdmin', 'CustomerViewer']],
  ['/audit-logs', ['PlatformSuperAdmin', 'Auditor']],
  ['/contracts/new', ['PlatformSuperAdmin']],
  ['/consumables', ['PlatformSuperAdmin', 'PlatformOperator', 'CustomerAdmin', 'CustomerViewer']],
  ['/settings', ['PlatformSuperAdmin', 'Auditor']],
]);
const BUTTONS = {
  'create-customer': ['/customers', platform.slice(0, 2)],
  'create-site': ['/sites', platform.slice(0, 2)],
  'device-user-create': ['/device-users', []],
  'device-user-password-reset': ['/device-users', ['PlatformSuperAdmin', 'CustomerAdmin']],
  'user-invite-open': ['/settings', ['PlatformSuperAdmin']],
  'consumable-request-create-open': ['/consumables', platform.slice(0, 2)],
  'license-create': ['/licenses', platform.slice(0, 2)],
  'config-version-create': ['/configurations', platform.slice(0, 2)],
  'contract-new-open': ['/contracts', ['PlatformSuperAdmin']],
  'upload-session-open': ['/ota/packages', platform.slice(0, 2)],
  'campaign-create-open': ['/ota/campaigns', platform.slice(0, 2)],
};
export const PROOFS = {
  ...Object.fromEntries(
    [375, 1440].map((width) => [
      `管理员邮件重置验证码 → 新密码 → 邮箱别名 SRP 登录 (${width}px)`,
      ['passwordResetLogin', 'canonicalUsername'],
    ]),
  ),
  'QA-09 设备管理长别名和序列号在375px完整换行且不裁切': ['manageLongValues'],
  'H-01 API 拒绝停用会话后清除浏览器会话并返回登录': ['disabledSessionLogout'],
  'M-01 CustomerViewer 从设备详情查询设备用户详情，全部写入口隐藏': ['viewerOwnRead', 'viewerReadOnly'],
  ...Object.fromEntries(
    [1366, 1440, 1920].map((width, index) => [
      `UI redesign: all business routes at ${width}x${[768, 900, 1080][index]}`,
      ['desktopRoutes', 'desktopLayout', 'dialogKeyboard', 'languageSwitch'],
    ]),
  ),
  'QA05 login SRP MFA error success logout without persisting password': ['login', 'mfaRetry', 'logout'],
  'QA05 ESG cursor totals export snapshot timezone and empty state': ['cursorExport', 'timezone', 'empty'],
  'QA05 Command dangerous confirmation terminal result and publish failure': [
    'dangerousConfirmation',
    'commandTerminal',
    'publishFailure',
  ],
  'QA05 Media expiry renew 403 and audit read-only zero writes': [
    'mediaExpiry',
    'mediaRenew',
    'media403',
    'auditReadOnly',
  ],
};
/** Frozen IMG browser cases also require their structured behavioral evidence. */
export const IMAGE_PROOFS = {
  ...Object.fromEntries(
    [
      [1440, 'en', 'view'],
      [375, 'zh-CN', 'view'],
      [1440, 'en', 'operate'],
    ].map(([width, language, page]) => [
      `IMG-14 image preview lifecycle and layout ${page} ${width} ${language}`,
      { key: 'imagePreviewLifecycle', expected: { width, language, released: 3 }, positive: ['readRequests'] },
    ]),
  ),
  'IMG-15 independent frame deadline, stalled read and ignored late prior-session reply': {
    key: 'imageDeadline',
    expected: { independentExpiry: true, freshViewer: true, lateReplyIgnored: true },
    positive: [],
  },
  ...Object.fromEntries(
    ['en', 'zh-CN'].map((language) => [
      `IMG-15 rate limit cooldown survives hide/reopen and permission revocation stops (${language})`,
      { key: 'imageRecovery', expected: { language, retryAfterSeconds: 6, stoppedAfter403: true }, positive: [] },
    ]),
  ),
  ...Object.fromEntries(
    [
      [1440, 'en'],
      [375, 'zh-CN'],
    ].map(([width, language]) => [
      `IMG-16 alarm image stays available after clearing ${width} ${language}`,
      { key: 'evidenceAlarm', expected: { width, language, sameOriginalAfterClear: true }, positive: ['signingCalls'] },
    ]),
  ),
  'IMG-16 events distinguish associations and recover signing/image failures, with permission and missing-media errors':
    {
      key: 'evidenceEvents',
      expected: { nullAndOmittedDistinct: true, deletedNoDownload: true, deniedAndMissingStop: true },
      positive: ['retries'],
    },
  'IMG-19 two independent pages share a stream, one close leaves the other polling and authority denial stops the remaining page':
    {
      key: 'sharedImageViewers',
      expected: { distinctViewers: 2, survivorPollsAfterClose: true, deniedStopsFrame: true },
      positive: ['knownFrameIdUnchanged'],
    },
};
export const REQUIRED_TITLES = [
  '无 Token 安全回登录；五角色菜单和受限路由均由组合根守卫',
  '刷新失败清会话，API 403 保留会话并呈现无权',
  'Customer scope 与 Dashboard 离线/无 entitlement 动作在真实浏览器失败关闭',
  'Onboarding 审批双击只提交一次，展示录入来源和证书状态',
  'Customer/Site CRUD 关键路径：创建、非法时区、关联停用提示与 409',
  '1440/768/375 响应式布局、横向表格和对话框键盘边界',
  'FE-06 至 FE-10 六个生产路由可运行，并覆盖成功、空态、分页入口、时区与响应式',
  'FE-06 至 FE-10 在 403/404、Customer scope、详情焦点与重复提交场景失败关闭',
  'FE-11 至 FE-15 七个生产路由由真实控制器驱动，并覆盖媒体签发与审计详情',
  'FE-11 至 FE-15 API 403 与路由角色边界在真实浏览器失败关闭',
  'A/T03 草稿可离开并从详情重试关联，按上海业务日期显示服务期限',
  'FE-18 Chromium 覆盖未结需求、联系人按需零预载与申请状态机',
  'FE-16 Chromium 覆盖邀请、角色、Scope 与密码重置',
  'FE-17 Chromium 覆盖绑定、解绑、续约与终止并保留 License 边界',
  ...['zh-CN', 'en'].flatMap((language) =>
    [375, 768, 1440].map((width) => `FE-19 Chromium 22 个生产路由：${language} / ${width}px`),
  ),
  'FE-19 语言选择在刷新后保持',
  ...ROLES.map((role) => `QA05 role route and button matrix ${role}`),
  ...Object.keys(PROOFS),
  ...Object.keys(IMAGE_PROOFS),
  // CMP acceptance cases. Keep discovery fail-closed for unregistered titles.
  'CMP-11/12 详情加载和拒绝可重试，提交后从已拒绝标签读回',
  'R01 CMP-01/02 platform shows account details on demand and previews ten of thirteen devices',
  'CMP-01/02 CustomerViewer uses the verified email fallback and opens the fixed customer device list',
  'CMP-01/02 keeps the username fallback and list entry when profile and device data are absent',
  'CMP-35/37 platform users expose full values and the searchable matrix stays read-only',
  'Platform user pagination replaces rows and resets to the first page on search',
  'CMP-38 independent details distinguish published notifications, acknowledged snapshots and unknown device application',
  'CMP-44 audit JSON scrolls independently, redacts nested values and keeps the detail keyboard loop',
  'Part2 opens the Sync winner and validates, saves and publishes JSON to the selected device',
  'legacy device bookmark loads version history and restores a snapshot as a new draft',
  'CMP-16 publishes with Asia/Shanghai and preserves the reason',
  'CMP-16 publishes with Asia/Shanghai despite a legacy UTC preference and preserves the reason',
  'CMP-16 publishes with no scheduled time and preserves the reason',
  'CMP-19 selects eligible devices and recovers when the server invalidates a selection',
  'E/T12 R20 device and legacy requests remain actionable across admin intake cutover and rollback',
  'CMP-25 resets applied scope, dates, pagination and export while holding the Customer scope',
  'CMP-14 and CMP-15 keep device history bounded and accessible by keyboard',
  'CMP-41 returns to the same row and scroll position and uses the latest site version for nested writes',
  'CMP-10 and CMP-21 show scoped detail sections, long values and the existing action gates',
  'CMP-05 scoped picker recovers from errors and supports tagged and untagged sites',
  'CMP-06 query separates draft from applied device and ignores late target replies',
  'Device view pages scoped events and discards obsolete archived images',
  'CMP-08/26 long labels fit filter controls in en',
  'CMP-08/26 long labels fit filter controls in zh-CN',
  'T05 filters keep labels, actions and query semantics in en',
  'T05 filters keep labels, actions and query semantics in zh-CN',
  'CMP-20 resets each tab to its scoped first page in zh-CN',
  'CMP-20 resets each tab to its scoped first page in en',
  'CMP-43 resets all audit filters and rejects stale pages in zh-CN',
  'CMP-43 resets all audit filters and rejects stale pages in en',
  'CMP-09 one device-group reset returns to scoped page one and clears every editable filter',
  'CMP-23 media requests the current order and ignores a late response after switching direction',
  'R01 omits the email row when the session has no email claim',
  'R03 refreshing the device console replaces offline history with newly reported component status',
  'CMP T02 R07 R08 启停、失败重试、刷新和成功 Toast 自动消失',
  'A/T04 R10 存量设备用户只读列表与详情刷新按同一客户归属读回',
  'B/T06 R04–R06 原型入口、设备范围、面包屑及返回筛选',
  'B/T06 R05–R06 旧直达链接校验设备后才读取数据，跨租户和冲突范围失败关闭',
  'B/T07 R10 R17 CP-08 同客户双设备固定账户互不混用',
  'B/T07 R15 旧授权直达定位合约或存量设备，并拒绝迟到详情覆盖',
  'CP-03 filters and pages real demand independently of legacy CMP-34 thresholds',
  'B/T08 R18 old settings links follow destination permissions and keep device context',
  'C/T09 R12 same-name customers remain distinct and existing and new inputs are explicit',
  'C/T09 R12 R16 duplicate recovery opens the saved draft and makes the customer available for onboarding',
  'Part1 saves a site before binding and re-signs on the original master',
  'C/T10 R02 R16 onboarding waits for the device and retries site creation within business assignment',
  'C/T10 R02 R09 R16 contextual site maintenance restores and removes old sites and refreshes device geography',
  // Admin UI audit regressions.
  '设备群筛选布局 zh-CN 375px',
  '按钮文案、键盘导航和写入门槛 zh-CN 375px',
  '设备群筛选布局 zh-CN 1440px',
  '按钮文案、键盘导航和写入门槛 zh-CN 1440px',
  '设备群筛选布局 en 375px',
  '按钮文案、键盘导航和写入门槛 en 375px',
  '设备群筛选布局 en 1440px',
  '按钮文案、键盘导航和写入门槛 en 1440px',
  '查看当前配置可重试，并按设备显示入网快照或策略默认值',
  'D01 耗材联系人按权限展示 PlatformSuperAdmin',
  'D01 耗材联系人按权限展示 PlatformOperator',
  'D01 耗材联系人按权限展示 CustomerAdmin',
  'D01 耗材联系人按权限展示 CustomerViewer',
  '任务 07 概览趋势与明细使用相同上海日桶，旧筛选回包不会覆盖新结果',
  '任务 07 设备 ESG 五图随已应用设备和日周月切换，窄屏仍可读完整表格',
  '任务 07 查看设备保留上海七日表格，切换设备后不会沿用旧曲线',
  '任务 06 按合约 ID 区分同名详情，页面返回和后退恢复设备筛选及分页',
  '任务 06 只读审计角色可从设备群或直达链接查看合约和已关联设备',
  '任务 06 客户只读账号仅见静态合约摘要，直接打开详情仍被拒绝',
  '更新阈值沿用已查询的设备，刷新和返回仍保留该设备',
  '五页设备读数一致：上报与云端授权有值',
  '五页设备读数一致：离线历史固件及无上报授权',
  '五页设备读数一致：固件仅有台账记录',
  '五页设备读数一致：没有授权和固件记录',
  'CP-06 监控页中英文仅展示九项读数，隐藏 N₂O 不留空位',
  '客户只读账号无法借直达页面读取其他租户的授权和固件',
  '设备群按硬件 ID 搜索，保留已应用条件并从首页刷新或重置',
  'CP-05 activity failure does not hide either preview on the view page',
  'CP-05 archive rejects expired and mismatched links, handles denial and decode failure, then recovers',
  ...['view', 'operate'].map(
    (entry) => `CP-05 ${entry} explains unavailable status, refreshes and waits for a new device frame`,
  ),
  'CP-05 switching devices drops the previous archive link even when it arrives late',
  ...['allowed', 'role changed', 'license revoked'].map(
    (afterLogin) => `CP-07 reauthentication requires fresh confirmation · ${afterLogin}`,
  ),
  'CP-10 hotline edits, fallback, clearing and read-only access',
  'CP-11 current assignment updates and clears its type, including mobile and English',
  'CP-09 改密后刷新账户版本，分别显示通知、全量快照与设备应用证据',
];
function reportSpecs(report) {
  const specs = [];
  function walk(suite) {
    specs.push(...(suite.specs ?? []));
    for (const child of suite.suites ?? []) walk(child);
  }
  for (const suite of report.suites ?? []) walk(suite);
  return specs;
}
/** 与 Playwright 实际发现的测试集交叉核对，禁止遗漏、新增未登记或重复标题静默通过。 */
export function validateDiscovery(report) {
  const specs = reportSpecs(report);
  const titles = specs.map((spec) => spec.title);
  if (
    report.errors?.length ||
    report.config?.projects?.length !== 1 ||
    report.config.projects[0].repeatEach !== 1 ||
    report.config.projects[0].retries !== 0 ||
    new Set(REQUIRED_TITLES).size !== REQUIRED_TITLES.length ||
    titles.length !== REQUIRED_TITLES.length ||
    new Set(titles).size !== titles.length ||
    REQUIRED_TITLES.some((title) => !titles.includes(title)) ||
    specs.some((spec) => spec.tests?.length !== 1)
  )
    throw new Error('BROWSER_DISCOVERY_MANIFEST_MISMATCH');
  return { distinctCases: titles.length, titles };
}
export function summarizePhase(report, rows, repeatEach) {
  const specs = reportSpecs(report);
  const tests = specs.flatMap((spec) => (spec.tests ?? []).map((test) => ({ title: spec.title, ...test })));
  const expected = REQUIRED_TITLES.length * repeatEach;
  if (
    report.errors?.length ||
    report.stats?.expected !== expected ||
    report.stats?.unexpected !== 0 ||
    report.stats?.flaky !== 0 ||
    report.stats?.skipped !== 0 ||
    tests.length !== expected ||
    tests.some(
      (t) =>
        t.expectedStatus !== 'passed' ||
        t.status !== 'expected' ||
        t.results?.length !== 1 ||
        t.results[0].status !== 'passed' ||
        t.results[0].retry !== 0 ||
        t.results[0].errors?.length,
    )
  )
    throw new Error('INCOMPLETE_BROWSER_EXECUTION');
  if (
    rows.length !== expected ||
    new Set(rows.map((r) => r.prefix)).size !== expected ||
    rows.some(
      (r) =>
        r.status !== 'passed' ||
        r.cleanup !== 'PASS' ||
        r.retry !== 0 ||
        !/^QA05-[A-F0-9]{12}$/.test(r.prefix) ||
        !Array.isArray(r.unhandled) ||
        r.unhandled.length ||
        !Array.isArray(r.responses),
    )
  )
    throw new Error('INVALID_ISOLATION_OR_NETWORK_PROOF');
  for (const title of REQUIRED_TITLES) {
    const executions = tests.filter((t) => t.title === title);
    const traces = rows.filter((r) => r.title === title);
    if (
      executions.length !== repeatEach ||
      traces.length !== repeatEach ||
      report.config?.projects?.length !== 1 ||
      report.config.projects[0].repeatEach !== repeatEach ||
      report.config.projects[0].retries !== 0 ||
      new Set(traces.map((r) => r.repeat)).size !== repeatEach ||
      traces.some((r) => !Number.isInteger(r.repeat) || r.repeat < 0 || r.repeat >= repeatEach)
    )
      throw new Error('MISSING_REQUIRED_CASE_OR_REPEAT');
  }
  for (const row of rows.filter((r) => r.proof.role)) {
    const { role, routeMatrix, buttons } = row.proof;
    if (
      !ROLES.includes(role) ||
      row.title !== `QA05 role route and button matrix ${role}` ||
      routeMatrix?.length !== Object.keys(ROUTES).length ||
      new Set(routeMatrix.map((c) => c.path)).size !== routeMatrix.length ||
      routeMatrix.some((c) => !ROUTES[c.path] || c.allowed !== ROUTES[c.path].includes(role))
    )
      throw new Error('INCORRECT_ROUTE_MATRIX');
    const expectedButtons = Object.entries(BUTTONS).filter(([, [path]]) => ROUTES[path].includes(role));
    if (
      buttons?.length !== expectedButtons.length ||
      new Set(buttons.map((c) => c.id)).size !== buttons.length ||
      expectedButtons.some(
        ([id, [path, allowed]]) =>
          !buttons.some((c) => c.id === id && c.path === path && c.enabled === allowed.includes(role)),
      )
    )
      throw new Error('INCORRECT_BUTTON_MATRIX');
  }
  for (const role of ROLES)
    if (rows.filter((r) => r.proof.role === role).length !== repeatEach) throw new Error('MISSING_ROLE_PROOF');
  for (const [title, flags] of Object.entries(PROOFS))
    if (rows.filter((r) => r.title === title).some((r) => flags.some((flag) => r.proof[flag] !== true)))
      throw new Error('MISSING_WORKFLOW_PROOF');
  for (const row of rows) {
    const rule = IMAGE_PROOFS[row.title];
    if (!rule) continue;
    const proof = row.proof[rule.key];
    if (
      !proof ||
      Object.entries(rule.expected).some(([key, value]) => proof[key] !== value) ||
      rule.positive.some((key) => !Number.isSafeInteger(proof[key]) || proof[key] < 1)
    )
      throw new Error('MISSING_IMAGE_WORKFLOW_PROOF');
  }
  const responses = rows.flatMap((r) => r.responses);
  if (!responses.some((r) => r.status === 403) || !responses.some((r) => r.status === 409))
    throw new Error('MISSING_NEGATIVE_RESPONSES');
  return {
    testCount: expected,
    distinctCases: REQUIRED_TITLES.length,
    repeatEach,
    roleRouteAssertions: Object.keys(ROUTES).length * ROLES.length * repeatEach,
    buttonAssertions: rows.filter((row) => row.proof.role).reduce((sum, row) => sum + row.proof.buttons.length, 0),
    observedApiResponses: responses.length,
    statuses: [...new Set(responses.map((r) => r.status))].sort(),
    tests: rows.map(({ responses, ...row }) => ({ ...row, observedApiResponses: responses.length })),
  };
}
export function validateCrossPhaseIsolation(phases) {
  const total = phases.reduce((sum, phase) => sum + phase.testCount, 0);
  const prefixes = phases.flatMap((phase) => phase.tests.map((row) => row.prefix));
  if (prefixes.length !== total || new Set(prefixes).size !== total) throw new Error('CROSS_PHASE_DATA_COLLISION');
  return total;
}
/** 阶段总预算包含构建/启动和全部执行；单用例超时、重试与覆盖要求独立保持。 */
export function browserPhaseTimeoutMs(repeatEach, workers) {
  if (!Number.isSafeInteger(repeatEach) || repeatEach < 1 || !Number.isSafeInteger(workers) || workers < 1)
    throw new Error('INVALID_BROWSER_PHASE_BUDGET');
  const startupMs = 120000;
  const executionSlotMs = 15000;
  const maxPhaseMs = 900000;
  return Math.min(maxPhaseMs, startupMs + Math.ceil((REQUIRED_TITLES.length * repeatEach) / workers) * executionSlotMs);
}
export function assertBrowserPhaseSucceeded(result, phase, timeoutMs) {
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`BROWSER_PHASE_TIMEOUT ${phase} limitMs=${timeoutMs}`);
  if (result.error || result.status !== 0) throw new Error(`BROWSER_PHASE_FAILED ${phase}`);
}
export function sourceHashes() {
  const files = execFileSync(
    'git',
    [
      'ls-files',
      'apps/admin-web/src',
      'apps/admin-web/e2e',
      'apps/admin-web/playwright.config.ts',
      'apps/admin-web/tsconfig.e2e.json',
      'apps/admin-web/test/ota.test.tsx',
      'apps/admin-web/package.json',
      'packages/auth/src',
      'contracts/prototype',
      'package.json',
      'pnpm-lock.yaml',
    ],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\n');
  files.push(
    'apps/admin-web/test/fake-cognito.ts',
    'apps/admin-web/test/helpers.ts',
    'apps/admin-web/tsconfig.e2e.json',
    'apps/admin-web/e2e/qa05-api-fixtures.ts',
    'apps/admin-web/e2e/qa05-fixture.ts',
    'apps/admin-web/e2e/qa05-workflows.spec.ts',
    'scripts/run-admin-e2e.mjs',
    'scripts/admin-e2e.test.mjs',
  );
  return Object.fromEntries(
    [...new Set(files)].sort().map((file) => [file, createHash('sha256').update(readFileSync(file)).digest('hex')]),
  );
}
export function main(args) {
  if (args.length !== 1) throw new Error('USAGE: pnpm test:admin-e2e-suite <local-receipt.json>');
  const output = resolve(args[0]);
  const temp = mkdtempSync(join(tmpdir(), 'qa05-browser-'));
  try {
    const sources = sourceHashes();
    const discoveryResult = spawnSync(
      process.execPath,
      [
        createRequire(resolve('apps/admin-web/package.json')).resolve('@playwright/test/cli'),
        'test',
        '--list',
        '--reporter=json',
      ],
      {
        cwd: resolve('apps/admin-web'),
        encoding: 'utf8',
        env: { ...process.env, QA05_PHASE: 'serial' },
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    if (discoveryResult.error || discoveryResult.status !== 0) throw new Error('BROWSER_DISCOVERY_FAILED');
    const discovery = validateDiscovery(JSON.parse(discoveryResult.stdout));
    const phases = [];
    for (const [phase, repeatEach, workers] of [
      ['serial', 1, 1],
      ['parallel-repeat', 2, 2],
    ]) {
      const report = join(temp, `${phase}.json`),
        trace = join(temp, `${phase}.jsonl`);
      const timeoutMs = browserPhaseTimeoutMs(repeatEach, workers);
      console.log(
        `QA05 phase=${phase} executions=${REQUIRED_TITLES.length * repeatEach} workers=${workers} timeoutMs=${timeoutMs}`,
      );
      const startedAt = performance.now();
      const result = spawnSync(
        process.execPath,
        [createRequire(resolve('apps/admin-web/package.json')).resolve('@playwright/test/cli'), 'test'],
        {
          cwd: resolve('apps/admin-web'),
          encoding: 'utf8',
          env: {
            ...process.env,
            QA05_PHASE: phase,
            QA05_REPORT: report,
            QA05_TRACE: trace,
            QA05_OUTPUT_DIR: join(temp, phase),
          },
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      process.stdout.write(result.stdout ?? '');
      process.stderr.write(result.stderr ?? '');
      const durationMs = Math.round(performance.now() - startedAt);
      console.log(`QA05 phase=${phase} durationMs=${durationMs}`);
      assertBrowserPhaseSucceeded(result, phase, timeoutMs);
      phases.push({
        phase,
        workers,
        timeoutMs,
        durationMs,
        ...summarizePhase(
          JSON.parse(readFileSync(report, 'utf8')),
          readFileSync(trace, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
          repeatEach,
        ),
      });
    }
    const totalExecutions = validateCrossPhaseIsolation(phases);
    if (JSON.stringify(sources) !== JSON.stringify(sourceHashes())) throw new Error('SOURCE_CHANGED_DURING_RUN');
    writeFileSync(
      output,
      JSON.stringify(
        {
          schemaVersion: '1.0',
          task: 'QA-05',
          status: 'PASS',
          scope: 'LOCAL_BROWSER_E2E',
          baselineCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          executedAt: new Date().toISOString(),
          environment: {
            browser: 'headless Chromium',
            api: 'per-test route fixtures; no deployed API',
            identity: 'scripted Cognito SRP/MFA and synthetic tokens',
            productionCredentialsUsed: false,
          },
          sourceHashes: sources,
          phases,
          discovery,
          totalExecutions,
          cleanup: 'PASS',
          awsTargetGate: 'NOT RUN / NO RECEIPT',
        },
        null,
        2,
      ) + '\n',
    );
  } catch (error) {
    writeFileSync(
      output,
      JSON.stringify(
        {
          task: 'QA-05',
          status: 'FAIL',
          scope: 'LOCAL_BROWSER_E2E',
          error: String(error),
          awsTargetGate: 'NOT RUN / NO RECEIPT',
        },
        null,
        2,
      ) + '\n',
    );
    throw error;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
