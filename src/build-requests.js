import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, FileUploadBuilder,
  LabelBuilder, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { audit, one, transaction } from './database.js';
import { downloadProof } from './giveaways.js';
import { logOrderInTransaction } from './orders.js';
import { amount, ensure, isId, LEVEL, levelOf, money, rankOf } from './rules.js';
import { syncStaffRole } from './staff.js';
import { deleteTicket, findOrCreateTicket, showTicketMessage } from './tickets.js';

const noMentions = { parse: [] };
const syncing = new Set();
let uploading = false;
const panelTopic = 'The Cow build request panel';
const categoryName = 'Cow Build Tickets';
const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
const botPost = [...read, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
const topicFor = (id) => 'The Cow build request ' + id;
const paymentApprover = ({ guild, config }) => config.buildOrderPaymentApproverId ?? guild.ownerId;
function requireBuildCloser({ actor, guild, config }) {
  const closerRole = config.buildOrderCloserRoleId;
  ensure(actor.id === guild.ownerId || (closerRole && closerRole !== guild.id && actor.roles.cache.has(closerRole)),
    'Only the server Owner or the designated build-ticket closer can close build tickets.');
}

const rowsOf = (...buttons) => new ActionRowBuilder().addComponents(...buttons);
const control = (key, text, style, disabled = false) => new ButtonBuilder().setCustomId('build:' + key)
  .setLabel(text).setStyle(style).setDisabled(disabled);

function textField(id, label, max, placeholder, optional = false) {
  const field = new TextInputBuilder().setCustomId(id).setMaxLength(max).setRequired(!optional)
    .setStyle(optional ? TextInputStyle.Paragraph : TextInputStyle.Short).setPlaceholder(placeholder);
  return new LabelBuilder().setLabel(label).setTextInputComponent(field);
}

export async function showBuildModal(interaction) {
  const [, action, id] = interaction.customId.split(':');
  if (action === 'open') {
    await interaction.showModal(new ModalBuilder().setCustomId('build:request').setTitle('Order a Build')
      .addLabelComponents(
        textField('budget', 'Your budget', 40, 'In-game amount, for example 100M'),
        textField('description', 'Describe your build', 800, 'What would you like built?', true),
      ));
    return true;
  }
  if (!isId(id) || !['payment', 'log'].includes(action)) return false;
  const modal = new ModalBuilder().setCustomId('build:' + action + ':' + id).setTitle(action === 'payment' ? 'Submit Payment' : 'Log Order')
    .addLabelComponents(textField('amount', 'Amount paid to Aiden', 40, 'For example 100M'));
  if (action === 'payment') {
    modal.addLabelComponents(new LabelBuilder().setLabel('Payment screenshot').setFileUploadComponent(
      new FileUploadBuilder().setCustomId('receipt').setMinValues(1).setMaxValues(1).setRequired(true).setFileTypes('image'),
    ));
  }
  await interaction.showModal(modal);
  return true;
}

async function fetchChannel(guild, id) {
  return id ? guild.channels.fetch(id, { force: true }).catch((error) => {
    if (error.code === 10003) return null;
    throw error;
  }) : null;
}

export async function setupBuildRequests({ guild, db, client, config }) {
  if (!config.buildOrderMemberRoleId) return null;
  const me = await guild.members.fetchMe();
  const grantableBotPost = botPost.filter((permission) => me.permissions.has(permission));
  const state = await one(db, 'SELECT build_request_channel_id, build_request_message_id, build_request_category_id FROM cow_server');
  let category = await fetchChannel(guild, state.build_request_category_id);
  if (!category) {
    category = guild.channels.cache.find((channel) => channel.type === ChannelType.GuildCategory && channel.name === categoryName)
      ?? await guild.channels.create({ name: categoryName, type: ChannelType.GuildCategory, permissionOverwrites: [
        { id: guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, type: 1, allow: grantableBotPost },
        { id: config.managerRoleId, type: 0, allow: read },
      ], reason: 'The Cow build order tickets' }).catch((error) => {
        console.warn('Build ticket category could not be created', { code: error.code ?? error.name });
        throw error;
      });
    await db.query('UPDATE cow_server SET build_request_category_id = $1', [category.id]);
  }
  ensure(category.type === ChannelType.GuildCategory, 'Build tickets require a category.');
  let panel = await fetchChannel(guild, state.build_request_channel_id);
  if (!panel) {
    panel = guild.channels.cache.find((channel) => channel.type === ChannelType.GuildText && channel.topic === panelTopic)
      ?? await guild.channels.create({ name: 'order', type: ChannelType.GuildText, topic: panelTopic, permissionOverwrites: [
        { id: guild.id, type: 0, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] },
        { id: client.user.id, type: 1, allow: grantableBotPost },
        { id: config.buildOrderMemberRoleId, type: 0, allow: read },
        { id: config.managerRoleId, type: 0, allow: read },
      ], reason: 'The Cow build order panel' }).catch((error) => {
        console.warn('Order intake channel could not be created', { code: error.code ?? error.name });
        throw error;
      });
    await db.query('UPDATE cow_server SET build_request_channel_id = $1, build_request_message_id = NULL', [panel.id]);
  }
  ensure(panel.type === ChannelType.GuildText && panel.topic === panelTopic, 'Build orders require their own intake channel.');
  const sent = await showTicketMessage(panel, 'build-panel-' + guild.id,
    panel.id === state.build_request_channel_id ? state.build_request_message_id : null, {
      embeds: [new EmbedBuilder().setColor(0x246e59).setTitle('Order a build')
        .setDescription('Tell us your budget and what you want built. The Cow will open a ticket where you can share a schematic and agree on a price with the builder.')],
      components: [rowsOf(control('open', 'Order', ButtonStyle.Success))],
    }).catch((error) => {
      console.warn('Order panel could not be published', { code: error.code ?? error.name });
      throw error;
    });
  await db.query('UPDATE cow_server SET build_request_message_id = $1 WHERE build_request_channel_id = $2', [sent.id, panel.id]);
  return panel.id;
}

