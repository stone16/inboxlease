ALTER TABLE outbound ADD COLUMN transport TEXT NOT NULL DEFAULT 'worker_email'
  CHECK (transport IN ('worker_email','external_gmail','external_cf_api','external_outreach'));
ALTER TABLE outbound ADD COLUMN external_ref TEXT;
ALTER TABLE outbound ADD COLUMN sent_at INTEGER;
ALTER TABLE outbound ADD COLUMN superseded_by TEXT;
CREATE UNIQUE INDEX outbound_external_ref ON outbound(tenant_id,external_ref) WHERE external_ref IS NOT NULL;
-- Legacy receipts may repeat. Keep outbound_provider for lookups across all transports.
CREATE UNIQUE INDEX outbound_external_provider ON outbound(tenant_id,domain_id,provider_message_id)
  WHERE transport <> 'worker_email' AND provider_message_id IS NOT NULL;
DROP INDEX outbound_billable;
CREATE INDEX outbound_billable ON outbound(tenant_id,created_at)
  WHERE transport='worker_email' AND status NOT IN ('rejected','cancelled');

ALTER TABLE messages ADD COLUMN source TEXT NOT NULL DEFAULT 'cf_inbound'
  CHECK (source IN ('cf_inbound','external_gmail'));
ALTER TABLE messages ADD COLUMN external_ref TEXT;
CREATE UNIQUE INDEX messages_external_ref ON messages(tenant_id,domain_id,external_ref) WHERE external_ref IS NOT NULL;
CREATE UNIQUE INDEX messages_external_rfc ON messages(tenant_id,domain_id,rfc_message_id)
  WHERE source='external_gmail' AND rfc_message_id IS NOT NULL;

ALTER TABLE threads ADD COLUMN last_outbound_actor TEXT;
CREATE TABLE thread_external_refs (
  tenant_id TEXT NOT NULL, domain_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  provider TEXT NOT NULL, external_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,provider,external_id),
  FOREIGN KEY (tenant_id,domain_id,thread_id) REFERENCES threads(tenant_id,domain_id,id)
);
