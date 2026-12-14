import { audit, one, transaction } from './database.js';
import { DAY, LEVEL, RANKS, ensure, isId, levelOf, promotionDate, rankOf } from './rules.js';

export function requireLeadership(actor, guild, config) {
  ensure(levelOf(actor, guild, config) >= LEVEL.manager, 'Only the Owner and Manager can do that.');
}

export function requireLowerStaff(actor, target, guild, config) {
  ensure(actor.id !== target.id && !target.user.bot, 'Choose another human member.');
  // The actual server owner can manage the Manager. Managers cannot manage their peers.
  ensure(levelOf(actor, guild, config) > levelOf(target, guild, config), 'You can only manage members below you.');
}

export async function lockStaff(tx, member, config, track) {
  const actual = rankOf(member, config, track);
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [member.id, track]);
  let record = await one(tx, 'SELECT * FROM staff_members WHERE user_id = $1 AND track = $2 FOR UPDATE',
    [member.id, track]);
  if (!record && actual >= 0) {
    record = await one(tx, 'INSERT INTO staff_members (user_id, track, rank) VALUES ($1, $2, $3) RETURNING *',
      [member.id, track, actual]);
  }
  return record;
}

export function requireCurrentRole(record, member, config, track) {
  const actual = rankOf(member, config, track);
  ensure(record && actual >= 0, 'This member needs a role on that team.');
  ensure(!record.role_synced || record.rank === actual,
    'The Discord role changed outside The Cow. Ask the Owner or Manager to run /staff baseline.');
}

export async function syncStaffRole(ctx, userId, track) {
  const { db, guild, config } = ctx;
  try {
    await transaction(db, async (tx) => {
      const row = await one(tx,
        'SELECT * FROM staff_members WHERE user_id = $1 AND track = $2 AND NOT role_synced FOR UPDATE',
        [userId, track]);
      if (!row) return;
      const member = await guild.members.fetch({ user: userId, force: true });
      const roleIds = config.roles[track];
      const desired = roleIds[RANKS[track][row.rank].key];
      if (!member.roles.cache.has(desired)) await member.roles.add(desired, 'The Cow staff rank');
      for (const roleId of Object.values(roleIds)) {
        if (roleId !== desired && member.roles.cache.has(roleId)) {
          await member.roles.remove(roleId, 'The Cow staff rank');
        }
      }
      await tx.query('UPDATE staff_members SET role_synced = true WHERE user_id = $1 AND track = $2', [userId, track]);
    });
    return true;
  } catch (error) {
    await db.query("UPDATE staff_members SET next_sync_at = now() + interval '2 minutes' WHERE user_id = $1 AND track = $2 AND NOT role_synced",
      [userId, track]);
    console.warn('Staff role sync will retry', { userId, track, code: error.code ?? error.name });
    return false;
  }
}

export async function runRoleSync(ctx) {
  const { rows } = await ctx.db.query(
    'SELECT user_id, track FROM staff_members WHERE NOT role_synced AND next_sync_at <= now() ORDER BY next_sync_at LIMIT 15');
  for (const row of rows) await syncStaffRole(ctx, row.user_id, row.track);
}

export async function apply(ctx, interaction) {
  const { db, config } = ctx;
  const track = interaction.options.getString('team', true);
  const experience = interaction.options.getString('experience', true).trim();
  ensure(experience.length >= 5, 'Enter at least five characters about your experience.');
  ensure(rankOf(ctx.actor, config, track) < 0, 'You already have a role on this team.');
  const result = await transaction(db, async (tx) => {
    const row = await lockStaff(tx, ctx.actor, config, track);
    ensure(!row || row.role_synced, 'Your team role is being assigned.');
    return one(tx, `INSERT INTO staff_applications (id, user_id, track, experience) VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, track) WHERE state = 'pending' DO NOTHING RETURNING id`,
    [interaction.id, ctx.actor.id, track, experience]);
  });
  ensure(result, 'You already have a pending application on that team.');
  return `Application submitted. Your application ID is \`${result.id}\`.`;
}

async function listApplications(db, page) {
  const { rows } = await db.query(`SELECT id, user_id, track FROM staff_applications
    WHERE state = 'pending' ORDER BY submitted_at, id LIMIT 15 OFFSET $1`, [(page - 1) * 15]);
  if (!rows.length) return 'No pending applications on this page.';
  return ['**Pending staff applications**', ...rows.map((row) => `\`${row.id}\` · <@${row.user_id}> · ${row.track}`)].join('\n');
}

