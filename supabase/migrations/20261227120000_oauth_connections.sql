-- The `oauth` connection tier: Etsy, Klaviyo, Shippo and Faire through our own OAuth apps
-- (docs/requirements/connections.md C-35..C-39). Two tenant tables only the worker (service role)
-- reads: a waiting attempt with its sealed verifier and tokens, and one sealed credential row per
-- live connection. The runtime role gets no grant on either. It confirms a connection by inserting
-- the row; a trigger owned by zs_dispatcher moves the sealed tokens in that same transaction.

-- C-7: tier also 'oauth'. connections_account_by_tier already says composio rows alone name an account.
ALTER TABLE public.connections DROP CONSTRAINT connections_tier;
ALTER TABLE public.connections ADD CONSTRAINT connections_tier CHECK (tier IN ('composio', 'native', 'oauth'));

CREATE TABLE public.connection_oauth_attempts (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  id uuid NOT NULL,
  connection_id uuid NOT NULL,
  toolkit text NOT NULL CONSTRAINT connection_oauth_attempts_toolkit CHECK (toolkit ~ '^[a-z0-9_-]{1,40}$'),
  -- The member who started it; null once that member is removed, which no confirm can then match.
  created_by uuid,
  -- base64url SHA-256 of the browser key (C-5) and of the random OAuth state (C-36).
  browser_hash text NOT NULL CONSTRAINT connection_oauth_attempts_browser_hash CHECK (browser_hash ~ '^[A-Za-z0-9_-]{43}$'),
  state_hash text NOT NULL CONSTRAINT connection_oauth_attempts_state_hash CHECK (state_hash ~ '^[A-Za-z0-9_-]{43}$'),
  status public.connection_attempt_status NOT NULL DEFAULT 'started',
  -- Set before the worker sends the code, which it sends once.
  session_presented_at timestamptz,
  verifier_sealed text CONSTRAINT connection_oauth_attempts_verifier CHECK (char_length(verifier_sealed) BETWEEN 40 AND 4200),
  verifier_key_id text CONSTRAINT connection_oauth_attempts_verifier_key CHECK (verifier_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  access_sealed text CONSTRAINT connection_oauth_attempts_access CHECK (char_length(access_sealed) BETWEEN 40 AND 4200),
  access_key_id text CONSTRAINT connection_oauth_attempts_access_key CHECK (access_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  access_expires_at timestamptz,
  refresh_sealed text CONSTRAINT connection_oauth_attempts_refresh CHECK (char_length(refresh_sealed) BETWEEN 40 AND 4200),
  refresh_key_id text CONSTRAINT connection_oauth_attempts_refresh_key CHECK (refresh_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  -- The account the identity read verified (C-37), set with status verified.
  external_account_id text CONSTRAINT connection_oauth_attempts_external_length CHECK (char_length(external_account_id) BETWEEN 1 AND 64),
  account_domain text CONSTRAINT connection_oauth_attempts_domain_length CHECK (char_length(account_domain) BETWEEN 1 AND 253),
  account_label text CONSTRAINT connection_oauth_attempts_label_length CHECK (char_length(account_label) BETWEEN 1 AND 120),
  last_error_code text CONSTRAINT connection_oauth_attempts_error_code CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  revoke_outcome text CONSTRAINT connection_oauth_attempts_revoke_outcome CHECK (revoke_outcome IN ('revoked', 'failed')),
  claimed_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT connection_oauth_attempts_connection UNIQUE (tenant_id, connection_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES public.tenant_members(tenant_id, id) ON DELETE SET NULL (created_by),
  CONSTRAINT connection_oauth_attempts_key_ids CHECK (
    (verifier_sealed IS NULL) = (verifier_key_id IS NULL)
    AND (access_sealed IS NULL) = (access_key_id IS NULL)
    AND (refresh_sealed IS NULL) = (refresh_key_id IS NULL)),
  CONSTRAINT connection_oauth_attempts_verified CHECK (status <> 'verified' OR (
    external_account_id IS NOT NULL AND account_domain IS NOT NULL AND account_label IS NOT NULL AND access_sealed IS NOT NULL)),
  -- A finished attempt keeps no secret.
  CONSTRAINT connection_oauth_attempts_blank CHECK (status NOT IN ('confirmed', 'cancelled', 'swept') OR (
    verifier_sealed IS NULL AND access_sealed IS NULL AND refresh_sealed IS NULL))
);
CREATE INDEX connection_oauth_attempts_tenant_id_created_by_idx ON public.connection_oauth_attempts (tenant_id, created_by);
CREATE INDEX connection_oauth_attempts_sweep ON public.connection_oauth_attempts (expires_at)
  WHERE status IN ('started', 'verified', 'cancelling');

CREATE TABLE public.connection_credentials (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  access_sealed text NOT NULL CONSTRAINT connection_credentials_access CHECK (char_length(access_sealed) BETWEEN 40 AND 4200),
  access_key_id text NOT NULL CONSTRAINT connection_credentials_access_key CHECK (access_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  -- Null: the provider documents no end.
  access_expires_at timestamptz,
  refresh_sealed text CONSTRAINT connection_credentials_refresh CHECK (char_length(refresh_sealed) BETWEEN 40 AND 4200),
  refresh_key_id text CONSTRAINT connection_credentials_refresh_key CHECK (refresh_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  -- Fences a refresh: a pair is stored only over the generation it was refreshed from.
  generation bigint NOT NULL DEFAULT 1 CONSTRAINT connection_credentials_generation CHECK (generation >= 1),
  -- The refresh lock (C-39): one worker refreshes a connection at a time.
  held_until timestamptz,
  holder uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, connection_id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES public.connections(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT connection_credentials_key_ids CHECK ((refresh_sealed IS NULL) = (refresh_key_id IS NULL))
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['connection_oauth_attempts', 'connection_credentials'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_scope ON public.%I TO authenticated, zs_dispatcher
      USING (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid)
      WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid)$p$, t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, authenticated, service_role', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON public.connection_oauth_attempts TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.connection_credentials TO service_role;

-- C-38: the insert that confirms an oauth connection takes the sealed tokens of its verified
-- attempt: same tenant (the one in context), connection, toolkit, account and member. The attempt is
-- locked, so a cancel that holds it first wins. AFTER INSERT, so the credentials' foreign key holds.
CREATE FUNCTION public.connections_take_oauth_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  attempt record;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'Tenant % is not in context', NEW.tenant_id
      USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'connections';
  END IF;
  SELECT a.id, a.access_sealed, a.access_key_id, a.access_expires_at, a.refresh_sealed, a.refresh_key_id
    INTO attempt FROM public.connection_oauth_attempts a
   WHERE a.tenant_id = NEW.tenant_id AND a.connection_id = NEW.id AND a.status = 'verified' AND a.toolkit = NEW.toolkit
     AND a.account_domain = NEW.account_domain AND a.external_account_id = NEW.external_account_id AND a.created_by = NEW.connected_by
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No verified attempt for this connection'
      USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'connections', CONSTRAINT = 'connections_verified_attempt';
  END IF;
  INSERT INTO public.connection_credentials
    (tenant_id, connection_id, access_sealed, access_key_id, access_expires_at, refresh_sealed, refresh_key_id, created_at, updated_at)
    VALUES (NEW.tenant_id, NEW.id, attempt.access_sealed, attempt.access_key_id, attempt.access_expires_at,
      attempt.refresh_sealed, attempt.refresh_key_id, NEW.created_at, NEW.created_at);
  UPDATE public.connection_oauth_attempts
     SET status = 'confirmed', verifier_sealed = NULL, verifier_key_id = NULL, access_sealed = NULL, access_key_id = NULL,
         refresh_sealed = NULL, refresh_key_id = NULL, updated_at = NEW.created_at
   WHERE tenant_id = NEW.tenant_id AND id = attempt.id;
  RETURN NULL;
END $$;
CREATE TRIGGER connections_take_oauth_attempt AFTER INSERT ON public.connections
  FOR EACH ROW WHEN (NEW.tier = 'oauth') EXECUTE FUNCTION public.connections_take_oauth_attempt();
GRANT SELECT (tenant_id, id, connection_id, toolkit, created_by, status, external_account_id, account_domain,
    access_sealed, access_key_id, access_expires_at, refresh_sealed, refresh_key_id),
  UPDATE (status, verifier_sealed, verifier_key_id, access_sealed, access_key_id, refresh_sealed, refresh_key_id, updated_at)
  ON public.connection_oauth_attempts TO zs_dispatcher;
GRANT INSERT (tenant_id, connection_id, access_sealed, access_key_id, access_expires_at, refresh_sealed, refresh_key_id, created_at, updated_at)
  ON public.connection_credentials TO zs_dispatcher;

-- C-21, C-35: only the worker binds a native row; an oauth row needs a verified attempt instead (the
-- trigger above). The rest of this guard is unchanged. CREATE OR REPLACE needs ownership; the
-- migrator reaches zs_function_owner as in 20261018090000.
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    IF NOT (pg_has_role(current_user, 'zs_function_owner', 'SET') AND pg_has_role(current_user, 'zs_function_owner', 'USAGE')) THEN
      EXECUTE format('GRANT zs_function_owner TO %I WITH INHERIT TRUE, SET TRUE', current_user);
    END IF;
  ELSIF NOT pg_has_role(current_user, 'zs_function_owner', 'MEMBER') THEN
    EXECUTE format('GRANT zs_function_owner TO %I', current_user);
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.connections_native_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  worker boolean := current_user <> 'authenticated' AND (
    coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false)
    OR (pg_catalog.pg_has_role(current_user, 'service_role', 'MEMBER')
        AND NOT pg_catalog.pg_has_role(current_user, 'authenticated', 'MEMBER')));
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.tier NOT IN ('composio', 'oauth') AND NOT worker THEN
      RAISE EXCEPTION 'Only the worker binds a native connection'
        USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'connections';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tier IS DISTINCT FROM OLD.tier THEN
    RAISE EXCEPTION 'A connection tier cannot change' USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'connections';
  END IF;
  IF (NEW.account_domain IS DISTINCT FROM OLD.account_domain OR NEW.external_account_id IS DISTINCT FROM OLD.external_account_id)
     AND NOT (worker AND OLD.tier = 'native' AND OLD.status = 'disconnected' AND NEW.status = 'disconnected'
              AND NEW.account_domain = 'redacted.invalid' AND NEW.external_account_id = 'redacted') THEN
    RAISE EXCEPTION 'A connection''s store cannot change' USING ERRCODE = 'insufficient_privilege', SCHEMA = 'public', TABLE = 'connections';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.connections_take_oauth_attempt() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.connections_take_oauth_attempt() FROM anon;
  END IF;
END $$;
GRANT CREATE ON SCHEMA public TO zs_dispatcher;
ALTER FUNCTION public.connections_take_oauth_attempt() OWNER TO zs_dispatcher;
REVOKE CREATE ON SCHEMA public FROM zs_dispatcher;
