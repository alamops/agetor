-- Phones and tablets in tabs of the browser panel, and which ones a project
-- uses unless another is chosen
-- (docs/architecture/devices.md). Additive only.

-- Which one, as `{id, name, os, fresh}`. NULL: the tab has a page.
ALTER TABLE browser_tabs ADD COLUMN device TEXT;

-- `{ios, android}`, each the id of a device. What is left out has no default.
ALTER TABLE crews ADD COLUMN devices TEXT NOT NULL DEFAULT '{}';
