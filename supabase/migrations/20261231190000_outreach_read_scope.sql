-- Hub access revision 6 (docs/requirements/hub-access.md H-18) and outreach-sequencer.md OS-26: the read
-- scope `outreach:read`. It discloses cold email totals per campaign and no person.

ALTER TYPE public.automation_token_scope ADD VALUE IF NOT EXISTS 'outreach:read';

-- A token may hold all twelve scopes.
ALTER TABLE public.automation_tokens DROP CONSTRAINT automation_tokens_scopes_size;
ALTER TABLE public.automation_tokens
  ADD CONSTRAINT automation_tokens_scopes_size CHECK (cardinality(scopes) <= 12);

-- H-1 with the new scope. Compared as text, because a value added in this transaction cannot be used
-- as an enum literal until it commits. No existing row holds the new scope.
ALTER TABLE public.automation_tokens DROP CONSTRAINT automation_tokens_read_expiry;
ALTER TABLE public.automation_tokens
  ADD CONSTRAINT automation_tokens_read_expiry CHECK (
    NOT (scopes::text[] && ARRAY['contacts:read', 'deals:read', 'bookings:read', 'inbox:read', 'results:read', 'business:read', 'connections:read', 'outreach:read', 'sites:publish'])
    OR (expires_at IS NOT NULL
        AND expires_at >= created_at + interval '24 hours'
        AND expires_at <= created_at + interval '8760 hours'));
