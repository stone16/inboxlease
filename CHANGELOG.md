# Changelog

## 0.1.7

- Harden Magic Link sign-in with network-based throttling, a daily send cap and optional Turnstile verification.
- Add configurable tenant outbound reservations and inbound burst limits, and show when an unknown send's attempt time is unavailable.
- Apply the webhook host denylist at configuration and delivery, and validate lead links against a configured HTTPS origin and path prefix.
- Document InboxLease as an email control plane for agents, including its approval, access and audit boundaries.

## 0.1.6

- Make Mail the workspace home, with topic and status filters, editable categories and retained image previews.
- Streamline the thread reader, approval queue and agent access screens.

## 0.1.5

- Add Agent Card discovery and a scoped A2A JSON-RPC lookup for the status of a known thread.

## 0.1.4

- Add an agent quickstart, public MCP reference pages and versioned tool schemas.
- Ship a read-only CLI for listing threads and reading thread details.

## 0.1.3

- Refresh the workbench shell, thread and audit views, and Agent access.
- Keep the selected review first on small screens and preserve the original approval actions.

## 0.1.2

- Add a read-only agent token preset to the console and admin CLI.
- Mirror lead follow-up fields on inbox threads through MCP and display them in the console.

## 0.1.1

- Separate original and edited draft approval and mark untrusted email in the console.
- Reflow review, audit and access pages on narrow screens and provide actionable browser error pages.

## 0.1.0

- Added the Worker library entry point and packaged Core migrations for exact-version dependencies.
- Fixed same-origin form submissions and bound Magic Link confirmation to the requesting browser.
- Added optional Free workspace signup for verified email addresses outside active hosted domains.
