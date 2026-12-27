# Deploy on your Cloudflare account

## Local setup

Copy `wrangler.example.jsonc` to the ignored `wrangler.jsonc`. The example binds `DB`, `MAIL` and `EMAIL`, disables preview URLs and uses reserved hostnames. Install dependencies with `npm ci`.

```sh
npx wrangler d1 migrations apply DB --local
npm run admin -- bootstrap example owner@customer.example
npm run admin -- domain add example shop-a.example
npm run admin -- profile example shop-a.example '{"display_name":"Shop","footer_text":"Support team"}'
npm run admin -- profile example sales@shop-a.example '{"display_name":"Sales","footer_text":null}'
npm run admin -- member add example approver@customer.example approver
npm run admin -- token example worker worker '*'
```

The optional owner-only `profile` command replaces both fields. A mailbox inherits each domain value with `null`. Use `""` to suppress it. Domain nulls have no default. Changes apply to future agent drafts.

The domain add command prints an ID. Use it in place of the wildcard for least privilege. The token is printed once. To register a webhook, export the same `WEBHOOK_MASTER_KEY` used by the Worker and run:

```sh
npm run admin -- webhook example https://hooks.customer.example/inbox '*' api.mail-gw.example.net app.mail-gw.example.net thread.ready
```

Store the printed signing secret with the webhook receiver. Use `member remove SLUG EMAIL` to remove access and `domain remove SLUG DOMAIN` to disable a routing domain. Add `--config PATH` to choose a local configuration file.

## Cloudflare setup

1. Create a D1 database and an R2 bucket in your account. Set their binding values in `wrangler.jsonc`, keep D1 read replication disabled, and set a one-day R2 lifecycle rule for the `ephemeral/` prefix.
2. Configure the two custom hostnames, set `LOGIN_FROM` to a sender permitted by Email Sending, and provision independent `WEBHOOK_MASTER_KEY` and `SESSION_PEPPER` secrets with Wrangler. Keep `workers_dev: false` and `preview_urls: false`.
3. Apply the migration with `npx wrangler d1 migrations apply DB --remote`, then run the bootstrap, domain and member commands above with `--remote` and your deployment values. Use a human login address outside all active routing domains.
4. For Access mode, set `AUTH_MODE=access`, your Access team hostname in `TEAM_DOMAIN`, and the app audience in `POLICY_AUD`. Protect the app hostname with Access and retain the app's membership allowlist.
5. Deploy with `npx wrangler deploy`. Configure Email Routing for the intended recipients and verify Email Sending eligibility, including recipient restrictions for your plan.
6. Verify host isolation, login, signed webhook delivery and a controlled mail round trip before routing customer traffic. Match send receipts against provider activity before treating them as proof of a send.

### Open signup

Magic Link login is invitation-only by default. Set `OPEN_SIGNUP` to the literal `free` to create one Free workspace for a verified email without memberships. Addresses on active hosted domains are ineligible. Users must confirm the Magic Link in the browser that requested it.

### Mail categories

Apply Core migrations 0004 and 0005 before deploying the version that lets users edit categories. Migration 0004 adds the category column and index. Migration 0005 backfills the category before users can make manual overrides.

For the Mail topic and status filters, apply Core migration 0006 after 0005 and before deploying the updated Worker. It creates the outbound thread lookup index and can run while the previous Worker is still serving requests. A hosted deployment applies it through the Core database binding, with the Cloud billing migrations kept in their separate ledger.

If the backfill exceeds the database's statement timeout, finish it before deploying. Use the same UPDATE from 0005 with an added rowid range predicate, for example `threads.rowid > 0 AND threads.rowid <= 5000`. Advance the bounds until they cover `max(threads.rowid)` and record 0005 in the database's Core migration ledger only after all windows succeed. Check the aggregate categories before deployment.

Set `SUPPORT_EMAIL` for the domain activation empty state. A hosted integration can set `BILLING_PATH` to a same-origin path such as `/billing`.

### Security settings

Apply Core migration `0007_security_limits.sql` through the Core D1 migration ledger before deploying this version. It preserves existing login tokens and outbound receipts. For daily send capacity, rows without a recorded attempt time are counted by their last update time.

Apply `0008_external_sync.sql` after 0007 before deploying Core 0.1.8. Existing outbound rows default to `worker_email`. Enable Syncer tokens only after all Workers reading the database have upgraded, so every quota query excludes external mail.

Apply `0009_mailbox_profiles.sql` after 0008 before deploying the mailbox profile changes. It adds domain and mailbox display names and footers, outbound sender names and agent notes, and an index for held mail.

| Variable | Configuration |
| --- | --- |
| `LEAD_URL_PREFIX` | Optional. Set the HTTPS origin and literal path prefix, for example `https://admin.example/leads`. Core matches the exact origin and full path segments and accepts an optional `?lead=…` query on a lead link. Configure the prefix before switching versions if agents already use lead links. |
| `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` | Optional pair. Restrict the widget to the app hostname and store the secret with Wrangler. The widget uses the `login` action. Use a widget without pre-clearance. With one key configured, the login route returns 503. |
| `MAX_LOGIN_SENDS_PER_DAY` | Positive integer, default 100. Counts eligible send reservations across the instance per UTC day. A failed provider call still consumes its reservation. Zero disables login sends. |
| `OUTBOUND_RESERVED_TENANT` and `OUTBOUND_RESERVED_SENDS_PER_DAY` | Optional. Set one internal tenant ID and an integer between zero and `MAX_GLOBAL_SENDS_PER_DAY`. Other tenants can use spare capacity above the remaining reservation. The default reservation is zero. Plan limits still apply. |
| `INBOUND_BURST_TENANTS` | Optional comma-separated internal tenant IDs. Listed tenants use Scale's 10-minute limits (500 messages and 1 GiB per domain, 5,000 messages and 4 GiB per tenant). Monthly limits continue to apply. |
| `WEBHOOK_DENY_HOSTS` | Optional comma-separated hostnames without schemes or ports, for example `protected.example`. Applies to exact hostnames and their subdomains, including existing endpoints at delivery time. Export the same setting with the admin webhook command. |

Cloudflare generates the outbound Message-ID and returns a provider message ID when it accepts a send. If the receipt is unavailable for an Unknown item, check provider activity using the sender, recipient and subject, along with the attempt time when recorded. The queue shows “Attempt time unavailable” when the original time is missing. On older mail, the queue ID may also be available in a custom header. Keep an item Unknown while delivery is uncertain.
