import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { audit } from './database.js';
import { LEVEL, ensure, isId, levelOf, timeoutLimit } from './rules.js';
import { requireLowerStaff } from './staff.js';

async function fetchTarget(guild, userId) {
  try {
    return await guild.members.fetch({ user: userId, force: true });
  } catch (error) {
    if (error.code === 10007) return null;
    throw error;
  }
}

function protectUser(ctx, user) {
  ensure(user.id !== ctx.actor.id && user.id !== ctx.guild.ownerId && !user.bot, 'Choose another human member below you.');
}

async function memberTarget(ctx, user) {
  protectUser(ctx, user);
  const target = await fetchTarget(ctx.guild, user.id);
  ensure(target, 'That member is no longer on the server.');
  requireLowerStaff(ctx.actor, target, ctx.guild, ctx.config);
  return target;
}

async function deleteMessage(ctx, interaction) {
  const reference = interaction.options.getString('message', true).trim();
  const match = reference.match(/^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})$/);
  let channel = interaction.channel;
  let id = reference;
  if (match) {
    ensure(match[1] === ctx.guild.id, 'Use a message from this server.');
    channel = await ctx.guild.channels.fetch(match[2]);
    id = match[3];
  }
  ensure(isId(id) && channel?.isTextBased() && channel.messages, 'Provide a Discord message link or an ID from this channel.');
  const actorPermissions = channel.permissionsFor(ctx.actor);
  ensure(actorPermissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]),
    'You need access to the channel containing that message.');
  const message = await channel.messages.fetch(id);
  protectUser(ctx, message.author);
  const member = await fetchTarget(ctx.guild, message.author.id);
  if (member) requireLowerStaff(ctx.actor, member, ctx.guild, ctx.config);
  await message.delete();
  await audit(ctx.db, ctx.actor.id, 'mod_message_deleted', id, { channelId: channel.id, authorId: message.author.id });
  return 'Message deleted.';
}

const textChannels = new Set([
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia,
]);
const voiceChannels = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);

async function silence(ctx, target, reason) {
  const muted = await target.roles.add(ctx.config.muteRoleId, reason);
  const channels = await ctx.guild.channels.fetch();
  const leaks = [...channels.values()].filter((channel) => {
    const permissions = channel?.permissionsFor?.(muted);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel)) return false;
    if (textChannels.has(channel.type)) {
      return permissions.any([PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads]);
    }
    return voiceChannels.has(channel.type) && permissions.any([PermissionFlagsBits.Speak, PermissionFlagsBits.SendMessages]);
  });
  const warning = leaks.length
    ? ` The mute role is active, but check the permission overrides in ${leaks.slice(0, 5).map((channel) => `<#${channel.id}>`).join(', ')}.`
    : '';
  return warning;
}

export async function modCommand(ctx, interaction) {
  const { options } = interaction;
  const command = options.getSubcommand();
  const level = levelOf(ctx.actor, ctx.guild, ctx.config);
  ensure(level >= LEVEL.trialHelper, 'Only management staff can use moderation commands.');
  if (command === 'delete') return deleteMessage(ctx, interaction);
  const reason = options.getString('reason')?.trim() || `The Cow moderation by ${ctx.actor.id}`;
  if (command === 'unblacklist') {
    ensure(level >= LEVEL.admin, 'Only Admin and above can reverse a blacklist.');
    const id = options.getString('user-id', true).trim();
    ensure(isId(id), 'Enter a Discord user ID.');
    await ctx.guild.bans.remove(id, reason);
    await audit(ctx.db, ctx.actor.id, 'mod_unblacklist', id, { reason });
    return `Revoked the server ban for \`${id}\`.`;
  }
  const user = options.getUser('member', true);
  if (command === 'blacklist') {
    ensure(level >= LEVEL.admin, 'Only Admin and above can permanently blacklist.');
    protectUser(ctx, user);
    const target = await fetchTarget(ctx.guild, user.id);
    if (target) requireLowerStaff(ctx.actor, target, ctx.guild, ctx.config);
    await ctx.guild.members.ban(user.id, { reason });
    await audit(ctx.db, ctx.actor.id, 'mod_blacklist', user.id, { reason });
    return `Permanently banned <@${user.id}> from the server.`;
  }
  if (command === 'timeout') ensure(timeoutLimit(level), 'Only Helper and above can time out members.');
  if (['silence', 'unsilence'].includes(command)) ensure(level >= LEVEL.mod, 'Only Mod and above can manage indefinite mutes.');
  const target = await memberTarget(ctx, user);
  if (command === 'timeout') {
    const minutes = options.getInteger('minutes', true);
    const limit = timeoutLimit(level);
    ensure(minutes <= limit, `Your rank can time out members for up to ${limit} minutes.`);
    const existing = (target.communicationDisabledUntilTimestamp ?? 0) - Date.now();
    ensure(existing <= limit * 60000, 'A higher rank must change this longer timeout.');
    await target.timeout(minutes ? minutes * 60000 : null, reason);
    await audit(ctx.db, ctx.actor.id, 'mod_timeout', user.id, { minutes, reason });
    return minutes ? `Timed out <@${user.id}> for **${minutes} minutes**.` : `Cleared the timeout for <@${user.id}>.`;
  }
  if (command === 'silence') {
    const warning = await silence(ctx, target, reason);
    await audit(ctx.db, ctx.actor.id, 'mod_silence', user.id, { reason });
    return `Applied the indefinite mute to <@${user.id}>.${warning}`;
  }
  if (command === 'unsilence') {
    await target.roles.remove(ctx.config.muteRoleId, reason);
    await audit(ctx.db, ctx.actor.id, 'mod_unsilence', user.id, { reason });
    return `Removed the indefinite mute from <@${user.id}>.`;
  }
  const role = options.getRole('role', true);
  ensure(Object.values(ctx.config.minorRoles).includes(role.id), 'Select an approved minor role.');
  ensure(role.editable, 'Move The Cow’s bot role above this minor role in Discord settings.');
  const give = options.getBoolean('give') ?? true;
  if (give) await target.roles.add(role.id, reason);
  else await target.roles.remove(role.id, reason);
  await audit(ctx.db, ctx.actor.id, give ? 'mod_role_given' : 'mod_role_removed', user.id, { roleId: role.id, reason });
  return `${give ? 'Added' : 'Removed'} <@&${role.id}> ${give ? 'for' : 'from'} <@${user.id}>.`;
}
