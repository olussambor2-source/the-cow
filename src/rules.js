export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const BUILDERS = [
  { key: 'test', name: 'Test Builder', rate: 75 },
  { key: 'trial', name: 'Trial Builder', rate: 80 },
  { key: 'builder', name: 'Builder', rate: 85 },
  { key: 'sr-builder', name: 'Sr. Builder', rate: 90 },
];
export const MANAGEMENT = [
  { key: 'trial-helper', name: 'Trial Helper', days: 0 },
  { key: 'helper', name: 'Helper', days: 35 },
  { key: 'jr-mod', name: 'Jr. Mod', days: 45 },
  { key: 'mod', name: 'Mod', days: 50 },
  { key: 'sr-mod', name: 'Sr. Mod', days: 55 },
  { key: 'jr-admin', name: 'Jr. Admin', days: 60 },
  { key: 'admin', name: 'Admin', days: 67 },
  { key: 'sr-admin', name: 'Sr. Admin', days: null },
];
export const RANKS = { builder: BUILDERS, management: MANAGEMENT };
export const LEVEL = { trialHelper: 0, helper: 1, jrMod: 2, mod: 3, admin: 6, manager: 8, owner: 9 };
export const TRACKS = [{ name: 'Builders', value: 'builder' }, { name: 'Management', value: 'management' }];
export const DEFAULT_PRODUCTS = { skeleton_spawner: 'Skeleton Spawners' };
export const MAX_PROOF = 8 * 1024 * 1024;

export class UserError extends Error {}

export function ensure(condition, message) {
  if (!condition) throw new UserError(message);
}

export function isId(value) {
  return typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value) &&
    BigInt(value) <= (1n << 64n) - 1n;
}

export function amount(input, label, { positive = false } = {}) {
  const match = input.trim().match(/^(\d{1,18})(?:\.(\d{1,12}))?\s*([kmbt]?)$/i);
  ensure(match, `${label} must be a whole amount or use a suffix like 100M or 2.5B.`);
  const [, whole, decimal = '', suffix] = match;
  const scale = 10n ** BigInt(decimal.length);
  const factor = { '': 1n, k: 1000n, m: 1000000n, b: 1000000000n, t: 1000000000000n }[suffix.toLowerCase()];
  const quantity = BigInt(whole + decimal) * factor;
  ensure(quantity % scale === 0n, `${label} must resolve to a whole unit.`);
  const value = quantity / scale;
  ensure(value <= 999999999999999999n, `${label} is too large.`);
  ensure(!positive || value > 0n, `${label} must be greater than zero.`);
  return value;
}

export const money = (value) => BigInt(value).toLocaleString('en-US');
export const cut = (revenue, rate) => revenue * BigInt(rate) / 100n;

export function completeBuild(rank, count) {
  const payoutRate = BUILDERS[rank].rate;
  const promoted = rank < BUILDERS.length - 1 && count + 1 >= 5;
  return { payoutRate, rank: promoted ? rank + 1 : rank, count: promoted ? 0 : count + 1 };
}

export function promotionDate(record) {
  return new Date(new Date(record.rank_since).getTime() + MANAGEMENT[record.rank].days * DAY);
}

export function levelOf(member, guild, config) {
  if (member.id === guild.ownerId) return LEVEL.owner;
  if (member.roles.cache.has(config.managerRoleId)) return LEVEL.manager;
  return rankOf(member, config, 'management');
}

export function rankOf(member, config, track) {
  return RANKS[track].findLastIndex(({ key }) => member.roles.cache.has(config.roles[track][key]));
}

export function timeoutLimit(level) {
  if (level >= LEVEL.jrMod) return 7 * 24 * 60;
  return level === LEVEL.helper ? 24 * 60 : 0;
}
