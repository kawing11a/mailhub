# Changelog

## [0.7.0] - 2026-12-11

### Added

- improve mailbox account and inbox workflows


## [0.6.3] - 2026-12-02

### Fixed

- keep mail sync running after errors


## [0.6.2] - 2026-12-02

### Fixed

- preserve sender and confirm before sending


## [0.6.1] - 2026-12-02

### Fixed

- poll from latest receipt time


## [0.6.0] - 2026-12-01

### Added

- prioritize background body sync


## [0.5.2] - 2026-11-27

### Changed

- define recovery interval interface
- Update calendar time zones, summaries, and desktop client


## [0.5.1] - 2026-11-18

### Fixed

- verify attachment storage before committing paths


## [0.5.0] - 2026-11-17

### Added

- run attachment recovery during worker lifecycle

### Fixed

- reconcile missing attachment downloads
- serialize attachment recovery cooldown checks
- bound attachment recovery redis commands
- fence attachment retry transitions in Redis
- label attachment recovery operation failures

### Changed

- specify attachment download recovery
- plan attachment download recovery
- serialize attachment recovery checks
- bound attachment recovery redis calls
- set attachment recovery lease limits
- fence attachment retry transitions
- Merge remote-tracking branch 'origin/main'


## [0.4.1] - 2026-11-16

### Fixed

- retry received attachments and hide failed calendar previews


## [0.4.0] - 2026-11-11

### Added

