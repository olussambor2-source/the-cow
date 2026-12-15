import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { apply, readApplication, reviewApplication, runApplicationTickets, saveApplication } from '../src/applications.js';
import { buildRequestInteraction, logBuildRequest, setupBuildRequests, showBuildModal } from '../src/build-requests.js';
import { commands } from '../src/commands.js';
import { connect, migrate, one, openEmbeddedDatabase } from '../src/database.js';
import { acknowledgeGiveawayProof, advanceGiveaway, drawGiveaway, enterGiveaway, recordProof, runGiveaways } from '../src/giveaways.js';
import { bookOrder, logOrder, markPaid, payoutTotals, runBuilderNotices } from '../src/orders.js';
import { addPayout, editPayout, payoutCommand, recordPayout, workerLedger } from '../src/payouts.js';
import { bindAdvertisement, priceAdCommand, priceText, savePrices, setPrice, syncAdvertisement } from '../src/products.js';
import { applicationReply, beginApplication, recruitmentButton, setupApplicationReview, welcomePanel } from '../src/recruitment.js';
import { saveTrade, tradeButton } from '../src/trades.js';
import { amount, cut, DAY, DEFAULT_PRODUCTS, LEVEL, promotionDate, timeoutLimit } from '../src/rules.js';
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
    await addPayout(db, { id: 'restart-manual', workerId: BUILDER, value: 15n, description: 'Support', actorId: OWNER });
    await savePrices(db, 'skeleton_spawner', { buy: 16000000n, sell: 18000000n }, OWNER);
    await saveApplication({ db, actor: fakeMember(WINNER, []), config }, 'restart-application',
      { track: 'builder', experience: 'Sample experience', answers: { ign: 'SampleIGN' } });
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
    assert.equal(BigInt((await workerLedger(reopened, BUILDER)).totals.pending), cut(paid, 75) + 15n);
    assert.equal(BigInt((await one(reopened, 'SELECT sell_price FROM product_prices')).sell_price), 18000000n);
    const application = await one(reopened, 'SELECT answers, ticket_version, ticket_synced FROM staff_applications');
    assert.equal(application.answers.ign, 'SampleIGN');
    assert(application.ticket_version > application.ticket_synced);
    const giveaway = await one(reopened, "SELECT next_notice_at > now() AS scheduled FROM giveaways WHERE id = 'restart-giveaway'");
    assert.equal(giveaway.scheduled, true);
  } finally {
    await reopened.end();
  }
});

test('slash commands serialize and register the specified command paths', () => {
  const byName = new Map(commands().map((command) => [command.name, command]));
  assert.equal(byName.size, 8);
  assert(!byName.has('logorder'));
  assert(!byName.has('order'));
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
  assert.equal(BigInt((await payoutTotals(db)).expected), 50n);
  await logOrder(ctx, { requestId: 'completed', quoteId: 'one', paid: 100n, expenses: 30n });
  const result = await payoutTotals(db);
  assert.equal(BigInt(result.expected), 25n);
  assert.equal(BigInt(result.profit), 25n);
  assert.equal(BigInt(result.loss), 0n);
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
    id: 'ticket', type: ChannelType.GuildText, topic: 'The Cow giveaway gw',
    send: async (body) => messages.push({ to: 'ticket', body }),
    delete: async () => closed.push('ticket'),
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
  assert.deepEqual(closed, ['ticket']);
  assert.equal(messages.filter(({ to, body }) => to === WINNER && body.files[0].name === 'proof.png').length, 1);
  const final = await one(db, "SELECT closed_at, proof_bytes, next_notice_at FROM giveaways WHERE id = 'gw'");
  assert(final.closed_at);
  assert.equal(final.proof_bytes, null);
  assert.equal(final.next_notice_at, null);
});

const ITEM = 'skeleton_spawner';
const TEST_CHANNEL = '100000000000000010';
const TEST_MESSAGE = '100000000000000011';
const optionValues = (values) => ({
  getString: (name) => values[name] ?? null,
  getInteger: (name) => values[name] ?? null,
  getUser: (name) => values[name] ?? null,
  getChannel: (name) => values[name] ?? null,
  getSubcommand: () => values.command,
});

