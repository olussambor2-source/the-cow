import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import {
  activeApplication, applicationEmbed, applicationReviewers, grantApplicationDeveloper, insertApplication,
  requireApplicationReviewer, requireApplicationTarget, reviewApplication, syncApplicationTicket, validateAge,
  validateIgn, validateTimezone,
} from './applications.js';
import { one, transaction } from './database.js';
import { UserError, ensure, isId, rankOf } from './rules.js';
import { showTicketMessage } from './tickets.js';

const noMentions = { parse: [] };
const jobs = new Set();
const teamNames = { builder: 'Builder', management: 'Helper' };
const whole = (input, message) => {
  ensure(/^\d{1,6}$/.test(input), message);
  return Number(input);
};
const common = [
  ['ign', 'What is your Minecraft in-game name?', validateIgn],
  ['age', 'How old are you?', (input) => validateAge(whole(input, 'Enter your age as a whole number.'))],
  ['timezone', 'What timezone are you in? For example, Europe/Paris or UTC+2.', validateTimezone],
  ['availability', 'What days and times can you usually help, and how many hours per week?'],
  ['vouches', 'How many vouches do you have? Enter 0 if you have none.', (input) => whole(input, 'Enter a whole number such as 0 or 12.')],
];
const roleQuestions = {
  builder: [
    ['experience', 'What Minecraft building experience do you have? Tell us about the styles and projects you know.'],
    ['motivation', 'Why do you want to join as a Builder?'],
    ['previousWork', 'Share links to a portfolio or examples of your builds. Type “none” if you have no links yet.'],
  ],
  management: [
    ['experience', 'What experience do you have helping players or moderating Minecraft or Discord communities?'],
    ['motivation', 'Why do you want to join as a Helper?'],
    ['scenario', 'Two players accuse each other of scamming in public chat. What would you do first, and when would you ask senior staff to step in?'],
  ],
};
const farmQuestion = ['farm', 'How does a moss farm work in Minecraft? If you’re unsure, explain what you would try or look up.'];
const questions = (track) => [...common, ...roleQuestions[track], farmQuestion];
const rowOf = (...buttons) => new ActionRowBuilder().addComponents(...buttons);
const button = (action, label, style, id) => new ButtonBuilder()
  .setCustomId(['recruit', action, id].filter(Boolean).join(':')).setLabel(label).setStyle(style);

export function welcomePanel(welcome = 'Want to join the MOO team? Choose a role below to get started.', config = {}) {
  const embed = new EmbedBuilder().setColor(0x167d82).setTitle('Join the MOO team')
    .setDescription(welcome + '\n\nThe Cow will DM you one question at a time. Your answers go to ' + applicationReviewers(config) + '.');
  return {
    embeds: [embed], allowedMentions: noMentions,
    components: [rowOf(
      button('builder', 'Apply for Builder', ButtonStyle.Success),
      button('management', 'Apply for Helper', ButtonStyle.Primary),
    )],
  };
}

async function sendQuestion(db, draft, destination, config) {
  const list = questions(draft.track);
  const embed = new EmbedBuilder().setColor(0x167d82)
    .setTitle(teamNames[draft.track] + ' application · ' + (draft.step + 1) + ' of ' + list.length)
    .setDescription(draft.step === 0
      ? 'Your answers are reviewed by ' + applicationReviewers(config) + '.\n\n' + list[draft.step][1]
      : list[draft.step][1])
    .setFooter({ text: 'Reply with a message. Type “cancel application” to discard this draft.' });
  const prompt = await destination.send({ embeds: [embed], allowedMentions: noMentions });
  await db.query('UPDATE application_drafts SET prompt_id = $1 WHERE id = $2 AND step = $3', [prompt.id, draft.id, draft.step]);
}

export async function beginApplication(ctx, interaction, track) {
  const { db, config, actor } = ctx;
  ensure(rankOf(actor, config, track) < 0, 'You already have a role on this team.');
  ensure(!jobs.has(actor.id), 'The Cow is already working on your application. Check your DMs.');
  jobs.add(actor.id);
  try {
    const pending = await one(db, `SELECT id FROM staff_applications WHERE user_id = $1 AND track = $2
      AND state = 'pending' AND closed_at IS NULL`, [actor.id, track]);
    ensure(!pending, 'You already have an application for this team waiting for staff review.');
    await db.query(`INSERT INTO application_drafts (user_id, id, track) VALUES ($1, $2, $3)
      ON CONFLICT (user_id) DO NOTHING`, [actor.id, interaction.id, track]);
    const draft = await one(db, 'SELECT * FROM application_drafts WHERE user_id = $1', [actor.id]);
    ensure(draft.track === track, 'Finish your ' + teamNames[draft.track] +
      ' application first, or type “cancel application” in your DMs with The Cow.');
    await sendQuestion(db, draft, interaction.user, config);
    return 'Check your DMs from The Cow for your ' + teamNames[track] + ' application.';
  } catch (error) {
    if (error.code === 50007) {
      await db.query('DELETE FROM application_drafts WHERE user_id = $1 AND id = $2 AND step = 0', [actor.id, interaction.id]);
      throw new UserError('Discord blocked the DM. Allow direct messages from MOO members, then click Apply again.');
    }
    throw error;
  } finally {
    jobs.delete(actor.id);
  }
}

