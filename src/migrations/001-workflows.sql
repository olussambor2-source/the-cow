ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS answers jsonb;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS closed_at timestamptz;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS ticket_id text;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS ticket_message_id text;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS ticket_version integer NOT NULL DEFAULT 0;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS ticket_synced integer NOT NULL DEFAULT 0;
ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS next_ticket_retry timestamptz NOT NULL DEFAULT now();

DROP INDEX IF EXISTS one_pending_staff_application;
CREATE UNIQUE INDEX one_active_staff_application ON staff_applications (user_id, track)
  WHERE state = 'pending' AND closed_at IS NULL;
CREATE INDEX application_ticket_queue ON staff_applications (next_ticket_retry, id)
  WHERE ticket_synced < ticket_version;
CREATE INDEX application_review_queue ON staff_applications (submitted_at, id)
  WHERE state = 'pending' AND closed_at IS NULL;

ALTER TABLE cow_server ADD COLUMN IF NOT EXISTS payout_channel_id text;
ALTER TABLE build_orders ADD COLUMN IF NOT EXISTS payout_override bigint CHECK (payout_override > 0);
CREATE INDEX completed_worker_orders ON build_orders (builder_id, completed_at DESC, id DESC)
  WHERE state = 'complete';

CREATE TABLE worker_payouts (
  id text PRIMARY KEY,
  worker_id text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  description text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  paid_by text,
  CHECK ((paid_at IS NULL) = (paid_by IS NULL))
);
CREATE INDEX worker_payout_history ON worker_payouts (worker_id, created_at DESC, id DESC);
CREATE INDEX worker_payout_pending ON worker_payouts (worker_id) WHERE paid_at IS NULL;

CREATE TABLE product_prices (
  item_key text PRIMARY KEY,
  buy_price bigint CHECK (buy_price >= 0),
  sell_price bigint CHECK (sell_price >= 0),
  channel_id text,
  message_id text,
  legacy_image_id text,
  revision integer NOT NULL DEFAULT 0,
  display_revision integer NOT NULL DEFAULT 0,
  display_buy bigint CHECK (display_buy >= 0),
  display_sell bigint CHECK (display_sell >= 0),
  next_retry timestamptz NOT NULL DEFAULT now(),
  CHECK ((channel_id IS NULL) = (message_id IS NULL)),
  CHECK ((display_buy IS NULL) = (display_sell IS NULL))
);
CREATE UNIQUE INDEX one_product_per_ad ON product_prices (channel_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX product_ad_queue ON product_prices (next_retry, item_key)
  WHERE message_id IS NOT NULL AND revision > display_revision;

CREATE TABLE trade_tickets (
  id text PRIMARY KEY,
  item_key text NOT NULL REFERENCES product_prices (item_key),
  user_id text NOT NULL,
  side text NOT NULL CHECK (side IN ('buy', 'sell')),
  unit_price bigint NOT NULL CHECK (unit_price >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by text,
  ticket_id text,
  message_id text,
  ticket_version integer NOT NULL DEFAULT 1,
  ticket_synced integer NOT NULL DEFAULT 0,
  next_ticket_retry timestamptz NOT NULL DEFAULT now(),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL))
);
CREATE UNIQUE INDEX one_active_trade ON trade_tickets (user_id, item_key, side) WHERE closed_at IS NULL;
CREATE INDEX trade_ticket_queue ON trade_tickets (next_ticket_retry, id) WHERE ticket_synced < ticket_version;

CREATE INDEX giveaway_draw_queue ON giveaways (ends_at, id) WHERE ended_at IS NULL;
CREATE INDEX giveaway_notice_queue ON giveaways (next_notice_at, id) WHERE proof_at IS NULL AND winner_id IS NOT NULL;
CREATE INDEX giveaway_proof_queue ON giveaways (next_action_at, id) WHERE proof_at IS NOT NULL AND closed_at IS NULL;

CREATE VIEW payout_entries AS
SELECT id, builder_id AS worker_id, title AS description,
  COALESCE(payout_override, builder_payout) AS amount, completed_at AS created_at, paid_at, 'build'::text AS source
FROM build_orders WHERE state = 'complete'
UNION ALL
SELECT id, worker_id, description, amount, created_at, paid_at, 'manual'::text AS source FROM worker_payouts;
