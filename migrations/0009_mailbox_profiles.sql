ALTER TABLE domains ADD COLUMN display_name TEXT;
ALTER TABLE domains ADD COLUMN footer_text TEXT;
ALTER TABLE outbound ADD COLUMN from_name TEXT;
ALTER TABLE outbound ADD COLUMN agent_note TEXT;

CREATE TABLE mailbox_profiles (
  tenant_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  addr TEXT NOT NULL,
  display_name TEXT,
  footer_text TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, domain_id, addr),
  FOREIGN KEY (tenant_id, domain_id) REFERENCES domains(tenant_id, id)
);
CREATE INDEX outbound_held_age ON outbound(created_at) WHERE status='held';