function buildCard(row, builderRoles) {
  const stages = { pending: 'Awaiting Aiden’s confirmation', confirmed: 'Payment confirmed by Aiden', rejected: 'Please resubmit payment proof' };
  const embed = new EmbedBuilder().setColor(0x246e59).setTitle('Build request')
    .setDescription(row.description)
    .addFields(
      { name: 'Buyer', value: '<@' + row.buyer_id + '>', inline: true },
      { name: 'Budget', value: money(row.budget), inline: true },
      { name: 'Builder', value: row.builder_id ? '<@' + row.builder_id + '>' : 'Unclaimed', inline: true },
      { name: 'Status', value: row.order_id ? 'Order logged · builder payout recorded'
        : (stages[row.payment_state] ?? 'Share your schematic and agree on a price in this ticket.') },
    );
  if (row.builder_id) embed.addFields({ name: 'Builder note',
    value: 'Other builders can read, react, and chat. Only the builder who claimed this request should take the build, unless they give you permission.' });
  return {
    content: row.message_id ? null : builderRoles.map((id) => '<@&' + id + '>').join(' '),
    embeds: [embed],
    components: [rowsOf(
      control('claim:' + row.id, 'Claim Build', ButtonStyle.Primary, Boolean(row.builder_id)),
      control('payment:' + row.id, 'Submit Payment', ButtonStyle.Success,
        !row.builder_id || ['pending', 'confirmed'].includes(row.payment_state)),
      control('log:' + row.id, 'Log Order', ButtonStyle.Primary, row.payment_state !== 'confirmed' || Boolean(row.order_id)),
      control('close:' + row.id, 'Close Ticket', ButtonStyle.Danger),
    )],
  };
}

export async function syncBuildRequest(ctx, id) {
  if (syncing.has(id)) return null;
  syncing.add(id);
  const { db, guild, config } = ctx;
  try {
    let row = await one(db, 'SELECT * FROM build_requests WHERE id = $1', [id]);
    if (!row || row.synced_revision >= row.revision) return row?.channel_id ?? null;
    const builderRoles = Object.values(config.roles.builder);
    const topic = topicFor(id);
    const state = await one(db, 'SELECT build_request_category_id FROM cow_server');
    const ticket = row.closed_at ? await fetchChannel(guild, row.channel_id) : await findOrCreateTicket(ctx, {
      id, ticketId: row.channel_id, categoryId: state.build_request_category_id, name: 'build', topic,
      userId: row.buyer_id, staffRoles: [...builderRoles, config.managerRoleId], allowReactions: true,
    });
    if (ticket) {
      await db.query('UPDATE build_requests SET channel_id = $1 WHERE id = $2', [ticket.id, id]);
      row = await one(db, 'SELECT * FROM build_requests WHERE id = $1', [id]);
      if (row.closed_at) await deleteTicket(ticket, topic);
      else {
        const message = await showTicketMessage(ticket, 'build-' + id, row.message_id, buildCard(row, builderRoles),
          { parse: [], roles: builderRoles });
        await db.query('UPDATE build_requests SET message_id = $1 WHERE id = $2', [message.id, id]);
      }
    }
    await db.query('UPDATE build_requests SET synced_revision = GREATEST(synced_revision, $1) WHERE id = $2', [row.revision, id]);
    return row.closed_at ? null : ticket?.id ?? null;
  } catch (error) {
    await db.query("UPDATE build_requests SET next_retry = now() + interval '2 minutes' WHERE id = $1", [id]);
    console.warn('Build ticket sync will retry', { id, code: error.code ?? error.name });
    return null;
  } finally {
    syncing.delete(id);
  }
}

