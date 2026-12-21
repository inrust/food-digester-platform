import { createPreviewAwarePrismaClient, createOtaFirmwareS3Ports, resolveDatabaseUrl } from '@fdp/aws-clients';
import { verifyNextAppUpload } from '../admin/ota-package/service.js';

async function connect() {
  const { DB_SECRET_ARN: secretArn, AWS_REGION: region, OTA_BUCKET_NAME: bucket } = process.env;
  if (!secretArn || !region || !bucket) throw Error('APP_VERIFIER_CONFIG_REQUIRED');
  const client = createPreviewAwarePrismaClient(await resolveDatabaseUrl({ secretArn, region }));
  return { client, storage: createOtaFirmwareS3Ports({ bucket, region }).storage };
}
let worker: ReturnType<typeof connect> | undefined;
export async function handler() {
  worker ??= connect().catch((error) => {
    worker = undefined;
    throw error;
  });
  const deps = await worker;
  const start = Date.now();
  let handled = 0;
  while (handled < 8 && Date.now() - start < 45000 && (await verifyNextAppUpload(deps))) handled++;
  return { handled };
}
