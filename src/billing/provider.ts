export type Plan = 'self_hosted' | 'free' | 'pro' | 'scale';
export type PlanStatus = 'active' | 'trialing' | 'past_due' | 'canceled';
export interface BillingPlan {
  plan: Plan;
  plan_status: PlanStatus;
  current_period_end: number | null;
}

export interface SubscriptionSnapshot {
  tenantId: string;
  customerRef: string;
  subRef: string;
  priceRef: string;
  status: PlanStatus;
  currentPeriodEnd: number | null;
}

export interface PaymentProvider {
  readonly id: 'dodo' | 'stripe';
  createCheckout(input: { tenantId: string; plan: 'pro' | 'scale'; customerRef: string | null }): Promise<{url:string}>;
  verifyWebhook(request: Request): Promise<{eventId:string; subRef:string} | null>;
  fetchSubscription(subRef: string): Promise<SubscriptionSnapshot>;
  portalUrl(customerRef: string): Promise<string>;
}

export function effectivePlan(tenant: BillingPlan, now: number): Plan {
  if (tenant.plan === 'self_hosted' || tenant.plan_status === 'active' || tenant.plan_status === 'trialing') return tenant.plan;
  if (tenant.plan_status === 'past_due' && tenant.current_period_end !== null &&
      now < tenant.current_period_end + 7 * 86400) return tenant.plan;
  return 'free';
}

const MiB = 1024 * 1024;
const standardBurst = [200, 256 * MiB, 1000, 1024 * MiB] as const;
export const plans = {
  self_hosted: { domains: null, tokens: null, webhooks: null, leases: null, outboundMonth: null, outboundDay: null, inboundMonth: null, burst: standardBurst },
  free: { domains: 1, tokens: 3, webhooks: 1, leases: 2, outboundMonth: 100, outboundDay: 20, inboundMonth: 500, burst: [50, 64 * MiB, 100, 128 * MiB] },
  pro: { domains: 5, tokens: 20, webhooks: 5, leases: 20, outboundMonth: 3000, outboundDay: 300, inboundMonth: 10000, burst: standardBurst },
  scale: { domains: 25, tokens: 100, webhooks: 20, leases: 200, outboundMonth: 30000, outboundDay: 3000, inboundMonth: 100000, burst: [500, 1024 * MiB, 5000, 4096 * MiB] },
} as const;
