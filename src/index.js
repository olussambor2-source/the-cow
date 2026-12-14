import { ChannelType, Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { commands } from './commands.js';
import { loadConfig, verifyGuild } from './config.js';
import { connect, migrate } from './database.js';
import { enterGiveaway, giveawayCommand, runGiveaways } from './giveaways.js';
import { modCommand } from './moderation.js';
import { logOrderCommand, orderCommand, payoutCommand, runBuilderNotices, viewPayoutCommand } from './orders.js';
import { UserError } from './rules.js';
import { apply, runRoleSync, staff } from './staff.js';

const handlers = {
  apply, staff, mod: modCommand, order: orderCommand, logorder: logOrderCommand,
  view: viewPayoutCommand, payout: payoutCommand, giveaway: giveawayCommand,
};
const allowedMentions = { parse: [] };

async function main() {
  const config = loadConfig();
  const db = connect(config.databaseUrl);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    allowedMentions,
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
  db.on('error', (error) => console.warn('PostgreSQL connection error', error.code ?? error.name));

  try {
    await migrate(db, config.guildId);
    const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
    await client.login(config.token);
    await ready;
    const guild = await client.guilds.fetch(config.guildId);
    await verifyGuild(guild, config, ChannelType.GuildCategory);
    const context = { client, guild, db, config };
    client.on(Events.InteractionCreate, async (interaction) => {
      if (closing || interaction.guildId !== config.guildId) return;
      const isEntry = interaction.isButton() && interaction.customId.startsWith('gw:');
      if (!isEntry && (!interaction.isChatInputCommand() || !Object.hasOwn(handlers, interaction.commandName))) return;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        let content;
        if (isEntry) {
          const entered = await enterGiveaway(db, interaction.customId.slice(3), interaction.user.id);
          content = entered ? 'You’re entered. Good luck!' : 'You’re already entered.';
        } else {
          const actor = await guild.members.fetch({ user: interaction.user.id, force: true });
          content = await handlers[interaction.commandName]({ ...context, actor }, interaction);
        }
        await interaction.editReply({ content, allowedMentions });
      } catch (error) {
        const expected = error instanceof UserError;
        if (!expected) {
          console.warn('Discord interaction failed', { command: interaction.commandName ?? 'giveaway entry',
            code: error.code ?? error.name, id: interaction.id });
        }
        const content = expected ? error.message
          : 'The Cow could not finish that action. Check the target, bot permissions, and deployment logs.';
        if (interaction.deferred) await interaction.editReply({ content, allowedMentions }).catch(() => {});
      }
    });
    await guild.commands.set(commands());

    function tick() {
      if (currentTick || closing || !client.isReady()) return;
      const work = [
        ['giveaways', runGiveaways(context)],
        ['staff role changes', runRoleSync(context)],
        ['builder reminders', runBuilderNotices(context)],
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
    console.log(`The Cow is ready in ${guild.name}. Registered ${commands().length} slash commands.`);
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
