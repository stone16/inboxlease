ALTER TABLE login_tokens ADD COLUMN send_reserved INTEGER NOT NULL DEFAULT 1 CHECK (send_reserved IN (0,1));
CREATE INDEX login_tokens_send_day ON login_tokens(created_at) WHERE send_reserved=1;

ALTER TABLE outbound ADD COLUMN sending_started_at INTEGER;
CREATE INDEX outbound_send_day ON outbound(COALESCE(sending_started_at,updated_at),tenant_id)
  WHERE status IN ('sending','sent','unknown');
