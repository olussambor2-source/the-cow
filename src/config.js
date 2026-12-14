import { readFileSync } from 'node:fs';
import { PermissionFlagsBits } from 'discord.js';
import { BUILDERS, MANAGEMENT, isId } from './rules.js';

const requiredPermissions = [
  'ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'ManageChannels',
  'ManageRoles', 'ManageMessages', 'ModerateMembers', 'BanMembers',
];
const protectedPermissions = [
  'Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageMessages',
  'ManageThreads', 'ManageWebhooks', 'KickMembers', 'BanMembers', 'ModerateMembers',
];

function verify(condition, message) {
  if (!condition) throw new Error(message);
}

export function loadConfig(env = process.env) {
  verify(env.DISCORD_TOKEN?.trim(), 'Set DISCORD_TOKEN.');
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  const dataDir = env.COW_DATA_DIR?.trim() || null;
  verify(Boolean(databaseUrl) !== Boolean(dataDir), 'Set one of DATABASE_URL or COW_DATA_DIR.');
  const raw = JSON.parse(env.COW_CONFIG || readFileSync('config.json', 'utf8'));
  const config = {
    token: env.DISCORD_TOKEN.trim(),
    databaseUrl,
    dataDir,
    guildId: raw.guildId,
    payoutRecipientId: raw.payoutRecipientId || null,
    giveawayCategoryId: raw.giveawayCategoryId,
    managerRoleId: raw.managerRoleId,
    muteRoleId: raw.muteRoleId,
    minorRoles: raw.minorRoles ?? {},
    roles: {
      builder: Object.fromEntries(BUILDERS.map(({ key }) => [key, raw.builderRoles?.[key]])),
      management: Object.fromEntries(MANAGEMENT.map(({ key }) => [key, raw.managementRoles?.[key]])),
    },
  };
  const roles = [
    ['managerRoleId', config.managerRoleId],
    ['muteRoleId', config.muteRoleId],
    ...Object.entries(config.minorRoles),
    ...Object.entries(config.roles.builder),
    ...Object.entries(config.roles.management),
  ];
  verify(config.minorRoles && typeof config.minorRoles === 'object' && !Array.isArray(config.minorRoles),
    'minorRoles must be a map of labels to Discord role IDs.');
  for (const [label, value] of [['guildId', config.guildId], ['giveawayCategoryId', config.giveawayCategoryId], ...roles]) {
    verify(isId(value), `Set a valid Discord ID for ${label}.`);
  }
  verify(!config.payoutRecipientId || isId(config.payoutRecipientId), 'Set a valid payoutRecipientId or leave it empty.');
  verify(new Set(roles.map(([, id]) => id)).size === roles.length, 'Use a distinct Discord role ID for every configured role.');
  return config;
}

export async function verifyGuild(guild, config, categoryType) {
  const roles = await guild.roles.fetch();
  const me = await guild.members.fetchMe();
  const category = await guild.channels.fetch(config.giveawayCategoryId);
  verify(category?.type === categoryType, 'giveawayCategoryId must point to a category on the configured server.');
  for (const permission of requiredPermissions) {
    verify(me.permissions.has(PermissionFlagsBits[permission]), `Give The Cow the Discord permission ${permission}.`);
    verify(category.permissionsFor(me)?.has(PermissionFlagsBits[permission]) ||
      !['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'ManageChannels', 'ManageRoles'].includes(permission),
    `Give The Cow ${permission} in the giveaway category.`);
  }
  const manager = roles.get(config.managerRoleId);
  verify(manager && manager.id !== guild.id && !manager.managed, 'Configure a regular Manager role.');
  const management = Object.values(config.roles.management);
  for (const id of [config.muteRoleId, ...Object.values(config.minorRoles), ...Object.values(config.roles.builder), ...management]) {
    const role = roles.get(id);
    verify(role && role.id !== guild.id && !role.managed && me.roles.highest.comparePositionTo(role) > 0,
      `Put The Cow’s bot role above the regular role with ID ${id}.`);
    verify(!protectedPermissions.some((permission) => role.permissions.has(PermissionFlagsBits[permission], false)),
      `Remove native moderation and admin permissions from ${role.name}. The Cow enforces the staff hierarchy.`);
  }
  for (const track of [Object.values(config.roles.builder), [...management, manager.id]]) {
    for (let rank = 1; rank < track.length; rank += 1) {
      verify(roles.get(track[rank]).comparePositionTo(roles.get(track[rank - 1])) > 0,
        `Move ${roles.get(track[rank]).name} above ${roles.get(track[rank - 1]).name} in Discord Roles.`);
    }
  }
}
