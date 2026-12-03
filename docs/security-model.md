# Security model

- Keep the API host separate from the app host. Agents authenticate with scoped bearer tokens. Browser sessions use a Secure, HttpOnly, SameSite=Lax host cookie. The console checks membership on each request and requires a same-origin form and CSRF token for writes.
- Magic Link accepts pre-registered members and allows free signup when `OPEN_SIGNUP=free`. It sends a single-use link valid for 15 minutes and requires the binding cookie from the browser that requested the link. Avoid hosted domains for human identities. Member registration, domain activation, Magic Link and Access membership enforce this restriction.
- Access deployments require the configured issuer, audience, RS256 signature and email claim, followed by the same membership check.
- Human approval is mandatory for sending. The gateway fixes the recipient and subject, and never automatically retries an ambiguous send. Confirm provider records before resolving Unknown.
- The console escapes external text and downloads raw mail as an attachment. R2 download access requires an authorized message row and its tenant/domain archive prefix. OTP objects use a separate prefix and expire.
- Webhook endpoints require HTTPS on port 443. Literal IPs, local hostnames, gateway hosts and redirects are blocked. DNS can still resolve a public-looking hostname to a private address. Keep the Worker outside any private-network connectivity.
- Keep OAuth access, signing secrets and live email out of source control. Keep Worker observability exports free of login token query strings.
