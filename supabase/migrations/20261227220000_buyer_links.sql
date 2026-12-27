-- An owner's link between one customer and one Faire retailer (docs/requirements/connections.md C-44). Faire
-- names no buyer's address, so an order reply about a Faire order rests on this link instead of a match.
-- An ended link keeps who made it and when, and nothing about the retailer or the address.

CREATE TABLE public.buyer_links (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  -- The buyer's account at the provider, as the provider names it.
  buyer_id text CONSTRAINT buyer_links_buyer_id CHECK (buyer_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  buyer_name text CONSTRAINT buyer_links_buyer_name CHECK (char_length(buyer_name) BETWEEN 1 AND 200),
  -- The contact's address when the link was made. Another address there now means the link is not live.
  contact_email text CONSTRAINT buyer_links_contact_email CHECK (char_length(contact_email) BETWEEN 3 AND 320),
  linked_by uuid NOT NULL,
  linked_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  ended_by uuid,
  end_reason text CONSTRAINT buyer_links_end_reason CHECK (end_reason IN ('unlinked', 'replaced', 'disconnected', 'erased')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES public.crm_contacts(tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES public.connections(tenant_id, id),
  CONSTRAINT buyer_links_term CHECK (expires_at > linked_at),
  CONSTRAINT buyer_links_end CHECK ((ended_at IS NULL) = (ended_by IS NULL) AND (ended_at IS NULL) = (end_reason IS NULL)),
  CONSTRAINT buyer_links_blank CHECK (CASE WHEN ended_at IS NULL
    THEN buyer_id IS NOT NULL AND buyer_name IS NOT NULL AND contact_email IS NOT NULL
    ELSE buyer_id IS NULL AND buyer_name IS NULL AND contact_email IS NULL END)
);
CREATE UNIQUE INDEX buyer_links_one_per_contact ON public.buyer_links (tenant_id, contact_id) WHERE ended_at IS NULL;
CREATE INDEX buyer_links_tenant_id_contact_id_idx ON public.buyer_links (tenant_id, contact_id);
CREATE INDEX buyer_links_tenant_id_connection_id_idx ON public.buyer_links (tenant_id, connection_id);

-- The one thing that ever happens to a link is that it ends. Every role, as for inbox_replies_guard.
CREATE FUNCTION public.buyer_links_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.linked_by IS DISTINCT FROM OLD.linked_by OR NEW.linked_at IS DISTINCT FROM OLD.linked_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'A buyer link can only end, once'
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'buyer_links', CONSTRAINT = 'buyer_links_guard';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER buyer_links_guard BEFORE UPDATE ON public.buyer_links
  FOR EACH ROW EXECUTE FUNCTION public.buyer_links_guard();

ALTER TABLE public.buyer_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.buyer_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.buyer_links TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid);
REVOKE ALL ON public.buyer_links FROM PUBLIC, authenticated, service_role;
REVOKE ALL ON FUNCTION public.buyer_links_guard() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.buyer_links FROM anon;
    REVOKE ALL ON FUNCTION public.buyer_links_guard() FROM anon;
  END IF;
END $$;
-- Runtime makes a link and ends it. The worker (service role) ends links with their connection or on an erasure.
GRANT SELECT ON public.buyer_links TO authenticated;
GRANT INSERT (tenant_id, id, contact_id, connection_id, buyer_id, buyer_name, contact_email, linked_by, linked_at, expires_at)
  ON public.buyer_links TO authenticated;
GRANT UPDATE (buyer_id, buyer_name, contact_email, ended_at, ended_by, end_reason) ON public.buyer_links TO authenticated;
GRANT SELECT, UPDATE ON public.buyer_links TO service_role;

-- The reply that was drafted through a link names it for good: it goes nowhere once that link is not live.
ALTER TABLE public.inbox_replies ADD COLUMN buyer_link_id uuid,
  ADD CONSTRAINT inbox_replies_buyer_link FOREIGN KEY (tenant_id, buyer_link_id) REFERENCES public.buyer_links(tenant_id, id);
CREATE INDEX inbox_replies_tenant_id_buyer_link_id_idx ON public.inbox_replies (tenant_id, buyer_link_id);
GRANT INSERT (buyer_link_id) ON public.inbox_replies TO authenticated;

-- CREATE OR REPLACE needs ownership; the migrator reaches zs_function_owner as in 20261018090000.
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    IF NOT (pg_has_role(current_user, 'zs_function_owner', 'SET') AND pg_has_role(current_user, 'zs_function_owner', 'USAGE')) THEN
      EXECUTE format('GRANT zs_function_owner TO %I WITH INHERIT TRUE, SET TRUE', current_user);
    END IF;
  ELSIF NOT pg_has_role(current_user, 'zs_function_owner', 'MEMBER') THEN
    EXECUTE format('GRANT zs_function_owner TO %I', current_user);
  END IF;
END $$;
-- The guard of 20261020200000, unchanged but for the link.
CREATE OR REPLACE FUNCTION public.inbox_replies_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.body IS DISTINCT FROM OLD.body OR NEW.drafted_by IS DISTINCT FROM OLD.drafted_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.buyer_link_id IS DISTINCT FROM OLD.buyer_link_id THEN
    RAISE EXCEPTION 'A drafted reply cannot change its subject, text, customer or author'
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'inbox_replies',
        CONSTRAINT = 'inbox_replies_guard';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('approved', 'discarded'))
    OR (OLD.status = 'approved' AND NEW.status IN ('sent', 'failed'))) THEN
    RAISE EXCEPTION 'A reply cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'inbox_replies',
        CONSTRAINT = 'inbox_replies_guard';
  END IF;
  -- A step that happened keeps its actor and time through every later step; no step changes
  -- without a status change.
  IF (OLD.approved_at IS NOT NULL
        AND (NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at))
    OR (OLD.discarded_at IS NOT NULL
        AND (NEW.discarded_by IS DISTINCT FROM OLD.discarded_by OR NEW.discarded_at IS DISTINCT FROM OLD.discarded_at))
    OR (OLD.settled_at IS NOT NULL AND NEW.settled_at IS DISTINCT FROM OLD.settled_at)
    OR (NEW.status = OLD.status AND (
       NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
    OR NEW.discarded_by IS DISTINCT FROM OLD.discarded_by OR NEW.discarded_at IS DISTINCT FROM OLD.discarded_at
    OR NEW.settled_at IS DISTINCT FROM OLD.settled_at)) THEN
    RAISE EXCEPTION 'A reply keeps the record of each step it took'
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'inbox_replies',
        CONSTRAINT = 'inbox_replies_guard';
  END IF;
  RETURN NEW;
END $$;
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.buyer_links_guard() OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;
