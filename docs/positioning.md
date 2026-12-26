# InboxLease: the agent email control plane

InboxLease is an Agent Email Control Plane: an MCP safety gate between AI agents and a mailbox. In Core `main` at `35a7401` (package 0.1.7, latest tagged release `v0.1.5`), an agent token can hold three scopes (`read`, `draft`, `otp`) and zero send scopes. Every reply an agent drafts waits for a human approver before it reaches the mail provider.

This page states what that gate does today and what is still planned. Each claim links to the code that implements it and carries one of three labels:

- **Shipped**: in Core `main` with test coverage, or live on the hosted service.
- **Partial**: shipped with a documented gap.
- **Planned**: an architecture goal with no code in Core yet.

## Pipes, valves and a dashboard

Resend, Amazon SES and Postmark are email pipes. They take a message from a caller holding an API key and deliver it at the volume and reputation of that account. They assume the caller already decided what to send.

An agent is a different kind of caller. It reads untrusted mail, writes model-generated text and can repeat an action after a retry or crash. InboxLease gives that caller a valve and gives the operator a dashboard:

- The valve decides which domains an agent can read, which thread it may draft for and whether a draft may leave.
- The dashboard is the console. It shows held drafts, sends, uncertain outcomes and the audit trail.

LLM teams already run this split. Portkey and Langfuse sit between an application and its model providers to hold keys, apply policy and record traces, while the provider still runs the model. InboxLease applies the same split to email: the provider keeps delivery and reputation, and InboxLease keeps the decision and the record.

| Layer | Owns | Examples |
| --- | --- | --- |
| Mail pipe | Delivery, sending reputation, provider quota | Cloudflare Email Sending (the Core send path today), Resend, Amazon SES, Postmark, SMTP |
| Agent control plane | Scopes, leases, approval, audit, untrusted-content marking | InboxLease |
| Agent | Reading, triage, drafting | Any MCP or A2A client |

## Limits InboxLease does not remove

**Sending volume is bounded.** InboxLease adds caps on top of the provider. It never lifts them.

