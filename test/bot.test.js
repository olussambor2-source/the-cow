import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { commands } from '../src/commands.js';
import { connect, migrate, one, openEmbeddedDatabase } from '../src/database.js';
import { advanceGiveaway, drawGiveaway, enterGiveaway, recordProof, runGiveaways } from '../src/giveaways.js';
import { bookOrder, logOrder, markPaid, payoutTotals, runBuilderNotices } from '../src/orders.js';
import { amount, cut, DAY, LEVEL, promotionDate, timeoutLimit } from '../src/rules.js';
import { requireLeadership, requireLowerStaff } from '../src/staff.js';

const GUILD = '100000000000000001';
const BUILDER = '100000000000000002';
const OWNER = '100000000000000003';
const HOST = '100000000000000004';
const WINNER = '100000000000000005';
const TRACK = { test: 'test', trial: 'trial', builder: 'builder', 'sr-builder': 'sr' };
const fakeMember = (id, roles) => ({
  id, user: { bot: false }, roles: { cache: new Map(roles.map((role) => [role, {}])) },
});
const config = {
  managerRoleId: 'manager', giveawayCategoryId: 'category',
  roles: {
    builder: TRACK, management: {
      'trial-helper': 'trial-helper', helper: 'helper', 'jr-mod': 'jr-mod', mod: 'mod',
      'sr-mod': 'sr-mod', 'jr-admin': 'jr-admin', admin: 'admin', 'sr-admin': 'sr-admin',
    },
  },
};

async function database(t) {
  const db = await openEmbeddedDatabase();
  t.after(() => db.end());
  await migrate(db, GUILD);
  return db;
}

test('the hosted database preserves records and unpaid balances after a restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'the-cow-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = await connect({ dataDir: join(root, 'data') });
  const actor = fakeMember(BUILDER, ['test']);
  const paid = 90071992547409930n;
  try {
    await migrate(db, GUILD);
    await logOrder({ db, actor, config }, { requestId: 'restart-test', title: 'Build', paid, expenses: 10n });
    await db.query("INSERT INTO giveaways (id, host_id, prize, channel_id, ends_at, next_notice_at) " +
      "VALUES ('restart-giveaway', $1, '100M', 'channel', now() + interval '1 day', now() + interval '1 day')", [HOST]);
  } finally {
    await db.end();
  }
  const reopened = await connect({ dataDir: join(root, 'data') });
  try {
    await migrate(reopened, GUILD);
    const persisted = await payoutTotals(reopened);
    assert.equal(BigInt(persisted.revenue), paid);
    assert.equal(BigInt(persisted.unpaid), cut(paid, 75));
    const giveaway = await one(reopened, "SELECT next_notice_at > now() AS scheduled FROM giveaways WHERE id = 'restart-giveaway'");
    assert.equal(giveaway.scheduled, true);
  } finally {
    await reopened.end();
  }
});

test('slash commands serialize and register the specified command paths', () => {
  const byName = new Map(commands().map((command) => [command.name, command]));
  assert.equal(byName.size, 8);
  assert(byName.has('logorder'));
  assert(byName.get('view').options.some(({ name }) => name === 'payout'));
  assert(byName.get('giveaway').options.some(({ name }) => name === 'proof'));
});

test('money is exact, with whole-unit rounding and suffixes', () => {
  assert.equal(amount('100M', 'Payment'), 100000000n);
  assert.equal(amount('2.5 b', 'Payment'), 2500000000n);
  assert.equal(amount('999999999999999999', 'Payment'), 999999999999999999n);
  assert.equal(cut(11n, 75), 8n);
  assert.throws(() => amount('0.01', 'Payment'), /whole unit/);
  assert.throws(() => amount('-5M', 'Payment'), /whole amount/);
  assert.throws(() => amount('0', 'Payment', { positive: true }), /greater than zero/);
});