function ticketsContext(db, applicant = fakeMember(WINNER, [])) {
  const roleStaff = { ...fakeMember(OWNER, []), permissions: new PermissionsBitField(PermissionFlagsBits.Administrator) };
  const botPermissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.AddReactions, PermissionFlagsBits.EmbedLinks,
  ]);
  const messages = [];
  const deleted = [];
  const dms = [];
  const overwrites = [];
  const created = [];
  const cache = new Collection();
  const client = { user: { id: 'bot' }, users: { fetch: async (id) => ({ send: async (payload) => dms.push({ id, payload }) }) } };
  const category = { id: 'category', permissionsFor: () => botPermissions };
  const guild = {
    id: GUILD, name: 'MOO', ownerId: OWNER,
    members: {
      fetchMe: async () => ({ permissions: botPermissions }),
      fetch: async () => applicant,
    },
    channels: {
      cache,
      fetch: async (id) => cache.get(id) ?? category,
      create: async (options) => {
        created.push(options);
        const id = 'ticket-' + created.length;
        const ticket = {
          id, name: options.name, type: options.type ?? ChannelType.GuildText, parentId: options.parent, topic: options.topic,
          delete: async () => { deleted.push(id); cache.delete(id); },
          permissionsFor: () => botPermissions,
          send: async (payload) => {
            messages.push(payload);
            return { id: 'msg-' + id };
          },
          messages: { edit: async (messageId, payload) => {
            messages.push(payload);
            return { id: messageId };
          } },
          permissionOverwrites: {
            set: async (values) => overwrites.push(values),
            edit: async (target, values) => overwrites.push({ target, values }),
          },
        };
        cache.set(id, ticket);
        return ticket;
      },
    },
  };
  return {
    ctx: { db, guild, client, config: { ...config, products: DEFAULT_PRODUCTS }, actor: applicant },
    roleStaff, messages, overwrites, created, deleted, dms,
  };
}

test('migration upgrades old applications and balances in place, and can run twice', async (t) => {
  const db = await openEmbeddedDatabase();
  t.after(() => db.end());
  const previous = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  await db.exec(previous);
  await db.exec("CREATE UNIQUE INDEX one_pending_staff_application ON staff_applications (user_id, track) WHERE state = 'pending'");
  await db.query("INSERT INTO cow_server (guild_id) VALUES ($1)", [GUILD]);
  await db.query("INSERT INTO staff_applications (id, user_id, track, experience) VALUES ('old', $1, 'builder', 'Original')", [WINNER]);
  await db.query(`INSERT INTO build_orders
    (id,builder_id,title,state,revenue,expenses,rate,builder_payout,log_interaction_id,completed_at)
    VALUES ('legacy-order',$1,'Existing build','complete',100,0,75,75,'legacy-interaction',now())`, [BUILDER]);
  await migrate(db, GUILD);
  await migrate(db, GUILD);
  const old = await one(db, "SELECT answers, experience, ticket_version FROM staff_applications WHERE id = 'old'");
  assert.equal(old.answers, null);
  assert.equal(old.experience, 'Original');
  assert.equal(old.ticket_version, 0);
  assert.equal(BigInt((await workerLedger(db, BUILDER)).totals.pending), 75n);
  assert.equal(Number((await one(db, 'SELECT count(*) AS count FROM cow_schema_migrations')).count), 4);
});

test('applications show all answers privately and concurrent duplicate or review actions cannot win twice', async (t) => {
  const db = await database(t);
  const { ctx, roleStaff, messages, deleted, created } = ticketsContext(db);
  const answers = optionValues({
    team: 'builder', ign: 'MCBuilder', age: 18, timezone: 'Europe/Paris', availability: 'Evenings',
    experience: 'Four years', position: 'Builder', motivation: 'I enjoy building', 'previous-work': 'Portfolio examples',
  });
  const a = apply(ctx, { id: '100000000000000012', options: answers });
  const b = apply(ctx, { id: '100000000000000013', options: answers });
  const submissions = await Promise.allSettled([a, b]);
  assert.equal(submissions.filter((result) => result.status === 'fulfilled').length, 1);
  assert.match(submissions.find((result) => result.status === 'rejected').reason.message, /already have an active/);
  assert.equal(created.length, 1);
  const permitted = created[0].permissionOverwrites;
  assert.deepEqual(permitted.map(({ id }) => id), [GUILD, 'bot', WINNER, 'manager']);
  assert.deepEqual(permitted[0].deny, [PermissionFlagsBits.ViewChannel]);
  assert.equal(messages[0].embeds[0].toJSON().fields.length, 8);
  assert.equal(messages[0].components[0].toJSON().components.length, 3);

  const row = await one(db, 'SELECT id, ticket_id, answers FROM staff_applications');
  assert.equal(row.answers.ign, 'MCBuilder');
  await assert.rejects(reviewApplication(ctx, row.id, 'deny', row.ticket_id), /Only the Owner and Manager/);
  const staff = { ...ctx, actor: roleStaff };
  const reviews = await Promise.allSettled([
    reviewApplication(staff, row.id, 'deny', row.ticket_id),
    reviewApplication(staff, row.id, 'close', row.ticket_id),
  ]);
  assert.equal(reviews.filter((result) => result.status === 'fulfilled').length, 1);
  assert.deepEqual(deleted, [row.ticket_id]);
  await saveApplication(ctx, '100000000000000014', { track: 'builder', experience: 'New attempt', answers: row.answers });
  assert.equal(Number((await one(db, 'SELECT count(*) AS count FROM staff_applications')).count), 2);
});

