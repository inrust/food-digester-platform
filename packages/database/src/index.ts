/**
 * @fdp/database：Prisma Schema/Migration（DB-01）+ 事务/Repository/并发基础库（DB-02）。
 */
import { PACKAGE_NAME as DOMAIN_PACKAGE } from '@fdp/domain';

export const PACKAGE_NAME = '@fdp/database';

/** 骨架期用于验证工作区依赖方向：database -> domain。 */
export const LAYER_CHAIN = `${DOMAIN_PACKAGE} -> ${PACKAGE_NAME}`;

export * from './errors.js';
export * from './context.js';
export * from './pagination.js';
export * from './repository.js';
export * from './transaction.js';
export * from './audit.js';
export * from './ota-status.js';
export * from './esg-reports.js';
export * from './client.js';
export * from './advisory-lock.js';

export { observeDatabaseEnginePreparation } from './client-preparation.js';
export { observeContractLoad } from './contract-load-observation.js';

export * from './live-image-authority.js';
export * from './live-image-io.js';
export * from './ota-app-release.js';
export * from './device-user-cutover.js';