- add cross-folder message moves (#34)


## [0.3.1] - 2026-11-11

### Fixed

- stabilize email viewer and project checks

### Changed

- Merge branch 'codex/email-viewer-layout-fix'


## [0.3.0] - 2026-11-11

### Added

- add opt-in outbound host allowlist

### Changed

- document outbound host allowlist configuration
- Merge pull request #32 from xfdzcoder/feat/outbound-allowlist


## [0.2.0] - 2026-11-11

### Added

- automate versioned multiarch releases

### Fixed

- remove Meilisearch API key from startup logs (#29)

### Changed

- cover spam unread count in account stats (#33)
- Merge remote-tracking branch 'origin/main'
- specify main push release workflow


All notable changes to **Mailhub** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.13] - 2026-11-09

### Fixed
- AI email summaries allow up to three minutes per provider request for slower local models.
- Summary run details now identify whether the local fallback followed a timeout, disabled AI, or unavailable provider.

### Changed
- Docker Compose and Docker Hub examples now use `kawing11a/mailhub:0.1.13`.

## [0.1.12] - 2026-11-09

### Changed
- AI email analysis and summary calls now follow the system-wide AI setting; removed the per-member AI preference.
- Added a dedicated AI Settings page for provider configuration and email summary prompts.
- Email summaries now follow the configured prompt during both chunk processing and final synthesis.
- Docker Compose and Docker Hub examples now use `kawing11a/mailhub:0.1.12`.

### Removed
- Removed the personal AI preference and its database column.

## [0.1.11] - 2026-11-03

### Added
- Dashboard account and email analytics, with admin-only runtime and queue health widgets.

### Changed
- Dashboard summaries no longer return or display message-level content.
- Docker Compose and Docker Hub examples now use `kawing11a/mailhub:0.1.11`.

### Fixed
- Unread messages in Spam use the same unread row styling as Inbox messages.

## [0.1.10] - 2026-10-29

### Fixed
- Outlook Windows timezone IDs, including Mountain Standard Time, now convert to Toronto time correctly.

### Changed
- Updated Docker Compose and Docker Hub examples to use `kawing11a/mailhub:0.1.10`.

## [0.1.9] - 2026-10-29

### Fixed
- Calendar event times are parsed and displayed in Toronto time, including floating dates and dates with a `TZID`.

### Changed
- Updated Docker Compose and Docker Hub examples to use `kawing11a/mailhub:0.1.9`.

## [0.1.8] - 2026-10-29

### Fixed
- Gmail calendar parts embedded as inline payload data are now recognized and retrievable even without a filename or separate attachment ID.

### Changed
- Updated Docker Compose and Docker Hub examples to use `kawing11a/mailhub:0.1.8`.

## [0.1.7] - 2026-10-29

### Added
- Unread indicators for Inbox and Spam/Junk folders.

### Fixed
- Gmail and IMAP now preserve calendar MIME attachment references so event details load from the invitation.

### Changed
- Updated Docker Compose and Docker Hub examples to use `kawing11a/mailhub:0.1.7`.

## [0.1.6] - 2026-10-15

### Added
- Organization-wide AI availability settings and member-level AI preferences.
- Bulk email actions, starred-first sorting, and configurable local AI fallbacks.

### Fixed
- Gmail and IMAP now keep Spam/Junk folders current during recurring sync, including messages moved into spam after initial sync.
- Improved IMAP and Gmail rate-limit handling, synchronization retries, and mailbox reconciliation.
- Hardened mailbox authorization and access checks across email, draft, search, and related-mail routes.

### Changed
- Updated Docker Compose and Docker Hub examples to use `kawing11a/mailhub:0.1.6`.

### Upgrade notes
- Run `npx prisma migrate deploy` before starting the new web and worker containers. This release adds AI preference settings and mailbox indexing migrations.

## [0.1.5] - 2026-09-03

### Added
- **AI Email Assistance** - label summaries, message explanations, compose/rewrite tools, action-item and tone analysis, translation, and configurable OpenAI-compatible providers.
- **Summary Notifications** - deliver generated label summaries through Telegram, WeCom, or generic webhooks, with per-channel delivery tracking.
- **Email Automation Rules** - ordered rules with organization, account, and account-label scopes; `ALL`, `ANY`, and unconditional matching; label, read, star, risk, webhook, and forwarding actions.
- **Adaptive Spam Training** - train from spam/ham feedback and import or export the portable classifier dataset.
- **Account Ownership and Sharing** - explicit account owners and granular per-member mailbox access across dashboard, search, labels, signatures, AI, and mail operations.
- **Lazy Attachment Retrieval** - keep provider references instead of storing every received attachment locally, then download on demand or when forwarding.
- **Credential Testing** - verify IMAP and SMTP settings before saving an account.

### Fixed
- Email sync now bounds database and persistence concurrency, retries transient PostgreSQL failures, and advances sync watermarks only after complete persistence.
- Initial sync jobs now use partition-specific queues and deterministic job IDs while preserving existing `workerPartition` assignments and forwarding legacy jobs safely.
- Gmail polling no longer overlaps per account; IMAP connections now reconnect on errors and periodically reconcile missed messages.
- Tightened account-level authorization across settings, API routes, notifications, OAuth callbacks, AI operations, and related mailbox resources.
- Improved Gmail mailbox matching, attachment-provider error reporting, outbound mail validation, and admin bootstrap consistency.
- Excluded local worktrees, mail storage, certificates, and development metadata from the Docker build context.
- Removed unused legacy IMAP packages and pruned development dependencies from the runtime Docker image.

### Changed
- Updated Next.js to `16.3.4`, aligned its ESLint configuration, and refreshed TipTap, Mailparser, and Tailwind dependencies to security-fixed releases.
- Refresh-token handling now retries expired API requests automatically, with a seven-day access-token and one-month refresh-token window.
- AI summarization uses cleaned email text, adaptive chunking, and Meilisearch with a database fallback for larger workloads.
- Added database pool, sync concurrency, provider polling, and reconciliation controls to `.env.example` and documented worker partition capacity planning.
- Updated `docker-compose.yml` image tags and Docker examples to `kawing11a/mailhub:0.1.5`.

### Upgrade notes
- Run `npx prisma migrate deploy` before starting the new web and worker containers. This release adds account ownership, user-scoped push subscriptions, email rules, AI experiment/notification data, and lazy attachment reference fields.
- Keep a worker running for every `workerPartition` already assigned to an email account; adding workers does not rebalance existing accounts automatically.

## [0.1.4] - 2026-08-04

### Added
- **Flexible Compose Window** - compose can now be centered, moved, resized, or expanded to fullscreen, with the editor adapting to the available width.

### Fixed
- **Gmail BCC Delivery** - BCC recipients are preserved in raw messages sent through the Gmail API.
- **Read State Outside the Inbox** - sent and other non-inbox messages no longer appear unread or offer actions that would mark them unread.

### Changed
- Refreshed the application-wide visual system, including navigation, dashboard, authentication, settings, email selection, compose, and overlay surfaces.
- Gmail initial synchronization now imports the complete available message history instead of limiting results to the previous 90 days.
- Updated `docker-compose.yml` image tags to `kawing11a/mailhub:0.1.4`.

## [0.1.3] - 2026-07-31

### Added
- **Fullscreen Compose Modal & Full Width Editor** – expanded the compose window experience to support clean fullscreen writing and auto-expanding rich text editor widths.

### Fixed
- **Filter Scoping for Email Accounts** – quick filters (`readStatus`, `accountScope`, `favouriteEmailsOnly`) are now strictly scoped to unified inbox views (`all` / `new-emails`). Viewing individual email accounts now displays all emails for that account without interference from unified inbox filters.

### Changed
- Updated `docker-compose.yml` image tags to `kawing11a/mailhub:0.1.3`.

## [0.1.2] - 2026-07-30

### Added
- **Email Signatures** – full CRUD management page under Settings; auto-insert on compose with per-account defaults.
- **Signature picker dropdown** in the composer; inline edit modal accessible without leaving the compose window.
- **Rich-text formatting toolbar** in the compose editor (headings, bold, italic, lists, blockquotes, code blocks, links).
- **Image support in signatures** – upload local files or embed via URL.
- **Image resize handles** in the editor – drag corners, paste from clipboard, set quick width presets.
- **ICS calendar event parsing** – visualised inline for `.ics` attachments in email viewer.
- **SMTP sender service** – reliable outbound email delivery with nodemailer integration.

### Fixed
- **Real-time email updates** – SSE `event:` and `data:` fields are now sent in the same block so `new_email` events fire correctly without requiring a manual page refresh.
- Signature auto-insertion no longer duplicates or unexpectedly resets the editor when async network fetches resolve late.
- Fresh `PrismaClient` is instantiated automatically when the cached global instance is missing the signature model.
- Composer default signature insertion works reliably even under async network delays.

### Changed
- `readStatus` filter defaults to `unread` for the All Emails view (previously required manual toggling).
- Signature selector uses a searchable account dropdown instead of horizontal tabs for better scalability.
- Signature modal and settings page redesigned to match app-wide modal standards.
- Email account tags in list and viewer are larger and bolder for improved visibility.
- Updated `docker-compose.yml` image tags to `kawing11a/mailhub:0.1.2`.

## [0.1.1] - 2026-07-29
### Changed
- Defaulted `readStatus` filter in `EmailList` component to `unread` for All Emails view, and `all` for account Inbox view.
- Updated `docker-compose.yml` configuration to use explicit Docker Hub version tags (`kawing11a/mailhub:0.1.1`).

## [0.1.0] - 2026-07-29

### Added
- **Initial Open Source Release** of Mailhub self-hosted email management web platform.
- Multi-account IMAP synchronization with background sync engine using BullMQ & Redis.
- Full-text search engine integration powered by Meilisearch.
- Fast, responsive Next.js 16 (App Router) interface with modern UI, dark mode, and mobile layout support.
- Attachment handling, draft saving, rich text TipTap editor, label assignment, and account settings interface.
- Admin setup CLI script (`npm run create-admin`) for easily configuring user credentials.
- Containerized deployment files (`Dockerfile`, `docker-compose.yml`).
- Published Docker Hub image (`kawing11a/mailhub:v0.1.0` and `kawing11a/mailhub:latest`).
