-- An Agent whose tasks do not get the browser (docs/architecture/browser.md#agents).
-- Additive only. The same switch of a pipeline step is part of its graph.
ALTER TABLE agent_profiles ADD COLUMN browser_off INTEGER NOT NULL DEFAULT 0 CHECK (browser_off IN (0, 1));
