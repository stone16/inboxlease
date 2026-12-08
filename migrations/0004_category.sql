ALTER TABLE threads ADD COLUMN category TEXT NOT NULL DEFAULT 'primary' CHECK (category IN ('primary','updates'));
CREATE INDEX threads_mailbox ON threads(tenant_id, our_addr, category, updated_at);
