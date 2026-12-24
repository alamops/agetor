-- What leads a v2 project next (docs/architecture/crew-lead.md): the harness,
-- model and effort the user picked while the orchestrator was at work, as JSON.
-- They apply when its turn has ended. Server-managed. Additive only.
ALTER TABLE crews ADD COLUMN lead_next TEXT;
