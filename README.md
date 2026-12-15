# The Cow

The Cow is a Discord bot for Aiden Moo’s building server. It handles builder ranks, private staff applications, worker payouts, moderation, giveaway claims, and product trade tickets.

The bot runs on Node.js 24. It can save records in a persistent directory using embedded PostgreSQL or connect to a PostgreSQL service. The database holds orders, payouts, giveaway winners, and due reminders so the bot can resume after a restart. Run one instance for one Discord server.

## Set up Discord

1. Have Aiden or the person who will maintain the bot create an app called **The Cow** in the [Discord Developer Portal](https://discord.com/developers/applications). On the **Bot** page, generate the bot token and save it in a password manager or a deployment secret. Keep it out of GitHub.
2. On the app’s **Installation** page use **Guild Install** with the `bot` and `applications.commands` scopes. Select **View Channels**, **Send Messages**, **Read Message History**, **Embed Links**, **Attach Files**, **Use Application Commands**, **Manage Channels**, **Manage Roles**, **Manage Messages**, **Moderate Members**, and **Ban Members**. Install it in a test server first. Keep the **Interactions Endpoint URL** empty. The Cow uses the Guilds and Direct Messages Gateway intents. Applicants must allow DMs from the bot.
3. Create or identify the Discord roles for each builder and management rank, plus Manager, Muted, and any minor roles such as Scammer and Booster. Move The Cow’s bot role above the roles it will assign and the members it will moderate. Put each ladder in the order shown below. The bot uses the actual Discord server owner for Owner access. Enable **Use Application Commands** for your member role in the channels where members should run the bot.
4. Keep staff ladder, builder, mute, and minor roles free of native moderation and admin permissions. This lets The Cow enforce rank limits for its commands. Review any native permissions granted through other roles as well. A Booster role on the minor-role list must be a regular role you created.
5. For **Muted**, deny text posting, thread posting, and speaking in the appropriate category or channel permissions, and sync related channels to their categories. Review any individual or role-specific overrides that grant those permissions. An indefinite mute lasts until `/mod unsilence`. Members can still use their Discord DMs.
6. Create a category for private giveaway tickets, allow the bot to manage channels and permission overrides there, and leave category space for new tickets. The bot creates explicit access for the host and winner. Discord’s Owner and Administrator access still applies.
7. In Discord, turn on **Developer Mode** and right-click the server, roles, and ticket category to copy their IDs. Start with [config.example.json](config.example.json) and fill in the IDs. Delete unused entries from `minorRoles`. Leave `payoutRecipientId` empty to DM the server owner. Set it to Aiden’s Discord user ID if he should receive builder payout reminders on the test or live server.

[Discord bot setup](https://docs.discord.com/developers/quick-start/getting-started) · [Discord role hierarchy](https://support.discord.com/hc/en-us/articles/214836687-Discord-Roles-and-Permissions)

## Run locally

Install Node.js 24 and have access to PostgreSQL. You can use Docker to start a local database with the settings from `.env.example`.

```sh
cp .env.example .env
cp config.example.json config.json
docker compose up -d database
npm ci
npm test
npm start
```

Fill in `.env` and `config.json` before running `npm start`. If you already have PostgreSQL, set `DATABASE_URL` to an empty database you can create tables in and skip the Docker command. The first start creates the tables and registers slash commands on the configured Discord server. Keep local credentials in `.env`.

## Deploy on Wispbyte

1. Create a free server on Wispbyte, select Node.js 24, and use one instance of the bot. Wispbyte requires a client-panel visit at least once every 14 days to keep a free server running.
2. Upload and extract the repo’s source files into the server file manager. The folder the bot runs from needs `package.json`, `package-lock.json`, and `src/`. Keep that directory when applying updates.
3. Before the first start on Wispbyte, initialize an empty database from your local repo so the host can open it within its memory limit. Run `npm ci`, then run the command below while the local `data/` path is empty. Upload and extract the initialized `data/` directory on Wispbyte. Keep an existing production database in place when updating the bot.

   ```sh
   node --input-type=module -e "import { connect } from './src/database.js'; const db = await connect({ dataDir: './data' }); await db.end()"
   ```

4. In **Startup**, set the command to `npm ci --omit=dev && exec node --max-old-space-size=96 --liftoff-only --wasm-num-compilation-tasks=1 --no-wasm-dynamic-tiering --env-file-if-exists=.env src/index.js`. Set the runtime variables below and start the bot. Uploading config.json through the file manager also works in place of `COW_CONFIG`.

   | Variable | Value |
   | --- | --- |
   | `DISCORD_TOKEN` | Bot token from Discord |
   | `COW_DATA_DIR` | `./data` |
   | `COW_CONFIG` | Contents of the filled-in JSON config, when using a runtime variable |

5. Confirm the console says **The Cow is ready** in the correct Discord server. Keep `data/` on the persistent server disk. To back up the directory, stop the bot, archive and download `data/`, and start the bot again. Keep the backup private because it contains server records.

[Wispbyte setup](https://wispbyte.com/kb/getting-started) · [Wispbyte startup settings](https://wispbyte.com/kb/startup-settings)

## Deploy on Northflank

1. In Northflank, choose **Developer Sandbox** and use a project on Northflank Cloud.
2. Under Git integrations, link GitHub and grant access to this private repo. Create a **Combined Service** pointing to the `main` branch. Choose **Dockerfile** from the repo root, set one instance, and leave the public ports empty.
3. Add a private PostgreSQL database to the same project. Copy its internal connection URI into the service’s runtime variables under `DATABASE_URL`, or link its PostgreSQL URI secret with the alias `DATABASE_URL`.
4. Add the other runtime secrets below. Use the config for the server where you’re deploying.

   | Variable | Value |
   | --- | --- |
   | `DISCORD_TOKEN` | Bot token from Discord |
   | `DATABASE_URL` | Internal PostgreSQL URI |
   | `COW_CONFIG` | Entire contents of the filled-in JSON config |

5. Deploy and look for **The Cow is ready** in the logs. Try a small giveaway with a second member before using it live. Confirm the host can receive DMs, the winner can see the ticket, proof arrives, and the ticket is deleted after delivery.
6. Deploy the production instance against Aiden’s server and its own database. If you also test the same Discord app elsewhere, keep the test process and database separate. Back up the production PostgreSQL database to preserve payout records.

[Northflank deployment guide](https://northflank.com/docs/v1/application/getting-started/build-and-deploy-your-code) · [Northflank PostgreSQL setup](https://northflank.com/docs/v1/application/databases-and-persistence/deploy-databases-on-northflank/deploy-postgresql-on-northflank)

## Build orders and payouts

1. Members click **Order** in `#order` and enter an in-game budget and a description. The Cow opens a ticket where the buyer can attach a schematic and discuss the price.
2. The Cow mentions the builder roles in the ticket. One builder clicks **Claim Build**. Other builders can read, react, and discuss the order. The ticket explains that the assigned builder decides who may help or take over.
3. The buyer clicks **Submit Payment**, enters the amount paid to Aiden, and uploads a screenshot. Only Aiden’s configured account can confirm receipt or ask for another screenshot. The confirmed amount unlocks **Log Order** for the assigned builder.
4. The builder enters the confirmed amount to log the order. The Cow creates an unpaid payout at the builder’s current rank. The Owner and the configured closing role can close and delete the channel. The order and payout history are kept.

| Command | Use |
| --- | --- |
| `/view payout` | View open quote estimates, actual profit and loss, payouts, and orders. Owner and Manager can filter by builder or payment status. |
| `/payout setup [channel]` | Owner or Manager selects a text channel or creates the dedicated payout channel. |
| `/payout mine [status] [page]` | Workers see their own pending and completed payouts, total earnings received, and history in a private response. |
| `/payout view worker [status] [page]` | Owner or Manager opens a worker’s private payout ledger. |
| `/payout add worker amount description` | Owner or Manager adds a pending manual payout for any worker. |
| `/payout edit id [amount] [description]` | Owner or Manager edits an unpaid payout. Build order payouts accept an amount adjustment and retain the original rate and calculated cut. |
| `/payout record order-id` | Owner or Manager marks either a build order payout or a manual payout paid after sending the money. |

Amounts support whole units and suffixes such as `100M` and `2.5B`. The Cow rounds the builder's cut down to the nearest whole unit. Profit is buyer payment minus builder payout. Paid status tracks whether the worker received their payout. Aiden receives one daily DM while payouts are outstanding. Keep DMs from the server enabled on that account. The dedicated channel uses normal Discord visibility, and each response is visible only to the person who ran the command. Paid entries are locked. The audit table records additions, changes, and payment confirmations.

| Builder rank | Rate | Automatic promotion for a new Test Builder |
| --- | ---: | --- |
| Test Builder | 75% | First five completed builds |
| Trial Builder | 80% | From the sixth build |
| Builder | 85% | From the eleventh build |
| Sr. Builder | 90% | From the sixteenth build |

Builds 5, 10, and 15 pay at the previous rank before triggering the promotion. A manual rank change starts a fresh count of five builds at that rank. For an existing builder, the Owner or Manager can import up to four builds of progress at their current rank using `/staff baseline`.

## Staff and moderation

1. The Owner or Manager runs `/staff application-panel` in the public applications channel. The optional `channel` and `welcome` fields select a destination and customize the welcome text. Members can also run `/apply` to open a private copy of the role picker.
2. Applicants choose **Apply for Builder** or **Apply for Helper**, then answer one question at a time in DMs. Both teams answer questions about their IGN, age, timezone, availability, vouches, experience, motivation, and how a moss farm works. Builders share previous work and Helpers answer a moderation scenario. Answers are saved as they go. Clicking the same role button resumes a draft. Typing `cancel application` in DMs discards the draft.
3. The Cow creates a private `#staff-review` channel on startup. If setup needs repair, an application reviewer can run `/staff review-setup`. Click **Review applications** to open the pending queue. **Next pending** cycles through applications. **Open interview** creates a private ticket for discussion with the applicant. **Accept** assigns Test Builder or Trial Helper. **Reject** sends the applicant a DM and reports if Discord blocked it. **Close application** clears a test or withdrawn submission without sending a rejection. Each action moves to the next pending application or shows “No more staff apps.”
4. The Owner and the configured Developer role can review their own applications and applications from any staff rank. Managers follow the staff hierarchy. Reviewers can use `/staff applications`, `/staff application`, `/staff approve`, `/staff reject`, and `/staff close`. Interview channels are deleted when the application is decided or closed. The Cow keeps the application answers and decision history. Discord administrators retain native access to private channels.

Manual promotions and demotions move one rank at a time. Manager commands follow the staff hierarchy, including protection for the Owner and other Managers.

| Management rank | Minimum time before the next rank | Additional authority |
| --- | --- | --- |
| Trial Helper | Owner or Manager judgment | Delete messages and assign approved minor roles |
| Helper | 35 days | Timeouts up to 24 hours |
| Jr. Mod | 45 days | Timeouts up to 7 days |
| Mod | 50 days | Indefinite server mutes |
| Sr. Mod | 55 days | Higher place in the staff hierarchy |
| Jr. Admin | 60 days | Higher place in the staff hierarchy |
| Admin | 67 days | Permanent bans and unbans |
| Sr. Admin | Top management staff rank | Higher place in the staff hierarchy |

Time is counted at the current rank. Owner and Manager make the promotion decision after the minimum. Use `/staff baseline` to import current staff with their existing days in rank. Use `/mod` for staff moderation actions. Discord role permissions and the bot’s rank checks both apply.

## Giveaways

1. Management staff use `/giveaway start` with a prize, duration in minutes, and optional channel. Members click **Enter giveaway**. The host can run `/giveaway end` to draw early.
2. At the draw, The Cow picks one entrant, updates the giveaway post, and opens a private ticket. It DMs the host with the winner and repeats every 24 hours while payout proof is outstanding.
3. The host uses `/giveaway proof` in the private ticket with a receipt or screenshot of up to 8 MiB. The Cow stops reminders, DMs the proof to the winner, and deletes the ticket. If Discord blocks the winner’s DM, the proof stays in the ticket until the winner clicks **Proof received · delete ticket**. Blocked host reminders go to the private ticket.

## Product advertisements and trade tickets

`/setprice item:skeleton_spawner buy:16m sell:18m` sets both prices. Provide either field by itself to update just that price. Values use whole in-game units and accept formats such as `16m`, `500k`, and `1.2b`. Both values must exist before the bot can update the ad. Discord Administrator access or server ownership is required.

After setting both prices, use `/pricead post item:skeleton_spawner channel:#shop` to publish and link the first advertisement with **Buy** and **Sell** buttons. The channel defaults to the current text channel. The Cow needs View Channel, Read Message History, and Send Messages there. Subsequent `/setprice` changes edit that same message.

Use `/pricead bind item:skeleton_spawner message:<Discord message link>` to link an existing ad sent by The Cow. You can provide a raw message ID and channel instead. For messages with multiple images, pass the old ad’s filename in the `image` option. The Cow replaces that image with the text and buttons and retains other attachments. Discord restricts message edits to the author.

Prices are written from the server’s perspective. The server pays the **buy** price when a customer clicks **Sell**, and the customer pays the **sell** price when they click **Buy**. Each button opens a private ticket for the customer and trade staff, with the unit price captured from the advertisement as displayed. The customer and trade staff can close and delete the channel. The Cow keeps the quote and closure record.

## Optional workflow settings

Add these keys to `config.json` or `COW_CONFIG` as needed.

| Key | Purpose |
| --- | --- |
| `applicationCategoryId` | Category for application tickets. Defaults to the giveaway category. |
| `applicationDeveloperRoleId` | Optional Developer role ID. Grants full application review access, including private interviews and applications from any staff rank. |
| `applicationNoticeRecipientId` | Optional user ID of an authorized reviewer who receives a private DM for each new submission. The alert links to staff review. |
| `buildOrderMemberRoleId` | Enables the Order panel for the specified Member role. The Cow creates the intake channel and a separate build ticket category. Builder role pings follow Discord’s mention permissions. |
| `buildOrderPaymentApproverId` | Optional user ID that pins build payment confirmation to Aiden’s account. Defaults to the actual server Owner. |
| `buildOrderCloserRoleId` | Optional role ID that can use Close Ticket and confirm channel deletion in build tickets it can access. |
| `tradeCategoryId` | Category for trade tickets. Defaults to the giveaway category. |
| `tradeStaffRoleIds` | Extra roles allowed in trade tickets. Manager and Owner already have access. |
| `payoutChannelId` | Optional existing payout text channel. `/payout setup` stores the current choice in the database. |
| `products` | Map of product keys to display names. Skeleton spawners are included by default. Up to 25 products appear in the slash command picker. |

Closed ticket channels and their Discord conversations are deleted. Give The Cow channel access, Manage Channels, and overwrite permissions in the ticket categories. Enable **Use Application Commands** for members in the channels where they should apply or view payouts.

## Upgrading an existing deployment

Stop the bot briefly and back up the existing database before updating files. Keep the token, configuration, and current database directory. On startup, migration `001-workflows.sql` adds application tickets, manual payouts, product prices, and trade tickets. Migration `002-recruitment.sql` adds resumable DM drafts, the review panel IDs, rejection DM status, and giveaway proof acknowledgement. Migration `003-application-notices.sql` queues DM alerts for new submissions. Migration `004-build-requests.sql` adds the Order panel, claim and payment review state, and their links to the payout ledger. Migrations run in one transaction and record their versions.

The PostgreSQL client pool is limited to three connections with 2 MiB query work memory. Embedded PostgreSQL uses one connection and 16 MiB shared buffers. Worker history is paginated, reminder queries return up to 15 balances, and recovery jobs read bounded batches. Discord message and member caches are capped. The text advertisement requires no renderer or image buffers.

Run `npm test` locally. The suite uses embedded PostgreSQL and simulated Discord interactions to check migrations, persistence, price and permission checks, persistent ticket state and duplicate prevention, payout history, and the original giveaway and promotion flows.
