---
version: alpha
name: InboxLease
description: Agent email with human approval
colors:
  background: "#F6F7F7"
  foreground: "#14181B"
  surface: "#FFFFFF"
  primary: "#0B6B4D"
  on-primary: "#FFFFFF"
  warning: "#7A4E00"
  danger: "#B4231B"
breakpoints: { narrow: "48rem", comfortable: "64rem" }
rounded: { control: "4px" }
---

# InboxLease workbench

## Overview

Workspace owners configure scoped access. Operators find mail, review drafts and resolve uncertain delivery outcomes. Use the hierarchy of a work ledger. Keep the current workspace and role in view, put the current object first, and place actions after the context they require.

## Colors

| Role | Light | Dark |
| --- | --- | --- |
| Background | `#F6F7F7` | `#101417` |
| Text | `#14181B` | `#E7ECEA` |
| Surface | `#FFFFFF` | `#171C20` |
| Muted surface | `#EEF1F2` | `#1E252A` |
| Metadata | `#4E5860` | `#A3AFAB` |
| Primary and focus | `#0B6B4D` | `#62D6A4` |
| On primary | `#FFFFFF` | `#101417` |
| Warning and external mail | `#7A4E00` | `#F0C060` |
| Warning surface | `#FDF4E2` | `#33270D` |
| Danger | `#B4231B` | `#FF8D84` |
| Danger surface | `#FCEDEC` | `#3A1714` |
| Decorative rules | `#D3D9DD` | `#2F3A41` |
| Control outlines | `#76828A` | `#6F7D86` |

Use at least 4.5:1 contrast for body text and 3:1 for essential outlines and focus. Pair tones with state words.

## Typography

Use system sans with CJK fallbacks. Body copy is 1rem at 1.5 line height. Workspace and state metadata are smaller. Use monospace for identifiers, times and configuration. Keep full subjects, email addresses and scopes visible, and allow long strings to wrap.

## Layout

Limit workbench content to 80rem with 24px side padding, reduced to 16px below 48rem. At 64rem and below, stack review above the queue list. Below 48rem, use one column for follow-up fields and stack table rows with their visible labels. Keep DOM order consistent with reading and keyboard order.

## Elevation & Depth

Use flat surfaces, 1px rules and spacing to separate sections. The external mail envelope keeps a dashed boundary. The draft uses a solid boundary.

## Shapes

Controls use a 4px radius. Status labels fit their text. The small diamond sits beside the InboxLease wordmark.

## Components

Use semantic headings, links, forms, tables and disclosures. Current navigation has an underline and `aria-current`. Give keyboard focus a 2px outline with clearance. Narrow viewports use 44px targets for navigation and decisions. Keep current, warning and focus states discernible in forced colors.

## Do's and Don'ts

Maintain the native TypeScript SSR and CSS in [src/console](src/console). Keep console CSS tokens in [html.ts](src/console/html.ts). Use browser navigation and the existing server responses for state changes. Avoid frontend dependencies, external fonts, floating controls and speculative workflow states. Use synthetic data on reserved domains in fixtures and redact one-time credentials before taking screenshots.

## Page behavior

| Surface | Reading and recovery order |
| --- | --- |
| Sign-in and workspaces | Show the sign-in method and the next action. Keep Magic Link confirmation bound to the browser that requested it. Render only the caller’s workspace memberships and keep session controls reachable. |
| Threads | Keep results near the top. Summarize active filters in a closed disclosure with a Clear filters link. Expand the disclosure to edit selections. Distinguish an empty workspace from a search with no matches. |
| Thread and message | Back link, subject and status, read-only follow-up, message/send activity, audit, then thread management. Keep external content escaped and downloads subject to raw-mail access checks. |
| Review | Keep the selected review before the queue list and preserve both anchors. Show inbound content and the draft before the decision. Use independent approval and rejection forms. Edit submits approval of the edited draft. Keep confirmed sent, retry after verifying no send occurred, and void as independent outcomes. |
| Agent access and domains | Show one-time credentials first, then limits and token issuance, MCP configuration, issued tokens and webhooks. Keep exact scopes visible, including unresolved domain IDs. Report actual domain status and DNS requirements. |
| Errors | Keep recovery links close to the problem. On a stale action, return to the object's current state before asking the operator to decide again. |

## Mail scanning and attachments

Show the latest inbound sender identity in the list, with a local monogram keyed to the sender address. On threads without inbound mail, use the correspondent. Keep status and topic chips secondary to the subject and message text.

Primary and Updates are saved categories. Topic labels come from existing tags and conservative subject phrases, and can be shown, hidden, or returned to automatic detection under Details. Pending approval means a held outbound item. Replied means a sent outbound item following an inbound message. Has attachment means the non-OTP message has attachment metadata. The console does not track per-person reads.

Draw an inbox for active mailboxes without messages and domain setup for workspaces without active domains. Use the original email for retained attachments. The preview control displays only eligible PNGs from the authenticated tenant's retained original email. Unsupported or unavailable files keep their type and size in a metadata card.