export async function applicationReply(ctx, message) {
  const { db, guild } = ctx;
  const userId = message.author.id;
  if (jobs.has(userId)) return;
  jobs.add(userId);
  try {
    const draft = await one(db, 'SELECT * FROM application_drafts WHERE user_id = $1', [userId]);
    if (!draft) return;
    const input = message.content.trim();
    if (input.toLowerCase() === 'cancel application') {
      await db.query('DELETE FROM application_drafts WHERE id = $1', [draft.id]);
      await message.channel.send('Draft discarded. You can start again in MOO.');
      return;
    }
    if (!draft.prompt_id || BigInt(message.id) <= BigInt(draft.prompt_id)) return;
    const list = questions(draft.track);
    const [key, , validate] = list[draft.step];
    let value;
    try {
      ensure(input.length > 0 && input.length <= 500, 'Reply with text between 1 and 500 characters.');
      value = validate ? validate(input) : input;
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      await message.channel.send({ content: error.message + ' Please answer the same question again.', allowedMentions: noMentions });
      return;
    }
    const answers = { ...draft.answers, [key]: value };
    if (draft.step + 1 === list.length) {
      const actor = await guild.members.fetch({ user: userId, force: true });
      const { experience, ...details } = answers;
      details.position = teamNames[draft.track];
      await transaction(db, async (tx) => {
        await insertApplication(tx, { ...ctx, actor }, draft.id, { track: draft.track, experience, answers: details }, false);
        await tx.query('DELETE FROM application_drafts WHERE id = $1', [draft.id]);
      });
      await message.channel.send('Application submitted. Your answers are ready for staff review.');
      return;
    }
    const next = await one(db, `UPDATE application_drafts SET answers = $1, step = step + 1, prompt_id = NULL
      WHERE id = $2 AND prompt_id = $3 RETURNING *`, [JSON.stringify(answers), draft.id, draft.prompt_id]);
    if (next) await sendQuestion(db, next, message.channel, ctx.config);
  } catch (error) {
    if (!(error instanceof UserError)) console.warn('Application DM could not continue', { code: error.code ?? error.name });
    const content = error instanceof UserError ? error.message
      : 'The Cow couldn’t continue this application. Click the same Apply button in MOO to resume from your last saved answer.';
    await message.channel.send({ content, allowedMentions: noMentions }).catch(() => {});
  } finally {
    jobs.delete(userId);
  }
}

const reviewTopic = 'The Cow private staff application review';
let setupInProgress = false;

export async function setupApplicationReview({ db, client, guild, config }) {
  if (setupInProgress) return null;
  setupInProgress = true;
  try {
    const settings = await one(db, 'SELECT application_review_channel_id, application_review_message_id FROM cow_server');
    let channel = settings.application_review_channel_id && await guild.channels
      .fetch(settings.application_review_channel_id, { force: true }).catch((error) => {
        if (error.code === 10003) return null;
        throw error;
      });
    if (!channel) {
      const permissionOverwrites = [
        { id: guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, type: 1, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] },
        ...[config.managerRoleId, config.applicationDeveloperRoleId].filter(Boolean)
          .map((id) => ({ id, type: 0, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] })),
      ];
      const found = guild.channels.cache.find((entry) => entry?.type === ChannelType.GuildText && entry.topic === reviewTopic);
      if (found) {
        await found.permissionOverwrites.set(permissionOverwrites);
        channel = found;
      } else {
        channel = await guild.channels.create({ type: ChannelType.GuildText, name: 'staff-review', topic: reviewTopic,
          permissionOverwrites, reason: 'The Cow private staff application review' });
      }
      await db.query('UPDATE cow_server SET application_review_channel_id = $1, application_review_message_id = NULL',
        [channel.id]);
    } else {
      await grantApplicationDeveloper(config, channel, reviewTopic, { ViewChannel: true, ReadMessageHistory: true });
    }
    const dashboard = await showTicketMessage(channel, 'application-review-' + guild.id,
      channel.id === settings.application_review_channel_id ? settings.application_review_message_id : null, {
        embeds: [new EmbedBuilder().setColor(0x167d82).setTitle('Staff application review')
          .setDescription('Open the queue to read pending Builder and Helper applications. Each application has an interview option and a decision. Access is limited to ' + applicationReviewers(config) + '.')],
        components: [rowOf(button('review', 'Review applications', ButtonStyle.Primary))],
      });
    await db.query('UPDATE cow_server SET application_review_message_id = $1', [dashboard.id]);
    return channel.id;
  } finally {
    setupInProgress = false;
  }
}

