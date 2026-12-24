-- Data retention and deletion (docs/requirements/data-retention.md DR-11, DR-12): what the worker keeps on a request between its two passes.
ALTER TABLE public.erasure_requests
  ADD COLUMN first_pass_at timestamptz,
  ADD COLUMN last_pass_at timestamptz,
  ADD COLUMN addresses jsonb,
  ADD COLUMN counts jsonb,
  -- A claim counts up and sets the time of the next try, so a crash needs no clean-up, and a run that lost its claim can tell.
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CONSTRAINT erasure_requests_attempts CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at timestamptz,
  ADD CONSTRAINT erasure_requests_first_pass CHECK (first_pass_at IS NULL OR status IN ('erasing', 'finished')),
  ADD CONSTRAINT erasure_requests_last_pass CHECK (
    last_pass_at IS NULL OR (first_pass_at IS NOT NULL AND last_pass_at - first_pass_at >= interval '15 minutes')),
  -- The customer's addresses are here from the first pass to the second, and at no other time.
  ADD CONSTRAINT erasure_requests_addresses CHECK ((addresses IS NOT NULL) = (first_pass_at IS NOT NULL AND last_pass_at IS NULL)),
  ADD CONSTRAINT erasure_requests_both_passes CHECK (status <> 'finished' OR scope = 'business' OR last_pass_at IS NOT NULL);

-- DR-19: the API's login reads column by column, so it reaches neither the addresses nor, by itself, any later column.
REVOKE SELECT ON public.erasure_requests FROM authenticated;
GRANT SELECT (tenant_id, id, scope, contact_id, status, requested_by, requested_at, due_at, cancelled_by, cancelled_at, finished_at, last_pass_at, counts)
  ON public.erasure_requests TO authenticated;
GRANT UPDATE (first_pass_at, last_pass_at, addresses, counts, attempts, next_attempt_at) ON public.erasure_requests TO service_role;