test('payout history combines build and manual earnings, protects other workers and locks paid rows', async (t) => {
  const db = await database(t);
  const { ctx, roleStaff } = ticketsContext(db, fakeMember(BUILDER, ['test']));
  await logOrder(ctx, { requestId: 'old-order', title: 'Build', paid: 100n, expenses: 0n });
  await addPayout(db, { id: 'manual', workerId: BUILDER, value: 500000n, description: 'Support work', actorId: OWNER });
  await addPayout(db, { id: 'other', workerId: WINNER, value: 7n, description: 'Other worker', actorId: OWNER });
  await editPayout(db, { id: 'old-order', value: 90n, description: null, actorId: OWNER });
  await editPayout(db, { id: 'manual', value: 450000n, description: 'Support shift', actorId: OWNER });
  const receipts = await Promise.all([recordPayout(db, 'manual', OWNER), recordPayout(db, 'manual', OWNER)]);
  assert.deepEqual(receipts.map(({ alreadyPaid }) => alreadyPaid).sort(), [false, true]);
  await assert.rejects(editPayout(db, { id: 'manual', value: 1n, description: null, actorId: OWNER }), /locked/);
  const ledger = await workerLedger(db, BUILDER);
  assert.equal(BigInt(ledger.totals.pending), 90n);
  assert.equal(BigInt(ledger.totals.paid), 450000n);
  assert.equal(BigInt((await payoutTotals(db, BUILDER)).profit), 10n);
  assert.deepEqual((await workerLedger(db, BUILDER, 'paid')).rows.map(({ id }) => id), ['manual']);
  assert(ledger.rows.every(({ id }) => id !== 'other'));
  await assert.rejects(payoutCommand(ctx, { options: optionValues({ command: 'view', worker: fakeMember(WINNER, []) }) }),
    /Only the Owner and Manager/);
  await db.query('UPDATE cow_server SET payout_channel_id = $1', [TEST_CHANNEL]);
  const privateView = await payoutCommand(ctx, { channelId: TEST_CHANNEL, options: optionValues({ command: 'mine' }) });
  assert.match(JSON.stringify(privateView.embeds[0].toJSON()), /450,000/);
  await assert.rejects(payoutCommand(ctx, { channelId: 'other-channel', options: optionValues({ command: 'mine' }) }),
    /Use \/payout mine/);
  assert((await payoutCommand({ ...ctx, actor: roleStaff }, {
    options: optionValues({ command: 'view', worker: fakeMember(WINNER, []) }),
  })).embeds.length);
});

test('administrator price edits preserve the other price and replace the same message text and buttons', async (t) => {
  const db = await database(t);
  const { ctx, roleStaff } = ticketsContext(db);
  const updates = [];
  const msg = {
    id: TEST_MESSAGE, author: { id: 'bot' }, webhookId: null,
    attachments: new Collection([
      ['original', { id: 'original', name: 'old.png', contentType: 'image/png' }],
      ['keep', { id: 'keep', name: 'price-terms.txt', contentType: 'text/plain' }],
    ]),
    edit: async (payload) => updates.push(payload),
  };
  const fetchTicket = ctx.guild.channels.fetch;
  ctx.guild.channels.fetch = async (id) => id === TEST_CHANNEL
    ? { isTextBased: () => true, messages: { fetch: async () => msg } } : fetchTicket(id);
  const admin = { ...ctx, actor: roleStaff };
  const options = (values) => ({ channelId: TEST_CHANNEL, options: optionValues({ item: ITEM, ...values }) });
  await assert.rejects(setPrice(ctx, options({ buy: '16m' })), /Only Discord administrators/);
  await assert.rejects(setPrice(admin, options({ buy: '-16m' })), /whole amount/);
  await assert.rejects(setPrice(admin, options({ buy: 'invalid' })), /whole amount/);
  await setPrice(admin, options({ buy: '16m', sell: '18m' }));
  msg.author.id = 'someone-else';
  await assert.rejects(bindAdvertisement(admin, options({ message: TEST_MESSAGE })), /edit its own posts/);
  msg.author.id = 'bot';
  await bindAdvertisement(admin, options({ message: TEST_MESSAGE }));
  assert.match(updates[0].content, /We pay 16m/);
  assert.deepEqual(updates[0].attachments, [{ id: 'keep' }]);
  assert.deepEqual(updates[0].components[0].toJSON().components.map(({ label }) => label), ['Buy', 'Sell']);
  await Promise.all([
    savePrices(db, ITEM, { buy: 500000n, sell: null }, OWNER),
    savePrices(db, ITEM, { buy: null, sell: 1200000000n }, OWNER),
  ]);
  await syncAdvertisement(ctx, ITEM);
  const product = await one(db, 'SELECT * FROM product_prices');
  assert.equal(product.message_id, TEST_MESSAGE);
  assert.equal(BigInt(product.buy_price), 500000n);
  assert.equal(BigInt(product.sell_price), 1200000000n);
  assert.match(updates.at(-1).content, /You pay 1\.2b/);
  assert.equal(priceText(500000n), '500k');
  assert.equal(priceText(1500001n), '1,500,001');
});