test('management timing and permissions enforce the ladder and protect the Owner', () => {
  assert.equal(timeoutLimit(LEVEL.trialHelper), 0);
  assert.equal(timeoutLimit(LEVEL.helper), 1440);
  assert.equal(timeoutLimit(LEVEL.jrMod), 10080);
  const started = Date.UTC(2026, 0, 1);
  assert.deepEqual([0, 35, 45, 50, 55, 60, 67],
    Array.from({ length: 7 }, (_, rank) => (promotionDate({ rank, rank_since: started }).getTime() - started) / DAY));
  const guild = { ownerId: OWNER };
  const helper = fakeMember('helper', ['helper']);
  const manager = fakeMember('manager', ['manager']);
  const owner = fakeMember(OWNER, []);
  assert.throws(() => requireLeadership(helper, guild, config), /Only the Owner and Manager/);
  assert.doesNotThrow(() => requireLeadership(manager, guild, config));
  assert.doesNotThrow(() => requireLowerStaff(manager, helper, guild, config));
  assert.throws(() => requireLowerStaff(manager, owner, guild, config), /below you/);
});

test('the 5th, 10th and 15th orders pay the old rate, with credits recorded once', async (t) => {
  const db = await database(t);
  const ctx = { db, config, actor: fakeMember(BUILDER, ['test']) };
  const price = 100000000n;
  const receipts = [];
  for (let i = 1; i <= 16; i += 1) {
    const data = { requestId: String(100n + BigInt(i)), title: 'Build', paid: price, expenses: 0n };
    receipts.push(await logOrder(ctx, data));
    if (i === 5) await logOrder(ctx, data);
  }
  assert.deepEqual(receipts.map(({ order }) => order.rate),
    [75, 75, 75, 75, 75, 80, 80, 80, 80, 80, 85, 85, 85, 85, 85, 90]);
  assert.deepEqual(receipts.flatMap(({ newRank }) => newRank ? [newRank] : []),
    ['Trial Builder', 'Builder', 'Sr. Builder']);
  assert.equal(Number((await payoutTotals(db)).completed), 16);
});

test('quotes and actual P&L are separate, and payout recording is idempotent', async (t) => {
  const db = await database(t);
  const ctx = { db, config, actor: fakeMember(BUILDER, ['test']) };
  for (const id of ['one', 'two']) {
    await bookOrder(ctx, { id, title: 'Build', quote: 100n, expenses: 10n });
  }
  assert.equal(BigInt((await payoutTotals(db)).expected), 30n);
  await logOrder(ctx, { requestId: 'completed', quoteId: 'one', paid: 100n, expenses: 30n });
  const result = await payoutTotals(db);
  assert.equal(BigInt(result.expected), 15n);
  assert.equal(BigInt(result.loss), 5n);
  assert.equal(BigInt(result.unpaid), 75n);
  await assert.rejects(logOrder(ctx, { requestId: 'another', quoteId: 'one', paid: 100n, expenses: 30n }),
    /open quote ID/);
  assert.equal((await markPaid(db, 'one', OWNER)).alreadyPaid, false);
  assert.equal((await markPaid(db, 'one', OWNER)).alreadyPaid, true);
  assert.equal(BigInt((await payoutTotals(db)).unpaid), 0n);
  assert.equal(BigInt((await payoutTotals(db)).paid), 75n);
});

test('builder reminders are persisted and stop when all open payouts are marked paid', async (t) => {
  const db = await database(t);
  const actor = fakeMember(BUILDER, ['test']);
  await logOrder({ db, actor, config }, { requestId: 'order', title: 'Build', paid: 100n, expenses: 0n });
  const inbox = [];
  const ctx = { db, config, guild: { ownerId: OWNER }, client: { users: { fetch: async (id) => {
    assert.equal(id, OWNER);
    return { send: async (message) => inbox.push(message) };
  } } } };
  await runBuilderNotices(ctx);
  await runBuilderNotices({ ...ctx });
  assert.equal(inbox.length, 1);
  await db.query("UPDATE cow_server SET next_builder_notice_at = now() - interval '1 minute'");
  await runBuilderNotices({ ...ctx });
  assert.equal(inbox.length, 2);
  await markPaid(db, 'order', OWNER);
  await db.query("UPDATE cow_server SET next_builder_notice_at = now() - interval '1 minute'");
  await runBuilderNotices({ ...ctx });
  assert.equal(inbox.length, 2);
});