async function reviewApplication(ctx, id, approve) {
  const { db, guild, config, actor } = ctx;
  const app = await transaction(db, async (tx) => {
    const row = await one(tx, 'SELECT * FROM staff_applications WHERE id = $1 FOR UPDATE', [id]);
    ensure(row?.state === 'pending', 'That application is unavailable or has already been reviewed.');
    const target = await guild.members.fetch({ user: row.user_id, force: true }).catch((error) => {
      if (error.code === 10007) return null;
      throw error;
    });
    if (target) requireLowerStaff(actor, target, guild, config);
    if (approve) {
      ensure(target, 'That applicant is no longer on the server.');
      const record = await lockStaff(tx, target, config, row.track);
      ensure(rankOf(target, config, row.track) < 0 && !record,
        'The applicant already has a rank recorded on this team.');
      await tx.query('INSERT INTO staff_members (user_id, track, rank, role_synced) VALUES ($1, $2, 0, false)',
        [target.id, row.track]);
    }
    const state = approve ? 'approved' : 'rejected';
    await tx.query('UPDATE staff_applications SET state = $1, reviewed_by = $2, reviewed_at = now() WHERE id = $3',
      [state, actor.id, id]);
    await audit(tx, actor.id, `application_${state}`, id, { userId: row.user_id, track: row.track });
    return row;
  });
  if (!approve) return `Rejected application \`${id}\`.`;
  const synced = await syncStaffRole(ctx, app.user_id, app.track);
  return `Approved <@${app.user_id}> as **${RANKS[app.track][0].name}**.${synced ? '' : ' Discord role assignment is queued.'}`;
}

async function changeRank(ctx, target, track, direction) {
  const { db, config, actor } = ctx;
  const result = await transaction(db, async (tx) => {
    const row = await lockStaff(tx, target, config, track);
    requireCurrentRole(row, target, config, track);
    ensure(row.role_synced, 'Wait for the previous Discord role change to finish.');
    const next = row.rank + direction;
    ensure(next >= 0 && next < RANKS[track].length, 'This member is already at the end of that rank ladder.');
    if (direction > 0 && track === 'management') {
      const date = promotionDate(row);
      ensure(date.getTime() <= Date.now(), `Eligible for this promotion <t:${Math.floor(date / 1000)}:R>.`);
    }
    await tx.query(`UPDATE staff_members SET rank = $1, rank_since = now(), builds_in_rank = 0,
      role_synced = false, next_sync_at = now() WHERE user_id = $2 AND track = $3`, [next, target.id, track]);
    await audit(tx, actor.id, direction > 0 ? 'staff_promoted' : 'staff_demoted', target.id,
      { track, from: row.rank, to: next });
    return RANKS[track][next].name;
  });
  const synced = await syncStaffRole(ctx, target.id, track);
  return `<@${target.id}> is now **${result}**.${synced ? '' : ' Discord role assignment is queued.'}`;
}

async function baseline(ctx, target, track, days, builds) {
  const { db, config, actor } = ctx;
  ensure(track === 'builder' || builds === 0, 'Pass a build count only for builders.');
  const targetRank = rankOf(target, config, track);
  ensure(targetRank >= 0, 'Assign the member’s existing Discord rank before importing it.');
  await transaction(db, async (tx) => {
    const record = await lockStaff(tx, target, config, track);
    ensure(record?.role_synced, 'Wait for the previous Discord role change to finish.');
    await tx.query(`UPDATE staff_members SET rank = $1, rank_since = $2, builds_in_rank = $3
      WHERE user_id = $4 AND track = $5`, [targetRank, new Date(Date.now() - days * DAY), builds, target.id, track]);
    await audit(tx, actor.id, 'staff_baseline', target.id, { track, rank: targetRank, days, builds });
  });
  return `Imported the current **${RANKS[track][targetRank].name}** rank for <@${target.id}>.`;
}

export async function staff(ctx, interaction) {
  requireLeadership(ctx.actor, ctx.guild, ctx.config);
  const { options } = interaction;
  const command = options.getSubcommand();
  if (command === 'applications') return listApplications(ctx.db, options.getInteger('page') ?? 1);
  if (['application', 'approve', 'reject'].includes(command)) {
    const id = options.getString('id', true).trim();
    ensure(isId(id), 'Enter a valid application ID.');
    if (command !== 'application') return reviewApplication(ctx, id, command === 'approve');
    const app = await one(ctx.db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
    ensure(app, 'Application not found.');
    return `**${app.track} application** · <@${app.user_id}> · ${app.state}\n${app.experience}`;
  }
  const user = options.getUser('member', true);
  const target = await ctx.guild.members.fetch({ user: user.id, force: true });
  requireLowerStaff(ctx.actor, target, ctx.guild, ctx.config);
  const track = options.getString('team', true);
  if (command === 'baseline') {
    return baseline(ctx, target, track, options.getInteger('days') ?? 0, options.getInteger('builds') ?? 0);
  }
  return changeRank(ctx, target, track, command === 'promote' ? 1 : -1);
}
