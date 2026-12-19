import { resolveDatabaseUrl, createPreviewAwarePrismaClient } from '@fdp/aws-clients';
import { expireDueLicenses } from '../admin/license/service.js';
import { evaluateCommandTimeouts } from '../admin/command/timeout.js';
import type { TimeoutEvaluationResult } from '../admin/command/timeout.js';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`缺少 Lambda 环境变量 ${name}`);
  return value;
};

let client: Awaited<ReturnType<typeof initialize>> | undefined;

async function initialize() {
  const region = required('AWS_REGION');
  return createPreviewAwarePrismaClient(await resolveDatabaseUrl({ secretArn: required('DB_SECRET_ARN'), region }));
}

/** 两条 EventBridge 规则独立重试，共用已有的数据库连接预算。无 task 的旧事件仍仅检查命令。 */
export async function handler(event: { task?: string } = {}): Promise<TimeoutEvaluationResult | { expired: number }> {
  client ??= await initialize();
  if (event.task === 'license-expiry') return expireDueLicenses(client);
  return evaluateCommandTimeouts({ client });
}
