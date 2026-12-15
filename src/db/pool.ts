import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import type { AppConfig } from '../config.js';

export function createPool(cfg: Pick<AppConfig, 'DATABASE_URL' | 'DATABASE_SSL' | 'PG_POOL_MAX'>): Pool {
  const pool = new Pool({
    connectionString: cfg.DATABASE_URL,
    max: cfg.PG_POOL_MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl: cfg.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
  });

  pool.on('error', (err) => {
    console.error('[db] unexpected idle client error', err.message);
  });

  return pool;
}

export async function initSchema(pool: Pool): Promise<void> {
  const schemaPath = path.resolve(process.cwd(), 'src', 'db', 'schema.sql');
  const sql = await readFile(schemaPath, 'utf8');
  await pool.query(sql);
}