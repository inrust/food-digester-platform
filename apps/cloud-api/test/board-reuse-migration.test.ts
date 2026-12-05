import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { expect, test } from 'vitest';
import { readAllMigrationSql } from './helpers.js';

const migrations = new URL('../../../packages/database/prisma/migrations/', import.meta.url);
const expand = readFileSync(new URL('20261205090000_board_reuse_expand/migration.sql', migrations), 'utf8');
const enable = readFileSync(new URL('20261205100000_board_reuse_enable/migration.sql', migrations), 'utf8');

test('two-stage migration binds historical and legacy writes before allowing a second unit', async () => {
  const db = new PGlite({ extensions: { btree_gist } });
  const beforeExpansion = readAllMigrationSql().split(expand)[0]!;
  const device = (id: string, serial: string) =>
    db.query(
      `INSERT INTO devices (id, serial_number, model, hardware_version, manufacturer, manufacture_date, lifecycle_status, updated_at)
     VALUES ($1, $2, 'Model', '1', 'Maker', '2026-01-01', 'OnboardingApproved', now())`,
      [id, serial],
    );
  const application = (id: string, serial: string) =>
    db.query(
      `INSERT INTO onboarding_requests
       (id, serial_number, submitted_by, model, hardware_version, manufacturer, manufacture_date, csr_pem, public_key_fingerprint, status)
     VALUES ($1, $2, 'DEVICE', 'Model', '1', 'Maker', '2026-01-01', 'CSR', 'public-key', 'APPROVED')`,
      [id, serial],
    );
  const certificate = (id: string, deviceId: string) =>
    db.query(
      `INSERT INTO device_certificates
       (id, device_id, fingerprint, public_key_fingerprint, status, not_before, not_after)
     VALUES ($1, $2, $1, 'public-key', 'PENDING_CLAIM', now(), now() + interval '1 day')`,
      [id, deviceId],
    );
  try {
    await db.exec(beforeExpansion);
    await device('old-unit', 'BOARD-1');
    await application('old-request', 'BOARD-1');
    await certificate('old-certificate', 'old-unit');
    await db.exec(expand);
    expect((await db.query('SELECT device_id FROM onboarding_requests WHERE id = $1', ['old-request'])).rows).toEqual([
      { device_id: 'old-unit' },
    ]);
    expect(
      (await db.query('SELECT onboarding_request_id FROM device_certificates WHERE id = $1', ['old-certificate'])).rows,
    ).toEqual([{ onboarding_request_id: 'old-request' }]);

    // Exercise the legacy approval order after expansion, including its separate certificate transaction.
    await db.exec('BEGIN');
    await application('legacy-request', 'BOARD-2');
    await device('legacy-unit', 'BOARD-2');
    await db.exec('COMMIT');
    await certificate('legacy-certificate', 'legacy-unit');
    expect(
      (await db.query('SELECT onboarding_request_id FROM device_certificates WHERE id = $1', ['legacy-certificate']))
        .rows,
    ).toEqual([{ onboarding_request_id: 'legacy-request' }]);

    await db.exec("UPDATE devices SET lifecycle_status = 'Retired', board_released_at = now() WHERE id = 'old-unit'");
    await expect(device('still-blocked', 'BOARD-1')).rejects.toMatchObject({
      code: '23505',
      constraint: 'devices_serial_number_key',
    });
    await application('unbound-request', 'BOARD-UNBOUND');
    await expect(db.exec(enable)).rejects.toThrow('Resolve unbound approved/timed-out onboarding requests');
    await db.exec('ROLLBACK');
    await device('resolved-unit', 'BOARD-UNBOUND');
    await db.exec(enable);

    await device('new-unit', 'BOARD-1');
    await expect(device('duplicate-current', 'BOARD-1')).rejects.toMatchObject({
      code: '23505',
      constraint: 'devices_current_board_key',
    });
    expect((await db.query("SELECT id FROM devices WHERE serial_number = 'BOARD-1' ORDER BY id")).rows).toEqual([
      { id: 'new-unit' },
      { id: 'old-unit' },
    ]);
  } finally {
    await db.close();
  }
}, 60_000);
