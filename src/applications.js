import { createHash } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { RANKS, UserError, ensure, isId, rankOf } from './rules.js';
import { lockStaff, requireLeadership, requireLowerStaff, syncStaffRole } from './staff.js';
import { deleteTicket, findOrCreateTicket, showTicketMessage } from './tickets.js';

const syncing = new Set();
const notifying = new Set();
const replies = { accept: 'approved', deny: 'rejected', close: 'closed' };

function canOverrideApplicationHierarchy({ actor, guild, config }) {
  return actor.id === guild.ownerId || Boolean(config.applicationDeveloperRoleId &&
    config.applicationDeveloperRoleId !== guild.id && actor.roles.cache.has(config.applicationDeveloperRoleId));
}

export function requireApplicationReviewer(ctx) {
  if (!canOverrideApplicationHierarchy(ctx)) requireLeadership(ctx.actor, ctx.guild, ctx.config);
}

export function requireApplicationTarget(ctx, target) {
  ensure(!target.user.bot, 'Only human members can apply.');
  if (!canOverrideApplicationHierarchy(ctx)) requireLowerStaff(ctx.actor, target, ctx.guild, ctx.config);
}

export async function grantApplicationDeveloper(config, channel, topic, permissions) {
  const role = config.applicationDeveloperRoleId;
  if (!role) return;
  ensure(channel.type === ChannelType.GuildText && channel.topic === topic, 'This channel does not match the application workflow.');
  const overwrite = channel.permissionOverwrites.cache?.get(role);
  if (overwrite && Object.keys(permissions).every((key) => overwrite.allow.has(key))) return;
  await channel.permissionOverwrites.edit(role, permissions, { type: 0, reason: 'The Cow application reviewer access' });
}

export function applicationReviewers(config) {
  return config.applicationDeveloperRoleId ? 'the Owner, Manager, and Developer' : 'the Owner and Manager';
}

function answer(options, key, label, min = 1) {
  const value = options.getString(key, true).trim();
  ensure(value.length >= min, 'Enter a valid ' + label + '.');
  return value;
}

export function validateIgn(ign) {
  ensure(/^\.?[A-Za-z0-9_][A-Za-z0-9_ ]{1,29}[A-Za-z0-9_]$/.test(ign),
    'Enter a Minecraft IGN using letters, numbers, underscores, or spaces in a Bedrock name.');
  return ign;
}

export function validateTimezone(timezone) {
  const offset = /^UTC[+-](\d{1,2})(?::([0-5]\d))?$/i.exec(timezone);
  const timezoneInvalid = 'Enter a timezone such as Europe/Paris or UTC+2.';
  if (offset) {
    const hours = Number(offset[1]);
    ensure(hours < 14 || (hours === 14 && !Number(offset[2] ?? 0)), timezoneInvalid);
  } else {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      ensure(false, timezoneInvalid);
    }
  }
  return timezone;
}

export function validateAge(age) {
  ensure(Number.isInteger(age) && age >= 1 && age <= 120, 'Enter your age as a whole number between 1 and 120.');
  return age;
}

export function readApplication(options) {
  return {
    track: options.getString('team', true),
    experience: answer(options, 'experience', 'experience description', 5),
    answers: {
      ign: validateIgn(answer(options, 'ign', 'Minecraft IGN', 3)),
      age: validateAge(options.getInteger('age', true)),
      timezone: validateTimezone(answer(options, 'timezone', 'timezone')),
      availability: answer(options, 'availability', 'availability'),
      position: answer(options, 'position', 'desired position'),
      motivation: answer(options, 'motivation', 'motivation', 5),
      previousWork: options.getString('previous-work')?.trim() || null,
    },
  };
}

export async function saveApplication(ctx, id, { track, experience, answers }) {
  return transaction(ctx.db, (tx) => insertApplication(tx, ctx, id, { track, experience, answers }, true));
}

export async function insertApplication(tx, { config, actor }, id, { track, experience, answers }, openTicket) {
  ensure(rankOf(actor, config, track) < 0, 'You already have a role on this team.');
  const record = await lockStaff(tx, actor, config, track);
  ensure(!record || record.role_synced, 'Your team role is being assigned.');
  const result = await one(tx, `INSERT INTO staff_applications (id, user_id, track, experience, answers, ticket_version, review_notice_at)
    VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END)
    ON CONFLICT (user_id, track) WHERE state = 'pending' AND closed_at IS NULL
    DO NOTHING RETURNING id`, [id, actor.id, track, experience, JSON.stringify(answers), openTicket ? 1 : 0,
    Boolean(config.applicationNoticeRecipientId)]);
  ensure(result, 'You already have an active application for this team.');
  return result;
}

