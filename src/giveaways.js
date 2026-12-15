import { createHash, randomInt } from 'node:crypto';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { LEVEL, MAX_PROOF, ensure, isId, levelOf } from './rules.js';
import { deleteTicket } from './tickets.js';

let proofUploadInProgress = false;
const mutedMentions = { parse: [] };
const memberTicketPermissions = [
  PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
];

function nonce(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

async function sendOnce(destination, key, payload) {
  return destination.send({ allowedMentions: mutedMentions, ...payload, nonce: nonce(key), enforceNonce: true });
}

function giveawayMessage(row, ended = false) {
  if (ended) {
    return {
      content: row.winner_id
        ? `**Giveaway ended** · ${row.prize}\nWinner: <@${row.winner_id}>`
        : `**Giveaway ended** · ${row.prize}\nThere were no entries.`,
      components: [],
      allowedMentions: mutedMentions,
    };
  }
  const timestamp = Math.floor(new Date(row.ends_at).getTime() / 1000);
  return {
    content: `**Giveaway** · ${row.prize}\nHosted by <@${row.host_id}> · Ends <t:${timestamp}:R>`,
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`gw:${row.id}`).setLabel('Enter giveaway').setStyle(ButtonStyle.Primary))],
    allowedMentions: mutedMentions,
  };
}

