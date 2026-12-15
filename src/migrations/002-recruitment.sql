CREATE TABLE application_drafts (
  user_id text PRIMARY KEY,
  id text NOT NULL UNIQUE,
  track text NOT NULL CHECK (track IN ('builder', 'management')),
  step integer NOT NULL DEFAULT 0 CHECK (step >= 0),
  answers jsonb NOT NULL DEFAULT '{}',
  prompt_id text
);

ALTER TABLE cow_server ADD COLUMN application_review_channel_id text;
ALTER TABLE cow_server ADD COLUMN application_review_message_id text;
ALTER TABLE staff_applications ADD COLUMN rejection_notice_at timestamptz;
ALTER TABLE staff_applications ADD COLUMN rejection_notice_result text
  CHECK (rejection_notice_result IN ('sent', 'blocked'));
CREATE INDEX application_rejection_queue ON staff_applications (rejection_notice_at, id)
  WHERE rejection_notice_at IS NOT NULL AND rejection_notice_result IS NULL;

ALTER TABLE giveaways ADD COLUMN proof_in_ticket boolean NOT NULL DEFAULT false;
ALTER TABLE giveaways ADD COLUMN proof_acknowledged_at timestamptz;
