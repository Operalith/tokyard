# Changelog

## 0.1.0-alpha.9 — 2026-11-29

- Route Workspace chat and vision requests using account load, recent response timings, and session affinity.
- Temporarily skip the affected account for a model after an explicit provider capacity or rate-limit error. Return `Retry-After` when all eligible accounts are cooling down.
- Skip profile concurrency caps in Usage Only and continue tracking input and output usage.
- Log dispatch and response timings for Workspace requests.

## 0.1.0-alpha.8 — 2026-11-29

- Accept inline tool-result images, including MCP screenshots, on Responses and Chat Completions. Preserve tool history, workspace upload limits and usage tracking.

- Add multi-image prompts on Anthropic Messages for Claude Code and other Messages clients, including inline images from local tool results and translation to vision-capable Codex models. Apply the existing workspace size limits and usage tracking.

## 0.1.0-alpha.7 — 2026-11-29

- Raise the workspace text request limit from 1 MiB to 50 MiB across profile modes.
- Allow multiple inline PNG and JPEG images in Usage only Chat Completions and Responses requests, including Codex history. Cap decoded images at 50 MiB combined and the full JSON body at 100 MiB.

## 0.1.0-alpha.6 — 2026-11-28

- Sync gateway, model catalogs, provider integrations, and dependency updates with 9Router v0.5.123 (upstream commit `5ae63d2`).
- Workspace keys keep single-request accounting. Gemini Hydrogen uses a single generation hop, and Kiro keeps its existing transport for workspace keys.
- Allow workspace members with a Usage only profile to send one inline PNG or JPEG through Chat Completions or Responses, including from Codex. Record provider-reported usage per member. Fixed and Shared profiles remain text-only. No schema migration.

## 0.1.0-alpha.5 — 2026-11-28

- Fix key copying when the Clipboard API is unavailable or denied. Use a dialog-safe selection fallback and report success only after copying succeeds; keep manual-copy errors visible inside the key dialog.
- Let members and owners reopen active new keys with Show / copy. Store an AES-256-GCM encrypted copy alongside the authentication hash and audit reveals without logging secrets.
- Add schema 8 / migration 5 for nullable encrypted key storage. Existing hash-only keys remain valid and gain encrypted storage on their next valid use; lost unused keys need replacement.
- Preserve the separate DATA_DIR/workspace-key-encryption.key file with the database when backing up or moving an installation.

## 0.1.0-alpha.4 — 2026-11-22

- Remove the fixed 32,768-token profile output ceiling; Fixed and Shared profiles accept larger output caps, subject to the model/provider capacity and available allowance.
- Stop applying the saved profile output cap in Usage only mode. Preserve explicit client limits and leave omitted limits to the model/provider defaults.
- Show each person's daily/monthly input, output and total tokens, including cache input, across their keys.
- Store new request usage splits with an additive database migration. Preserve older totals as unclassified rather than inventing a split.

## 0.1.0-alpha.3 — 2026-11-22

- Let members change their own password from My workspace after entering the current password and confirming the new one.
- Invalidate all of that member's dashboard sessions after a change, while preserving API keys, usage and access settings.
- Add a separate password-change attempt limit and protect against stale sessions, concurrent changes, cross-origin requests and changes to another member's account.
- Return members to the Member sign-in form with a password-change confirmation.

## 0.1.0-alpha.2 — 2026-11-22

- Add opt-in Usage only profiles: track each member's daily/monthly tokens across their API keys without enforcing personal or shared token budgets. Preserve saved limits, earlier usage and held requests when switching modes.
- Add optional daily token allowances, personal overrides and shared daily/monthly profile pools.
- Choose allowed models from active connections with search, saved-selection preservation and retry support.
- Apply profile allowance increases immediately and explain insufficient balances with used, held and required tokens.
- Isolate TokYard cookies from 9router and separate owner/member login lockouts.
- Preserve metered output caps through provider translation and retain uncertain upstream usage for reconciliation.
- Fix upgrades from older databases without workspace tables; add an additive upgrade for usage-only profiles while retaining existing limits.
- Replace external donation links with Bitcoin support: mainnet address, verified QR, clipboard action and wallet link.
- Fix sidebar Profiles/Activity navigation, active states and browser history.
- Restore Token Saver access and add an owner tools directory for inherited gateway features.
- Show the actual database location, refresh visible branding and SAML defaults, and explain the alpha backup limitation.
- Add browser regression checks for desktop/mobile navigation, Token Saver persistence and member access.
- Keep every TokYard file in its own data directory (`DATA_DIR`, else `~/.tokyard`) and default the CLI to port 20120; MITM, updater, runtime and CLI files no longer go to `~/.9router`.

## 0.1.0-alpha.1

- Establish TokYard as an independent MIT fork of 9router under Operalith.
- Add users, profiles, hashed member API keys, monthly token reservations and durable accounting.
- Separate owner/member access, enforce metered endpoint restrictions, and keep unknown usage held for reconciliation.
- Introduce the Workspace dashboard, personal member view, sign-in page, jade theme and optional donation destination.
- Disable upstream self-updates, tracking and incomplete JSON backups; add focused CI checks and setup documentation.

TokYard remains an alpha. See README for provider accounting and deployment boundaries.
