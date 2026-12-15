import { createHash } from 'node:crypto';
import { ChannelType, PermissionFlagsBits } from 'discord.js';

const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const post = [...read, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles];

export async function findOrCreateTicket(ctx, {
  id, ticketId, categoryId, name, topic, userId, staffRoles, closed, allowReactions = false,
}) {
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
  const botPermissionsToGrant = [...post];
  if (botPermissions?.has(PermissionFlagsBits.UseApplicationCommands)) {
    memberPermissions.push(PermissionFlagsBits.UseApplicationCommands);
  }
  if (allowReactions && botPermissions?.has(PermissionFlagsBits.AddReactions)) {
    memberPermissions.push(PermissionFlagsBits.AddReactions);
  }
  if (allowReactions && botPermissions?.has(PermissionFlagsBits.EmbedLinks)) {
    botPermissionsToGrant.push(PermissionFlagsBits.EmbedLinks);
  }
  const permissionOverwrites = [
    { id: guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
    { id: client.user.id, type: 1, allow: botPermissionsToGrant },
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

export async function showTicketMessage(ticket, id, messageId, payload, firstMentions) {
  const safe = { ...payload, allowedMentions: { parse: [] } };
  if (messageId) {
    try {
      return await ticket.messages.edit(messageId, safe);
    } catch (error) {
      if (error.code !== 10008) throw error;
    }
  }
  const nonce = createHash('sha256').update('cow-ticket-' + id).digest('hex').slice(0, 24);
  return ticket.send({ ...safe, allowedMentions: messageId ? safe.allowedMentions : (firstMentions ?? safe.allowedMentions),
    nonce, enforceNonce: true });
}

export async function deleteTicket(ticket, topic) {
  if (!ticket) return;
  if (ticket.type !== ChannelType.GuildText || ticket.topic !== topic) {
    throw new Error('Ticket channel does not match the stored ticket.');
  }
  await ticket.delete('The Cow closed this ticket').catch((error) => {
    if (error.code !== 10003) throw error;
  });
}