test('only administrators can post the first advertisement and later price changes edit it', async (t) => {
  const db = await database(t);
  const { ctx, roleStaff } = ticketsContext(db);
  const admin = { ...ctx, actor: roleStaff };
  assert(commands().find(({ name }) => name === 'pricead').options.some(({ name }) => name === 'post'));
  const interaction = { channelId: TEST_CHANNEL, options: optionValues({ item: ITEM, command: 'post' }) };
  await assert.rejects(priceAdCommand(ctx, interaction), /Only Discord administrators/);
  await assert.rejects(priceAdCommand(admin, interaction), /set both prices/);
  const price = (values) => ({ options: optionValues({ item: ITEM, ...values }) });
  await setPrice(admin, price({ buy: '16m', sell: '18m' }));

  const sent = [];
  const edited = [];
  let canSend = false;
  const message = {
    id: TEST_MESSAGE, author: { id: 'bot' }, attachments: new Collection(),
    edit: async (payload) => edited.push(payload),
  };
  ctx.guild.channels.fetch = async (id) => {
    assert.equal(id, TEST_CHANNEL);
    return {
      type: ChannelType.GuildText, isTextBased: () => true,
      messages: { fetch: async (query) => query.message ? message : new Collection() },
      send: async (payload) => {
        if (!canSend) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        sent.push(payload);
        return message;
      },
    };
  };
  await assert.rejects(priceAdCommand(admin, interaction), /Send Messages/);
  canSend = true;
  const first = priceAdCommand(admin, interaction);
  await assert.rejects(priceAdCommand(admin, interaction), /in progress/);
  assert.match(await first, /posted and linked/);
  assert.match(await priceAdCommand(admin, interaction), /already has an advertisement/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].enforceNonce, true);
  assert.match(sent[0].content, /You pay 18m/);
  assert.equal((await one(db, 'SELECT message_id FROM product_prices')).message_id, TEST_MESSAGE);

  assert.match(await setPrice(admin, price({ sell: '19m' })), /existing advertisement updated/);
  assert.equal(sent.length, 1);
  assert.match(edited[0].content, /You pay 19m/);
});

test('trade buttons open one private ticket with the advertised price and reject stale buttons', async (t) => {
  const db = await database(t);
  const { ctx, created, messages, deleted } = ticketsContext(db);
  await db.query(`INSERT INTO product_prices (item_key, buy_price, sell_price, channel_id, message_id,
    revision, display_revision, display_buy, display_sell) VALUES ($1, 16, 18, $2, $3, 5, 5, 16, 18)`,
  [ITEM, TEST_CHANNEL, TEST_MESSAGE]);
  const buy = {
    id: '100000000000000020', channelId: TEST_CHANNEL, message: { id: TEST_MESSAGE },
    customId: 'trade:buy:' + ITEM + ':5',
  };
  await Promise.all([
    tradeButton(ctx, buy),
    tradeButton(ctx, { ...buy, id: '100000000000000021' }),
  ]);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].permissionOverwrites.map(({ id }) => id), [GUILD, 'bot', WINNER, 'manager']);
  assert.match(messages[0].embeds[0].toJSON().fields[0].value, /18 per item/);
  const stored = await one(db, 'SELECT * FROM trade_tickets');
  assert.equal(BigInt(stored.unit_price), 18n);
  await assert.rejects(saveTrade(db, {
    id: '100000000000000022', item: ITEM, userId: WINNER, side: 'sell',
    revision: 4, channelId: TEST_CHANNEL, messageId: TEST_MESSAGE,
  }), /current button/);
  const sale = await saveTrade(db, {
    id: '100000000000000023', item: ITEM, userId: WINNER, side: 'sell',
    revision: 5, channelId: TEST_CHANNEL, messageId: TEST_MESSAGE,
  });
  assert.equal(BigInt(sale.unit_price), 16n);
  await tradeButton(ctx, { channelId: stored.ticket_id, customId: 'trade:close:' + stored.id });
  assert.deepEqual(deleted, [stored.ticket_id]);
});

