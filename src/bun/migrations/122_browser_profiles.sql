-- Profiles of Agetor's own browser (docs/architecture/browser.md#profiles).
-- Additive only.

CREATE TABLE browser_profiles (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  -- The name in lower case: no two are alike.
  name_key   TEXT NOT NULL UNIQUE,
  color      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO browser_profiles (id, name, name_key, color, created_at) VALUES ('main', 'Main', 'main', 'blue', 0);

ALTER TABLE browser_tabs ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'main';
-- What its new tabs start with. NULL: Main.
ALTER TABLE crews ADD COLUMN browser_profile TEXT;