test('giveaways draw once, persist 24-hour notices, send proof, and close the private ticket', async (t) => {
  const db = await database(t);
  await db.query(`INSERT INTO giveaways (id, host_id, prize, channel_id, ends_at, message_id)
    VALUES ('gw', $1, '100M', 'giveaway-channel', now() + interval '1 hour', 'message')`, [HOST]);
  assert.equal(await enterGiveaway(db, 'gw', WINNER), true);
  assert.equal(await enterGiveaway(db, 'gw', WINNER), false);
  await assert.rejects(enterGiveaway(db, 'gw', HOST), /can’t enter/);
  await assert.rejects(drawGiveaway(db, 'gw', WINNER), /Only the host/);
  assert.equal((await drawGiveaway(db, 'gw', HOST, false, () => 0)).winner_id, WINNER);
  assert.equal((await drawGiveaway(db, 'gw', HOST, false, () => { throw Error('draw ran twice'); })).winner_id, WINNER);
  await assert.rejects(enterGiveaway(db, 'gw', WINNER), /has closed/);
  const messages = [];
  const edits = [];
  const closed = [];
  const permissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles,
  ]);
  const ticket = {
    permissionsFor: () => permissions,
    id: 'ticket',
    send: async (body) => messages.push({ to: 'ticket', body }),
    setName: async (name) => closed.push(name),
    permissionOverwrites: { create: async (id, permissions) => {
      edits.push({ id, permissions });
    } },
  };
  const publicChannel = { messages: { edit: async (id, body) => edits.push({ id, body }) } };
  const ctx = {
    db, config,
    guild: {
      id: GUILD,
      members: { fetchMe: async () => ({ permissions }) },
      channels: {
        fetch: async (id) => id ? (id === ticket.id ? ticket : publicChannel) : new Collection(),
        create: async (details) => {
          assert.deepEqual(details.permissionOverwrites.map((overwrite) => overwrite.id), [GUILD, 'bot', HOST, WINNER]);
          for (const override of details.permissionOverwrites.slice(1)) {
            assert(!override.allow.includes(PermissionFlagsBits.ManageRoles));
            assert(!override.allow.includes(PermissionFlagsBits.UseApplicationCommands));
          }
          return ticket;
        },
      },
    },
    client: { user: { id: 'bot' }, users: {
      fetch: async (id) => ({ send: async (body) => messages.push({ to: id, body }) }),
    } },
  };
  await runGiveaways(ctx);
  await runGiveaways({ ...ctx });
  assert.equal(messages.filter(({ to }) => to === HOST).length, 1);
  const before = await one(db, "SELECT next_notice_at, now() AS clock FROM giveaways WHERE id = 'gw'");
  assert(before.next_notice_at - before.clock > DAY - 10000);
  await db.query("UPDATE giveaways SET next_notice_at = now() - interval '1 minute' WHERE id = 'gw'");
  await runGiveaways({ ...ctx });
  assert.equal(messages.filter(({ to }) => to === HOST).length, 2);
  const proof = { id: 'gw', channelId: 'ticket', name: 'proof.png', bytes: Buffer.from([1, 2, 3]) };
  await assert.rejects(recordProof(db, { ...proof, hostId: WINNER }), /Only the host/);
  await recordProof(db, { ...proof, hostId: HOST });
  await advanceGiveaway(ctx, 'gw');
  await runGiveaways({ ...ctx });
  assert.equal(messages.filter(({ to }) => to === HOST).length, 2);
  assert.deepEqual(closed, ['closed-giveaway-gw']);
  assert.equal(edits.filter(({ permissions }) => permissions?.SendMessages === false).length, 2);
  assert.equal(messages.filter(({ to, body }) => to === WINNER && body.files[0].name === 'proof.png').length, 1);
  const final = await one(db, "SELECT closed_at, proof_bytes, next_notice_at FROM giveaways WHERE id = 'gw'");
  assert(final.closed_at);
  assert.equal(final.proof_bytes, null);
  assert.equal(final.next_notice_at, null);
});
