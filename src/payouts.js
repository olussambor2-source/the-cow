import { ChannelType, EmbedBuilder, escapeMarkdown } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { markPaid } from './orders.js';
import { requireLeadership } from './staff.js';
import { amount, ensure, isId, money } from './rules.js';

const PAGE_SIZE = 8;
const channelTopic = 'The Cow payout ledger. Run /payout mine for your private balance and payment history.';
let configuringChannel = false;

export async function addPayout(db, { id, workerId, value, description, actorId }) {
  return transaction(db, async (tx) => {
    const row = await one(tx, `INSERT INTO worker_payouts (id, worker_id, amount, description, created_by)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING *`,
    [id, workerId, value.toString(), description, actorId]);
    if (row) await audit(tx, actorId, 'payout_added', id, { workerId, amount: value.toString(), description });
    return row ?? one(tx, 'SELECT * FROM worker_payouts WHERE id = $1', [id]);
  });
}

export async function editPayout(db, { id, value, description, actorId }) {
  return transaction(db, async (tx) => {
    const previous = await one(tx, 'SELECT * FROM worker_payouts WHERE id = $1 FOR UPDATE', [id]);
    if (previous) {
      ensure(!previous.paid_at, 'Paid payouts are locked.');
      const row = await one(tx, `UPDATE worker_payouts SET amount = COALESCE($1::bigint, amount),
        description = COALESCE($2::text, description) WHERE id = $3 RETURNING *`, [value?.toString() ?? null, description, id]);
      await audit(tx, actorId, 'payout_edited', id, {
        oldAmount: String(previous.amount), amount: String(row.amount),
        oldDescription: previous.description, description: row.description,
      });
      return { amount: row.amount };
    }
    const order = await one(tx, `SELECT paid_at, COALESCE(payout_override, builder_payout) AS amount
      FROM build_orders WHERE id = $1 AND state = 'complete' FOR UPDATE`, [id]);
    ensure(order, 'Payout not found.');
    ensure(!order.paid_at, 'Paid payouts are locked.');
    ensure(value !== null && description === null, 'Edit a build payout with amount only. Its build name stays in the order ledger.');
    const row = await one(tx, 'UPDATE build_orders SET payout_override = $1 WHERE id = $2 RETURNING payout_override',
      [value.toString(), id]);
    await audit(tx, actorId, 'build_payout_edited', id, { oldAmount: String(order.amount), amount: String(row.payout_override) });
    return { amount: row.payout_override };
  });
}

export async function recordPayout(db, id, actorId) {
  const manual = await transaction(db, async (tx) => {
    const paid = await one(tx, `UPDATE worker_payouts SET paid_at = now(), paid_by = $1
      WHERE id = $2 AND paid_at IS NULL RETURNING worker_id, amount`, [actorId, id]);
    if (paid) {
      await audit(tx, actorId, 'payout_marked_paid', id);
      return { ...paid, alreadyPaid: false };
    }
    const row = await one(tx, 'SELECT worker_id, amount FROM worker_payouts WHERE id = $1', [id]);
    return row ? { ...row, alreadyPaid: true } : null;
  });
  if (manual) return manual;
  const { order, alreadyPaid } = await markPaid(db, id, actorId);
  return { worker_id: order.builder_id, amount: order.payout_override ?? order.builder_payout, alreadyPaid };
}

