import { mkdir, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

export async function connect({ databaseUrl, dataDir }) {
  if (databaseUrl) return new pg.Pool({ connectionString: databaseUrl, max: 3, idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 10000, options: '-c work_mem=2MB' });
  const directory = resolve(dataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return openEmbeddedDatabase(directory);
}

export async function openEmbeddedDatabase(directory = 'memory://') {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = await PGlite.create(directory, {
    startParams: [...PGlite.defaultStartParams, '-c', 'shared_buffers=16MB', '-c', 'work_mem=2MB'],
  });
  return {
    ...embeddedQueries(db),
    transaction: (work) => db.transaction((tx) => work(embeddedQueries(tx))),
    end: () => db.close(),
  };
}

function embeddedQueries(connection) {
  return {
    async query(sql, values) {
      const result = await connection.query(sql, values);
      return { ...result, rowCount: result.affectedRows };
    },
    exec: (sql) => connection.exec(sql),
  };
}

export async function transaction(db, work) {
  if (db.transaction) return db.transaction(work);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(db, guildId) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const migrations = new URL('./migrations/', import.meta.url);
  const versions = (await readdir(migrations)).filter((name) => /^\d{3}-[a-z-]+\.sql$/.test(name)).sort();
  await transaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(482234792)');
    const run = (sql) => tx.exec ? tx.exec(sql) : tx.query(sql);
    await run(schema);
    await tx.query('INSERT INTO cow_server (guild_id) VALUES ($1) ON CONFLICT DO NOTHING', [guildId]);
    const server = await one(tx, 'SELECT guild_id FROM cow_server');
    if (server.guild_id !== guildId) throw new Error('This database already belongs to another Discord server.');
    await tx.query(`CREATE TABLE IF NOT EXISTS cow_schema_migrations
      (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const version of versions) {
      if (await one(tx, 'SELECT version FROM cow_schema_migrations WHERE version = $1', [version])) continue;
      await run(await readFile(new URL(version, migrations), 'utf8'));
      await tx.query('INSERT INTO cow_schema_migrations (version) VALUES ($1)', [version]);
    }
  });
}

export async function one(db, sql, values = []) {
  const result = await db.query(sql, values);
  return result.rows[0];
}

export async function audit(db, actor, action, target, details = {}) {
  await db.query('INSERT INTO audit_events (actor_id, action, target, details) VALUES ($1, $2, $3, $4)',
    [actor, action, target, JSON.stringify(details)]);
}
