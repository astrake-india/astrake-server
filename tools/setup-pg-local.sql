-- tools/setup-pg-local.sql
-- Run once as postgres superuser:
-- psql -U postgres -f tools/setup-pg-local.sql

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'astrake_test') THEN
    CREATE USER astrake_test WITH PASSWORD 'astrake_test';
  END IF;
END
$$;

SELECT 'User astrake_test ensured.' AS status;

CREATE DATABASE astrake_test OWNER astrake_test;

\c astrake_test

GRANT ALL PRIVILEGES ON DATABASE astrake_test TO astrake_test;

CREATE SCHEMA IF NOT EXISTS astrake_test_schema AUTHORIZATION astrake_test;

GRANT ALL ON SCHEMA astrake_test_schema TO astrake_test;
GRANT ALL ON SCHEMA public TO astrake_test;

SELECT 'Local test database ready.' AS status;