export async function workerLedger(db, workerId, status = 'all', page = 1) {
  return transaction(db, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const totals = await one(tx, `SELECT
      COUNT(*) FILTER (WHERE paid_at IS NULL) AS pending_count,
      COUNT(*) FILTER (WHERE paid_at IS NOT NULL) AS paid_count,
      COALESCE(SUM(amount) FILTER (WHERE paid_at IS NULL), 0) AS pending,
      COALESCE(SUM(amount) FILTER (WHERE paid_at IS NOT NULL), 0) AS paid
      FROM payout_entries WHERE worker_id = $1`, [workerId]);
    const conditions = { all: '', pending: ' AND paid_at IS NULL', paid: ' AND paid_at IS NOT NULL' };
    ensure(Object.hasOwn(conditions, status), 'Invalid payout filter.');
    const { rows } = await tx.query(`SELECT id, description, amount, created_at, paid_at, source
      FROM payout_entries WHERE worker_id = $1${conditions[status]}
      ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [workerId, PAGE_SIZE, (page - 1) * PAGE_SIZE]);
    return { totals, rows };
  });
}

function ledgerEmbed(workerId, ledger, filter, page) {
  const { totals, rows } = ledger;
  const count = filter === 'pending' ? Number(totals.pending_count) : filter === 'paid' ? Number(totals.paid_count)
    : Number(totals.pending_count) + Number(totals.paid_count);
  return new EmbedBuilder().setColor(0x167d82).setTitle('Payout history').setDescription('<@' + workerId + '>')
    .addFields(
      { name: 'Pending', value: money(totals.pending) + ' · ' + totals.pending_count + ' payout(s)', inline: true },
      { name: 'Total earnings paid', value: money(totals.paid) + ' · ' + totals.paid_count + ' payout(s)', inline: true },
      ...rows.map((row) => ({
        name: (row.paid_at ? 'Paid' : 'Pending') + ' · ' + money(row.amount),
        value: escapeMarkdown(row.description) + '\n`' + row.id + '` · ' + (row.source === 'build' ? 'Build order' : 'Manual') +
          ' · <t:' + Math.floor(new Date(row.paid_at ?? row.created_at).getTime() / 1000) + ':d>',
      })),
      ...(!rows.length ? [{ name: 'History', value: 'No payouts on this page.' }] : []),
    ).setFooter({ text: filter + ' · page ' + page + ' of ' + Math.max(1, Math.ceil(count / PAGE_SIZE)) });
}

async function setupChannel(ctx, chosen) {
  ensure(!configuringChannel, 'Another payout channel setup is already in progress.');
  configuringChannel = true;
  try {
    const { db, guild, actor, config } = ctx;
    const saved = await one(db, 'SELECT payout_channel_id FROM cow_server');
    const previousId = saved.payout_channel_id ?? config.payoutChannelId;
    const previous = previousId && await guild.channels.fetch(previousId).catch((error) => {
      if (error.code === 10003) return null;
      throw error;
    });
    const channel = chosen ?? previous ??
      guild.channels.cache.find((candidate) => candidate.type === ChannelType.GuildText && candidate.topic === channelTopic) ??
      await guild.channels.create({ name: 'payouts', type: ChannelType.GuildText, topic: channelTopic, reason: 'The Cow payout ledger' });
    ensure(channel.type === ChannelType.GuildText, 'Choose a server text channel.');
    await transaction(db, async (tx) => {
      await tx.query('UPDATE cow_server SET payout_channel_id = $1', [channel.id]);
      await audit(tx, actor.id, 'payout_channel_configured', channel.id);
    });
    return 'Payout channel set to <#' + channel.id + '>. Workers can use **/payout mine** there.';
  } finally {
    configuringChannel = false;
  }
}

export async function payoutCommand(ctx, interaction) {
  const { options } = interaction;
  const command = options.getSubcommand();
  if (command !== 'mine') requireLeadership(ctx.actor, ctx.guild, ctx.config);
  if (command === 'setup') return setupChannel(ctx, options.getChannel('channel'));
  if (command === 'mine' || command === 'view') {
    const workerId = command === 'mine' ? ctx.actor.id : options.getUser('worker', true).id;
    const filter = options.getString('status') ?? 'all';
    const page = options.getInteger('page') ?? 1;
    if (command === 'mine') {
      const row = await one(ctx.db, 'SELECT payout_channel_id FROM cow_server');
      const channelId = row.payout_channel_id ?? ctx.config.payoutChannelId;
      ensure(!channelId || interaction.channelId === channelId, 'Use /payout mine in <#' + channelId + '>.');
    }
    return { embeds: [ledgerEmbed(workerId, await workerLedger(ctx.db, workerId, filter, page), filter, page)] };
  }

  if (command === 'add') {
    const worker = options.getUser('worker', true);
    ensure(!worker.bot, 'Select a human worker.');
    const description = options.getString('description', true).trim();
    ensure(description, 'Enter a description for this payout.');
    const value = amount(options.getString('amount', true), 'Payout amount', { positive: true });
    const row = await addPayout(ctx.db, { id: interaction.id, workerId: worker.id, value, description, actorId: ctx.actor.id });
    return 'Added payout `' + row.id + '` for <@' + worker.id + '> · **' + money(row.amount) + '**.';
  }

  const id = options.getString(command === 'record' ? 'order-id' : 'id', true).trim();
  ensure(isId(id), 'Enter a valid payout or order ID.');
  if (command === 'edit') {
    const raw = options.getString('amount');
    const description = options.getString('description')?.trim() ?? null;
    ensure(raw !== null || description, 'Enter a new amount or description.');
    ensure(description !== '', 'Enter a description for this payout.');
    const value = raw === null ? null : amount(raw, 'Payout amount', { positive: true });
    const payout = await editPayout(ctx.db, { id, value, description, actorId: ctx.actor.id });
    return 'Updated payout `' + id + '` · **' + money(payout.amount) + '**.';
  }
  const payout = await recordPayout(ctx.db, id, ctx.actor.id);
  if (payout.alreadyPaid) return 'Payout `' + id + '` was already marked paid.';
  return 'Marked **' + money(payout.amount) + '** paid to <@' + payout.worker_id + '> on payout `' + id + '`.';
}
