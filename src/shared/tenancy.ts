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
  MAX_GLOBAL_SENDS_PER_DAY?: string;
}

export function domainIds(principal: Principal, action: string) {
  return JSON.stringify(principal.scopes.filter(s => s.startsWith(action + ':')).map(s => s.slice(action.length + 1)));
}

export class ToolError extends Error {
  constructor(public code: string, public details: Record<string, unknown> = {}, public retryable = false) {
    super(code);
  }
}
