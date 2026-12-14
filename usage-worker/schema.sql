-- The usage Worker's D1 database. Apply with:
--   npx wrangler@4 d1 execute seadex-companion-usage --remote --file=schema.sql
-- Only calendar days are kept, never times, and nothing about where a report came from. Every row belongs to one
-- app (`apps.ts`), so installs of different apps are counted apart.

-- One row per app and install: when it was first and last seen, and its latest report without the install ID.
CREATE TABLE IF NOT EXISTS installs (
  app TEXT NOT NULL,
  install_id TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  report TEXT NOT NULL,
  PRIMARY KEY (app, install_id)
);
CREATE INDEX IF NOT EXISTS installs_app_last_seen ON installs (app, last_seen);

-- One row per app, install and day it reported, for daily, weekly and monthly active counts.
CREATE TABLE IF NOT EXISTS active_days (
  app TEXT NOT NULL,
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY (app, day, install_id)
) WITHOUT ROWID;
