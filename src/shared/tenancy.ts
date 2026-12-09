export interface Principal {
  tenantId: string;
  agent: string;
  scopes: string[];
  sendsPerHour: number;
}

export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  EMAIL: SendEmail;
  API_HOST: string;
  APP_HOST: string;
  LOGIN_FROM: string;
  WEBHOOK_MASTER_KEY: string;
  OPEN_SIGNUP?: string;
  AUTH_MODE?: string;
  CONSOLE_AUTH?: string;
  SESSION_PEPPER?: string;
  POLICY_AUD?: string;
  TEAM_DOMAIN?: string;
  MAX_GLOBAL_SENDS_PER_DAY?: string;
  OUTBOUND_RESERVED_TENANT?: string;
  OUTBOUND_RESERVED_SENDS_PER_DAY?: string;
  LEAD_URL_PREFIX?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  MAX_LOGIN_SENDS_PER_DAY?: string;
  INBOUND_BURST_TENANTS?: string;
  WEBHOOK_DENY_HOSTS?: string;
  BILLING_PATH?: string;
  SUPPORT_EMAIL?: string;
}

export function domainIds(principal: Principal, action: string) {
  return JSON.stringify(principal.scopes.filter(s => s.startsWith(action + ':')).map(s => s.slice(action.length + 1)));
}

export class ToolError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;

  constructor(code: string, details: Record<string, unknown> = {}, retryable = false) {
    super(code);
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}
