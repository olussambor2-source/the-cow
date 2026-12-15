import { createHash } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, escapeMarkdown } from 'discord.js';
import { audit, one, transaction } from './database.js';
import { amount, ensure, isId, money } from './rules.js';

let rendering = false;
let binding = false;

export function requirePriceAdmin(ctx) {
  ensure(ctx.actor.id === ctx.guild.ownerId || ctx.actor.permissions?.has(PermissionFlagsBits.Administrator),
    'Only Discord administrators can manage product prices.');
}

export function priceText(value) {
  const units = BigInt(value);
  for (const [label, divisor] of [['t', 1000000000000n], ['b', 1000000000n], ['m', 1000000n], ['k', 1000n]]) {
    if (units < divisor) continue;
    const remainder = units % divisor;
    if (!remainder) return String(units / divisor) + label;
    const decimals = (remainder * 1000n) / divisor;
    if (remainder * 1000n === decimals * divisor) {
      return String(units / divisor) + '.' + String(decimals).padStart(3, '0').replace(/0+$/, '') + label;
    }
    break;
  }
  return money(units);
}

export async function savePrices(db, item, { buy, sell }, actorId) {
  ensure(buy !== null || sell !== null, 'Enter a buy price, a sell price, or both.');
  ensure((buy === null || buy >= 0n) && (sell === null || sell >= 0n), 'Prices must be zero or more.');
  return transaction(db, async (tx) => {
    const row = await one(tx, `INSERT INTO product_prices (item_key, buy_price, sell_price, revision)
      VALUES ($1, $2, $3, 1)
      ON CONFLICT (item_key) DO UPDATE SET
        buy_price = COALESCE(EXCLUDED.buy_price, product_prices.buy_price),
        sell_price = COALESCE(EXCLUDED.sell_price, product_prices.sell_price),
        revision = product_prices.revision + 1, next_retry = now()
      WHERE product_prices.buy_price IS DISTINCT FROM COALESCE(EXCLUDED.buy_price, product_prices.buy_price)
         OR product_prices.sell_price IS DISTINCT FROM COALESCE(EXCLUDED.sell_price, product_prices.sell_price)
      RETURNING *`, [item, buy?.toString() ?? null, sell?.toString() ?? null]);
    if (!row) return one(tx, 'SELECT * FROM product_prices WHERE item_key = $1', [item]);
    await audit(tx, actorId, 'product_price_updated', item,
      { buy: buy?.toString() ?? null, sell: sell?.toString() ?? null, revision: row.revision });
    return row;
  });
}

function formattedAd(row, name) {
  const key = row.item_key + ':' + row.revision;
  return {
    content: '# ' + escapeMarkdown(name) + '\n' +
      'Selling one to us? **We pay ' + priceText(row.buy_price) + '** each.\n' +
      'Buying one from us? **You pay ' + priceText(row.sell_price) + '** each.\n\n' +
      'Choose **Buy** or **Sell** to open a private ticket.',
    embeds: [],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('trade:buy:' + key).setLabel('Buy').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('trade:sell:' + key).setLabel('Sell').setStyle(ButtonStyle.Primary),
    )],
    allowedMentions: { parse: [] },
  };
}

async function fetchAd(ctx, channelId, messageId) {
  const channel = await ctx.guild.channels.fetch(channelId);
  ensure(channel?.isTextBased() && channel.messages, 'Choose a text channel that contains the advertisement.');
  const message = await channel.messages.fetch({ message: messageId, force: true }).catch((error) => {
    if (error.code === 10008 || error.code === 50001) {
      ensure(false, 'The Cow cannot find or access this advertisement message.');
    }
    throw error;
  });
  ensure(message.author.id === ctx.client.user.id && !message.webhookId,
    'Discord only lets The Cow edit its own posts. Use /pricead post to publish a new ad from The Cow.');
  return message;
}

