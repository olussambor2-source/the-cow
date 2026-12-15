ALTER TABLE staff_applications ADD COLUMN review_notice_at timestamptz;
CREATE INDEX application_submission_notice_queue ON staff_applications (review_notice_at, id)
  WHERE review_notice_at IS NOT NULL;
