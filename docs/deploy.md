# Deploy on your Cloudflare account

## Local setup

Copy `wrangler.example.jsonc` to the ignored `wrangler.jsonc`. The example binds `DB`, `MAIL` and `EMAIL`, disables preview URLs and uses reserved hostnames. Install dependencies with `npm ci`.

```sh
npx wrangler d1 migrations apply DB --local
npm run admin -- bootstrap example owner@customer.example
npm run admin -- domain add example shop-a.example
npm run admin -- member add example approver@customer.example approver
npm run admin -- token example worker worker '*'
```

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