export const activeApplication = (row) => row?.state === 'pending' && !row.closed_at;
const active = activeApplication;
const status = (row) => active(row) ? 'Pending review' : { approved: 'Accepted', rejected: 'Denied', pending: 'Closed' }[row.state];

export function applicationEmbed(row) {
  const a = row.answers;
  const embed = new EmbedBuilder().setColor(active(row) ? 0x167d82 : 0x546071)
    .setTitle(row.track === 'builder' ? 'Builder application' : 'Helper application')
    .setDescription('<@' + row.user_id + '> · **' + status(row) + '**')
    .setFooter({ text: 'Application ' + row.id }).setTimestamp(new Date(row.submitted_at));
  if (a) {
    embed.addFields(
      { name: 'Minecraft IGN', value: a.ign, inline: true },
      { name: 'Age', value: String(a.age), inline: true },
      { name: 'Timezone', value: a.timezone, inline: true },
      { name: 'Desired position', value: a.position, inline: true },
      { name: 'Availability', value: a.availability },
      { name: 'Motivation', value: a.motivation },
    );
    if (row.track === 'builder' || a.previousWork) embed.addFields({ name: 'Previous work', value: a.previousWork || 'None provided' });
    if (a.vouches !== undefined) embed.addFields({ name: 'Vouches', value: String(a.vouches), inline: true });
    if (a.scenario) embed.addFields({ name: 'Moderation scenario', value: a.scenario });
    if (a.farm) embed.addFields({ name: 'Moss farm', value: a.farm });
  }
  for (let i = 0; i < row.experience.length; i += 1000) {
    embed.addFields({ name: i ? 'Experience continued' : 'Experience', value: row.experience.slice(i, i + 1000) });
  }
  if (row.reviewed_by) embed.addFields({ name: 'Reviewed by', value: '<@' + row.reviewed_by + '>' });
  return embed;
}

function applicationButtons(id) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('app:accept:' + id).setLabel('Accept').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('app:deny:' + id).setLabel('Reject').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('app:close:' + id).setLabel('Close and delete').setStyle(ButtonStyle.Secondary),
  );
}

export async function syncApplicationTicket(ctx, id) {
  if (syncing.has(id)) return null;
  syncing.add(id);
  const { db, config } = ctx;
  try {
    let row = await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
    if (!row || row.ticket_synced >= row.ticket_version) return row?.ticket_id ?? null;
    const topic = 'The Cow application ' + id;
    const ticket = await findOrCreateTicket(ctx, {
      id, ticketId: row.ticket_id, categoryId: config.applicationCategoryId ?? config.giveawayCategoryId,
      name: 'application', topic,
      userId: row.user_id, staffRoles: [config.managerRoleId, config.applicationDeveloperRoleId].filter(Boolean),
      closed: !active(row),
    });
    if (ticket) {
      // Save the channel before sending so a restart can resume delivery without opening a second ticket.
      await db.query('UPDATE staff_applications SET ticket_id = $1 WHERE id = $2', [ticket.id, id]);
      row = await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
      if (!active(row)) {
        await deleteTicket(ticket, topic);
      } else {
        const message = await showTicketMessage(ticket, id, row.ticket_message_id, {
          embeds: [applicationEmbed(row)], components: [applicationButtons(id)],
        });
        await db.query('UPDATE staff_applications SET ticket_message_id = $1 WHERE id = $2', [message.id, id]);
      }
    }
    await db.query('UPDATE staff_applications SET ticket_synced = GREATEST(ticket_synced, $1) WHERE id = $2',
      [row.ticket_version, id]);
    return active(row) ? ticket?.id ?? null : null;
  } catch (error) {
    await db.query("UPDATE staff_applications SET next_ticket_retry = now() + interval '2 minutes' WHERE id = $1", [id]);
    console.warn('Application ticket sync will retry', { id, code: error.code ?? error.name });
    return null;
  } finally {
    syncing.delete(id);
  }
}

