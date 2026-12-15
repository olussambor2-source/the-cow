import { ChannelType, Client, Events, GatewayIntentBits, MessageFlags, Options, Partials } from 'discord.js';
import { apply, applicationButton, applicationStaffCommand, isApplicationStaffCommand, runApplicationTickets } from './applications.js';
import { buildRequestInteraction, runBuildRequests, setupBuildRequests, showBuildModal } from './build-requests.js';
import { commands } from './commands.js';
import { loadConfig, verifyGuild } from './config.js';
import { connect, migrate } from './database.js';
import { acknowledgeGiveawayProof, enterGiveaway, giveawayCommand, runGiveaways } from './giveaways.js';
import { modCommand } from './moderation.js';
import { runBuilderNotices, viewPayoutCommand } from './orders.js';
import { payoutCommand } from './payouts.js';
import { priceAdCommand, runPriceAds, setPrice } from './products.js';
import { applicationReply, recruitmentButton, recruitmentStaffCommand, setupApplicationReview, welcomePanel } from './recruitment.js';
import { tradeButton, runTradeTickets } from './trades.js';
import { UserError } from './rules.js';
import { runRoleSync, staff } from './staff.js';

const handlers = {
  apply: (ctx, interaction) => interaction.options.getString('team') ? apply(ctx, interaction) : welcomePanel(undefined, ctx.config),
  staff: (ctx, interaction) => {
    const sub = interaction.options.getSubcommand();
    if (sub === 'application-panel' || sub === 'review-setup') return recruitmentStaffCommand(ctx, interaction);
    return isApplicationStaffCommand(sub) ? applicationStaffCommand(ctx, interaction) : staff(ctx, interaction);
  },
  mod: modCommand,
  view: viewPayoutCommand,
  payout: payoutCommand,
  giveaway: giveawayCommand,
  setprice: setPrice,
  pricead: priceAdCommand,
};
const buttons = { app: applicationButton, trade: tradeButton, recruit: recruitmentButton,
  gwproof: acknowledgeGiveawayProof, build: buildRequestInteraction };
const allowedMentions = { parse: [] };

async function main() {
  const config = loadConfig();
  const db = await connect(config);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
    allowedMentions,
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 20,
      GuildMemberManager: { maxSize: 100, keepOverLimit: (member) => member.id === member.client.user?.id },
    }),
    rest: { timeout: 15000, retries: 2 },
  });
  let timer;
  let currentTick;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    await currentTick;
    client.destroy();
    await db.end();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  client.on(Events.Error, (error) => console.warn('Discord client error', error.code ?? error.name));
  db.on?.('error', (error) => console.warn('PostgreSQL connection error', error.code ?? error.name));

  try {
    await migrate(db, config.guildId);
    const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
    await client.login(config.token);
    await ready;
    const guild = await client.guilds.fetch(config.guildId);
    await verifyGuild(guild, config, ChannelType.GuildCategory);
    const context = { client, guild, db, config };
    client.on(Events.MessageCreate, (message) => {
      if (!closing && message.channel.type === ChannelType.DM && !message.author.bot) {
        void applicationReply(context, message);
      }
    });
    client.on(Events.InteractionCreate, async (interaction) => {
      if (closing || interaction.guildId !== config.guildId) return;
      const isEntry = interaction.isButton() && interaction.customId.startsWith('gw:');
      const button = interaction.isButton() ? interaction.customId.split(':', 1)[0] : null;
      const buildModal = interaction.isModalSubmit() && interaction.customId.startsWith('build:');
      const buttonHandler = buildModal ? buildRequestInteraction : (Object.hasOwn(buttons, button) ? buttons[button] : null);
      if (!isEntry && !buttonHandler && (!interaction.isChatInputCommand() || !Object.hasOwn(handlers, interaction.commandName))) return;
      const updateReview = button === 'recruit' && /^recruit:(accept|deny|close|interview|next):/.test(interaction.customId);
      try {
        if (button === 'build' && config.buildOrderMemberRoleId && await showBuildModal(interaction)) return;
        if (updateReview) await interaction.deferUpdate();
        else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        let content;
        if (isEntry) {
          const entered = await enterGiveaway(db, interaction.customId.slice(3), interaction.user.id);
          content = entered ? 'You’re entered. Good luck!' : 'You’re already entered.';
        } else {
          const actor = await guild.members.fetch({ user: interaction.user.id, force: true });
          const handler = buttonHandler ?? handlers[interaction.commandName];
          content = await handler({ ...context, actor }, interaction);
        }
        await interaction.editReply({ ...(typeof content === 'string' ? { content } : content), allowedMentions });
      } catch (error) {
        const expected = error instanceof UserError;
        if (!expected) {
          console.warn('Discord interaction failed', { command: interaction.commandName ?? button,
            code: error.code ?? error.name, id: interaction.id });
        }
        const content = expected ? error.message
          : 'The Cow could not finish that action. Check the target, bot permissions, and deployment logs.';
        if (interaction.deferred && updateReview) {
          await interaction.followUp({ content, allowedMentions, flags: MessageFlags.Ephemeral }).catch(() => {});
        } else if (interaction.deferred) await interaction.editReply({ content, allowedMentions }).catch(() => {});
      }
    });
    const registered = commands(config.products);
    await guild.commands.set(registered);
    try {
      const reviewChannelId = await setupApplicationReview(context);
      if (reviewChannelId) console.log('Staff application review panel is ready.');
    } catch (error) {
      console.warn('Staff review setup needs attention. Use /staff review-setup after checking channel permissions.',
        { code: error.code ?? error.name });
    }
    try {
      if (await setupBuildRequests(context)) console.log('Build order panel is ready.');
    } catch (error) {
      console.warn('Build order panel setup needs attention.', { code: error.code ?? error.name });
    }

    function tick() {
      if (currentTick || closing || !client.isReady()) return;
      const work = [
        ['giveaways', runGiveaways(context)],
        ['staff role changes', runRoleSync(context)],
        ['builder reminders', runBuilderNotices(context)],
        ['application tickets', runApplicationTickets(context)],
        ['trade tickets', runTradeTickets(context)],
        ['product advertisements', runPriceAds(context)],
        ['build request tickets', runBuildRequests(context)],
      ];
      currentTick = Promise.allSettled(work.map(([, result]) => result)).then((results) => {
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            console.warn('Background job will retry', { work: work[index][0], code: result.reason.code ?? result.reason.name });
          }
        });
      }).finally(() => { currentTick = null; });
    }
    tick();
    timer = setInterval(tick, 15000);
    console.log(`The Cow is ready in ${guild.name}. Registered ${registered.length} slash commands.`);
  } catch (error) {
    await shutdown();
    throw error;
  }
}

main().catch((error) => {
  // Connection failures may include credentials in unexpected detail fields.
  const safeMessage = error.code ? String(error.code) : error.message?.replace(/postgres(?:ql)?:\/\/[^\s]+/g, '[database URL]');
  console.error('The Cow failed to start:', safeMessage ?? error.name);
  process.exitCode = 1;
});
