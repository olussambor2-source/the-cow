import { audit, one, transaction } from './database.js';
import { BUILDERS, LEVEL, amount, completeBuild, cut, ensure, isId, levelOf, money } from './rules.js';
import { lockStaff, requireCurrentRole, requireLeadership, syncStaffRole } from './staff.js';

export async function bookOrder(ctx, { id, title, quote, expenses }) {
  const { db, actor, config } = ctx;
  return transaction(db, async (tx) => {
    const staff = await lockStaff(tx, actor, config, 'builder');
    requireCurrentRole(staff, actor, config, 'builder');
    const payout = cut(quote, BUILDERS[staff.rank].rate);
    const order = await one(tx, `INSERT INTO build_orders
      (id, builder_id, title, state, quote_amount, estimated_expenses, estimated_payout)
      VALUES ($1, $2, $3, 'booked', $4, $5, $6) RETURNING *`,
    [id, actor.id, title, quote.toString(), expenses.toString(), payout.toString()]);
    await audit(tx, actor.id, 'order_booked', id);
    return order;
  });
}

export async function logOrder(ctx, { requestId, quoteId, title, paid, expenses }) {
  const { db, actor, config } = ctx;
  return transaction(db, async (tx) => {
    const staff = await lockStaff(tx, actor, config, 'builder');
    const previous = await one(tx, 'SELECT * FROM build_orders WHERE log_interaction_id = $1', [requestId]);
    if (previous) return { order: previous, newRank: null };
    requireCurrentRole(staff, actor, config, 'builder');
    const progress = completeBuild(staff.rank, staff.builds_in_rank);
    const payout = cut(paid, progress.payoutRate);
    const details = [paid.toString(), expenses.toString(), progress.payoutRate, payout.toString(), requestId];
    let order;
    if (quoteId) {
      order = await one(tx, `UPDATE build_orders SET state = 'complete', revenue = $1, expenses = $2, rate = $3,
        builder_payout = $4, log_interaction_id = $5, completed_at = now()
        WHERE id = $6 AND builder_id = $7 AND state = 'booked' RETURNING *`, [...details, quoteId, actor.id]);
      ensure(order, 'Use an open quote ID that belongs to you.');
    } else {
      order = await one(tx, `INSERT INTO build_orders
        (revenue, expenses, rate, builder_payout, log_interaction_id, id, builder_id, title, state, completed_at)
        VALUES ($1, $2, $3, $4, $5, $5, $6, $7, 'complete', now()) RETURNING *`, [...details, actor.id, title]);
    }

    const promoted = staff.rank !== progress.rank;
    await tx.query(`UPDATE staff_members SET rank = $1, builds_in_rank = $2,
      rank_since = CASE WHEN $3 THEN now() ELSE rank_since END,
      role_synced = role_synced AND NOT $3,
      next_sync_at = CASE WHEN $3 THEN now() ELSE next_sync_at END
      WHERE user_id = $4 AND track = 'builder'`, [progress.rank, progress.count, promoted, actor.id]);
    await audit(tx, actor.id, 'order_logged', order.id, { builderRate: progress.payoutRate });
    if (promoted) {
      await audit(tx, actor.id, 'builder_auto_promoted', actor.id, { from: staff.rank, to: progress.rank });
    }
    return { order, newRank: promoted ? BUILDERS[progress.rank].name : null };
  });
}

export async function payoutTotals(db, builderId = null) {
  return one(db, `SELECT
    COUNT(*) FILTER (WHERE state = 'booked') AS open_quotes,
    COUNT(*) FILTER (WHERE state = 'complete') AS completed,
    COALESCE(SUM(quote_amount::numeric - estimated_expenses - estimated_payout) FILTER (WHERE state = 'booked'), 0) AS expected,
    COALESCE(SUM(revenue) FILTER (WHERE state = 'complete'), 0) AS revenue,
    COALESCE(SUM(expenses) FILTER (WHERE state = 'complete'), 0) AS expenses,
    COALESCE(SUM(builder_payout) FILTER (WHERE state = 'complete'), 0) AS payouts,
    COALESCE(SUM(builder_payout) FILTER (WHERE state = 'complete' AND paid_at IS NOT NULL), 0) AS paid,
    COALESCE(SUM(builder_payout) FILTER (WHERE state = 'complete' AND paid_at IS NULL), 0) AS unpaid,
    COALESCE(SUM(GREATEST(revenue::numeric - expenses - builder_payout, 0)) FILTER (WHERE state = 'complete'), 0) AS profit,
    COALESCE(SUM(GREATEST(expenses::numeric + builder_payout - revenue, 0)) FILTER (WHERE state = 'complete'), 0) AS loss
    FROM build_orders WHERE ($1::text IS NULL OR builder_id = $1)`, [builderId]);
}

