# Automatic support replies (feature 7)

The Process SAV document is the editorial source. A document edit does not send mail or change production. Only validated rules transcribed into `convex/lib/savProcess.ts` can produce outgoing mail. Version 2 covers routine order tracking, missing details, a first non-receipt check and explicit questions about verified dispatch from China. Customer text and signatures are localized in French, Spanish, German, English, Italian, Portuguese and Dutch. Tracking links must use the corresponding storefront. After 15 business days (excluding the order date, weekends and configured holidays), route status questions to staff. The old settings, procedure selections and drafts do not authorize any automatic sends.

## Activation and timing

- Increment `PROCESS_VERSION` when rules change. Shop owners and admins can pause or resume the current version. With REQUIRE_EMAIL_APPROVAL=true, only a matching SAV_GMAIL_PROCESS_VERSION and an enabled shop with a healthy Gmail sender authorize this specific flow. Removing the version opt-in suspends it. The internal activateGmailProcess mutation validates the nine-shop rollout against expected revisions and domains and supports a dry run. Other notifications retain their own approval settings.
- Each new receipt records eligibility and shop revision. Never enable old mail retroactively. A rule must match category. The planner selects its identifier and flags required action. Only a server renderer can supply customer text. Unknown rules, uncertainty, financial or other decisions, and incomplete context require human handling.
- Prepare the reply after classification. Schedule dispatch for the receipt timestamp plus 15 minutes. A slow preparation can delay dispatch but cannot make it earlier. The send claim checks the same deadline independently. A staff-approved manual reply bypasses this timer.
- Staff can cancel before dispatch. A newer message, changed context or loss of eligibility prevents sending. Unmatched requests stay with the team. Test-only rules and simulated clocks exercise the send path without authorizing live responses.

## Dispatch and conversation guarantees

The transactional outbox has one record per receipt. Claims and lease tokens prevent concurrent workers from generating/sending the same reply. The latest inbound message, unexpired receipt, active shop/reception route, policy revision, recipient, classification, human takeover and cached context are checked again before sending. A conversation reserves a 30-minute cooldown when its automatic reply is queued; later messages within it stay available for human handling.

Automatic/bulk/list messages, bounce/no-reply senders, mismatched Reply-To recipients, invalid message IDs and replies from the support address are excluded. Anti-loop headers are evaluated before the stored forty-header limit. Outgoing mail carries `Auto-Submitted: auto-replied`, `X-Auto-Response-Suppress: All`, threading references and an automatic-reply marker.

Connected shops send through Gmail using the mailbox as the reply address. The Gmail thread is checked again for later messages when a thread ID is available. For other shops, SES receives a frozen body and envelope with a stable delivery tag per outbox record. Explicit throttling can be retried at most three send attempts in total within two hours of receipt, subject to current policy and context. The recovery cron sends interrupted jobs with unknown acceptance to staff, who can check the mailbox before replying.

SES assigns its own Message-ID. Outgoing replies use a per-response Reply-To alias so replies can rejoin the conversation even if the client omits References. Migrated shops use the SES intake domain `inbound.handlefast.io`. Older aliases on `handlefast.io` remain routable. The alias requires the original recipient, active reception and an unexpired parent receipt. In-Reply-To and References group the outgoing response in mail clients.

“Acceptée par le service d’envoi” means API acceptance, not guaranteed inbox delivery. No delivery/bounce webhook is claimed. Once the provider request has started, a rule change cannot recall it. The UI prevents cancellation of an active request or an accepted send. Expiration deletes the outbox together with the original receipt and disables its reply alias.

## Historical validation of the retired preset — 29 October 2026

**181 tests pass**, covering existing email/commerce functionality plus rule authorization and tenant boundaries, new-versus-historical receipt eligibility, confidence/category checks, loop headers beyond forty, template coherence, fresh/stale/wrong-identity cached orders, changed context/newer messages, cancellation and late completion, fixed payload/idempotency, definitive and ambiguous provider failures, bounded recovery, alias validation/threading/cooldown, retention and the exact GPT-6 Luna request contract. TypeScript, Biome lint/check and the staging build pass.

Real acceptance used an isolated manual QA shop with no commerce connection and only the owner's verified HandleFast/Gmail address:

1. Gmail → Cloudflare intake → triage/classification/planner with GPT-6 Luna → Resend → Gmail Inbox. The reference request arrived in the original Gmail thread with SPF/DKIM passing, correct recipient and anti-loop/thread headers. One provider attempt was recorded.
2. A real Gmail reply to the per-response alias returned to the same HandleFast conversation and created no second automatic send during cooldown.
3. A real cancellation/refund request created an open human alert with summary/proposal; no send was attempted, despite all categories being enabled in the isolated QA shop.
4. Browser checks verified the matrix, saved a changed rule and disabled automation, then a new real Gmail SAV email created a human alert with no outbox send.
5. Re-running the accepted send action twice was a no-op: its attempt count and provider ID stayed unchanged. The final QA run had four inbound messages, one accepted automatic reply and three human alerts. An earlier reference-reply run also verified delivery and exposed the provider Message-ID rewrite before the alias fix.

No Shopify or 17TRACK operation was used by acceptance; **zero test parcels were registered**. The 17TRACK account stayed at 41 used / 159 remaining before and after acceptance (zero additional credits). QA receipts, raw storage, outbox, conversations and the temporary shop/route were removed; the temporary fixture function was removed before the final backend deployment.

Staging backend: `https://frugal-gecko-721.convex.cloud` (`preview/staging`). Frontend: `https://handlefast-staging.bk201li.workers.dev`. Production was not promoted.