test('accepting an application assigns the starting role once, and application details are validated', async (t) => {
  const values = {
    team: 'builder', ign: 'MCBuilder', age: 18, timezone: 'UTC+5:30', availability: 'Evenings',
    experience: 'Four years', position: 'Builder', motivation: 'I enjoy building',
  };
  assert.equal(readApplication(optionValues(values)).answers.timezone, 'UTC+5:30');
  assert.throws(() => readApplication(optionValues({ ...values, timezone: 'Europe/Invalid' })), /Enter a timezone/);
  assert.throws(() => readApplication(optionValues({ ...values, timezone: 'UTC+14:30' })), /Enter a timezone/);
  const db = await database(t);
  const applicant = fakeMember(WINNER, []);
  const added = [];
  applicant.roles.add = async (id) => {
    added.push(id);
    applicant.roles.cache.set(id, {});
  };
  const { ctx, roleStaff, deleted } = ticketsContext(db, applicant);
  const id = '100000000000000027';
  await apply(ctx, { id, options: optionValues(values) });
  const result = await reviewApplication({ ...ctx, actor: roleStaff }, id, 'accept', 'ticket-1');
  assert.match(result, /Test Builder/);
  assert.deepEqual(added, [TRACK.test]);
  assert.deepEqual(deleted, ['ticket-1']);
  const member = await one(db, 'SELECT rank, role_synced FROM staff_members WHERE user_id = $1', [WINNER]);
  assert.deepEqual(member, { rank: 0, role_synced: true });
  await assert.rejects(reviewApplication({ ...ctx, actor: roleStaff }, id, 'accept', 'ticket-1'), /already been reviewed/);
  assert.equal(added.length, 1);
});

