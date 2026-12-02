# Architecture

One Worker serves two hosts. The API host offers POST `/mcp` and GET `/healthz`. The app host serves `/auth/*` and the console, with tenant-specific links under `/t/<slug>/console/*`. A sole member tenant can also use `/console/*` directly.

Email Routing resolves the recipient domain to a tenant before applying inbound quotas. Small messages are parsed in memory. Messages above 2 MiB stream to R2 and get header-only processing. D1 tracks threads, leases and the outbox. Composite keys keep child records in their owning tenant and domain.

Agents claim a thread with a fencing token and submit a versioned draft. The app authenticates a human and checks current membership before a decision. An approved draft is queued and dispatched through Email Sending. An ambiguous outcome enters the review queue and requires a human to reconcile the provider record.

The cron handler expires leases, sends queued mail, retries webhook deliveries, and clears OTP and authentication records. Standard Webhooks signatures authenticate the three thin event types.