export async function runBuildRequests(ctx) {
  if (!ctx.config.buildOrderMemberRoleId) return;
  const { rows } = await ctx.db.query(`SELECT id FROM build_requests WHERE synced_revision < revision
    AND next_retry <= now() ORDER BY next_retry, id LIMIT 5`);
  for (const { id } of rows) await syncBuildRequest(ctx, id);
}

async function requestBuild(ctx, interaction) {
  const { db, config, guild, actor } = ctx;
  ensure(actor.roles.cache.has(config.buildOrderMemberRoleId) || rankOf(actor, config, 'builder') >= 0 ||
    levelOf(actor, guild, config) >= LEVEL.manager, 'Only server members can order a build.');
  const state = await one(db, 'SELECT build_request_channel_id, build_request_category_id FROM cow_server');
  ensure(state.build_request_category_id && state.build_request_channel_id === interaction.channelId,
    'Use the Order button in the order channel.');
  const budget = amount(interaction.fields.getTextInputValue('budget'), 'Budget', { positive: true });
  const description = interaction.fields.getTextInputValue('description').trim() || 'No description provided.';
  ensure(description.length <= 800, 'Use up to 800 characters for the description.');
  await db.query(`INSERT INTO build_requests (id, buyer_id, budget, description)
    VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`, [interaction.id, actor.id, budget.toString(), description]);
  const ticket = await syncBuildRequest(ctx, interaction.id);
  return ticket ? 'Your build ticket is <#' + ticket + '>.' : 'Your request was saved. The Cow will retry creating the ticket.';
}

async function getRequest(db, id, channel, lock = false) {
  const row = await one(db, 'SELECT * FROM build_requests WHERE id = $1' + (lock ? ' FOR UPDATE' : ''), [id]);
  ensure(row && row.channel_id === channel && !row.closed_at, 'This build ticket is closed or unavailable.');
  return row;
}

function requireBuyerPayment(row, buyerId) {
  ensure(row.buyer_id === buyerId, 'Only the buyer can submit payment proof.');
  ensure(row.builder_id, 'Wait for a builder to claim this request.');
  ensure(!row.order_id && (!row.payment_state || row.payment_state === 'rejected'),
    'Aiden must review the current payment before another screenshot can be submitted.');
}

async function submitPayment(ctx, interaction, id) {
  const { db, actor } = ctx;
  const approver = paymentApprover(ctx);
  requireBuyerPayment(await getRequest(db, id, interaction.channelId), actor.id);
  ensure(!uploading, 'Another payment screenshot is uploading. Try again shortly.');
  const paid = amount(interaction.fields.getTextInputValue('amount'), 'Payment amount', { positive: true });
  const receipt = interaction.fields.getUploadedFiles('receipt', true).first();
  ensure(receipt && /^image\/(png|jpeg|webp|gif)$/.test(receipt.contentType ?? ''),
    'Attach a PNG, JPEG, WebP or GIF screenshot.');
  uploading = true;
  try {
    const { bytes, name } = await downloadProof(receipt);
    const proof = await interaction.channel.send({
      content: '<@' + approver + '> · Payment screenshot for **' + money(paid) +
        '**. Please confirm whether you received that amount.',
      files: [new AttachmentBuilder(bytes, { name })],
      components: [rowsOf(control('yes:' + id + ':' + interaction.id, 'Yes, received', ButtonStyle.Success),
        control('no:' + id + ':' + interaction.id, 'No, resubmit', ButtonStyle.Danger))],
      allowedMentions: { users: [approver], parse: [] }, nonce: interaction.id, enforceNonce: true,
    });
    await transaction(db, async (tx) => {
      requireBuyerPayment(await getRequest(tx, id, interaction.channelId, true), actor.id);
      await tx.query(`UPDATE build_requests SET proof_id = $1, payment_message_id = $2, payment_amount = $3,
        payment_state = 'pending', revision = revision + 1, next_retry = now() WHERE id = $4`,
      [interaction.id, proof.id, paid.toString(), id]);
      await audit(tx, actor.id, 'build_payment_submitted', id, { proofId: interaction.id, amount: paid.toString() });
    });
  } finally {
    uploading = false;
  }
  await syncBuildRequest(ctx, id);
  return 'Screenshot submitted. Aiden will confirm whether the payment arrived.';
}

