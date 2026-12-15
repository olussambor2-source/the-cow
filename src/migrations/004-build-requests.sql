ALTER TABLE cow_server ADD COLUMN build_request_channel_id text;
ALTER TABLE cow_server ADD COLUMN build_request_message_id text;
ALTER TABLE cow_server ADD COLUMN build_request_category_id text;

CREATE TABLE build_requests (
  id text PRIMARY KEY,
  buyer_id text NOT NULL,
  budget bigint NOT NULL CHECK (budget > 0),
  description text NOT NULL,
  channel_id text UNIQUE,
  message_id text,
  builder_id text,
  proof_id text,
  payment_message_id text,
  payment_amount bigint CHECK (payment_amount > 0),
  payment_state text CHECK (payment_state IN ('pending', 'confirmed', 'rejected')),
  order_id text UNIQUE REFERENCES build_orders (id),
  closed_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  synced_revision integer NOT NULL DEFAULT 0,
  next_retry timestamptz NOT NULL DEFAULT now(),
  CHECK ((proof_id IS NULL) = (payment_state IS NULL)),
  CHECK ((proof_id IS NULL) = (payment_amount IS NULL)),
  CHECK ((proof_id IS NULL) = (payment_message_id IS NULL)),
  CHECK (order_id IS NULL OR payment_state = 'confirmed')
);
CREATE INDEX build_request_sync_queue ON build_requests (next_retry, id) WHERE synced_revision < revision;
CREATE INDEX open_build_requests_by_buyer ON build_requests (buyer_id) WHERE closed_at IS NULL;
