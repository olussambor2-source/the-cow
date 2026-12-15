import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { ensure, isId } from './rules.js';
import { priceText } from './products.js';
import { deleteTicket, findOrCreateTicket, showTicketMessage } from './tickets.js';

const syncing = new Set();

export async function saveTrade(db, { id, userId, item, side, revision, messageId, channelId }) {
  ensure(side === 'buy' || side === 'sell', 'Invalid trade action.');
  return transaction(db, async (tx) => {
    const previous = await one(tx, 'SELECT * FROM trade_tickets WHERE id = $1', [id]);
    if (previous) return previous;
    const price = await one(tx, 'SELECT * FROM product_prices WHERE item_key = $1 FOR SHARE', [item]);
    ensure(price && price.channel_id === channelId && price.message_id === messageId &&
      price.display_revision === revision && price.display_buy !== null && price.display_sell !== null,
    'This advertisement was updated. Reopen the message and click the current button.');
    // Buy and Sell are written from the customer's perspective.
    const unitPrice = side === 'buy' ? price.display_sell : price.display_buy;
    const row = await one(tx, `INSERT INTO trade_tickets (id, item_key, user_id, side, unit_price)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT (user_id, item_key, side) WHERE closed_at IS NULL
      DO NOTHING RETURNING *`, [id, item, userId, side, unitPrice]);
    if (row) return row;
    const existing = await one(tx, `SELECT * FROM trade_tickets
      WHERE item_key = $1 AND user_id = $2 AND side = $3 AND closed_at IS NULL`, [item, userId, side]);
    ensure(existing, 'Your last ticket just closed. Click the trade button again.');
    return existing;
  });
}

function staffRoles(config) {
  return [...new Set([config.managerRoleId, ...(config.tradeStaffRoleIds ?? [])])];
}

function messageFor(row, name) {
  const embed = new EmbedBuilder().setColor(row.closed_at ? 0x546071 : 0x167d82)
    .setTitle((row.side === 'buy' ? 'Buying' : 'Selling') + ' · ' + name)
    .setDescription('<@' + row.user_id + '> · **' + (row.closed_at ? 'Closed' : 'Open') + '**')
    .addFields({ name: 'Price at opening', value: priceText(row.unit_price) + ' per item' })
    .setFooter({ text: 'Trade ' + row.id }).setTimestamp(new Date(row.created_at));
  if (!row.closed_at) embed.addFields({ name: 'Next step', value: 'Tell staff how many spawners you want to trade.' });
  const button = new ButtonBuilder().setCustomId('trade:close:' + row.id).setLabel('Close and delete ticket').setStyle(ButtonStyle.Danger);
  return { embeds: [embed], components: row.closed_at ? [] : [new ActionRowBuilder().addComponents(button)] };
}

export async function syncTradeTicket(ctx, id) {
  if (syncing.has(id)) return null;
  syncing.add(id);
  const { db, config } = ctx;
  try {
    let row = await one(db, 'SELECT * FROM trade_tickets WHERE id = $1', [id]);
    if (!row || row.ticket_synced >= row.ticket_version) return row?.ticket_id ?? null;
    const topic = 'The Cow trade ' + id;
    const ticket = await findOrCreateTicket(ctx, {
      id, ticketId: row.ticket_id, categoryId: config.tradeCategoryId ?? config.giveawayCategoryId,
      name: row.side + '-' + row.item_key.replaceAll('_', '-'), topic,
      userId: row.user_id, staffRoles: staffRoles(config), closed: Boolean(row.closed_at),
    });
    if (ticket) {
      await db.query('UPDATE trade_tickets SET ticket_id = $1 WHERE id = $2', [ticket.id, id]);
      row = await one(db, 'SELECT * FROM trade_tickets WHERE id = $1', [id]);
      if (row.closed_at) {
        await deleteTicket(ticket, topic);
      } else {
        const message = await showTicketMessage(ticket, id, row.message_id,
          messageFor(row, config.products[row.item_key] ?? row.item_key));
        await db.query('UPDATE trade_tickets SET message_id = $1 WHERE id = $2', [message.id, id]);
      }
    }
    await db.query('UPDATE trade_tickets SET ticket_synced = GREATEST(ticket_synced, $1) WHERE id = $2',
      [row.ticket_version, id]);
    return ticket?.id ?? null;
  } catch (error) {
    await db.query("UPDATE trade_tickets SET next_ticket_retry = now() + interval '2 minutes' WHERE id = $1", [id]);
    console.warn('Trade ticket sync will retry', { id, code: error.code ?? error.name });
    return null;
  } finally {
    syncing.delete(id);
  }
}

export async function tradeButton(ctx, interaction) {
  const [, side, item, version] = interaction.customId.split(':');
  if (side === 'close') {
    ensure(isId(item), 'Invalid trade ticket.');
    await transaction(ctx.db, async (tx) => {
      const row = await one(tx, 'SELECT * FROM trade_tickets WHERE id = $1 FOR UPDATE', [item]);
      ensure(row?.ticket_id === interaction.channelId && !row.closed_at, 'This trade ticket is already closed.');
      const actor = ctx.actor;
      ensure(actor.id === row.user_id || actor.id === ctx.guild.ownerId ||
        staffRoles(ctx.config).some((roleId) => actor.roles.cache.has(roleId)), 'Only the trader or trade staff can close this ticket.');
      await tx.query(`UPDATE trade_tickets SET closed_at = now(), closed_by = $1, ticket_version = ticket_version + 1,
        next_ticket_retry = now() WHERE id = $2`, [actor.id, item]);
      await audit(tx, actor.id, 'trade_ticket_closed', item);
    });
    await syncTradeTicket(ctx, item);
    return 'Trade ticket closed.';
  }
  ensure(Object.hasOwn(ctx.config.products, item) && /^\d+$/.test(version ?? ''), 'This trade button is invalid.');
  const row = await saveTrade(ctx.db, {
    id: interaction.id, userId: ctx.actor.id, item, side, revision: Number(version),
    messageId: interaction.message.id, channelId: interaction.channelId,
  });
  const ticket = await syncTradeTicket(ctx, row.id);
  return ticket ? 'Open your private trade ticket <#' + ticket + '>.'
    : 'Trade request saved. The Cow will retry opening your ticket.';
}

export async function runTradeTickets(ctx) {
  const { rows } = await ctx.db.query(`SELECT id FROM trade_tickets WHERE ticket_synced < ticket_version AND next_ticket_retry <= now()
    ORDER BY next_ticket_retry, id LIMIT 5`);
  for (const { id } of rows) await syncTradeTicket(ctx, id);
}
