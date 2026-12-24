-- Deleting a whole business (docs/requirements/data-retention.md DR-14 to DR-16): one function empties its tables, and only while
-- its own deletion runs.

ALTER TABLE public.erasure_requests
  ADD COLUMN stop_reason text[],
  ADD CONSTRAINT erasure_requests_stopped CHECK ((status = 'stopped') = (stop_reason IS NOT NULL)),
  ADD CONSTRAINT erasure_requests_stop_reason CHECK (
    cardinality(stop_reason) > 0 AND stop_reason <@ ARRAY['plan', 'connection', 'calendar', 'mailbox', 'business']),
  DROP CONSTRAINT erasure_requests_trace,
  -- A customer's addresses and row IDs, from the first pass to the second. For a business: its members' user IDs and its host names, from
  -- before its first row goes until the end. At no other time.
  ADD CONSTRAINT erasure_requests_trace CHECK (CASE WHEN status <> 'erasing' THEN trace IS NULL
    WHEN scope = 'customer' THEN (trace IS NOT NULL) = (first_pass_at IS NOT NULL AND last_pass_at IS NULL)
    ELSE first_pass_at IS NULL OR trace IS NOT NULL END),
  DROP CONSTRAINT erasure_requests_first_pass,
  -- The deletion of the business ends the one of a customer, between its two passes too.
  ADD CONSTRAINT erasure_requests_first_pass CHECK (
    first_pass_at IS NULL OR status IN ('erasing', 'finished') OR (status = 'stopped' AND scope = 'customer')),
  DROP CONSTRAINT erasure_requests_both_passes,
  ADD CONSTRAINT erasure_requests_both_passes CHECK (status <> 'finished' OR last_pass_at IS NOT NULL);
GRANT SELECT (stop_reason) ON public.erasure_requests TO authenticated;
GRANT UPDATE (stop_reason) ON public.erasure_requests TO service_role;

CREATE FUNCTION public.business_erasure_running(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'pg_temp' AS $$
  SELECT pg_has_role(current_user, 'service_role', 'MEMBER') AND EXISTS (
    SELECT 1 FROM public.erasure_requests r WHERE r.tenant_id = p_tenant AND r.scope = 'business' AND r.status = 'erasing');
$$;

-- DR-15. Tables that no role but their owner could delete from until now. The service role gets the right, and this trigger limits it to a
-- business that is being deleted. The owner of the table (an operator, a migration) keeps what it could do. `browser_credentials` has no
-- trigger: a member can already delete one.
CREATE FUNCTION public.business_erasure_only() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF NOT public.business_erasure_running(OLD.tenant_id)
    AND NOT pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'MEMBER') THEN
    RAISE EXCEPTION 'A row of % goes only with its business', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = TG_TABLE_NAME, CONSTRAINT = 'business_erasure_only';
  END IF;
  RETURN OLD;
END $$;
DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['agent_decisions', 'agent_model_calls', 'agent_send_holds', 'agent_stops', 'agent_tasks', 'automation_token_sites',
    'automation_tokens', 'browser_run_artifacts', 'browser_run_events', 'browser_runs', 'browser_targets', 'browser_task_settings',
    'calendar_connections', 'calendar_pushes', 'connection_attempts', 'connections', 'crm_stages', 'image_variants', 'inbound_email_addresses',
    'media_assets', 'message_deliveries', 'message_delivery_attempts', 'message_template_revisions', 'message_templates',
    'outreach_campaign_mailboxes', 'outreach_campaign_steps', 'outreach_campaigns', 'outreach_inbound_events', 'outreach_mailboxes',
    'outreach_prospects', 'outreach_sends', 'sms_status_events', 'tenant_setups', 'voice_calls', 'voicemails', 'webhook_deliveries',
    'webhook_delivery_attempts', 'webhook_endpoints', 'webhook_ingest_marks'] LOOP
    EXECUTE format('CREATE TRIGGER business_erasure_only BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.business_erasure_only()', name);
    EXECUTE format('GRANT DELETE ON public.%I TO service_role', name);
  END LOOP;
END $$;

