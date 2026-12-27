-- Alerts in the owner app (docs/requirements/approvals.md A-21): an alert device is a browser or a phone with the app.

ALTER TABLE public.alert_devices
  ALTER COLUMN p256dh DROP NOT NULL,
  ALTER COLUMN auth DROP NOT NULL,
  DROP CONSTRAINT alert_devices_endpoint,
  ADD CONSTRAINT alert_devices_endpoint CHECK (
    (endpoint ~ '^https://' AND char_length(endpoint) <= 1000) OR endpoint ~ '^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$'),
  ADD COLUMN kind text NOT NULL GENERATED ALWAYS AS (CASE WHEN endpoint LIKE 'https:%' THEN 'web' ELSE 'app' END) STORED,
  -- Expo's ticket for the last message, until its receipt says what became of it.
  ADD COLUMN ticket text CONSTRAINT alert_devices_ticket CHECK (ticket ~ '^[A-Za-z0-9-]{1,100}$'),
  ADD COLUMN ticket_at timestamptz,
  ADD COLUMN receipt_due_at timestamptz,
  -- A browser's messages are encrypted with its keys. An app's token has none.
  ADD CONSTRAINT alert_devices_keys CHECK (CASE WHEN endpoint LIKE 'https:%' THEN p256dh IS NOT NULL AND auth IS NOT NULL AND ticket IS NULL
    ELSE p256dh IS NULL AND auth IS NULL END),
  ADD CONSTRAINT alert_devices_receipt CHECK (num_nonnulls(ticket, ticket_at, receipt_due_at) IN (0, 3));
CREATE INDEX alert_devices_receipt_due ON public.alert_devices (receipt_due_at) WHERE receipt_due_at IS NOT NULL;

GRANT UPDATE (ticket, ticket_at, receipt_due_at) ON public.alert_devices TO authenticated;
-- The service role still reads no endpoint and no key, and no ticket either.
GRANT SELECT (kind, receipt_due_at) ON public.alert_devices TO service_role;