export async function runApplicationTickets(ctx) {
  const { rows } = await ctx.db.query(`SELECT id FROM staff_applications
    WHERE ticket_synced < ticket_version AND next_ticket_retry <= now()
    ORDER BY next_ticket_retry, id LIMIT 5`);
  for (const { id } of rows) await syncApplicationTicket(ctx, id);
  const notices = await ctx.db.query(`SELECT id FROM staff_applications
    WHERE rejection_notice_result IS NULL AND rejection_notice_at <= now() ORDER BY rejection_notice_at, id LIMIT 5`);
  for (const { id } of notices.rows) await notifyRejection(ctx, id);
  if (ctx.config.applicationNoticeRecipientId) await runSubmissionNotices(ctx);
}

async function runSubmissionNotices(ctx) {
  const { db, guild, config } = ctx;
  const { rows } = await db.query(`SELECT id, track FROM staff_applications
    WHERE review_notice_at <= now() ORDER BY review_notice_at, id LIMIT 5`);
  if (!rows.length) return;
  const settings = await one(db, 'SELECT application_review_channel_id FROM cow_server');
  for (const { id, track } of rows) {
    try {
      const reviewer = await guild.members.fetch({ user: config.applicationNoticeRecipientId, force: true });
      ensure(!reviewer.user.bot, 'Application notice recipient must be a human reviewer.');
      requireApplicationReviewer({ ...ctx, actor: reviewer });
      const role = track === 'builder' ? 'Builder' : 'Helper';
      const link = settings.application_review_channel_id
        ? '\n[Open staff review](https://discord.com/channels/' + guild.id + '/' + settings.application_review_channel_id + ')'
        : '\nOpen the staff review panel in ' + guild.name + '.';
      const nonce = createHash('sha256').update('cow-application-submitted:' + id).digest('hex').slice(0, 24);
      await reviewer.user.send({
        content: 'A new **' + role + '** staff application was submitted in **' + guild.name + '**.' + link,
        allowedMentions: { parse: [] }, nonce, enforceNonce: true,
      });
    } catch (error) {
      const blocked = error instanceof UserError || [10007, 10013, 50007].includes(error.code);
      console.warn('Application submission DM ' + (blocked ? 'unavailable' : 'will retry'), { id, code: error.code ?? error.name });
      if (!blocked) {
        await db.query("UPDATE staff_applications SET review_notice_at = now() + interval '2 minutes' WHERE id = $1", [id]);
        continue;
      }
    }
    await db.query('UPDATE staff_applications SET review_notice_at = NULL WHERE id = $1', [id]);
  }
}

async function notifyRejection(ctx, id) {
  if (notifying.has(id)) return null;
  notifying.add(id);
  try {
    const row = await one(ctx.db, `SELECT user_id, track FROM staff_applications
      WHERE id = $1 AND rejection_notice_result IS NULL AND rejection_notice_at IS NOT NULL`, [id]);
    if (!row) return null;
    const role = row.track === 'builder' ? 'Builder' : 'Helper';
    const nonce = createHash('sha256').update('cow-application-rejected:' + id).digest('hex').slice(0, 24);
    let result = 'sent';
    try {
      const applicant = await ctx.client.users.fetch(row.user_id);
      await applicant.send({
        content: 'Thanks for applying for **' + role + '** in **' + ctx.guild.name + '**. Your application was reviewed and rejected.',
        allowedMentions: { parse: [] }, nonce, enforceNonce: true,
      });
    } catch (error) {
      if (![50007, 10013].includes(error.code)) throw error;
      result = 'blocked';
    }
    await ctx.db.query('UPDATE staff_applications SET rejection_notice_result = $1 WHERE id = $2', [result, id]);
    return result;
  } catch (error) {
    await ctx.db.query("UPDATE staff_applications SET rejection_notice_at = now() + interval '2 minutes' WHERE id = $1", [id]);
    console.warn('Application rejection notice will retry', { id, code: error.code ?? error.name });
    return null;
  } finally {
    notifying.delete(id);
  }
}

export async function apply(ctx, interaction) {
  const entry = await saveApplication(ctx, interaction.id, readApplication(interaction.options));
  const ticket = await syncApplicationTicket(ctx, entry.id);
  return ticket ? 'Application submitted. Open your private ticket <#' + ticket + '>.'
    : 'Application saved as `' + entry.id + '`. The Cow will retry opening your ticket.';
}