test('a former builder can be approved again after losing their Discord rank', async (t) => {
  const db = await database(t);
  const applicant = fakeMember(WINNER, []);
  const added = [];
  applicant.roles.add = async (id) => {
    added.push(id);
    applicant.roles.cache.set(id, {});
  };
  const { ctx, roleStaff } = ticketsContext(db, applicant);
  const reviewer = { ...ctx, actor: roleStaff };
  const id = '100000000000000028';
  await db.query(`INSERT INTO staff_members (user_id, track, rank, rank_since, builds_in_rank)
    VALUES ($1, 'builder', 2, now() - interval '100 days', 4), ($1, 'management', 1, now(), 0)`, [WINNER]);
  await db.query(`INSERT INTO staff_applications (id, user_id, track, experience)
    VALUES ($1, $2, 'builder', 'Returning builder')`, [id, WINNER]);

  applicant.roles.cache.set(TRACK.builder, {});
  await assert.rejects(reviewApplication(reviewer, id, 'accept'), /already has a Discord role/);
  applicant.roles.cache.delete(TRACK.builder);
  await db.query("UPDATE staff_members SET role_synced = false WHERE user_id = $1 AND track = 'builder'", [WINNER]);
  await assert.rejects(reviewApplication(reviewer, id, 'accept'), /role change is already pending/);
  await db.query("UPDATE staff_members SET role_synced = true WHERE user_id = $1 AND track = 'builder'", [WINNER]);

  const approvals = await Promise.allSettled([
    reviewApplication(reviewer, id, 'accept'), reviewApplication(reviewer, id, 'accept'),
  ]);
  assert.equal(approvals.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.match(approvals.find(({ status }) => status === 'fulfilled').value, /Test Builder/);
  assert.deepEqual(added, [TRACK.test]);
  const record = await one(db, `SELECT rank, builds_in_rank, role_synced, rank_since > now() - interval '1 minute' AS fresh
    FROM staff_members WHERE user_id = $1 AND track = 'builder'`, [WINNER]);
  assert.deepEqual(record, { rank: 0, builds_in_rank: 0, role_synced: true, fresh: true });
  assert.equal((await one(db, "SELECT rank FROM staff_members WHERE user_id = $1 AND track = 'management'", [WINNER])).rank, 1);
});

test('Owner and configured Developer can review themselves and higher ranks without changing general staff permissions', async (t) => {
  const db = await database(t);
  const { ctx, created, dms } = ticketsContext(db);
  const developer = fakeMember(WINNER, ['application-dev']);
  const manager = fakeMember(HOST, ['manager']);
  const owner = fakeMember(OWNER, []);
  const people = new Map([developer, manager, owner].map((member) => [member.id, member]));
  ctx.guild.members.fetch = async ({ user }) => people.get(user);
  ctx.config.applicationDeveloperRoleId = 'application-dev';
  const dev = { ...ctx, actor: developer };
  const leader = { ...ctx, actor: owner };
  const standardManager = { ...ctx, actor: manager };
  const insert = (id, person) => db.query(
    "INSERT INTO staff_applications (id, user_id, track, experience) VALUES ($1, $2, 'builder', 'Test application')",
    [id, person.id]);

  const review = await setupApplicationReview(ctx);
  assert.deepEqual(created[0].permissionOverwrites.map(({ id }) => id), [GUILD, 'bot', 'manager', 'application-dev']);
  const click = (action, id = '') => ({ channelId: review, customId: ['recruit', action, id].join(':') });
  const ownDev = '100000000000000140';
  await insert(ownDev, developer);
  assert.throws(() => requireLeadership(developer, ctx.guild, ctx.config), /Only the Owner and Manager/);
  assert.match((await recruitmentButton(dev, click('interview', ownDev))).content, /Interview ticket/);
  assert.deepEqual(created[1].permissionOverwrites.map(({ id }) => id),
    [GUILD, 'bot', WINNER, 'manager', 'application-dev']);
  assert.match((await recruitmentButton(dev, click('deny', ownDev))).content, /Rejected/);
  assert.equal(dms[0].id, WINNER);

  const ownOwner = '100000000000000141';
  await insert(ownOwner, owner);
  await assert.rejects(recruitmentButton(standardManager, click('deny', ownOwner)), /members below you/);
  assert.match((await recruitmentButton(leader, click('deny', ownOwner))).content, /Rejected/);
  assert.equal(dms[1].id, OWNER);

  const higher = '100000000000000142';
  await insert(higher, manager);
  await assert.rejects(recruitmentButton(standardManager, click('close', higher)), /another human member/);
  const closed = await recruitmentButton(dev, click('close', higher));
  assert.match(closed.content, /Application closed[\s\S]*No more staff apps/);
  assert.equal(dms.length, 2);
});

test('guided Helper application handles blocked DMs, resumes, opens an interview on request and advances after rejection', async (t) => {
  const db = await database(t);
  const { ctx, roleStaff, created, deleted, dms } = ticketsContext(db);
  const alerts = [];
  roleStaff.user.send = async (alert) => alerts.push(alert);
  ctx.guild.members.fetch = async ({ user }) => user === OWNER ? roleStaff : ctx.actor;
  ctx.config.applicationNoticeRecipientId = OWNER;
  const staff = { ...ctx, actor: roleStaff };
  const review = await setupApplicationReview(ctx);
  assert.equal(await setupApplicationReview(ctx), review);
  assert.deepEqual(created[0].permissionOverwrites.map(({ id }) => id), [GUILD, 'bot', 'manager']);
  assert.deepEqual(created[0].permissionOverwrites[0].deny, [PermissionFlagsBits.ViewChannel]);
  assert.deepEqual(welcomePanel().components[0].toJSON().components.map(({ label }) => label),
    ['Apply for Builder', 'Apply for Helper']);

  const id = '100000000000000100';
  const request = { id, user: { send: async () => { throw Object.assign(new Error('Cannot DM'), { code: 50007 }); } } };
  await assert.rejects(beginApplication(ctx, request, 'management'), /Discord blocked the DM/);
  assert.equal(await one(db, 'SELECT id FROM application_drafts'), undefined);
  const sent = [];
  let serial = BigInt(id);
  const send = async (payload) => {
    sent.push(payload);
    return { id: String(++serial) };
  };
  request.user.send = send;
  await beginApplication(ctx, request, 'management');
  const reply = (content) => applicationReply({ ...ctx }, {
    id: String(++serial), content, author: { id: WINNER }, channel: { send },
  });
  await reply('MCPlayer');
  await reply('abc');
  assert.match(sent.at(-1).content, /whole number/);
  assert.equal((await one(db, 'SELECT step FROM application_drafts')).step, 1);
  await runApplicationTickets(ctx);
  assert.deepEqual(alerts, []);
  await beginApplication(ctx, { ...request, id: String(++serial) }, 'management');
  assert.match(sent.at(-1).embeds[0].toJSON().title, /2 of 9/);
  for (const response of ['19', 'UTC+2', 'Evenings', '0', 'I helped a small server', 'I like helping',
    'Ask for evidence, then escalate', 'Bonemeal grows moss and a water stream collects it']) {
    await reply(response);
  }
  assert.match(sent.at(-1), /Application submitted/);
  assert.equal(created.length, 1);
  const app = await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
  assert.equal(app.answers.position, 'Helper');
  assert.equal(app.answers.vouches, 0);
  assert(app.answers.scenario && app.answers.farm);
  assert.equal(app.ticket_version, 0);
  await runApplicationTickets(ctx);
  await runApplicationTickets(ctx);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].content, /new \*\*Helper\*\*/);
  assert.match(alerts[0].content, new RegExp('/' + review + '\\)'));
  assert.doesNotMatch(alerts[0].content, /MCPlayer|Bonemeal/);
  assert.equal((await one(db, 'SELECT review_notice_at FROM staff_applications WHERE id = $1', [id])).review_notice_at, null);

  const click = (action, record = '') => ({ channelId: review, customId: ['recruit', action, record].join(':') });
  await assert.rejects(recruitmentButton(ctx, click('review')), /Only the Owner and Manager/);
  const card = await recruitmentButton(staff, click('review'));
  assert.equal(card.embeds[0].toJSON().title, 'Helper application');
  assert.match((await recruitmentButton(staff, click('interview', id))).content, /Interview ticket/);
  assert.match((await recruitmentButton(staff, click('interview', id))).content, /Interview ticket/);
  assert.equal(created.length, 2);

  const nextId = '100000000000000999';
  await saveApplication(ctx, nextId, { track: 'builder', experience: 'Builder example', answers: app.answers });
  const next = await recruitmentButton(staff, click('deny', id));
  assert.match(next.content, /DMed the applicant/);
  assert.match(next.embeds[0].toJSON().footer.text, new RegExp(nextId));
  assert.deepEqual(deleted, ['ticket-2']);
  assert.equal(dms[0].id, WINNER);
  assert.match(dms[0].payload.content, /Helper.*rejected/);
  assert.match((await recruitmentButton(staff, click('deny', nextId))).content, /No more staff apps/);
});

