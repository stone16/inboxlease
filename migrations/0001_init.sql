CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 3 AND 32 AND slug NOT GLOB '*[^a-z0-9-]*'),
  plan TEXT NOT NULL CHECK (plan IN ('self_hosted','free','pro','scale')),
  plan_status TEXT NOT NULL DEFAULT 'active' CHECK (plan_status IN ('active','trialing','past_due','canceled')),
  current_period_end INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
                    created_at INTEGER NOT NULL);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);  CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE login_tokens (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL, ip_hmac TEXT NOT NULL,
  expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX login_tokens_email ON login_tokens(email, created_at);  CREATE INDEX login_tokens_ip ON login_tokens(ip_hmac, created_at);

CREATE TABLE memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','approver')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX memberships_user ON memberships(user_id);

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','active','disabled')),
  auto_send INTEGER NOT NULL DEFAULT 0 CHECK (auto_send IN (0,1)),
  reply_sla_minutes INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX domains_active_name ON domains(name) WHERE status = 'active';
CREATE INDEX domains_tenant ON domains(tenant_id, status);

CREATE TABLE threads (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','a2a')),
  our_addr TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '', subject_key TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('triaged','claimed','needs_approval','waiting_reply','resolved','ignored')),
  tags TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority IN (1,2,3)),
  tainted INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT, lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER, last_inbound_at INTEGER, last_outbound_at INTEGER, last_actor TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, domain_id, id),
  FOREIGN KEY (tenant_id, domain_id) REFERENCES domains(tenant_id, id)
);
CREATE INDEX threads_queue ON threads(tenant_id, state, due_at);
CREATE INDEX threads_merge ON threads(tenant_id, domain_id, counterparty, subject_key, updated_at);
CREATE INDEX threads_live_leases ON threads(tenant_id, lease_until) WHERE state = 'claimed';
CREATE INDEX threads_lease ON threads(lease_until) WHERE state = 'claimed';

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, domain_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  rfc_message_id TEXT, in_reply_to TEXT,
  references_hdr TEXT,
  from_addr TEXT NOT NULL, from_name TEXT, reply_to TEXT,
  to_addrs TEXT NOT NULL,
  cc_addrs TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  received_at INTEGER NOT NULL,
  raw_key TEXT NOT NULL, raw_purged INTEGER NOT NULL DEFAULT 0,
  raw_sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  body_text TEXT,
  body_truncated INTEGER NOT NULL DEFAULT 0,
  entities TEXT NOT NULL DEFAULT '{}',
  parse_status TEXT NOT NULL CHECK (parse_status IN ('ok','deferred','failed')),
  UNIQUE (domain_id, raw_sha256),
  UNIQUE (tenant_id, domain_id, id),
  FOREIGN KEY (tenant_id, domain_id, thread_id) REFERENCES threads(tenant_id, domain_id, id)
);
CREATE INDEX messages_thread  ON messages(tenant_id, thread_id, received_at);
CREATE INDEX messages_rfcid   ON messages(tenant_id, domain_id, rfc_message_id);
CREATE INDEX messages_from    ON messages(tenant_id, domain_id, from_addr);
CREATE INDEX messages_dom_win ON messages(tenant_id, domain_id, received_at, size_bytes);
CREATE INDEX messages_ten_win ON messages(tenant_id, received_at, size_bytes);

CREATE TABLE outbound (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, domain_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  created_by TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held','queued','sending','sent','failed','rejected','unknown','cancelled')),
  from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL, original_body TEXT,
  in_reply_to TEXT, references_hdr TEXT,
  based_on_version INTEGER NOT NULL,
  policy_reasons TEXT NOT NULL DEFAULT '[]',
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, error TEXT,
  decided_by TEXT, decided_at INTEGER,
  decision_note TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, domain_id, thread_id) REFERENCES threads(tenant_id, domain_id, id)
);

CREATE UNIQUE INDEX outbound_one_inflight ON outbound(thread_id) WHERE status IN ('held','queued','sending','unknown');
CREATE INDEX outbound_due ON outbound(status, next_attempt_at);
CREATE UNIQUE INDEX outbound_idem ON outbound(tenant_id, created_by, idempotency_key);
CREATE INDEX outbound_creator  ON outbound(tenant_id, created_by, created_at);
CREATE INDEX outbound_to       ON outbound(tenant_id, domain_id, to_addr, status);
CREATE INDEX outbound_provider ON outbound(tenant_id, domain_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX outbound_billable ON outbound(tenant_id, created_at)
  WHERE status NOT IN ('rejected','cancelled');

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  agent_name TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  scopes TEXT NOT NULL CHECK (instr(scopes, char(92)) = 0 AND json_valid(scopes) AND json_type(scopes) = 'array'),
  sends_per_hour INTEGER NOT NULL DEFAULT 10,
  expires_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL,
  CHECK (NOT (json(scopes) LIKE '%"otp:%' AND json(scopes) LIKE '%"send:%'))
);
CREATE INDEX tokens_tenant ON tokens(tenant_id);

CREATE TABLE otp_codes (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, domain_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  to_addr TEXT NOT NULL, sender_domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('code','link')), secret TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  claimed_by TEXT, claimed_at INTEGER,
  received_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, domain_id, message_id) REFERENCES messages(tenant_id, domain_id, id)
);
CREATE INDEX otp_lookup ON otp_codes(tenant_id, domain_id, expires_at);
CREATE INDEX otp_purge  ON otp_codes(expires_at);

CREATE TABLE webhooks (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  url TEXT NOT NULL CHECK (url LIKE 'https://%'),
  domains TEXT NOT NULL DEFAULT '["*"]', events TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, id)
);
CREATE INDEX webhooks_tenant ON webhooks(tenant_id, active);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, webhook_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','delivered','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
  locked_until INTEGER,
  last_error TEXT, created_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, webhook_id) REFERENCES webhooks(tenant_id, id)
);
CREATE INDEX deliveries_due ON deliveries(status, next_attempt_at);
CREATE INDEX deliveries_tenant ON deliveries(tenant_id, status);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL, domain_id TEXT, thread_id TEXT, target_id TEXT,
  detail TEXT,
  FOREIGN KEY (tenant_id, domain_id) REFERENCES domains(tenant_id, id)
);
CREATE INDEX audit_thread ON audit_log(tenant_id, thread_id, at);
CREATE INDEX audit_domain ON audit_log(tenant_id, domain_id, at);
CREATE INDEX audit_actor  ON audit_log(tenant_id, actor, at);
