-- Hardens the pg_dump/pg_restore role (`tennis_restore`) so an uploaded backup
-- archive can NEVER escalate back to PostgreSQL superuser via `SET ROLE`.
--
-- Background:
--   migration 16 ran `GRANT <current_user> TO tennis_restore`. When the app
--   connects as the container's bootstrap superuser (`POSTGRES_USER`),
--   PostgreSQL 15 role membership allows `tennis_restore` to execute
--   `SET ROLE <superuser>` inside a malicious `.dump` and run `COPY ... PROGRAM`,
--   `lo_export`, or `ALTER SYSTEM` despite `NOSUPERUSER` on `tennis_restore`.
--
-- Fix:
--   1. Create a non-superuser schema owner role `tennis_app_owner`.
--   2. Transfer ownership of public schema objects (tables, sequences, views,
--      materialized views, functions) from any superuser owner to
--      `tennis_app_owner`, plus schema `public` and the current database.
--   3. Grant `tennis_app_owner` to `tennis_restore` (and `current_user` if not
--      superuser) and REVOKE every superuser role from `tennis_restore`.
--
-- Idempotent and safe on both Docker superuser setups and managed/K3s
-- non-superuser setups.
DO $$
DECLARE
  db_name text := current_database();
  cur_is_super boolean;
  su_role record;
  obj record;
BEGIN
  SELECT rolsuper INTO cur_is_super FROM pg_roles WHERE rolname = current_user;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tennis_restore') THEN
    BEGIN
      CREATE ROLE tennis_restore LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'not creating tennis_restore: % lacks CREATEROLE', current_user;
      RETURN;
    END;
  END IF;

  IF cur_is_super THEN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tennis_app_owner') THEN
      CREATE ROLE tennis_app_owner NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
    END IF;

    -- Transfer database and public schema ownership away from the superuser
    -- so tennis_restore (via tennis_app_owner) owns everything it must drop/recreate.
    EXECUTE format('ALTER DATABASE %I OWNER TO tennis_app_owner', db_name);
    EXECUTE 'ALTER SCHEMA public OWNER TO tennis_app_owner';

    FOR obj IN
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tableowner = current_user
    LOOP
      EXECUTE format('ALTER TABLE public.%I OWNER TO tennis_app_owner', obj.tablename);
    END LOOP;

    FOR obj IN
      SELECT sequencename FROM pg_sequences
      WHERE schemaname = 'public' AND sequenceowner = current_user
    LOOP
      EXECUTE format('ALTER SEQUENCE public.%I OWNER TO tennis_app_owner', obj.sequencename);
    END LOOP;

    FOR obj IN
      SELECT viewname FROM pg_views
      WHERE schemaname = 'public' AND viewowner = current_user
    LOOP
      EXECUTE format('ALTER VIEW public.%I OWNER TO tennis_app_owner', obj.viewname);
    END LOOP;

    FOR obj IN
      SELECT matviewname FROM pg_matviews
      WHERE schemaname = 'public' AND matviewowner = current_user
    LOOP
      EXECUTE format('ALTER MATERIALIZED VIEW public.%I OWNER TO tennis_app_owner', obj.matviewname);
    END LOOP;

    FOR obj IN
      SELECT p.oid::regprocedure AS proc_sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public' AND r.rolname = current_user
    LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO tennis_app_owner', obj.proc_sig);
    END LOOP;

    GRANT tennis_app_owner TO tennis_restore;
    EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO tennis_restore', db_name);
    GRANT ALL ON SCHEMA public TO tennis_restore;

    -- Critical: strip any direct membership in superuser roles so SET ROLE cannot escalate.
    FOR su_role IN
      SELECT r.rolname
      FROM pg_roles r
      JOIN pg_auth_members m ON m.roleid = r.oid
      JOIN pg_roles mem ON mem.oid = m.member
      WHERE r.rolsuper AND mem.rolname = 'tennis_restore'
    LOOP
      EXECUTE format('REVOKE %I FROM tennis_restore', su_role.rolname);
    END LOOP;
  ELSE
    -- Non-superuser deployment (e.g. CloudNativePG): ensure current_user is not superuser
    -- and grant it cleanly.
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO tennis_restore', db_name);
    GRANT ALL ON SCHEMA public TO tennis_restore;
  END IF;
END $$;
