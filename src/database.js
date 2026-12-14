import { readFile } from 'node:fs/promises';
import pg from 'pg';

export const connect = (connectionString) => new pg.Pool({ connectionString, connectionTimeoutMillis: 10000 });

export async function transaction(db, work) {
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
  await transaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(482234792)');
    await tx.query(schema);
    await tx.query('INSERT INTO cow_server (guild_id) VALUES ($1) ON CONFLICT DO NOTHING', [guildId]);
    const server = await one(tx, 'SELECT guild_id FROM cow_server');
    if (server.guild_id !== guildId) throw new Error('This database already belongs to another Discord server.');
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