export async function markPaid(db, id, actorId) {
  return transaction(db, async (tx) => {
    const order = await one(tx, `UPDATE build_orders SET paid_by = $1, paid_at = now()
      WHERE id = $2 AND state = 'complete' AND paid_at IS NULL RETURNING *`, [actorId, id]);
    if (order) {
      await audit(tx, actorId, 'builder_payout_marked_paid', id);
      return { order, alreadyPaid: false };
    }
    const previous = await one(tx, "SELECT * FROM build_orders WHERE id = $1 AND state = 'complete'", [id]);
    ensure(previous?.paid_at, 'Completed order not found.');
    return { order: previous, alreadyPaid: true };
  });
}

export async function orderCommand(ctx, interaction) {
  const { options } = interaction;
  if (options.getSubcommand() === 'cancel') {
    const id = options.getString('id', true).trim();
    ensure(isId(id), 'Enter a valid order ID.');
    await transaction(ctx.db, async (tx) => {
      const leadership = levelOf(ctx.actor, ctx.guild, ctx.config) >= LEVEL.manager;
      const result = await tx.query(`UPDATE build_orders SET state = 'cancelled'
        WHERE id = $1 AND state = 'booked' AND (builder_id = $2 OR $3)`, [id, ctx.actor.id, leadership]);
      ensure(result.rowCount, 'Open quote not found.');
      await audit(tx, ctx.actor.id, 'quote_cancelled', id);
    });
    return `Cancelled quote \`${id}\`.`;
  }
  const title = options.getString('build', true).trim();
  ensure(title, 'Enter a name for the build.');
  const order = await bookOrder(ctx, {
    id: interaction.id,
    title,
    quote: amount(options.getString('quote', true), 'Quote', { positive: true }),
    expenses: amount(options.getString('estimated-expenses') ?? '0', 'Estimated expenses'),
  });
  const expected = BigInt(order.quote_amount) - BigInt(order.estimated_expenses) - BigInt(order.estimated_payout);
  return `Booked quote \`${order.id}\`. Expected net: **${money(expected)}**. Use its ID in /logorder when the buyer pays.`;
}

export async function logOrderCommand(ctx, interaction) {
  const { options } = interaction;
  const quoteId = options.getString('quote-id')?.trim() ?? null;
  ensure(!quoteId || isId(quoteId), 'Enter a valid quote ID.');
  const title = options.getString('build')?.trim() || 'Build order';
  const paid = amount(options.getString('paid', true), 'Buyer payment', { positive: true });
  const expenses = amount(options.getString('expenses') ?? '0', 'Actual expenses');
  const { order, newRank } = await logOrder(ctx, { requestId: interaction.id, quoteId, title, paid, expenses });
  const synced = newRank ? await syncStaffRole(ctx, ctx.actor.id, 'builder') : true;
  const promotion = newRank ? `\nPromoted to **${newRank}**.${synced ? '' : ' Discord role assignment is queued.'}` : '';
  return `Logged order \`${order.id}\`. Your payout is **${money(order.builder_payout)}** at **${order.rate}%**.${promotion}`;
}

