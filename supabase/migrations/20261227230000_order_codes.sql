-- A one-time code that proves who reads the mailbox an order was placed with (docs/requirements/connections.md C-46).
-- Neither the code nor the buyer's address is here: the worker makes the code again from its own key to check it.

CREATE TABLE public.order_codes (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  -- What the customer quoted. It may name no order at all.
  order_number text NOT NULL CONSTRAINT order_codes_order_number CHECK (char_length(order_number) BETWEEN 1 AND 40),
  -- The customer's own address when it was asked for: the only one that a reply may go to.
  reply_email text NOT NULL CONSTRAINT order_codes_reply_email CHECK (char_length(reply_email) BETWEEN 3 AND 320),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CONSTRAINT order_codes_attempts CHECK (attempts BETWEEN 0 AND 10),
  used_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES public.crm_contacts(tenant_id, id),
  CONSTRAINT order_codes_term CHECK (expires_at > created_at)
);
CREATE INDEX order_codes_tenant_id_contact_id_idx ON public.order_codes (tenant_id, contact_id);
CREATE INDEX order_codes_expires_at_idx ON public.order_codes (expires_at);

ALTER TABLE public.order_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.order_codes TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid);
REVOKE ALL ON public.order_codes FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.order_codes FROM anon;
  END IF;
END $$;
-- Runtime makes a code and marks it used. It cannot see or reset how often one was tried: only the worker counts.
GRANT SELECT (tenant_id, id, contact_id, order_number, reply_email, created_by, created_at, expires_at, used_at) ON public.order_codes TO authenticated;
GRANT INSERT (tenant_id, id, contact_id, order_number, reply_email, created_by, created_at, expires_at) ON public.order_codes TO authenticated;
GRANT UPDATE (used_at) ON public.order_codes TO authenticated;
GRANT SELECT, UPDATE (attempts), DELETE ON public.order_codes TO service_role;
