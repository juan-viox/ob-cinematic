-- Campaigns scheduled for later.
--
-- A wave that has to be sent by hand on the right day is a wave that gets
-- forgotten. This lets someone queue every wave in one sitting, each with its
-- own tag and date, and have the CRM send it when the time comes.
--
-- The row keeps its own copy of the subject and body, not a template id:
-- what was tested and scheduled is what goes out, even if the template is
-- edited afterwards.
--
-- The cron at /api/v1/cron/campaigns does the sending. It sends in the same
-- batches as the Campaigns screen and records how far it got in next_offset,
-- so a run that stops halfway is resumed by the next one rather than
-- starting over and writing to people twice.

CREATE TABLE IF NOT EXISTS scheduled_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  -- The tag's name when it was scheduled, so the list still reads correctly
  -- if the tag is renamed.
  tag_name text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  send_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'canceled')),
  -- Where the unsubscribe links point. Taken from the screen it was scheduled
  -- on, because a cron request does not arrive on the CRM's public host.
  origin text NOT NULL,
  next_offset integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  last_error text,
  -- Set by the run that is sending it. A run that dies leaves it behind; the
  -- next run takes over once it is a few minutes old.
  claimed_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_by uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The cron's only question: what is due and not finished.
CREATE INDEX IF NOT EXISTS idx_scheduled_campaigns_due
  ON scheduled_campaigns(send_at)
  WHERE status IN ('scheduled', 'sending');

CREATE INDEX IF NOT EXISTS idx_scheduled_campaigns_org
  ON scheduled_campaigns(organization_id, send_at DESC);

-- Reads only. Every write goes through the API, which checks the message
-- before it is queued and is the only thing allowed to send.
ALTER TABLE scheduled_campaigns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS scheduled_campaigns_select ON scheduled_campaigns;
CREATE POLICY scheduled_campaigns_select ON scheduled_campaigns FOR SELECT
  USING (organization_id = get_user_org_id());

COMMENT ON TABLE scheduled_campaigns IS
  'Campaign sends queued for a future time. Sent by the /api/v1/cron/campaigns cron.';
