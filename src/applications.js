import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { RANKS, ensure, isId, rankOf } from './rules.js';
import { lockStaff, requireLeadership, requireLowerStaff, syncStaffRole } from './staff.js';
import { findOrCreateTicket, makeTicketReadOnly, showTicketMessage } from './tickets.js';

const syncing = new Set();
const replies = { accept: 'approved', deny: 'rejected', close: 'closed' };

function answer(options, key, label, min = 1) {
  const value = options.getString(key, true).trim();
  ensure(value.length >= min, 'Enter a valid ' + label + '.');
  return value;
}

export function readApplication(options) {
  const ign = answer(options, 'ign', 'Minecraft IGN', 3);
  ensure(/^\.?[A-Za-z0-9_][A-Za-z0-9_ ]{1,29}[A-Za-z0-9_]$/.test(ign),
    'Enter a Minecraft IGN using letters, numbers, underscores, or spaces in a Bedrock name.');
  const timezone = answer(options, 'timezone', 'timezone');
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
  const age = options.getInteger('age', true);
  ensure(Number.isInteger(age) && age >= 1 && age <= 120, 'Enter your age as a whole number between 1 and 120.');
  return {
    track: options.getString('team', true),
    experience: answer(options, 'experience', 'experience description', 5),
    answers: {
      ign, age, timezone,
      availability: answer(options, 'availability', 'availability'),
      position: answer(options, 'position', 'desired position'),
      motivation: answer(options, 'motivation', 'motivation', 5),
      previousWork: options.getString('previous-work')?.trim() || null,
    },
  };
}

export async function saveApplication(ctx, id, { track, experience, answers }) {
  const { db, config, actor } = ctx;
  ensure(rankOf(actor, config, track) < 0, 'You already have a role on this team.');
  const result = await transaction(db, async (tx) => {
    const row = await lockStaff(tx, actor, config, track);
    ensure(!row || row.role_synced, 'Your team role is being assigned.');
    return one(tx, `INSERT INTO staff_applications (id, user_id, track, experience, answers, ticket_version)
      VALUES ($1, $2, $3, $4, $5, 1)
      ON CONFLICT (user_id, track) WHERE state = 'pending' AND closed_at IS NULL
      DO NOTHING RETURNING id`, [id, actor.id, track, experience, JSON.stringify(answers)]);
  });
  ensure(result, 'You already have an active application for this team.');
  return result;
}

const active = (row) => row?.state === 'pending' && !row.closed_at;
const status = (row) => active(row) ? 'Pending review' : { approved: 'Accepted', rejected: 'Denied', pending: 'Closed' }[row.state];

export function applicationEmbed(row) {
  const a = row.answers;
  const embed = new EmbedBuilder().setColor(active(row) ? 0x167d82 : 0x546071)
    .setTitle(row.track === 'builder' ? 'Builder application' : 'Management application')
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
      { name: 'Previous work', value: a.previousWork || 'None provided' },
    );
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
    new ButtonBuilder().setCustomId('app:deny:' + id).setLabel('Deny').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('app:close:' + id).setLabel('Close').setStyle(ButtonStyle.Secondary),
  );
}

export async function syncApplicationTicket(ctx, id) {
  if (syncing.has(id)) return null;
  syncing.add(id);
  const { db, config } = ctx;
  try {
    let row = await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
    if (!row || row.ticket_synced >= row.ticket_version) return row?.ticket_id ?? null;
    const ticket = await findOrCreateTicket(ctx, {
      id, ticketId: row.ticket_id, categoryId: config.applicationCategoryId ?? config.giveawayCategoryId,
      name: 'application', topic: 'The Cow application ' + id,
      userId: row.user_id, staffRoles: [config.managerRoleId], closed: !active(row),
    });
    if (ticket) {
      // Save the channel before sending so a restart can resume delivery without opening a second ticket.
      await db.query('UPDATE staff_applications SET ticket_id = $1 WHERE id = $2', [ticket.id, id]);
      row = await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]);
      const message = await showTicketMessage(ticket, id, row.ticket_message_id, {
        embeds: [applicationEmbed(row)], components: active(row) ? [applicationButtons(id)] : [],
      });
      await db.query('UPDATE staff_applications SET ticket_message_id = $1 WHERE id = $2', [message.id, id]);
      if (!active(row)) await makeTicketReadOnly(ctx, ticket, row.user_id);
    }
    await db.query('UPDATE staff_applications SET ticket_synced = GREATEST(ticket_synced, $1) WHERE id = $2',
      [row.ticket_version, id]);
    return ticket?.id ?? null;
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
}

export async function apply(ctx, interaction) {
  const entry = await saveApplication(ctx, interaction.id, readApplication(interaction.options));
  const ticket = await syncApplicationTicket(ctx, entry.id);
  return ticket ? 'Application submitted. Open your private ticket <#' + ticket + '>.'
    : 'Application saved as `' + entry.id + '`. The Cow will retry opening your ticket.';
}

export async function reviewApplication(ctx, id, action, ticketId = null) {
  const { db, guild, config, actor } = ctx;
  requireLeadership(actor, guild, config);
  ensure(Object.hasOwn(replies, action), 'Unknown application action.');
  const preview = await one(db, 'SELECT user_id FROM staff_applications WHERE id = $1', [id]);
  ensure(preview, 'Application not found.');
  const target = await guild.members.fetch({ user: preview.user_id, force: true }).catch((error) => {
    if (error.code === 10007) return null;
    throw error;
  });
  if (target) requireLowerStaff(actor, target, guild, config);
  const app = await transaction(db, async (tx) => {
    const row = await one(tx, 'SELECT * FROM staff_applications WHERE id = $1 FOR UPDATE', [id]);
    ensure(active(row), 'That application is unavailable or has already been reviewed.');
    ensure(!ticketId || row.ticket_id === ticketId, 'Review this application in its private ticket.');
    if (action === 'accept') {
      ensure(target, 'That applicant is no longer on the server.');
      const record = await lockStaff(tx, target, config, row.track);
      ensure(rankOf(target, config, row.track) < 0 && !record,
        'The applicant already has a rank recorded on this team.');
      await tx.query('INSERT INTO staff_members (user_id, track, rank, role_synced) VALUES ($1, $2, 0, false)',
        [target.id, row.track]);
    }
    const state = action === 'close' ? 'pending' : replies[action];
    await tx.query(`UPDATE staff_applications SET state = $1, reviewed_by = $2, reviewed_at = now(), closed_at = now(),
      ticket_version = CASE WHEN ticket_version > 0 THEN ticket_version + 1 ELSE 0 END,
      next_ticket_retry = now() WHERE id = $3`, [state, actor.id, id]);
    await audit(tx, actor.id, 'application_' + replies[action], id, { userId: row.user_id, track: row.track });
    return row;
  });
  await syncApplicationTicket(ctx, id);
  if (action !== 'accept') return (action === 'deny' ? 'Denied' : 'Closed') + ' application `' + id + '`.';
  const synced = await syncStaffRole(ctx, app.user_id, app.track);
  return 'Accepted <@' + app.user_id + '> as **' + RANKS[app.track][0].name + '**.' +
    (synced ? '' : ' Discord role assignment is queued.');
}

export const isApplicationStaffCommand = (command) =>
  ['applications', 'application', 'approve', 'reject', 'close'].includes(command);

export async function applicationStaffCommand(ctx, interaction) {
  requireLeadership(ctx.actor, ctx.guild, ctx.config);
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