export async function viewPayoutCommand(ctx, interaction) {
  requireLeadership(ctx.actor, ctx.guild, ctx.config);
  const builderId = interaction.options.getUser('builder')?.id ?? null;
  const page = interaction.options.getInteger('page') ?? 1;
  const filter = interaction.options.getString('status') ?? 'all';
  const [totals, { rows }] = await Promise.all([
    payoutTotals(ctx.db, builderId),
    ctx.db.query(`SELECT * FROM build_orders WHERE state = 'complete'
      AND ($1::text IS NULL OR builder_id = $1)
      AND ($2 = 'all' OR ($2 = 'paid' AND paid_at IS NOT NULL) OR ($2 = 'unpaid' AND paid_at IS NULL))
      ORDER BY completed_at DESC, id DESC LIMIT 10 OFFSET $3`, [builderId, filter, (page - 1) * 10]),
  ]);
  const result = [
    `**Payout ledger** · ${builderId ? `<@${builderId}>` : 'All builders'}`,
    `Completed builds: ${totals.completed} · Open quotes: ${totals.open_quotes}`,
    `Revenue: **${money(totals.revenue)}** · Expenses: **${money(totals.expenses)}**`,
    `Builder payouts: **${money(totals.payouts)}** · Paid: **${money(totals.paid)}** · Unpaid: **${money(totals.unpaid)}**`,
    `Profit: **${money(totals.profit)}** · Loss: **${money(totals.loss)}** · Actual net: **${money(BigInt(totals.profit) - BigInt(totals.loss))}**`,
    `Expected net from open quotes: **${money(totals.expected)}**`,
    '',
    `**Completed orders** · ${filter} · Page ${page}`,
    ...rows.map((row) => `\`${row.id}\` · <@${row.builder_id}> · ${money(row.builder_payout)} · ${row.paid_at ? 'paid' : 'unpaid'}`),
  ];
  if (!rows.length) result.push('No completed orders on this page.');
  return result.join('\n');
}

export async function payoutCommand(ctx, interaction) {
  requireLeadership(ctx.actor, ctx.guild, ctx.config);
  const id = interaction.options.getString('order-id', true).trim();
  ensure(isId(id), 'Enter a valid order ID.');
  const { order, alreadyPaid } = await markPaid(ctx.db, id, ctx.actor.id);
  if (alreadyPaid) return `Payout for \`${id}\` was already marked paid.`;
  return `Marked **${money(order.builder_payout)}** for <@${order.builder_id}> paid on order \`${id}\`.`;
}

export async function runBuilderNotices(ctx) {
  await transaction(ctx.db, async (tx) => {
    const server = await one(tx, 'SELECT *, now() AS checked_at FROM cow_server FOR UPDATE');
    if (server.next_builder_retry_at > server.checked_at) return;
    if (server.next_builder_notice_at > server.checked_at) {
      const unpaid = await one(tx, "SELECT id FROM build_orders WHERE state = 'complete' AND paid_at IS NULL LIMIT 1");
      if (!unpaid) await tx.query('UPDATE cow_server SET next_builder_notice_at = now()');
      return;
    }
    const { rows } = await tx.query(`SELECT builder_id, SUM(builder_payout) AS balance, COUNT(*) AS orders
      FROM build_orders WHERE state = 'complete' AND paid_at IS NULL
      GROUP BY builder_id ORDER BY balance DESC, builder_id`);
    if (!rows.length) return;
    const total = rows.reduce((sum, row) => sum + BigInt(row.balance), 0n);
    const text = [
      `**The Cow payout reminder** · ${money(total)} unpaid across ${rows.length} builder(s)`,
      ...rows.slice(0, 15).map((row) => `<@${row.builder_id}> · ${money(row.balance)} across ${row.orders} order(s)`),
      'Use /view payout with status unpaid in the server for the full list and /payout record after sending payment.',
    ].join('\n');
    try {
      const recipient = await ctx.client.users.fetch(ctx.config.payoutRecipientId ?? ctx.guild.ownerId);
      await recipient.send({ content: text, allowedMentions: { parse: [] } });
      await tx.query("UPDATE cow_server SET next_builder_notice_at = now() + interval '1 day', next_builder_retry_at = now()");
    } catch (error) {
      if (error.code !== 50007) throw error;
      await tx.query("UPDATE cow_server SET next_builder_retry_at = now() + interval '2 hours'");
      console.warn('Builder payout reminder blocked. Enable DMs for the payout recipient.');
    }
  });
}
