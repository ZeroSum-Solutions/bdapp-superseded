-- Data retention and deletion (docs/requirements/data-retention.md DR-1 to DR-6, DR-13): a receipt never changes,
-- and an owner can ask for a deletion. Nothing is erased here yet.

-- DR-1, DR-2. The receipt part of an action: its columns below, and in `result` the words and IDs the action log reads
-- (packages/core/src/actions/log.ts). The rest (payload, result, key) is a working copy for retries, and can be emptied.
ALTER TABLE public.actions ADD COLUMN text_erased_at timestamptz;

CREATE FUNCTION public.actions_receipt_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
DECLARE words CONSTANT text[] := ARRAY['outcome', 'status', 'notice', 'customerNotice', 'changed', 'applied', 'id', 'approvalId'];
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'A receipt is never removed (% refused)', TG_OP
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'actions', CONSTRAINT = 'actions_receipt_guard';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.actor_id IS DISTINCT FROM OLD.actor_id OR NEW.action_type IS DISTINCT FROM OLD.action_type
     OR NEW.target IS DISTINCT FROM OLD.target OR NEW.approval_reference IS DISTINCT FROM OLD.approval_reference
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR EXISTS (SELECT 1 FROM unnest(words) w WHERE NEW.result->w IS DISTINCT FROM OLD.result->w)
     OR NEW.result#>'{contact,id}' IS DISTINCT FROM OLD.result#>'{contact,id}'
     OR (OLD.text_erased_at IS NOT NULL AND NEW.text_erased_at IS DISTINCT FROM OLD.text_erased_at) THEN
    RAISE EXCEPTION 'A receipt never changes'
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'actions', CONSTRAINT = 'actions_receipt_guard';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER actions_receipt_guard BEFORE UPDATE OR DELETE ON public.actions
  FOR EACH ROW EXECUTE FUNCTION public.actions_receipt_guard();
CREATE TRIGGER actions_no_truncate BEFORE TRUNCATE ON public.actions
  FOR EACH STATEMENT EXECUTE FUNCTION public.actions_receipt_guard();
REVOKE UPDATE, DELETE ON public.actions FROM service_role;
GRANT UPDATE (idempotency_key, payload, result, text_erased_at) ON public.actions TO service_role;

-- DR-5, DR-13. An owner's decision to delete one customer, or the whole business. A worker applies it once it is due.
CREATE TABLE public.erasure_requests (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  id uuid NOT NULL,
  scope text NOT NULL,
  contact_id uuid,
  status text NOT NULL DEFAULT 'waiting',
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL,
  cancelled_by uuid,
  cancelled_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES public.crm_contacts(tenant_id, id),
  CONSTRAINT erasure_requests_scope CHECK (scope IN ('customer', 'business')),
  CONSTRAINT erasure_requests_contact CHECK ((scope = 'customer') = (contact_id IS NOT NULL)),
  CONSTRAINT erasure_requests_status CHECK (status IN ('waiting', 'erasing', 'finished', 'cancelled', 'stopped')),
  -- The time in which an owner can take it back, whatever the API says.
  CONSTRAINT erasure_requests_due CHECK (due_at - requested_at >= CASE scope WHEN 'business' THEN interval '7 days' ELSE interval '24 hours' END),
  CONSTRAINT erasure_requests_cancelled CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL) AND (cancelled_at IS NULL) = (cancelled_by IS NULL)),
  CONSTRAINT erasure_requests_finished CHECK ((status IN ('finished', 'stopped')) = (finished_at IS NOT NULL))
);
CREATE INDEX erasure_requests_by_contact ON public.erasure_requests (tenant_id, contact_id);
CREATE UNIQUE INDEX erasure_requests_open_customer ON public.erasure_requests (tenant_id, contact_id)
  WHERE status IN ('waiting', 'erasing');
CREATE UNIQUE INDEX erasure_requests_open_business ON public.erasure_requests (tenant_id)
  WHERE scope = 'business' AND status IN ('waiting', 'erasing');
CREATE INDEX erasure_requests_due_order ON public.erasure_requests (due_at, id) WHERE status IN ('waiting', 'erasing');

CREATE FUNCTION public.erasure_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.scope IS DISTINCT FROM OLD.scope
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at OR NEW.due_at IS DISTINCT FROM OLD.due_at
     OR OLD.status IN ('finished', 'cancelled', 'stopped')
     OR (OLD.status, NEW.status) IN (('erasing', 'waiting'), ('erasing', 'cancelled'), ('waiting', 'finished')) THEN
    RAISE EXCEPTION 'A deletion request cannot change this way (% to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'erasure_requests', CONSTRAINT = 'erasure_requests_guard';
  END IF;
  -- The API's login can only take a waiting request back; the rest is the worker's.
  IF NOT pg_has_role(current_user, 'service_role', 'MEMBER') AND NEW.status <> 'cancelled' THEN
    RAISE EXCEPTION 'Deletion request status % is not a runtime change', NEW.status
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'erasure_requests', CONSTRAINT = 'erasure_requests_guard';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER erasure_requests_guard BEFORE UPDATE ON public.erasure_requests
  FOR EACH ROW EXECUTE FUNCTION public.erasure_requests_guard();

ALTER TABLE public.erasure_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erasure_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.erasure_requests TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid);
REVOKE ALL ON public.erasure_requests FROM PUBLIC, authenticated, service_role;
REVOKE ALL ON FUNCTION public.actions_receipt_guard(), public.erasure_requests_guard() FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.erasure_requests FROM anon;
    REVOKE ALL ON FUNCTION public.actions_receipt_guard(), public.erasure_requests_guard() FROM anon;
  END IF;
END $$;
GRANT SELECT ON public.erasure_requests TO authenticated, service_role;
GRANT INSERT (tenant_id, id, scope, contact_id, requested_by, requested_at, due_at) ON public.erasure_requests TO authenticated;
GRANT UPDATE (status, cancelled_by, cancelled_at) ON public.erasure_requests TO authenticated;
GRANT UPDATE (status, finished_at) ON public.erasure_requests TO service_role;

-- Same owner as every invoker function (20261018090000); CREATE only for the transfer.
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.actions_receipt_guard() OWNER TO zs_function_owner;
ALTER FUNCTION public.erasure_requests_guard() OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;