export async function syncAdvertisement(ctx, item) {
  if (rendering || binding) return false;
  rendering = true;
  try {
    const row = await one(ctx.db, 'SELECT * FROM product_prices WHERE item_key = $1', [item]);
    if (!row?.message_id || row.buy_price === null || row.sell_price === null) return false;
    if (row.display_revision >= row.revision) return true;
    const name = ctx.config.products[item];
    if (!name) return false;
    const message = await fetchAd(ctx, row.channel_id, row.message_id);
    const attachments = [...message.attachments.values()]
      .filter((attachment) => attachment.id !== row.legacy_image_id)
      .map(({ id }) => ({ id }));
    await message.edit({ ...formattedAd(row, name), attachments });
    const updated = await ctx.db.query(`UPDATE product_prices SET display_revision = $1, display_buy = $2, display_sell = $3
      WHERE item_key = $4 AND channel_id = $5 AND message_id = $6 AND display_revision < $1`,
    [row.revision, row.buy_price, row.sell_price, item, row.channel_id, row.message_id]);
    return Boolean(updated.rowCount);
  } catch (error) {
    await ctx.db.query("UPDATE product_prices SET next_retry = now() + interval '2 minutes' WHERE item_key = $1", [item]);
    console.warn('Product advertisement sync will retry', { item, code: error.code ?? error.name });
    return false;
  } finally {
    rendering = false;
  }
}

export async function runPriceAds(ctx) {
  if (rendering) return;
  const { rows } = await ctx.db.query(`SELECT item_key FROM product_prices
    WHERE message_id IS NOT NULL AND revision > display_revision
      AND buy_price IS NOT NULL AND sell_price IS NOT NULL AND next_retry <= now()
      AND item_key = ANY($1::text[]) ORDER BY next_retry, item_key LIMIT 3`, [Object.keys(ctx.config.products)]);
  for (const { item_key } of rows) await syncAdvertisement(ctx, item_key);
}

export async function setPrice(ctx, interaction) {
  requirePriceAdmin(ctx);
  const item = interaction.options.getString('item', true);
  ensure(Object.hasOwn(ctx.config.products, item), 'Choose a configured product.');
  const read = (key) => {
    const input = interaction.options.getString(key);
    return input === null ? null : amount(input, key + ' price');
  };
  const row = await savePrices(ctx.db, item, { buy: read('buy'), sell: read('sell') }, ctx.actor.id);
  if (row.buy_price === null || row.sell_price === null) return 'Price saved. Set the other price to activate the advertisement.';
  if (!row.message_id) return 'Prices saved. Use /pricead post to publish the first advertisement.';
  const displayed = await syncAdvertisement(ctx, item);
  return displayed ? 'Prices saved and the existing advertisement updated.'
    : 'Prices saved. The Cow will retry updating the existing advertisement.';
}

export async function priceAdCommand(ctx, interaction) {
  if (interaction.options.getSubcommand() === 'post') return postAdvertisement(ctx, interaction);
  return bindAdvertisement(ctx, interaction);
}

