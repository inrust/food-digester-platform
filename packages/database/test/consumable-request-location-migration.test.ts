import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { expect, test } from 'vitest';
import { readAllMigrationSql } from './helpers.js';

test('CP-02 migration preserves old stages and device receipts without assigning today’s location', async () => {
  const migration = readFileSync(
    new URL('../prisma/migrations/20261221230000_consumable_request_location/migration.sql', import.meta.url),
    'utf8',
  );
  const all = readAllMigrationSql();
  const start = all.indexOf(migration);
  expect(start).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { btree_gist } });
  try {
    await pg.exec(all.slice(0, start));
    await pg.exec(`
      INSERT INTO customers(id,name,updated_at) VALUES ('tenant','Fixture',now());
      INSERT INTO sites(id,customer_id,name,region,subregion,updated_at)
        VALUES ('current','tenant','Current site','East','New',now());
      INSERT INTO devices(id,serial_number,model,hardware_version,manufacturer,manufacture_date,customer_id,site_id,lifecycle_status,updated_at)
        VALUES ('device','DEVICE1','M','1','B','2026-01-01','tenant','current','Active',now());
      INSERT INTO consumable_requests
        (id,customer_id,device_id,consumable_type,status,source,requested_by,processed_by,stage_notes,version,updated_at)
        VALUES ('prior','tenant','device','CARBON_FILTER','PROCESSING','DEVICE','device','op','{"processing":{"note":"已受理","source":"RECORDED"}}',2,now()),
          ('old','tenant','device','BIO_ADDITIVE','COMPLETED','ADMIN','admin','op','{"completion":{"note":"已更换","source":"RECORDED"}}',3,now());
      INSERT INTO consumable_device_submissions
        (device_id,request_key,request_id,assignment_id,payload_hash,occurred_at)
        VALUES ('device','offline-key','prior','original-assignment','fixture',now());
    `);
    const before = await pg.query<Record<string, unknown>>('SELECT * FROM consumable_requests ORDER BY id');
    const receipts = await pg.query('SELECT * FROM consumable_device_submissions');
    await pg.exec(migration);
    expect((await pg.query('SELECT * FROM consumable_requests ORDER BY id')).rows).toEqual(
      before.rows.map((row) => ({ ...row, site_id: null, site_name: null, region: null, subregion: null })),
    );
    expect((await pg.query('SELECT * FROM consumable_device_submissions')).rows).toEqual(receipts.rows);
  } finally {
    await pg.close();
  }
}, 60_000);
