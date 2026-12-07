ALTER TABLE threads ADD COLUMN stage TEXT;
ALTER TABLE threads ADD COLUMN next_action TEXT;
ALTER TABLE threads ADD COLUMN followup_due_at INTEGER;
ALTER TABLE threads ADD COLUMN lead_url TEXT;