async function postAdvertisement(ctx, interaction) {
  requirePriceAdmin(ctx);
  const { options } = interaction;
  const item = options.getString('item', true);
  ensure(Object.hasOwn(ctx.config.products, item), 'Choose a configured product.');
  ensure(!binding && !rendering, 'Another advertisement update is in progress. Try again shortly.');
  binding = true;
  try {
    const row = await one(ctx.db, 'SELECT * FROM product_prices WHERE item_key = $1', [item]);
    if (row?.message_id) {
      return 'This product already has an advertisement. Use /setprice to edit it.\n' +
        'https://discord.com/channels/' + ctx.guild.id + '/' + row.channel_id + '/' + row.message_id;
    }
    ensure(row && row.buy_price !== null && row.sell_price !== null,
      'Use /setprice to set both prices before posting the advertisement.');
    const channelId = options.getChannel('channel')?.id ?? interaction.channelId;
    const channel = await ctx.guild.channels.fetch(channelId);
    ensure(channel?.type === ChannelType.GuildText, 'Choose a server text channel for the advertisement.');
    const payload = formattedAd(row, ctx.config.products[item]);
    const nonce = createHash('sha256').update('cow-product-ad:' + ctx.guild.id + ':' + channelId + ':' + item)
      .digest('hex').slice(0, 24);
    // Recover a post Discord accepted if the previous attempt stopped before saving its ID.
    const recent = await channel.messages.fetch({ limit: 25, cache: false });
    const buttonPrefix = 'trade:buy:' + item + ':';
    const existing = recent.find((message) => message.author.id === ctx.client.user.id && !message.webhookId &&
      message.components.some((actionRow) => actionRow.components.some(({ customId }) => customId?.startsWith(buttonPrefix))));
    const message = existing ? await existing.edit(payload) : await channel.send({ ...payload, nonce, enforceNonce: true });
    await transaction(ctx.db, async (tx) => {
      await tx.query(`UPDATE product_prices SET channel_id = $1, message_id = $2,
        display_revision = $3, display_buy = $4, display_sell = $5
        WHERE item_key = $6`, [channelId, message.id, row.revision, row.buy_price, row.sell_price, item]);
      await audit(tx, ctx.actor.id, 'product_ad_posted', item, { channelId, messageId: message.id });
    });
    return 'Advertisement posted and linked.\n' +
      'https://discord.com/channels/' + ctx.guild.id + '/' + channelId + '/' + message.id;
  } catch (error) {
    if (error.code === 50001 || error.code === 50013) {
      ensure(false, 'The Cow needs View Channel, Read Message History and Send Messages in the advertisement channel.');
    }
    throw error;
  } finally {
    binding = false;
  }
}

export async function bindAdvertisement(ctx, interaction) {
  requirePriceAdmin(ctx);
  const { options } = interaction;
  const item = options.getString('item', true);
  ensure(Object.hasOwn(ctx.config.products, item), 'Choose a configured product.');
  const reference = options.getString('message', true).trim();
  const link = /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/.exec(reference);
  const chosen = options.getChannel('channel');
  const channelId = link?.[2] ?? chosen?.id ?? interaction.channelId;
  const messageId = link?.[3] ?? reference;
  ensure((!link || link[1] === ctx.guild.id) && isId(channelId) && isId(messageId),
    'Enter an advertisement message link from this server or a valid message ID.');
  const message = await fetchAd(ctx, channelId, messageId);
  const imageName = options.getString('image');
  const images = [...message.attachments.values()].filter((entry) => entry.contentType?.startsWith('image/') || entry.width);
  ensure(imageName || images.length <= 1, 'Enter the filename of the old ad if the message contains multiple images.');
  const image = imageName ? images.find(({ name }) => name === imageName) : images[0];
  ensure(!imageName || image, 'The selected image attachment was not found.');

  ensure(!binding && !rendering, 'Another advertisement update is in progress. Try again shortly.');
  let row;
  binding = true;
  try {
    row = await transaction(ctx.db, async (tx) => {
      const saved = await one(tx, `INSERT INTO product_prices (item_key, channel_id, message_id, legacy_image_id, revision)
        VALUES ($1, $2, $3, $4, 1)
        ON CONFLICT (item_key) DO UPDATE SET channel_id = EXCLUDED.channel_id, message_id = EXCLUDED.message_id,
          legacy_image_id = EXCLUDED.legacy_image_id, revision = product_prices.revision + 1,
          display_revision = 0, display_buy = NULL, display_sell = NULL, next_retry = now()
          RETURNING *`, [item, channelId, messageId, image?.id ?? null]);
      await audit(tx, ctx.actor.id, 'product_ad_bound', item, { channelId, messageId });
      return saved;
    });
  } catch (error) {
    if (error.code === '23505') ensure(false, 'An advertisement message can only be linked to one product.');
    throw error;
  } finally {
    binding = false;
  }
  if (row.buy_price === null || row.sell_price === null) return 'Advertisement linked. Use /setprice to enter the buy and sell prices.';
  const displayed = await syncAdvertisement(ctx, item);
  return displayed ? 'The existing advertisement was updated with Buy and Sell buttons.'
    : 'Advertisement linked. The Cow will retry updating the message.';
}
