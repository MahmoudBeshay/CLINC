-- Dev environment only (docker-compose). Creates the restricted app role and dev+test DBs.
-- Prisma migrations run as cms_app; prisma/lockdown.mjs then revokes UPDATE/DELETE on audit_log.
CREATE ROLE cms_app LOGIN PASSWORD 'cms_app' CREATEDB; -- CREATEDB: required for Prisma shadow DB (dev role only)
CREATE DATABASE cms OWNER cms_app;
CREATE DATABASE cms_test OWNER cms_app;
GRANT ALL PRIVILEGES ON DATABASE cms TO cms_app;
GRANT ALL PRIVILEGES ON DATABASE cms_test TO cms_app;
