import { createHash } from 'node:crypto';
import { ChannelType, PermissionFlagsBits } from 'discord.js';

const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const post = [...read, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles];
const disabled = { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false,
  CreatePrivateThreads: false, AddReactions: false };

export async function findOrCreateTicket(ctx, { id, ticketId, categoryId, name, topic, userId, staffRoles, closed }) {
  const { guild, client } = ctx;
  if (ticketId) {
    const existing = await guild.channels.fetch(ticketId, { force: true }).catch((error) => {
      if (error.code === 10003) return null;
      throw error;
    });
    if (existing) return existing;
  }
  if (closed) return null;
  const recovery = guild.channels.cache.find((channel) =>
    channel.type === ChannelType.GuildText && channel.parentId === categoryId && channel.topic === topic);
  const me = await guild.members.fetchMe();
  const parent = await guild.channels.fetch(categoryId);
  const botPermissions = parent.permissionsFor(me);
  const memberPermissions = [...post];
  if (botPermissions?.has(PermissionFlagsBits.UseApplicationCommands)) {
    memberPermissions.push(PermissionFlagsBits.UseApplicationCommands);
  }
  const permissionOverwrites = [
    { id: guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
    { id: client.user.id, type: 1, allow: post },
    { id: userId, type: 1, allow: memberPermissions },
    ...staffRoles.map((roleId) => ({ id: roleId, type: 0, allow: memberPermissions })),
  ];
  if (recovery) {
    await recovery.permissionOverwrites.set(permissionOverwrites);
    return recovery;
  }
  return guild.channels.create({ type: ChannelType.GuildText, parent: categoryId, name: name + '-' + id,
    topic, permissionOverwrites, reason: 'The Cow private ticket' });
}

export async function showTicketMessage(ticket, id, messageId, payload) {
  const safe = { ...payload, allowedMentions: { parse: [] } };
  if (messageId) {
    try {
      return await ticket.messages.edit(messageId, safe);
    } catch (error) {
      if (error.code !== 10008) throw error;
    }
  }
  const nonce = createHash('sha256').update('cow-ticket-' + id).digest('hex').slice(0, 24);
  return ticket.send({ ...safe, nonce, enforceNonce: true });
}

export async function makeTicketReadOnly(ctx, ticket, userId) {
  const rights = ticket.permissionsFor(await ctx.guild.members.fetchMe());
  const toDeny = Object.fromEntries(Object.entries(disabled)
    .filter(([name]) => rights?.has(PermissionFlagsBits[name])));
  if (rights?.has(PermissionFlagsBits.SendMessages)) {
    await ticket.permissionOverwrites.edit(userId, toDeny, { type: 1, reason: 'The Cow closed this ticket' });
  }
}
