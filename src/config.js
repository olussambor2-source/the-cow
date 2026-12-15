import { readFileSync } from 'node:fs';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { BUILDERS, DEFAULT_PRODUCTS, MANAGEMENT, isId } from './rules.js';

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
  verify(raw.products === undefined || (raw.products && typeof raw.products === 'object' && !Array.isArray(raw.products)),
    'Set products to a map of product keys to display names.');
  const products = { ...DEFAULT_PRODUCTS, ...raw.products };
  verify(Object.keys(products).length <= 25 && Object.entries(products).every(([key, name]) =>
    /^[a-z][a-z0-9_]{0,29}$/.test(key) && typeof name === 'string' && name.trim().length > 0 &&
    name.length <= 60 && !/[\r\n]/.test(name)), 'Configure up to 25 valid product keys and display names.');
  verify(raw.tradeStaffRoleIds === undefined || (Array.isArray(raw.tradeStaffRoleIds) &&
    raw.tradeStaffRoleIds.length <= 10 && raw.tradeStaffRoleIds.every(isId)),
  'Set tradeStaffRoleIds to a list of up to 10 Discord role IDs.');
  const config = {
    token: env.DISCORD_TOKEN.trim(),
    databaseUrl,
    dataDir,
    guildId: raw.guildId,
    payoutRecipientId: raw.payoutRecipientId || null,
    giveawayCategoryId: raw.giveawayCategoryId,
    applicationCategoryId: raw.applicationCategoryId || null,
    applicationDeveloperRoleId: raw.applicationDeveloperRoleId || null,
    applicationNoticeRecipientId: raw.applicationNoticeRecipientId || null,
    buildOrderMemberRoleId: raw.buildOrderMemberRoleId || null,
    buildOrderPaymentApproverId: raw.buildOrderPaymentApproverId || null,
    buildOrderCloserRoleId: raw.buildOrderCloserRoleId || null,
    tradeCategoryId: raw.tradeCategoryId || null,
    payoutChannelId: raw.payoutChannelId || null,
    tradeStaffRoleIds: raw.tradeStaffRoleIds ?? [],
    products,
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
    ...(config.applicationDeveloperRoleId ? [['applicationDeveloperRoleId', config.applicationDeveloperRoleId]] : []),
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
  for (const key of ['payoutRecipientId', 'applicationCategoryId', 'applicationNoticeRecipientId', 'buildOrderMemberRoleId',
    'buildOrderPaymentApproverId', 'buildOrderCloserRoleId', 'tradeCategoryId', 'payoutChannelId']) {
    verify(!config[key] || isId(config[key]), 'Set a valid Discord ID for ' + key + ' or leave it empty.');
  }
  verify(!config.tradeStaffRoleIds.includes(config.guildId), 'Use a staff role for trade tickets.');

  verify(new Set(roles.map(([, id]) => id)).size === roles.length, 'Use a distinct Discord role ID for every configured role.');
  return config;
}

export async function verifyGuild(guild, config, categoryType) {
  const roles = await guild.roles.fetch();
  const me = await guild.members.fetchMe();
  for (const permission of requiredPermissions) {
    verify(me.permissions.has(PermissionFlagsBits[permission]), `Give The Cow the Discord permission ${permission}.`);
  }
  const categories = new Map([
    [config.giveawayCategoryId, 'giveawayCategoryId'],
    ...(config.applicationCategoryId ? [[config.applicationCategoryId, 'applicationCategoryId']] : []),
    ...(config.tradeCategoryId ? [[config.tradeCategoryId, 'tradeCategoryId']] : []),
  ]);
  for (const [id, label] of categories) {
    const category = await guild.channels.fetch(id);
    verify(category?.type === categoryType, label + ' must point to a category on the configured server.');
    for (const permission of ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'ManageChannels', 'ManageRoles']) {
      verify(category.permissionsFor(me)?.has(PermissionFlagsBits[permission]),
        'Give The Cow ' + permission + ' in the category configured by ' + label + '.');
    }
  }
  if (config.payoutChannelId) {
    const channel = await guild.channels.fetch(config.payoutChannelId);
    verify(channel?.type === ChannelType.GuildText, 'payoutChannelId must point to a server text channel.');
  }
  for (const roleId of config.tradeStaffRoleIds ?? []) {
    const role = roles.get(roleId);
    verify(role && roleId !== guild.id && !role.managed, 'Choose existing staff roles for trade tickets.');
  }
  const manager = roles.get(config.managerRoleId);
  verify(manager && manager.id !== guild.id && !manager.managed, 'Configure a regular Manager role.');
  if (config.buildOrderMemberRoleId) {
    const memberRole = roles.get(config.buildOrderMemberRoleId);
    verify(memberRole && memberRole.id !== guild.id && !memberRole.managed, 'Use an existing Member role for build orders.');
  }
  if (config.buildOrderCloserRoleId) {
    const closer = roles.get(config.buildOrderCloserRoleId);
    verify(closer && closer.id !== guild.id && !closer.managed, 'Use an existing staff role for build ticket closure.');
  }
  if (config.applicationDeveloperRoleId) {
    const developer = roles.get(config.applicationDeveloperRoleId);
    verify(developer && developer.id !== guild.id && !developer.managed,
      'Configure a regular Discord role for applicationDeveloperRoleId.');
  }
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
