# LongMorse — Self-Service Email Address Updates

*   **Author:** Michael K Johnson
*   **Status:** Proposed (Skeleton — Deferred Until After Open Self-Registration)
*   **Date:** 2026-12-21
*   **Parent Design:** [LongMorse Initial Technical Design Document](./longmorse-initial-design.md)
*   **Related Plan:** [Open Public Self-Registration & Abuse Controls](../plans/open-self-registration.md)

--------------------------------------------------------------------------------

## Purpose

Placeholder design document for allowing existing LongMorse users to add or change the email address associated with their account (with email re-verification) after [Open Public Self-Registration & Abuse Controls](../plans/open-self-registration.md) ships.

## Scope to Design Later

*   Authenticated email change flow (including current-password confirmation and verification of the new address before replacing `users.email`).
*   Notification to the previous email address when a change is requested or completed.
*   Handling existing admin-provisioned users whose `users.email` is currently `NULL` and want to attach a verified email address for password recovery.
*   Token schema reuse (`email_verification_tokens` purpose and pending-email storage) and anti-enumeration behavior on duplicate target emails.
*   Account & Sync drawer UI and localization (`en`/`es`).