test('build ticket claims, payment approval and closing use independent permissions', async (t) => {
  const db = await database(t);
  const buyer = fakeMember(WINNER, ['member']);
  const { ctx, roleStaff, created, messages, deleted } = ticketsContext(db, buyer);
  ctx.config.buildOrderMemberRoleId = 'member';
  ctx.config.buildOrderCloserRoleId = 'developer';
  ctx.config.buildOrderPaymentApproverId = '100000000000000176';
  const builder = { ...ctx, actor: fakeMember(BUILDER, [TRACK.test]) };
  const other = { ...ctx, actor: fakeMember(HOST, [TRACK.builder, 'manager']) };
  const owner = { ...ctx, actor: roleStaff };
  const developer = { ...ctx, actor: fakeMember('100000000000000177', ['developer']) };
  const approver = { ...ctx, actor: fakeMember(ctx.config.buildOrderPaymentApproverId, []) };
  const panel = await setupBuildRequests(ctx);
  assert.equal(await setupBuildRequests(ctx), panel);
  assert.equal(created[1].name, 'order');
  let modal;
  const id = '100000000000000170';
  const open = { customId: 'build:open', showModal: async (value) => { modal = value.toJSON(); } };
  await showBuildModal(open);
  assert.equal(modal.title, 'Order a Build');
  await showBuildModal({ ...open, customId: 'build:payment:' + id });
  assert.equal(modal.components[1].component.type, 19);

  const submit = (action, channelId, fields, requestId = id) => ({
    id: requestId, customId: 'build:' + action, isModalSubmit: () => true, channelId,
    channel: ctx.guild.channels.cache.get(channelId), fields,
  });
  const input = { getTextInputValue: (key) => ({ budget: '100m', description: 'Build a tower' })[key] };
  await buildRequestInteraction(ctx, submit('request', panel, input));
  const ticket = await one(db, 'SELECT * FROM build_requests WHERE id = $1', [id]);
  const press = (action, proofId, messageId) => ({
    customId: ['build', action, id, proofId].filter(Boolean).join(':'), isModalSubmit: () => false,
    channelId: ticket.channel_id, channel: ctx.guild.channels.cache.get(ticket.channel_id),
    message: { id: messageId, edit: async () => {} },
  });
  assert.deepEqual(messages.at(-1).allowedMentions.roles, Object.values(TRACK));
  assert.deepEqual(created[2].permissionOverwrites.map(({ id }) => id), [GUILD, 'bot', WINNER, ...Object.values(TRACK), 'manager']);
  const claims = await Promise.allSettled([buildRequestInteraction(builder, press('claim')), buildRequestInteraction(other, press('claim'))]);
  assert.equal(claims.filter(({ status }) => status === 'fulfilled').length, 1);
  const claimed = await one(db, 'SELECT builder_id FROM build_requests WHERE id = $1', [id]);
  const assigned = claimed.builder_id === BUILDER ? builder : other;
  const unassigned = claimed.builder_id === BUILDER ? other : builder;
  await assert.rejects(logBuildRequest(assigned, id, ticket.channel_id, 100000000n), /Aiden must confirm/);
  await assert.rejects(logBuildRequest(unassigned, id, ticket.channel_id, 100000000n), /builder who claimed/);

  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3])));
  const proofFields = {
    getTextInputValue: () => '100m',
    getUploadedFiles: () => new Collection([['proof', {
      contentType: 'image/png', name: 'receipt.png', size: 3, url: 'https://cdn.discordapp.com/attachments/receipt.png',
    }]]),
  };
  const proofId = '100000000000000171';
  const secondId = '100000000000000172';
  await buildRequestInteraction(ctx, submit('payment:' + id, ticket.channel_id, proofFields, proofId));
  const payment = await one(db, 'SELECT payment_message_id FROM build_requests WHERE id = $1', [id]);
  for (const reviewer of [other, owner, developer]) {
    await assert.rejects(buildRequestInteraction(reviewer, press('yes', proofId, payment.payment_message_id)), /Only Aiden/);
  }
  assert.match(await buildRequestInteraction(approver, press('no', proofId, payment.payment_message_id)), /new payment screenshot/);
  await assert.rejects(logBuildRequest(assigned, id, ticket.channel_id, 100000000n), /Aiden must confirm/);
  await buildRequestInteraction(ctx, submit('payment:' + id, ticket.channel_id, proofFields, secondId));
  await assert.rejects(buildRequestInteraction(approver, press('yes', proofId, payment.payment_message_id)), /no longer active/);
  await buildRequestInteraction(approver, press('yes', secondId, payment.payment_message_id));
  await assert.rejects(logBuildRequest(assigned, id, ticket.channel_id, 90000000n), /amount Aiden confirmed/);
  const signed = await logBuildRequest(assigned, id, ticket.channel_id, 100000000n);
  assert.equal(BigInt(signed.order.builder_payout), assigned === builder ? 75000000n : 85000000n);
  assert.equal(signed.order.paid_at, null);
  await assert.rejects(logBuildRequest(assigned, id, ticket.channel_id, 100000000n), /already logged/);
  await assert.rejects(buildRequestInteraction(other, press('close')), /designated build-ticket closer/);
  await assert.rejects(buildRequestInteraction(other, press('delete')), /designated build-ticket closer/);
  assert.match((await buildRequestInteraction(owner, press('close'))).content, /Closing deletes/);
  assert.match((await buildRequestInteraction(developer, press('close'))).content, /Closing deletes/);
  await buildRequestInteraction(developer, press('delete'));
  assert.deepEqual(deleted, [ticket.channel_id]);
  assert.equal(Number((await payoutTotals(db)).completed), 1);
});

