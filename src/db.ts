import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { config } from './config';

let pool: Pool | undefined;

export function db(): Pool {
  if (!pool) {
    const url = config.databaseUrl();
    pool = new Pool({
      connectionString: url,
      // Railway's public Postgres proxy needs TLS; the private network does not.
      ssl: /sslmode=require|proxy\.rlwy\.net/.test(url) ? { rejectUnauthorized: false } : undefined,
      max: 5,
    });
  }
  return pool;
}

export async function migrate(): Promise<void> {
  const sql = readFileSync(join(__dirname, '..', 'sql', 'schema.sql'), 'utf8');
  await db().query(sql);
}

export async function withTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function kvGet(key: string): Promise<string | undefined> {
  const r = await db().query<{ value: string }>('select value from kv where key = $1', [key]);
  return r.rows[0]?.value;
}

export async function kvSet(key: string, value: string): Promise<void> {
  await db().query(
    'insert into kv (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value',
    [key, value],
  );
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}
