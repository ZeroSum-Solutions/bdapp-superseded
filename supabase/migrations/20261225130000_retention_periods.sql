-- Data retention (docs/requirements/data-retention.md DR-17): 90 days after it was written, what a row kept only for retries is emptied.
-- `actions` has the mark already. It says when that was, and no run reads a marked row again.
ALTER TABLE public.outbox ADD COLUMN text_erased_at timestamptz;
ALTER TABLE public.message_deliveries ADD COLUMN text_erased_at timestamptz;
ALTER TABLE public.webhook_deliveries ADD COLUMN text_erased_at timestamptz;

-- The worker takes the oldest first, of every business.
CREATE INDEX actions_text_age ON public.actions (created_at) WHERE text_erased_at IS NULL;
CREATE INDEX outbox_text_age ON public.outbox (created_at) WHERE text_erased_at IS NULL;
CREATE INDEX message_deliveries_text_age ON public.message_deliveries (created_at) WHERE text_erased_at IS NULL;
CREATE INDEX webhook_deliveries_text_age ON public.webhook_deliveries (created_at) WHERE text_erased_at IS NULL;