test('giveaway proof posted in a ticket is preserved until the winner confirms receipt', async (t) => {
  const db = await database(t);
  const id = '100000000000000030';
  const { ctx, deleted, messages } = ticketsContext(db);
  const ticket = await ctx.guild.channels.create({ topic: 'The Cow giveaway ' + id });
  await db.query(`INSERT INTO giveaways (id, host_id, prize, channel_id, ticket_id, ends_at, ended_at, result_posted,
    winner_id, proof_at, proof_name, proof_bytes)
    VALUES ($1, $2, '100M', 'public', $3, now(), now(), true, $4, now(), 'proof.png', $5)`,
  [id, HOST, ticket.id, WINNER, Buffer.from([1, 2])]);
  ctx.client.users.fetch = async () => ({ send: async () => { throw Object.assign(new Error('DM blocked'), { code: 50007 }); } });
  await advanceGiveaway(ctx, id);
  assert.equal(deleted.length, 0);
  const customId = messages.at(-1).components[0].toJSON().components[0].custom_id;
  await assert.rejects(acknowledgeGiveawayProof(ctx, { customId, channelId: ticket.id, user: { id: HOST } }),
    /Only the winner/);
  await acknowledgeGiveawayProof(ctx, { customId, channelId: ticket.id, user: { id: WINNER } });
  assert.deepEqual(deleted, [ticket.id]);
  assert((await one(db, 'SELECT closed_at FROM giveaways WHERE id = $1', [id])).closed_at);
});