export async function enterGiveaway(db, id, userId) {
  return transaction(db, async (tx) => {
    const row = await one(tx, 'SELECT host_id, ended_at, ends_at > clock_timestamp() AS accepting FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    ensure(row?.accepting && !row.ended_at, 'This giveaway has closed.');
    ensure(row.host_id !== userId, 'The host can’t enter their own giveaway.');
    const result = await tx.query(
      'INSERT INTO giveaway_entries (giveaway_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, userId]);
    return Boolean(result.rowCount);
  });
}

export async function drawGiveaway(db, id, actorId = null, isLeadership = false, choose = randomInt) {
  return transaction(db, async (tx) => {
    const row = await one(tx, 'SELECT host_id, ended_at, winner_id, closed_at, ends_at <= clock_timestamp() AS due FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    ensure(row, 'Giveaway not found.');
    if (actorId) ensure(row.host_id === actorId || isLeadership, 'Only the host, Owner, or Manager can end this giveaway.');
    if (row.ended_at || (!row.due && !actorId)) return row;
    const { entries } = await one(tx, 'SELECT COUNT(*) AS entries FROM giveaway_entries WHERE giveaway_id = $1', [id]);
    const count = Number(entries);
    const winner = count ? (await one(tx, `SELECT user_id FROM giveaway_entries WHERE giveaway_id = $1
      ORDER BY user_id LIMIT 1 OFFSET $2`, [id, choose(count)])).user_id : null;
    const result = await one(tx, `UPDATE giveaways SET winner_id = $1, ended_at = now(), next_action_at = now(),
      next_notice_at = CASE WHEN $1::text IS NULL THEN NULL ELSE now() END WHERE id = $2 RETURNING ended_at, winner_id, closed_at`, [winner, id]);
    await audit(tx, actorId ?? row.host_id, 'giveaway_drawn', id, { winner, entries: count, scheduled: !actorId });
    return result;
  });
}

async function publishGiveaway(ctx, id) {
  await transaction(ctx.db, async (tx) => {
    const row = await one(tx, 'SELECT id, message_id, ended_at, channel_id, prize, host_id, ends_at FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    if (row.message_id || row.ended_at) return;
    const channel = await ctx.guild.channels.fetch(row.channel_id);
    const message = await sendOnce(channel, `giveaway:${id}`, giveawayMessage(row));
    await tx.query('UPDATE giveaways SET message_id = $1 WHERE id = $2', [message.id, id]);
  });
}

async function postResult(ctx, id) {
  await transaction(ctx.db, async (tx) => {
    const row = await one(tx, 'SELECT ended_at, result_posted, message_id, channel_id, prize, winner_id FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    if (!row.ended_at || row.result_posted) return;
    if (row.message_id) {
      try {
        const channel = await ctx.guild.channels.fetch(row.channel_id);
        await channel.messages.edit(row.message_id, giveawayMessage(row, true));
      } catch (error) {
        if (![10003, 10008, 50001, 50013].includes(error.code)) throw error;
        console.warn('Giveaway result could not update the original message', { id, code: error.code });
      }
    }
    await tx.query('UPDATE giveaways SET result_posted = true WHERE id = $1', [id]);
  });
}

async function ensureTicket(ctx, id) {
  return transaction(ctx.db, async (tx) => {
    const row = await one(tx, 'SELECT winner_id, closed_at, ticket_id, host_id, prize FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    if (!row.winner_id || row.closed_at) return null;
    if (row.ticket_id) {
      try {
        const ticket = await ctx.guild.channels.fetch(row.ticket_id, { force: true });
        if (ticket) return ticket;
      } catch (error) {
        if (error.code !== 10003) throw error;
      }
    }
    const topic = `The Cow giveaway ${id}`;
    const channels = await ctx.guild.channels.fetch();
    const matches = (channel) => channel?.type === ChannelType.GuildText &&
      channel.parentId === ctx.config.giveawayCategoryId && channel.topic === topic;
    let ticket = channels.find(matches);
    const me = await ctx.guild.members.fetchMe();
    const attendeePermissions = [...memberTicketPermissions];
    if (me.permissions.has(PermissionFlagsBits.UseApplicationCommands)) {
      attendeePermissions.push(PermissionFlagsBits.UseApplicationCommands);
    }
    const permissionOverwrites = [
      { id: ctx.guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
      { id: ctx.client.user.id, type: 1, allow: memberTicketPermissions },
      ...[row.host_id, row.winner_id].map((userId) => ({ id: userId, type: 1, allow: attendeePermissions })),
    ];
    if (ticket) {
      await ticket.permissionOverwrites.set(permissionOverwrites);
    } else {
      ticket = await ctx.guild.channels.create({
        name: `giveaway-${id}`, type: ChannelType.GuildText, parent: ctx.config.giveawayCategoryId,
        topic, permissionOverwrites, reason: 'The Cow giveaway payout ticket',
      });
    }
    await sendOnce(ticket, `ticket:${id}`, {
      content: `**Giveaway payout** · ${row.prize}\nHost: <@${row.host_id}> · Winner: <@${row.winner_id}>\n` +
        'Use this ticket to coordinate payment. The host can submit the receipt with /giveaway proof in this channel.',
      allowedMentions: { users: [row.host_id, row.winner_id] },
    });
    await tx.query('UPDATE giveaways SET ticket_id = $1 WHERE id = $2', [ticket.id, id]);
    return ticket;
  });
}

async function sendHostNotice(ctx, id, ticket) {
  await transaction(ctx.db, async (tx) => {
    const row = await one(tx, 'SELECT winner_id, proof_at, ended_at, next_notice_at, prize, host_id, next_notice_at <= now() AS due FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    if (!row.winner_id || row.proof_at || !row.due) return;
    const first = new Date(row.ended_at).getTime() === new Date(row.next_notice_at).getTime();
    const content = first
      ? `<@${row.winner_id}> won your giveaway for **${row.prize}**. Pay the winner and upload proof with /giveaway proof in <#${ticket.id}>.`
      : `Payout reminder for **${row.prize}**. <@${row.winner_id}> is waiting for payment. Submit proof in <#${ticket.id}>.`;
    const key = `notice:${id}:${new Date(row.next_notice_at).toISOString()}`;
    try {
      const host = await ctx.client.users.fetch(row.host_id);
      await sendOnce(host, key, { content });
    } catch (error) {
      if (error.code !== 50007) throw error;
      await sendOnce(ticket, key, { content: `<@${row.host_id}> ${content}`, allowedMentions: { users: [row.host_id] } });
    }
    await tx.query("UPDATE giveaways SET next_notice_at = clock_timestamp() + interval '1 day' WHERE id = $1", [id]);
  });
}

export async function recordProof(db, { id, channelId, hostId, name, bytes }) {
  return transaction(db, async (tx) => {
    ensure(bytes.length > 0 && bytes.length <= MAX_PROOF, 'Upload a proof file between 1 byte and 8 MiB.');
    const row = await one(tx, `UPDATE giveaways SET proof_at = now(), proof_name = $1, proof_bytes = $2,
      next_notice_at = NULL, next_action_at = now()
      WHERE id = $3 AND ticket_id = $4 AND host_id = $5 AND winner_id IS NOT NULL AND proof_at IS NULL RETURNING id
    `, [name, bytes, id, channelId, hostId]);
    ensure(row, 'Only the host can submit proof once, in the active payout ticket.');
    await audit(tx, hostId, 'giveaway_proof_submitted', id);
    return row;
  });
}

async function deliverProof(ctx, id, ticket) {
  await transaction(ctx.db, async (tx) => {
    const row = await one(tx, 'SELECT proof_at, proof_delivered_at, proof_bytes, proof_name, prize, winner_id FROM giveaways WHERE id = $1 FOR UPDATE', [id]);
    if (!row.proof_at || row.proof_delivered_at) return;
    const payload = {
      content: `Payout proof for your giveaway prize **${row.prize}**.`,
      files: [new AttachmentBuilder(Buffer.from(row.proof_bytes), { name: row.proof_name })],
    };
    let inTicket = false;
    try {
      const winner = await ctx.client.users.fetch(row.winner_id);
      await sendOnce(winner, `proof:${id}`, payload);
    } catch (error) {
      if (error.code !== 50007) throw error;
      inTicket = true;
      await sendOnce(ticket, `proof:${id}`, {
        ...payload, content: `<@${row.winner_id}> ${payload.content}`, allowedMentions: { users: [row.winner_id] },
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
          .setCustomId('gwproof:' + id).setLabel('Proof received · delete ticket').setStyle(ButtonStyle.Danger))],
      });
    }
    await tx.query('UPDATE giveaways SET proof_delivered_at = now(), proof_bytes = NULL, proof_in_ticket = $2 WHERE id = $1',
      [id, inTicket]);
  });
}

async function closeTicket(ctx, id) {
  await transaction(ctx.db, async (tx) => {
    const row = await one(tx, `SELECT proof_delivered_at, closed_at, ticket_id, proof_in_ticket, proof_acknowledged_at
      FROM giveaways WHERE id = $1 FOR UPDATE`, [id]);
    if (!row.proof_delivered_at || row.closed_at || (row.proof_in_ticket && !row.proof_acknowledged_at)) return;
    const ticket = row.ticket_id && await ctx.guild.channels.fetch(row.ticket_id, { force: true }).catch((error) => {
      if (error.code === 10003) return null;
      throw error;
    });
    await deleteTicket(ticket, 'The Cow giveaway ' + id);
    await tx.query('UPDATE giveaways SET closed_at = now() WHERE id = $1', [id]);
  });
}

export async function acknowledgeGiveawayProof(ctx, interaction) {
  const id = interaction.customId.slice('gwproof:'.length);
  ensure(isId(id), 'Invalid giveaway proof button.');
  const row = await one(ctx.db, `UPDATE giveaways SET proof_acknowledged_at = now(), next_action_at = now()
    WHERE id = $1 AND winner_id = $2 AND ticket_id = $3 AND proof_delivered_at IS NOT NULL AND proof_in_ticket
      AND proof_acknowledged_at IS NULL AND closed_at IS NULL RETURNING id`, [id, interaction.user.id, interaction.channelId]);
  ensure(row, 'Only the winner can confirm receipt of proof in this ticket.');
  await advanceGiveaway(ctx, id);
  return 'Proof confirmed. The Cow will delete this ticket.';
}

export async function advanceGiveaway(ctx, id) {
  try {
    const row = await drawGiveaway(ctx.db, id);
    if (!row.ended_at) return await publishGiveaway(ctx, id);
    await postResult(ctx, id);
    if (!row.winner_id || row.closed_at) return;
    const proof = await one(ctx.db, 'SELECT proof_delivered_at FROM giveaways WHERE id = $1', [id]);
    if (!proof.proof_delivered_at) {
      const ticket = await ensureTicket(ctx, id);
      if (!ticket) return;
      // Each delivery step rechecks persistent state while holding the giveaway row lock.
      await sendHostNotice(ctx, id, ticket);
      await deliverProof(ctx, id, ticket);
    }
    await closeTicket(ctx, id);
  } catch (error) {
    await ctx.db.query("UPDATE giveaways SET next_action_at = now() + interval '2 minutes' WHERE id = $1", [id]);
    console.warn('Giveaway action will retry', { id, code: error.code ?? error.name });
  }
}

export async function runGiveaways(ctx) {
  const { rows } = await ctx.db.query(`SELECT id FROM giveaways WHERE next_action_at <= now() AND (
    (ended_at IS NULL AND (message_id IS NULL OR ends_at <= now())) OR
    (ended_at IS NOT NULL AND (NOT result_posted OR (winner_id IS NOT NULL AND (
      (proof_at IS NULL AND next_notice_at <= now()) OR (proof_at IS NOT NULL AND closed_at IS NULL
        AND (NOT proof_in_ticket OR proof_acknowledged_at IS NOT NULL))
    ))))
  ) ORDER BY next_action_at, id LIMIT 15`);
  for (const { id } of rows) await advanceGiveaway(ctx, id);
}

export async function downloadProof(attachment) {
  ensure(attachment.size > 0 && attachment.size <= MAX_PROOF, 'Upload a proof file up to 8 MiB.');
  const url = new URL(attachment.url);
  ensure(url.protocol === 'https:' && ['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname),
    'Upload the proof directly to Discord.');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  ensure(response.ok, 'The upload could not be read. Try reattaching it.');
  const bytes = Buffer.allocUnsafe(attachment.size);
  let length = 0;
  ensure(response.body, 'The upload was empty. Try reattaching it.');
  for await (const chunk of response.body) {
    ensure(length + chunk.length <= bytes.length, 'The proof exceeded the advertised upload size.');
    bytes.set(chunk, length);
    length += chunk.length;
  }
  ensure(length === bytes.length, 'The upload was incomplete. Try reattaching it.');
  const name = attachment.name.replace(/[^\w.-]/g, '_').slice(-100) || 'payout-proof';
  return { bytes, name };
}

export async function giveawayCommand(ctx, interaction) {
  const { options } = interaction;
  const command = options.getSubcommand();
  if (command === 'start') {
    ensure(levelOf(ctx.actor, ctx.guild, ctx.config) >= LEVEL.trialHelper, 'Only management staff can host giveaways.');
    const channel = options.getChannel('channel') ?? interaction.channel;
    ensure(channel?.type === ChannelType.GuildText && channel.parentId !== ctx.config.giveawayCategoryId,
      'Pick a server text channel outside the giveaway ticket category.');
    const me = await ctx.guild.members.fetchMe();
    ensure(channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory]), 'The Cow needs access to read and send messages in that channel.');
    const prize = options.getString('prize', true).trim();
    ensure(prize, 'Enter a prize.');
    const duration = options.getInteger('minutes', true);
    await ctx.db.query(`INSERT INTO giveaways (id, host_id, prize, channel_id, ends_at)
      VALUES ($1, $2, $3, $4, clock_timestamp() + $5::integer * interval '1 minute') ON CONFLICT DO NOTHING`,
    [interaction.id, ctx.actor.id, prize, channel.id, duration]);
    await advanceGiveaway(ctx, interaction.id);
    const row = await one(ctx.db, 'SELECT message_id FROM giveaways WHERE id = $1', [interaction.id]);
    return row.message_id
      ? `Giveaway \`${interaction.id}\` is live in <#${channel.id}>.`
      : `Giveaway \`${interaction.id}\` was saved. Posting will retry automatically.`;
  }
  if (command === 'end') {
    const id = options.getString('id', true).trim();
    ensure(isId(id), 'Enter a valid giveaway ID.');
    const leader = levelOf(ctx.actor, ctx.guild, ctx.config) >= LEVEL.manager;
    const row = await drawGiveaway(ctx.db, id, ctx.actor.id, leader);
    await advanceGiveaway(ctx, id);
    return row.winner_id ? `Winner: <@${row.winner_id}>. The Cow will open the payout ticket and notify the host.`
      : 'The giveaway ended with zero entries.';
  }
  const row = await one(ctx.db, 'SELECT id, host_id, proof_at FROM giveaways WHERE ticket_id = $1', [interaction.channelId]);
  ensure(row?.host_id === ctx.actor.id && !row.proof_at, 'Only the host can submit proof once, in the active payout ticket.');
  ensure(!proofUploadInProgress, 'Another proof is being saved. Try again shortly.');
  proofUploadInProgress = true;
  try {
    const asset = await downloadProof(options.getAttachment('receipt', true));
    await recordProof(ctx.db, { id: row.id, channelId: interaction.channelId, hostId: ctx.actor.id, ...asset });
  } finally {
    proofUploadInProgress = false;
  }
  await advanceGiveaway(ctx, row.id);
  const closed = await one(ctx.db, 'SELECT closed_at, proof_in_ticket FROM giveaways WHERE id = $1', [row.id]);
  if (!closed.closed_at && closed.proof_in_ticket) {
    return 'Proof posted here because the winner’s DMs are closed. The ticket will be deleted when they confirm receipt.';
  }
  return closed.closed_at ? 'Proof delivered to the winner. The ticket is closed and reminders have stopped.'
    : 'Proof saved. Reminders have stopped. The Cow will retry proof delivery and ticket closure.';
}