export async function logBuildRequest(ctx, id, channel, paid) {
  const { db, actor } = ctx;
  return transaction(db, async (tx) => {
    const row = await getRequest(tx, id, channel, true);
    ensure(row.builder_id === actor.id, 'Only the builder who claimed this ticket can log the order.');
    ensure(!row.order_id, 'This order is already logged.');
    ensure(row.payment_state === 'confirmed', 'Aiden must confirm payment before you can log the order.');
    ensure(BigInt(row.payment_amount) === paid, 'Enter the amount Aiden confirmed for this ticket.');
    const result = await logOrderInTransaction(tx, ctx, { requestId: id, title: row.description.slice(0, 120), paid });
    await tx.query('UPDATE build_requests SET order_id = $1, revision = revision + 1, next_retry = now() WHERE id = $2',
      [result.order.id, id]);
    return result;
  });
}

export async function buildRequestInteraction(ctx, interaction) {
  ensure(ctx.config.buildOrderMemberRoleId, 'Build ordering is unavailable.');
  const [, action, id, proofId] = interaction.customId.split(':');
  if (action === 'request' && interaction.isModalSubmit()) return requestBuild(ctx, interaction);
  ensure(isId(id), 'Invalid ticket.');
  const { actor, db, config } = ctx;
  if (interaction.isModalSubmit()) {
    if (action === 'payment') return submitPayment(ctx, interaction, id);
    ensure(action === 'log', 'Unknown build form.');
    const paid = amount(interaction.fields.getTextInputValue('amount'), 'Payment amount', { positive: true });
    const { order, newRank } = await logBuildRequest(ctx, id, interaction.channelId, paid);
    await syncBuildRequest(ctx, id);
    const synced = newRank && await syncStaffRole(ctx, actor.id, 'builder');
    return 'Order logged. Your payout is **' + money(order.builder_payout) + '** at **' + order.rate + '%**.' +
      (newRank ? ' Promotion to **' + newRank + '** ' + (synced ? 'applied.' : 'is queued.') : '');
  }
  if (action === 'close') {
    requireBuildCloser(ctx);
    await getRequest(db, id, interaction.channelId);
    return { content: 'Closing deletes this ticket and its Discord messages.',
      components: [rowsOf(control('delete:' + id, 'Close and delete', ButtonStyle.Danger))] };
  }
  const result = await transaction(db, async (tx) => {
    const row = await getRequest(tx, id, interaction.channelId, true);
    if (action === 'claim') {
      ensure(rankOf(actor, config, 'builder') >= 0 && actor.id !== row.buyer_id, 'A builder other than the buyer must claim this ticket.');
      ensure(!row.builder_id, 'A builder has already claimed this ticket.');
      await tx.query('UPDATE build_requests SET builder_id = $1 WHERE id = $2', [actor.id, id]);
      await audit(tx, actor.id, 'build_request_claimed', id);
    } else if (action === 'delete') {
      requireBuildCloser(ctx);
      await tx.query('UPDATE build_requests SET closed_at = now() WHERE id = $1', [id]);
      await audit(tx, actor.id, 'build_request_closed', id);
    } else {
      ensure(action === 'yes' || action === 'no', 'Unknown build action.');
      ensure(actor.id === paymentApprover(ctx), 'Only Aiden can confirm or reject a payment.');
      ensure(isId(proofId) && row.proof_id === proofId && interaction.message.id === row.payment_message_id &&
        !row.order_id && (row.payment_state === 'pending' || (row.payment_state === 'confirmed' && action === 'no')),
      'This payment review is no longer active.');
      await tx.query('UPDATE build_requests SET payment_state = $1 WHERE id = $2', [action === 'yes' ? 'confirmed' : 'rejected', id]);
      await audit(tx, actor.id, action === 'yes' ? 'build_payment_confirmed' : 'build_payment_rejected',
        id, { proofId, amount: String(row.payment_amount) });
    }
    await tx.query('UPDATE build_requests SET revision = revision + 1, next_retry = now() WHERE id = $1', [id]);
    return row;
  });
  await syncBuildRequest(ctx, id);
  if (action === 'claim') return 'You claimed this build. Agree on the price with the buyer here.';
  if (action === 'delete') return 'Build ticket closed.';
  const update = action === 'yes' ? 'Aiden confirmed payment. The assigned builder can now log the order.'
    : 'Aiden could not confirm payment. Please submit a new payment screenshot.';
  if (action === 'no') {
    await interaction.message.edit({ components: [] }).catch(() => {});
    await interaction.channel.send({
      content: '<@' + result.buyer_id + '> ' + update, allowedMentions: { ...noMentions, users: [result.buyer_id] },
    }).catch(() => {});
  }
  return update;
}
