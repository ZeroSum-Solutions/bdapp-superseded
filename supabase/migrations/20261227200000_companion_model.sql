-- The companion's model (docs/requirements/companion.md CP-16, CP-17; agents.md G-14): a sixth agent kind, and who agreed to it.

ALTER TABLE public.agent_settings DROP CONSTRAINT agent_settings_agent_kind;
ALTER TABLE public.agent_settings ADD CONSTRAINT agent_settings_agent_kind CHECK (agent_kind IN
  ('inquiry_followup', 'appointment_reminder', 'review_request', 'document_intake', 'voice_receptionist', 'companion'));
-- It has no runs and no decisions, so those two tables keep their five kinds.
ALTER TABLE public.agent_model_calls DROP CONSTRAINT agent_model_calls_kind;
ALTER TABLE public.agent_model_calls ADD CONSTRAINT agent_model_calls_kind CHECK (agent_kind IN
  ('inquiry_followup', 'appointment_reminder', 'review_request', 'document_intake', 'voice_receptionist', 'companion'));

-- One row while the member agrees; taking it back deletes the row. No customer data.
CREATE TABLE public.companion_agreements (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  member_id uuid NOT NULL,
  provider text NOT NULL CONSTRAINT companion_agreements_provider CHECK (provider ~ '^[a-z][a-z0-9_-]{0,39}$'),
  wording_version integer NOT NULL CONSTRAINT companion_agreements_wording_version CHECK (wording_version >= 1),
  agreed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, member_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES public.tenant_members(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.companion_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.companion_agreements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.companion_agreements TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid);
REVOKE ALL ON public.companion_agreements FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.companion_agreements FROM anon;
  END IF;
END $$;
GRANT SELECT, INSERT, DELETE ON public.companion_agreements TO authenticated;
GRANT UPDATE (provider, wording_version, agreed_at) ON public.companion_agreements TO authenticated;
GRANT SELECT ON public.companion_agreements TO service_role;