export async function recruitmentStaffCommand(ctx, interaction) {
  requireApplicationReviewer(ctx);
  if (interaction.options.getSubcommand() === 'review-setup') {
    const channelId = await setupApplicationReview(ctx);
    return channelId ? 'The application review panel is ready in <#' + channelId + '>.' : 'Review setup is already running.';
  }
  const channelId = interaction.options.getChannel('channel')?.id ?? interaction.channelId;
  const channel = await ctx.guild.channels.fetch(channelId);
  ensure(channel?.type === ChannelType.GuildText, 'Choose a server text channel for the application post.');
  const welcome = interaction.options.getString('welcome')?.trim() || undefined;
  const posted = await channel.send(welcomePanel(welcome, ctx.config));
  return 'Application post published.\n' + posted.url;
}

const pending = "state = 'pending' AND closed_at IS NULL";
async function pendingApplication(db, afterId = null, current = false) {
  if (afterId && current) {
    return one(db, `SELECT * FROM staff_applications WHERE ${pending} AND id = $1`, [afterId]);
  }
  if (afterId) {
    const next = await one(db, `SELECT * FROM staff_applications WHERE ${pending}
      AND (submitted_at, id) > (SELECT submitted_at, id FROM staff_applications WHERE id = $1)
      ORDER BY submitted_at, id LIMIT 1`, [afterId]);
    if (next) return next;
  }
  return one(db, `SELECT * FROM staff_applications WHERE ${pending} ORDER BY submitted_at, id LIMIT 1`);
}

function reviewCard(app, result = '') {
  if (!app) return { content: [result, 'No more staff apps.'].filter(Boolean).join('\n\n'), embeds: [], components: [] };
  return {
    content: result || null, embeds: [applicationEmbed(app)],
    components: [rowOf(
      button('accept', 'Accept', ButtonStyle.Success, app.id),
      button('deny', 'Reject', ButtonStyle.Danger, app.id),
      button('interview', app.ticket_id ? 'Get interview link' : 'Open interview', ButtonStyle.Primary, app.id),
      button('next', 'Next pending', ButtonStyle.Secondary, app.id),
      button('close', 'Close application', ButtonStyle.Secondary, app.id),
    )],
  };
}

export async function recruitmentButton(ctx, interaction) {
  const [, action, id] = interaction.customId.split(':');
  if (Object.hasOwn(teamNames, action)) return beginApplication(ctx, interaction, action);
  const { db, guild, config } = ctx;
  requireApplicationReviewer(ctx);
  const settings = await one(db, 'SELECT application_review_channel_id FROM cow_server');
  ensure(settings.application_review_channel_id === interaction.channelId, 'Use the staff review panel to review applications.');
  if (action === 'review') return reviewCard(await pendingApplication(db));
  ensure(isId(id), 'Invalid application button.');
  if (action === 'next') return reviewCard(await pendingApplication(db, id));
  if (action === 'interview') {
    const row = await pendingApplication(db, id, true);
    if (!row) return reviewCard(await pendingApplication(db, id), 'That application has already been reviewed.');
    const applicant = await guild.members.fetch({ user: row.user_id, force: true }).catch((error) => {
      if (error.code === 10007) return null;
      throw error;
    });
    ensure(applicant, 'The applicant is no longer in MOO.');
    requireApplicationTarget(ctx, applicant);
    const existing = row.ticket_id && await guild.channels.fetch(row.ticket_id, { force: true }).catch((error) => {
      if (error.code === 10003) return null;
      throw error;
    });
    if (existing) {
      await grantApplicationDeveloper(config, existing, 'The Cow application ' + id,
        { ViewChannel: true, ReadMessageHistory: true, SendMessages: true, AttachFiles: true });
    } else {
      await db.query(`UPDATE staff_applications SET ticket_version = ticket_version + 1, next_ticket_retry = now()
        WHERE id = $1 AND ${pending} AND ticket_version = ticket_synced`, [id]);
    }
    const ticketId = existing?.id ?? await syncApplicationTicket(ctx, id);
    const app = await pendingApplication(db, id, true);
    if (!app) return reviewCard(await pendingApplication(db, id), 'That application has already been reviewed.');
    return reviewCard(app, ticketId ? 'Interview ticket <#' + ticketId + '>.' : 'The Cow will retry opening the interview ticket.');
  }
  ensure(['accept', 'deny', 'close'].includes(action), 'Unknown application action.');
  let result;
  try {
    result = await reviewApplication(ctx, id, action);
  } catch (error) {
    if (!(error instanceof UserError) || activeApplication(await one(db, 'SELECT * FROM staff_applications WHERE id = $1', [id]))) {
      throw error;
    }
    result = 'That application has already been reviewed.';
  }
  return reviewCard(await pendingApplication(db, id), result);
}