| Layer | Limit | Source |
| --- | --- | --- |
| Provider | Cloudflare Email Sending rate, daily and recipient restrictions. Rate and daily-limit errors retry up to four times, then the send fails. | [`dispatch.ts`](../src/engine/outbound/dispatch.ts) |
| Instance | `MAX_GLOBAL_SENDS_PER_DAY`, default 100 per UTC day across all workspaces. It counts messages that are sending, sent or Unknown. Mail over the cap stays queued for a later run. | [`dispatch.ts`](../src/engine/outbound/dispatch.ts), [`wrangler.example.jsonc`](../wrangler.example.jsonc), [deployment](deploy.md#security-settings) |
| Workspace | Hosted plans: Free 20 per day and 100 per month, Pro 300 and 3,000, Scale 3,000 and 30,000. Self-hosted workspaces have no plan cap. | [`provider.ts`](../src/billing/provider.ts) |
| Agent | 10 draft submissions per hour by default | [`0001_init.sql`](../migrations/0001_init.sql), [`state.ts`](../src/core/state.ts) |

**Reputation belongs to the sending domain and the provider account.** Approval cuts down unwanted sends. It cannot restore a domain that recipients or a provider already flagged, and it cannot raise a provider's limits.

**Prompt injection is reduced, never eliminated.** The controls below mark and flag hostile mail and keep a person in front of every agent send. A model can still follow instructions hidden in mail it reads, and an approver can still approve a manipulated draft.

## Four capabilities

| Capability | Status | Since |
| --- | --- | --- |
| 1. Draft, then a human sends | Shipped. Injection detection is Partial. | `v0.1.0` |
| 2. Scoped, revocable access with provider keys kept out of agent hands | Shipped. Per-task token lifetimes are Partial. | `v0.1.0` |
| 3. MCP, A2A, thread grouping, claim fencing and OTP | MCP, fencing and OTP isolation Shipped. A2A, thread grouping and OTP detection Partial. | MCP `v0.1.0`, A2A `v0.1.5` |
| 4. Audit and tenant isolation | Shipped for most writes and for OTP reads. Thread reads, claims, the start of dispatch and the console audit view Partial. | `v0.1.0` |

### 1. Draft, then a human sends

**Shipped**

- Token issuance accepts only `read`, `draft`, `sync` and `otp` scopes ([`quota.ts`](../src/core/quota.ts)). The console offers Reader, Worker, Syncer and OTP reader presets and no direct-send option ([`agents.ts`](../src/console/agents.ts)).
- `submit_reply` stores every agent draft as `held` with the reason `AUTO_SEND_OFF`. It adds `FIRST_CONTACT`, `TAINTED`, `AUTOMATED_SENDER` and `CODE_LIKE` when they apply ([`policy.ts`](../src/core/policy.ts), [`state.ts`](../src/core/state.ts)).
- The agent supplies only the body. Core takes the sender, recipient and subject from the thread.
- An approver can approve the original, approve an edit or reject with a reason. If new mail lands on the thread after approval and before dispatch, the reply returns to review.
- When the provider result is ambiguous, the send becomes Unknown and is never retried automatically. A person checks the provider record and reconciles it ([`dispatch.ts`](../src/engine/outbound/dispatch.ts)).

Tests: `approves, edits, rejects and reconciles unknown sends through the queue` and `re-holds an approved reply when new mail lands and never retries unknown sends`.

**Prompt injection: Partial**

- MCP thread responses wrap external text in a nonce-marked `EXTERNAL_EMAIL` envelope and put sender-controlled fields under `untrusted` ([`safety.ts`](../src/shared/safety.ts), [`tools.ts`](../src/engine/mcp/tools.ts)).
- Intake flags `suspected_injection`, `reply_to_mismatch` and DMARC failures. Any of the three taints the thread, and drafts on a tainted thread show as risk items in the approval queue ([`handler.ts`](../src/engine/inbound/handler.ts)).
- The gap: detection matches patterns and misses paraphrased instructions. The envelope is a convention the model can ignore. Approval gives a person the chance to stop a manipulated draft. It does not stop the agent from reading that mail or from calling other tools its token allows, such as `set_followup`. Approver fatigue is a real failure mode.

### 2. Scoped, revocable access with provider keys kept out of agent hands

**Shipped**

- A scope pairs an action with one domain ID, or with `*` (**All domains** in the console), for example `read:<domain ID>` or `draft:*`. `*` covers every active domain in the workspace, including domains activated later. Each MCP tool call checks the workspace, the action and that the domain is still active; tool discovery lists all tools to every token. Disabling a domain removes agent access to it ([`lease.ts`](../src/core/lease.ts), [`tools.ts`](../src/engine/mcp/tools.ts)).
- Revoking a token under **Settings → API keys** takes effect on the next request. Tokens expire 90 days after issue. Core stores only a SHA-256 digest of the secret and shows the secret once ([`bearer.ts`](../src/auth/bearer.ts), [`agents.ts`](../src/console/agents.ts)).
- `claim_thread` grants a thread lease of 60 to 900 seconds (default 300) with a fence number. A draft is accepted only with a live lease, the current fence and the current thread version. Expired leases are recovered by the scheduler and recorded in the audit log ([`state.ts`](../src/core/state.ts)).
- Agents never hold provider credentials. Core sends through the Worker's `EMAIL` binding, which a bearer token cannot reach. Each webhook gets its own signing secret, derived from a Worker secret that agents never see.

Tests: `issues read-only tokens across selected domains and rejects expired or revoked credentials` and `fences simultaneous lease claims and enforces domain scope and single inflight sender`.

**Partial**

- Agent tokens last 90 days. Thread leases are short-lived; tokens are not yet issued per task with minute-scale lifetimes.

### 3. MCP, A2A, thread grouping, claim fencing and OTP

**Shipped**

- MCP over Streamable HTTP with eleven tools. Schemas are published at `/docs/mcp-schema.json` ([agent guide](agents.md)).
- One live lease per thread. A second claimer gets `LEASE_CONFLICT` and a stale fence gets `LEASE_LOST`. `submit_reply` takes an idempotency key: a replay returns the first result, and a changed body under the same key returns `IDEMPOTENCY_MISMATCH`. A thread can have one outbound reply in flight.
- OTP: for a message up to 2 MiB, intake detects a code or sign-in link and writes the raw message under a tenant-scoped ephemeral prefix. The stored subject and body are placeholders, so thread reads do not return a detected code. `get_otp` needs a separate `otp` scope and claims the newest match for one agent, which can read it again for 60 seconds. Codes expire ten minutes after receipt and the scheduler purges them ([`otp.ts`](../src/engine/inbound/otp.ts), [`handler.ts`](../src/engine/inbound/handler.ts)).

Test: `isolates OTP before archive, makes it single-consumer and physically purges it`.

**Partial**

- A2A 1.0 JSON-RPC with an Agent Card covers one skill: a read-only status lookup for a known thread. The lookup creates no tasks, so `ListTasks` succeeds with an empty page. `GetTask`, `CancelTask` and a `SendMessage` that targets a task return `-32001`. Streaming, task subscriptions and the extended card return `-32004`, and the four push-notification configuration methods return `-32003`. Drafting stays on MCP ([`server.ts`](../src/engine/a2a/server.ts), [A2A contract](agents.md#a2a-thread-status)).
- Thread grouping first matches `In-Reply-To` and `References` against inbound and sent message IDs, with no age limit. Without a header match, it falls back to the same address pair and normalized subject on a thread updated in the last 60 days ([`thread.ts`](../src/engine/inbound/thread.ts)). A new conversation that reuses a subject can join a recent thread. A reply without matching reply headers starts a new thread if its subject changed or the old thread has not been updated for 60 days.
- OTP detection depends on keywords such as "verification code" or "one-time". A code sent without those words arrives as normal mail. Messages over 2 MiB skip detection, so thread reads return their subject even when it contains a code.

### 4. Audit and tenant isolation

**Shipped**

- Most thread and outbound state changes commit in the same D1 batch as their audit row; the exceptions are listed under Partial. Recorded actions include `outbound.submit`, the approver decisions (`approve`, `reject`, `confirm_sent`, `retry`, `void`), send outcomes, `thread.release`, `thread.resolve`, `thread.set_followup`, `thread.label`, `lease.expire`, `otp.read`, `inbound.received` and `inbound.fuse`. The console shows an audit timeline for the workspace on **Usage** and for each thread on its page.
- Every tenant query is scoped by tenant ID, and child rows use composite tenant and domain keys. A boundary test rejects SQL that projects a tenant ID without filtering by it ([`boundaries.test.ts`](../test/boundaries.test.ts)).
- The API host and app host are separate. Raw mail downloads require an authorized message row and the matching tenant and domain archive prefix ([security model](security-model.md)).

**Partial**

- MCP thread reads (`list_threads`, `get_thread`), A2A lookups, `claim_thread` and the dispatch step that moves a queued reply to sending do not write audit rows ([`dispatch.ts`](../src/engine/outbound/dispatch.ts)). The thread keeps the last actor, and the send outcome that follows is audited.
- Each console audit timeline shows only the latest 100 rows. Older rows stay in D1, but the console has no audit search, paging or export. Search lives on the **Mail** thread list and matches subject and counterparty.
- Audit rows live in the same database as the mail metadata, with no tamper-evident chain.

## Two ways to run it

### Hosted

**Shipped:** a hosted workspace at [inboxlease.dev](https://inboxlease.dev/) with Magic Link sign-in, the console and the MCP endpoint `https://api.inboxlease.dev/mcp`. An InboxLease administrator activates each hosted mail domain before use.

**Planned:** a five-minute path from signup to an agent reading its first thread, comparable to AgentMail. That requires InboxLease-operated addresses and sending infrastructure kept apart from customer-owned domains, so hosted sending reputation stands on its own. Core has no code for this yet.

### Bring your own domain and provider (BYO)

**Shipped:** run Core on your own Cloudflare account ([deployment](deploy.md)). Mail uses your domain, Email Routing and Email Sending, under your Cloudflare quotas and reputation. Hosted plan caps do not apply. The instance and agent limits above still do.

**Planned:** the hosted control plane in front of a provider you already use, such as Resend, Amazon SES or SMTP. Core sends only through Cloudflare Email Sending today and contains no adapter for those providers ([`dispatch.ts`](../src/engine/outbound/dispatch.ts)). The architecture goals:

- Mail leaves from your domain through your provider account, under your quota and sending reputation.
- The InboxLease subscription pays for the control plane: approval, scopes, leases and audit. Your provider bills you for sending volume.
- Each BYO workspace sends with its own domain and provider credentials. Bounces and complaints then land on the customer's own account and stay apart from hosted mail and other customers. How far that separation holds also depends on the provider, for example when it routes several accounts through a shared IP pool.
- Provider credentials stay inside the control plane. Agent tokens never carry them, the same rule as today.

## Open loops

- Per-task agent tokens with lifetimes in minutes. Today: 90 days.
- Audit rows for MCP reads, A2A lookups and claims.
- Provider adapters for Resend, Amazon SES and SMTP.
- Hosted five-minute onboarding on isolated sending infrastructure.
- Injection detection beyond pattern matching.

This page changes when a row's status changes. Each label must point to code and a test in Core.