export async function reviewApplication(ctx, id, action, ticketId = null) {
  const { db, guild, config, actor } = ctx;
  requireApplicationReviewer(ctx);
  ensure(Object.hasOwn(replies, action), 'Unknown application action.');
  const preview = await one(db, 'SELECT user_id FROM staff_applications WHERE id = $1', [id]);
  ensure(preview, 'Application not found.');
  const target = await guild.members.fetch({ user: preview.user_id, force: true }).catch((error) => {
    if (error.code === 10007) return null;
    throw error;
  });
  if (target) requireApplicationTarget(ctx, target);
  const app = await transaction(db, async (tx) => {
    const row = await one(tx, 'SELECT * FROM staff_applications WHERE id = $1 FOR UPDATE', [id]);
    ensure(active(row), 'That application is unavailable or has already been reviewed.');
    ensure(!ticketId || row.ticket_id === ticketId, 'Review this application in its private ticket.');
    if (action === 'accept') {
      ensure(target, 'That applicant is no longer on the server.');
      ensure(rankOf(target, config, row.track) < 0, 'The applicant already has a Discord role on this team.');
      const record = await lockStaff(tx, target, config, row.track);
      ensure(!record || record.role_synced, 'A Discord role change is already pending for this applicant.');
      // Rejoining through an approved application starts a fresh rank. Orders and payouts stay on the worker's account.
      await tx.query(`INSERT INTO staff_members (user_id, track, rank, role_synced) VALUES ($1, $2, 0, false)
        ON CONFLICT (user_id, track) DO UPDATE SET rank = 0, rank_since = now(), builds_in_rank = 0,
          role_synced = false, next_sync_at = now()`, [target.id, row.track]);
    }
    const state = action === 'close' ? 'pending' : replies[action];
    await tx.query(`UPDATE staff_applications SET state = $1, reviewed_by = $2, reviewed_at = now(), closed_at = now(),
      rejection_notice_at = CASE WHEN $1 = 'rejected' THEN now() END,
      ticket_version = CASE WHEN ticket_version > 0 THEN ticket_version + 1 ELSE 0 END,
      next_ticket_retry = now() WHERE id = $3`, [state, actor.id, id]);
    await audit(tx, actor.id, 'application_' + replies[action], id, { userId: row.user_id, track: row.track });
    return row;
  });
  await syncApplicationTicket(ctx, id);
  if (action === 'close') return 'Application closed.';
  if (action === 'deny') {
    const notice = await notifyRejection(ctx, id);
    return 'Rejected <@' + app.user_id + '>.' + (notice === 'sent' ? ' The Cow DMed the applicant.'
      : notice === 'blocked' ? ' Discord blocked the rejection DM.' : ' The rejection DM is queued.');
  }
  const synced = await syncStaffRole(ctx, app.user_id, app.track);
  return 'Accepted <@' + app.user_id + '> as **' + RANKS[app.track][0].name + '**.' +
    (synced ? '' : ' Discord role assignment is queued.');
}

export const isApplicationStaffCommand = (command) =>
  ['applications', 'application', 'approve', 'reject', 'close'].includes(command);

export async function applicationStaffCommand(ctx, interaction) {
  requireApplicationReviewer(ctx);
  const command = interaction.options.getSubcommand();
  if (command === 'applications') {
    const page = interaction.options.getInteger('page') ?? 1;
    const { rows } = await ctx.db.query(`SELECT id, user_id, track, ticket_id FROM staff_applications
      WHERE state = 'pending' AND closed_at IS NULL ORDER BY submitted_at, id LIMIT 15 OFFSET $1`, [(page - 1) * 15]);
    return rows.length ? ['**Pending staff applications**', ...rows.map((row) =>
      '`' + row.id + '` · <@' + row.user_id + '> · ' + row.track + (row.ticket_id ? ' · <#' + row.ticket_id + '>' : ''))].join('\n')
      : 'No pending applications on this page.';
  }
  const id = interaction.options.getString('id', true).trim();
  ensure(isId(id), 'Enter a valid application ID.');
  if (command !== 'application') return reviewApplication(ctx, id, { approve: 'accept', reject: 'deny', close: 'close' }[command]);
  const app = await one(ctx.db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
  ensure(app, 'Application not found.');
  return { embeds: [applicationEmbed(app)] };
}

export function applicationButton(ctx, interaction) {
  const [, action, id] = interaction.customId.split(':');
  ensure(isId(id), 'Invalid application ticket.');
  return reviewApplication(ctx, id, action, interaction.channelId);
}
