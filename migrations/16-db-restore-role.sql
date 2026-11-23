-- Provisions the role that pg_dump/pg_restore connect as (DB_RESTORE_USER).
--
-- The schema owner (DB_USER) is a Postgres superuser in the container image, and
-- the restore endpoint replays an UPLOADED archive with the connecting role's
-- rights. Superuser rights reach COPY ... PROGRAM, lo_export and ALTER SYSTEM —
-- i.e. the container filesystem and every database in the cluster. This role is
-- a member of the owner role, which is enough to drop and recreate every app
-- object (Postgres ownership checks accept role membership), but it is not a
-- superuser, so a crafted archive cannot escalate or touch the host.
--
-- Idempotent: re-running it is a no-op, and a host whose app role cannot create
-- roles reports a NOTICE instead of failing the deployment (set
-- DB_RESTORE_USER empty there to fall back to DB_USER).
DO $$
DECLARE
  owner_name text := current_user;
  db_name text := current_database();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tennis_restore') THEN
    BEGIN
      CREATE ROLE tennis_restore LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'not creating tennis_restore: % lacks CREATEROLE; leave DB_RESTORE_USER empty', owner_name;
      RETURN;
    END;
  END IF;

  EXECUTE format('GRANT %I TO tennis_restore', owner_name);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO tennis_restore', db_name);
  EXECUTE 'GRANT ALL ON SCHEMA public TO tennis_restore';
END $$;
