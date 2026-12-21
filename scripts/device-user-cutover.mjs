// Run with node --import tsx. Preview has no side effects. A reviewed plan is required for --apply.
import { readFileSync } from 'node:fs';
import { createPrismaClient } from '../packages/database/src/index.ts';
import { applyDeviceUserCutover, previewDeviceUserCutover } from '../packages/database/src/device-user-cutover.ts';

const [action, ...args] = process.argv.slice(2);
const url = process.env.DEVICE_USER_CUTOVER_DATABASE_URL;
if (!url || !args.length || !['--preview', '--apply'].includes(action)) {
  throw new Error(
    'Set DEVICE_USER_CUTOVER_DATABASE_URL and specify --preview DEVICE_ID... or --apply PLAN OPERATOR COMPATIBLE_DEVICE_ID...',
  );
}
const client = createPrismaClient(url);
try {
  const result =
    action === '--preview'
      ? await previewDeviceUserCutover(client, args)
      : await applyDeviceUserCutover(client, JSON.parse(readFileSync(args[0], 'utf8')), args.slice(2), args[1] ?? '');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await client.$disconnect();
}
