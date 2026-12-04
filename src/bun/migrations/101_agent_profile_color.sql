-- Agent colours (src/shared/agent-color.ts, docs/architecture/agent-profiles.md
-- "Colour"): an agent profile's palette key, or NULL for "no choice" (the UI
-- then derives a stable colour from the profile id). Validated by the routes
-- and the db module; no CHECK here so the palette can grow without a rebuild.
-- Additive, no backfill.
ALTER TABLE agent_profiles ADD COLUMN color TEXT;
