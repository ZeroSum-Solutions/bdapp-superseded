-- Deleting one customer (docs/requirements/data-retention.md DR-8): a deleted customer stays deleted, and the eraser may do its part.

ALTER TABLE public.crm_contacts ADD COLUMN erased_at timestamptz;
CREATE INDEX crm_contacts_erased ON public.crm_contacts (tenant_id, id) WHERE erased_at IS NOT NULL;
CREATE FUNCTION public.crm_contacts_erased_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'A deleted customer never changes'
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'crm_contacts', CONSTRAINT = 'crm_contacts_erased_guard';
  END IF;
  IF NEW.erased_at IS NOT NULL AND NOT pg_has_role(current_user, 'service_role', 'MEMBER') THEN
    RAISE EXCEPTION 'Only the worker erases a customer'
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'crm_contacts', CONSTRAINT = 'crm_contacts_erased_guard';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER crm_contacts_erased_guard BEFORE INSERT OR UPDATE ON public.crm_contacts
  FOR EACH ROW EXECUTE FUNCTION public.crm_contacts_erased_guard();

-- DR-8: a caller's number goes, and a voicemail's recording is due at once.
GRANT UPDATE (from_e164) ON public.voice_calls TO service_role;
GRANT UPDATE (caller_e164, audio_expires_at) ON public.voicemails TO service_role;
ALTER TABLE public.webhook_deliveries DROP CONSTRAINT webhook_deliveries_final_reason,
  ADD CONSTRAINT webhook_deliveries_final_reason CHECK (final_reason = ANY (ARRAY['max_attempts', 'endpoint_gone', 'endpoint_disabled',
    'url_refused', 'worker_error', 'approval_withdrawn', 'customer_erased']));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.crm_contacts_erased_guard() FROM anon;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.crm_contacts_erased_guard() FROM PUBLIC, authenticated, service_role;
-- Same owner as every invoker function (20261018090000); CREATE only for the transfer.
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.crm_contacts_erased_guard() OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;
