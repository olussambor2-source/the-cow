import { ChannelType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { DEFAULT_PRODUCTS, TRACKS } from './rules.js';

const string = (option, name, description, required = true, max = 120) =>
  option.setName(name).setDescription(description).setRequired(required).setMaxLength(max);
const integer = (option, name, description, min, max, required = false) =>
  option.setName(name).setDescription(description).setMinValue(min).setMaxValue(max).setRequired(required);
const member = (option, required = true) =>
  option.setName('member').setDescription('Discord member').setRequired(required);
const builder = (option) => option.setName('builder').setDescription('Filter by builder');
const track = (option) => string(option, 'team', 'Staff team').addChoices(...TRACKS);
const id = (option, description) => string(option, 'id', description, true, 20);
const page = (option) => integer(option, 'page', 'Page number', 1, 100000);
const reason = (option) => string(option, 'reason', 'Reason for this action', false, 300);

const payoutStatus = (option) => string(option, 'status', 'Filter the history', false)
  .addChoices({ name: 'All', value: 'all' }, { name: 'Pending', value: 'pending' }, { name: 'Paid', value: 'paid' });
const worker = (option) => option.setName('worker').setDescription('Discord worker').setRequired(true);
const price = (option, name) => string(option, name, 'In-game amount, e.g. 16m, 500k, or 1.2b', false, 40);
const textChannel = (option) => option.setName('channel').setDescription('Server text channel').addChannelTypes(ChannelType.GuildText);

const roots = [
  new SlashCommandBuilder().setName('apply').setDescription('Apply to join a staff team')
    .addStringOption(track)
    .addStringOption((option) => string(option, 'ign', 'Minecraft in-game name', true, 32))
    .addIntegerOption((option) => integer(option, 'age', 'Your age in years', 1, 120, true))
    .addStringOption((option) => string(option, 'timezone', 'Time zone, e.g. Europe/Paris or UTC+2', true, 60))
    .addStringOption((option) => string(option, 'availability', 'When you are usually available', true, 240))
    .addStringOption((option) => string(option, 'experience', 'Your relevant experience', true, 900))
    .addStringOption((option) => string(option, 'position', 'The position you are applying for'))
    .addStringOption((option) => string(option, 'motivation', 'Why you want to join', true, 900))
    .addStringOption((option) => string(option, 'previous-work', 'Portfolio links or examples of previous work', false, 900)),
  new SlashCommandBuilder().setName('staff').setDescription('Manage staff applications and ranks')
    .addSubcommand((sub) => sub.setName('applications').setDescription('List pending applications').addIntegerOption(page))
    .addSubcommand((sub) => sub.setName('application').setDescription('Read a staff application')
      .addStringOption((option) => id(option, 'Application ID')))
    .addSubcommand((sub) => sub.setName('approve').setDescription('Approve an applicant and assign their starting rank')
      .addStringOption((option) => id(option, 'Application ID')))
    .addSubcommand((sub) => sub.setName('reject').setDescription('Reject an application')
      .addStringOption((option) => id(option, 'Application ID')))
    .addSubcommand((sub) => sub.setName('close').setDescription('Close an application without a decision')
      .addStringOption((option) => id(option, 'Application ID')))
    .addSubcommand((sub) => sub.setName('promote').setDescription('Move a staff member up one rank')
      .addUserOption(member).addStringOption(track))
    .addSubcommand((sub) => sub.setName('demote').setDescription('Move a staff member down one rank')
      .addUserOption(member).addStringOption(track))
    .addSubcommand((sub) => sub.setName('baseline').setDescription('Import the current rank and past progress for existing staff')
      .addUserOption(member).addStringOption(track)
      .addIntegerOption((option) => integer(option, 'days', 'Days already served at the current rank', 0, 3650))
      .addIntegerOption((option) => integer(option, 'builds', 'Completed builds at the current builder rank', 0, 4))),
  new SlashCommandBuilder().setName('mod').setDescription('Use the moderation tools allowed by your rank')
    .addSubcommand((sub) => sub.setName('delete').setDescription('Delete a message sent by a user below your rank')
      .addStringOption((option) => string(option, 'message', 'Message link or ID in this channel')))
    .addSubcommand((sub) => sub.setName('role').setDescription('Assign or remove an approved minor role')
      .addUserOption(member)
      .addRoleOption((option) => option.setName('role').setDescription('Approved minor role').setRequired(true))
      .addBooleanOption((option) => option.setName('give').setDescription('Set false to remove the role'))
      .addStringOption(reason))
    .addSubcommand((sub) => sub.setName('timeout').setDescription('Apply a timeout within your rank’s limit')
      .addUserOption(member)
      .addIntegerOption((option) => integer(option, 'minutes', 'Duration in minutes, or zero to clear', 0, 10080, true))
      .addStringOption(reason))
    .addSubcommand((sub) => sub.setName('silence').setDescription('Mute a member in the server until reversed')
      .addUserOption(member).addStringOption(reason))
    .addSubcommand((sub) => sub.setName('unsilence').setDescription('Reverse a server mute')
      .addUserOption(member).addStringOption(reason))
    .addSubcommand((sub) => sub.setName('blacklist').setDescription('Permanently ban a user from the server')
      .addUserOption(member).addStringOption(reason))
    .addSubcommand((sub) => sub.setName('unblacklist').setDescription('Reverse a permanent server ban')
      .addStringOption((option) => string(option, 'user-id', 'Discord ID of the banned user', true, 20))
      .addStringOption(reason)),
  new SlashCommandBuilder().setName('order').setDescription('Manage build quotes')
    .addSubcommand((sub) => sub.setName('quote').setDescription('Save a build quote and its estimated expenses')
      .addStringOption((option) => string(option, 'build', 'Name of the build'))
      .addStringOption((option) => string(option, 'quote', 'Quoted buyer payment, e.g. 100M', true, 40))
      .addStringOption((option) => string(option, 'estimated-expenses', 'Estimated expenses, e.g. 2M', false, 40)))
    .addSubcommand((sub) => sub.setName('cancel').setDescription('Cancel an open build quote')
      .addStringOption((option) => id(option, 'Quote ID'))),
  new SlashCommandBuilder().setName('logorder').setDescription('Record a completed build and calculate the builder’s payout')
    .addStringOption((option) => string(option, 'paid', 'Amount the buyer paid, e.g. 100M', true, 40))
    .addStringOption((option) => string(option, 'quote-id', 'Link a quote to this order if you have one', false, 20))
    .addStringOption((option) => string(option, 'build', 'Name of the build if logging without a quote', false))
    .addStringOption((option) => string(option, 'expenses', 'Actual expenses, e.g. 2M', false, 40)),
  new SlashCommandBuilder().setName('view').setDescription('View build finances')
    .addSubcommand((sub) => sub.setName('payout').setDescription('Show payout balances and profit or loss')
      .addUserOption(builder)
      .addStringOption((option) => string(option, 'status', 'Filter the order list', false)
        .addChoices({ name: 'All', value: 'all' }, { name: 'Unpaid', value: 'unpaid' }, { name: 'Paid', value: 'paid' }))
      .addIntegerOption(page)),
  new SlashCommandBuilder().setName('payout').setDescription('Manage and review worker payments')
    .addSubcommand((sub) => sub.setName('mine').setDescription('See your private payout totals and history')
      .addStringOption(payoutStatus).addIntegerOption(page))
    .addSubcommand((sub) => sub.setName('view').setDescription('See a worker’s payout totals and history')
      .addUserOption(worker).addStringOption(payoutStatus).addIntegerOption(page))
    .addSubcommand((sub) => sub.setName('add').setDescription('Add a pending payout for a worker')
      .addUserOption(worker)
      .addStringOption((option) => string(option, 'amount', 'Payout amount, e.g. 100M', true, 40))
      .addStringOption((option) => string(option, 'description', 'What this payment is for', true, 200)))
    .addSubcommand((sub) => sub.setName('edit').setDescription('Edit a pending worker or build payout')
      .addStringOption((option) => id(option, 'Payout or build order ID'))
      .addStringOption((option) => string(option, 'amount', 'New payout amount', false, 40))
      .addStringOption((option) => string(option, 'description', 'New description for a manual payout', false, 200)))
    .addSubcommand((sub) => sub.setName('record').setDescription('Mark a payout paid after sending it')
      .addStringOption((option) => string(option, 'order-id', 'Payout or completed order ID', true, 20)))
    .addSubcommand((sub) => sub.setName('setup').setDescription('Choose or create the dedicated payout channel')
      .addChannelOption(textChannel)),
  new SlashCommandBuilder().setName('giveaway').setDescription('Run giveaways and record payout proof')
    .addSubcommand((sub) => sub.setName('start').setDescription('Start a giveaway with a button to enter')
      .addStringOption((option) => string(option, 'prize', 'What the winner receives'))
      .addIntegerOption((option) => integer(option, 'minutes', 'Minutes until the draw', 1, 43200, true))
      .addChannelOption((option) => option.setName('channel').setDescription('Public giveaway text channel').addChannelTypes(ChannelType.GuildText)))
    .addSubcommand((sub) => sub.setName('end').setDescription('Close entries and draw a winner early')
      .addStringOption((option) => id(option, 'Giveaway ID')))
    .addSubcommand((sub) => sub.setName('proof').setDescription('Upload proof of payment in the private giveaway ticket')
      .addAttachmentOption((option) => option.setName('receipt').setDescription('Screenshot or receipt to send to the winner').setRequired(true))),
];

export function commands(products = DEFAULT_PRODUCTS) {
  const product = (option) => string(option, 'item', 'Product to update', true, 30)
    .addChoices(...Object.entries(products).map(([value, name]) => ({ name, value })));
  const setprice = new SlashCommandBuilder().setName('setprice').setDescription('Update either price for a product')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(product)
    .addStringOption((option) => price(option, 'buy'))
    .addStringOption((option) => price(option, 'sell'));
  const pricead = new SlashCommandBuilder().setName('pricead').setDescription('Post or link a product advertisement')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sub) => sub.setName('post').setDescription('Post and link the first advertisement for a product')
      .addStringOption(product)
      .addChannelOption(textChannel))
    .addSubcommand((sub) => sub.setName('bind').setDescription('Link an existing advertisement sent by The Cow')
      .addStringOption(product)
      .addStringOption((option) => string(option, 'message', 'Existing message link or message ID'))
      .addChannelOption(textChannel)
      .addStringOption((option) => string(option, 'image', 'Filename of the old ad if the message has several images', false)));
  return [...roots, setprice, pricead].map((command) => command.toJSON());
}