-- The histories that refuse every DELETE by a trigger of their own let the same one through, and nothing else.
CREATE OR REPLACE FUNCTION public.booking_page_disclosures_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.business_erasure_running(OLD.tenant_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'Disclosure history is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'booking_page_disclosures';
END $$;
CREATE OR REPLACE FUNCTION public.site_history_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.business_erasure_running(OLD.tenant_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'Site release history is append-only (% on % refused)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = TG_TABLE_NAME;
END $$;
-- The proof of consent stays (DR-16), so only a wording that no proof names can go.
CREATE OR REPLACE FUNCTION public.voice_textback_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'voice_textback_disclosures' THEN
    IF public.business_erasure_running(OLD.tenant_id) THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'Voice text-back evidence is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;
END $$;
GRANT DELETE ON public.booking_page_disclosures, public.site_activations, public.site_release_files, public.site_releases,
  public.voice_textback_disclosures, public.browser_credentials TO service_role;
GRANT UPDATE (incoming_twiml) ON public.voice_calls TO service_role;
GRANT UPDATE (enabled) ON public.webhook_endpoints TO service_role;

-- DR-15, DR-16. One step: at most about `p_limit` rows of each kind, in one transaction. It answers how many rows of each table it deleted
-- or emptied, and `{}` once nothing is left to do. Children go before their parents. Who can get in goes in the first step, however many
-- they are, so nobody can add to the business, or change it, once that has committed.
CREATE FUNCTION public.erase_business_rows(p_tenant uuid, p_now timestamptz, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
DECLARE
  step text; pair text[]; keep text; n bigint; m bigint; total bigint := 0; counts jsonb := '{}';
  -- What the action log reads of a result (actions_receipt_guard).
  words CONSTANT text[] := ARRAY['outcome', 'status', 'notice', 'customerNotice', 'changed', 'applied', 'id', 'approvalId'];
  ways_in CONSTANT text[] := ARRAY['connection_attempts', 'shopify_claims', 'connections', 'automation_token_sites', 'automation_token_usage',
    'automation_tokens', 'tenant_members', 'site_hosts'];
BEGIN
  IF NOT public.business_erasure_running(p_tenant) THEN
    RAISE EXCEPTION 'This business is not being deleted' USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'erase_business_rows';
  END IF;
  -- The marks say which events a webhook has had already, and they go before it does.
  UPDATE public.webhook_endpoints SET enabled = false WHERE tenant_id = p_tenant AND enabled;
  -- `a+b` name each other, so they go in one statement. Alerts, devices and briefings go with their member or approval (ON DELETE CASCADE).
  FOREACH step IN ARRAY ARRAY[
    'connection_attempts', 'shopify_claims', 'connections', 'automation_token_sites', 'automation_token_usage', 'automation_tokens',
    'tenant_members', 'site_hosts',
    'agent_decisions', 'agent_followups', 'agent_model_calls', 'agent_runs', 'agent_tasks', 'agent_send_holds', 'agent_settings', 'agent_stops',
    'browser_run_events', 'browser_run_artifacts', 'browser_runs', 'browser_credentials', 'browser_targets', 'browser_task_settings',
    'webhook_delivery_attempts', 'webhook_deliveries', 'webhook_ingest_marks', 'webhook_endpoints',
    'outreach_inbound_events', 'outreach_sends', 'inbound_emails', 'inbound_email_addresses', 'outreach_prospects', 'outreach_campaign_steps',
    'outreach_campaign_mailboxes', 'outreach_campaigns', 'outreach_mailboxes',
    'transcripts', 'transcription_jobs', 'voicemails', 'voice_numbers', 'sms_numbers',
    'tenant_setups', 'calendar_pushes', 'booking_external_blocks', 'calendar_connections', 'booking_contacts', 'bookings', 'intake_item_consent',
    'intake_items', 'booking_page_disclosures', 'booking_page_resources', 'booking_pages', 'booking_resources',
    'enrichment_results', 'enrichment_requests', 'source_records', 'crm_contact_profile', 'crm_contact_consent', 'crm_deals', 'crm_stages',
    'crm_pipelines', 'inbox_replies', 'message_template_revisions+message_templates', 'approvals',
    'document_intake_rows', 'document_intake_jobs', 'catalog_items', 'knowledge_entries',
    'image_variants+media_assets', 'site_activations', 'site_pointers', 'site_release_files', 'site_releases', 'sites',
    'suppressions', 'business_profiles',
    -- Of these, the rows stay that money, a proof of consent or a deletion request points at.
    'sms_status_events', 'message_delivery_attempts', 'message_deliveries', 'outbox', 'voice_calls', 'voice_textback_disclosures', 'crm_contacts'] LOOP
    EXIT WHEN total >= p_limit AND step <> ALL (ways_in);
    pair := string_to_array(step, '+'); m := 0;
    IF cardinality(pair) = 2 THEN
      EXECUTE format('WITH a AS (DELETE FROM public.%I WHERE tenant_id=$1 RETURNING 1), b AS (DELETE FROM public.%I WHERE tenant_id=$1 RETURNING 1)
        SELECT (SELECT count(*) FROM a), (SELECT count(*) FROM b)', pair[1], pair[2]) INTO n, m USING p_tenant;
    ELSE
      keep := CASE step
        WHEN 'message_deliveries' THEN 'AND NOT EXISTS (SELECT 1 FROM public.wallet_reservations k WHERE k.tenant_id=x.tenant_id AND k.delivery_id=x.id)'
        WHEN 'outbox' THEN 'AND NOT EXISTS (SELECT 1 FROM public.message_deliveries k WHERE k.tenant_id=x.tenant_id AND k.outbox_id=x.id)'
        WHEN 'voice_calls' THEN 'AND NOT EXISTS (SELECT 1 FROM public.voice_textback_consents k WHERE k.tenant_id=x.tenant_id AND k.call_sid=x.call_sid)'
        WHEN 'voice_textback_disclosures' THEN 'AND NOT EXISTS (SELECT 1 FROM public.voice_textback_consents k WHERE k.tenant_id=x.tenant_id AND k.disclosure_version=x.version)
          AND NOT EXISTS (SELECT 1 FROM public.voice_calls k WHERE k.tenant_id=x.tenant_id AND k.disclosure_version=x.version)'
        WHEN 'crm_contacts' THEN 'AND NOT EXISTS (SELECT 1 FROM public.voice_textback_consents k WHERE k.tenant_id=x.tenant_id AND k.contact_id=x.id)
          AND NOT EXISTS (SELECT 1 FROM public.message_deliveries k WHERE k.tenant_id=x.tenant_id AND k.contact_id=x.id)
          AND NOT EXISTS (SELECT 1 FROM public.erasure_requests k WHERE k.tenant_id=x.tenant_id AND k.contact_id=x.id)'
        ELSE '' END;
      -- Rows of the last two point at others of their own table, so all go at once.
      EXECUTE format('DELETE FROM public.%1$I WHERE tenant_id=$1 AND ctid = ANY (ARRAY(SELECT x.ctid FROM public.%1$I x WHERE x.tenant_id=$1 %2$s LIMIT $2))', step, keep)
        USING p_tenant, CASE WHEN step = ANY (ways_in || ARRAY['bookings', 'inbound_emails']) THEN NULL ELSE p_limit END;
      GET DIAGNOSTICS n = ROW_COUNT;
    END IF;
    IF n > 0 THEN counts := counts || jsonb_build_object(pair[1], n); END IF;
    IF m > 0 THEN counts := counts || jsonb_build_object(pair[2], m); END IF;
    total := total + n + m;
  END LOOP;
  IF total >= p_limit THEN RETURN counts; END IF;

  -- What stays gives up its text.
  UPDATE public.actions a SET payload = '{}', idempotency_key = 'redacted:' || a.id, text_erased_at = coalesce(a.text_erased_at, p_now),
      result = (SELECT coalesce(jsonb_object_agg(w, a.result->w), '{}') FROM unnest(words) w WHERE a.result->w IS NOT NULL)
        || CASE WHEN a.result#>'{contact,id}' IS NULL THEN '{}' ELSE jsonb_build_object('contact', jsonb_build_object('id', a.result#>'{contact,id}')) END
    WHERE a.tenant_id = p_tenant AND a.ctid = ANY (ARRAY(SELECT x.ctid FROM public.actions x WHERE x.tenant_id = p_tenant
      AND (x.payload <> '{}' OR x.idempotency_key <> 'redacted:' || x.id OR x.text_erased_at IS NULL) LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := counts || jsonb_build_object('actions', n); END IF;
  UPDATE public.outbox SET payload = '{}', processed_at = coalesce(processed_at, p_now) WHERE tenant_id = p_tenant
    AND ctid = ANY (ARRAY(SELECT x.ctid FROM public.outbox x WHERE x.tenant_id = p_tenant AND x.payload <> '{}' LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := counts || jsonb_build_object('outbox', coalesce((counts->>'outbox')::bigint, 0) + n); END IF;
  -- The delivery worker ends one that is still on its way, and gives the money back: it sends nothing for a business that is being deleted,
  -- and finds no address afterwards (delivery.md D-6).
  UPDATE public.message_deliveries SET subject = NULL, body = '[erased]', recipient_address = NULL, bound_address = NULL, last_error = NULL,
      request = CASE WHEN request IS NULL THEN NULL ELSE '{}'::json END, updated_at = p_now
    WHERE tenant_id = p_tenant AND ctid = ANY (ARRAY(SELECT x.ctid FROM public.message_deliveries x WHERE x.tenant_id = p_tenant
      AND (x.body <> '[erased]' OR x.subject IS NOT NULL OR x.recipient_address IS NOT NULL OR x.bound_address IS NOT NULL
        OR x.last_error IS NOT NULL OR x.request::text <> '{}') LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := counts || jsonb_build_object('message_deliveries', coalesce((counts->>'message_deliveries')::bigint, 0) + n); END IF;
  UPDATE public.voice_calls SET from_e164 = NULL, incoming_twiml = '<Response/>'
    WHERE tenant_id = p_tenant AND ctid = ANY (ARRAY(SELECT x.ctid FROM public.voice_calls x WHERE x.tenant_id = p_tenant
      AND (x.from_e164 IS NOT NULL OR x.incoming_twiml <> '<Response/>') LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := counts || jsonb_build_object('voice_calls', coalesce((counts->>'voice_calls')::bigint, 0) + n); END IF;
  UPDATE public.crm_contacts SET display_name = 'Deleted customer', normalized_email = id::text || '@erased.invalid', e164_phone = NULL,
      erased_at = p_now, updated_at = p_now
    WHERE tenant_id = p_tenant AND ctid = ANY (ARRAY(SELECT x.ctid FROM public.crm_contacts x WHERE x.tenant_id = p_tenant AND x.erased_at IS NULL LIMIT p_limit));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := counts || jsonb_build_object('crm_contacts', coalesce((counts->>'crm_contacts')::bigint, 0) + n); END IF;
  -- Nothing is left for the deletion of one customer to do.
  UPDATE public.erasure_requests SET status = 'stopped', stop_reason = '{business}', finished_at = p_now, trace = NULL, next_attempt_at = NULL
    WHERE tenant_id = p_tenant AND scope = 'customer' AND status IN ('waiting', 'erasing');
  UPDATE public.tenants SET name = 'Deleted business', provisioning_owner_email = NULL
    WHERE tenant_id = p_tenant AND (name <> 'Deleted business' OR provisioning_owner_email IS NOT NULL);
  RETURN counts;
END $$;

REVOKE ALL ON FUNCTION public.business_erasure_running(uuid), public.business_erasure_only(), public.erase_business_rows(uuid, timestamptz, integer)
  FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.business_erasure_running(uuid), public.business_erasure_only(), public.erase_business_rows(uuid, timestamptz, integer) FROM anon;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.business_erasure_running(uuid), public.erase_business_rows(uuid, timestamptz, integer) TO service_role;
-- Same owner as every invoker function (20261018090000); CREATE only for the transfer.
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.business_erasure_running(uuid) OWNER TO zs_function_owner;
ALTER FUNCTION public.business_erasure_only() OWNER TO zs_function_owner;
ALTER FUNCTION public.erase_business_rows(uuid, timestamptz, integer) OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;
