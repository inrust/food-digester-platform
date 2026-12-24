import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { createPrismaClient } from '@fdp/database';
import { createTestDb, readAllMigrationSql } from '../../cloud-api/test/helpers.js';

// Opt-in real two-connection suite. Never accept a target URL or an existing test database.
export async function createEsgDb() {
  const dir = process.env.FDP_ESG_LOCAL_SOCKET;
  if (!dir) return { ...(await createTestDb()), connect: null };
  const socket = realpathSync(dir);
  if (
    !/^\/(private\/)?tmp\/fdp074\.[a-zA-Z0-9]+$/.test(socket) ||
    statSync(socket).mode & 0o077 ||
    !statSync(socket + '/.s.PGSQL.54734').isSocket() ||
    Object.keys(process.env).some((k) => k.startsWith('PG'))
  )
    throw Error('Expected private test socket');
  const name = 'test_' + randomUUID().replaceAll('-', '');
  function sql(db: string, input: string) {
    return execFileSync(
      'psql',
      ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', socket, '-p', '54734', '-U', 'fdp_local', '-d', db],
      { input, encoding: 'utf8', env: { PATH: process.env.PATH } },
    ).trim();
  }
  if (
    sql(
      'postgres',
      "SELECT current_setting('server_version_num')::int/10000=16 AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''",
    ) !== 't'
  )
    throw Error('Expected offline PostgreSQL 16');
  sql('postgres', 'CREATE DATABASE ' + name);
  const close = async () => {
    sql('postgres', 'DROP DATABASE ' + name);
  };
  try {
    // Each psql command and Prisma connection is a new session. Keep the fixture's UTC baseline
    // across all connections, even when initdb inherited a non-UTC workstation time zone.
    sql('postgres', 'ALTER DATABASE ' + name + " SET timezone = 'UTC'");
    sql(name, readAllMigrationSql());
    const connect = () =>
      createPrismaClient('postgresql://fdp_local@localhost:54734/' + name + '?host=' + encodeURIComponent(socket));
    const prisma = connect();
    return { prisma, connect, pg: { exec: async (input: string) => sql(name, input), close } };
  } catch (error) {
    await close();
    throw error;
  }
}
