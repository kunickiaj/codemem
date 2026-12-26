# Coordinator Identity enrollment contract

**Status:** Security-reviewed registration boundary; endpoint contracts and implementation remain gated. Not runtime-enabled or approval to activate authentication, provider configuration, Team gating, or deployment.

**Decision basis:** [ADR 0005](../adr/0005-authenticated-identity-device-and-membership-lifecycle.md). This translates accepted product boundaries into a security-review target; detailed mechanisms remain approval-gated.

## Purpose and non-goals

One Identity may have many device keys and belong to many Teams. A verified account owner may add a fresh key to an **existing active linked Identity** without routine Team-admin or old-device approval. The fresh-device ceremony grants no new membership, Project scope, recovery right, relay admission, or browser-to-sync authority. Invitation admission is a separate commit, described below.

This is not the legacy first-account-link ceremony, an account replacement, Google-account switch, revoked-link restoration, general recovery system, or automatic adoption of a populated local store. A browser session ends at its own expiry/logout; it is not a device revocation or sync grant.

## Standards first

Authentication remains the existing coordinator's Google OIDC authorization-code
flow, verified by its maintained OIDC library. Preserve state, nonce, PKCE S256,
issuer/audience checks, and the coordinator's HTTPS callback. Do not add a custom
identity credential, coordinator OAuth authorization server, token endpoint, or
DPoP layer merely to register a device key.

Device registration is an authenticated application authorization action, not a
second authentication protocol. It requires explicit owner confirmation protected
by CSRF/Origin checks and proof of possession of the key being registered. Any
pending request or signed challenge must be scoped, short-lived, single-use, and
bound to the intended coordinator, operation, and key. The reviewed browser/runtime
binding is described below; exact endpoints, quotas and native D1 commit checks
must be specified before the registration endpoint can be implemented.

[OAuth Security BCP (RFC 9700)](https://www.rfc-editor.org/rfc/rfc9700) guides the
OAuth boundary. [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) and
[PKCE (RFC 7636)](https://www.rfc-editor.org/rfc/rfc7636) apply if a runtime is an
OAuth native client; that is not today's confidential coordinator client. A local
application callback alone does not make a custom handoff RFC-compliant. Google's
callback remains HTTPS on the coordinator; this draft does not change client type.

The boundary below does not invent or duplicate OAuth. Removing a proof from an
existing flow still requires a threat-model review; calling another step
“standard” does not make that removal safe.

### Accepted enrollment authentication policy

An existing Google session may be used in a new, attempt-bound OIDC transaction,
followed by explicit device confirmation. Enrollment does not require fresh password
entry or a recent `auth_time` claim. An existing Codemem management cookie by itself
does not replace that transaction. Control of the Google session can therefore
authorize a new device; enrollment visibility, safe audit events, and device
revocation are required safeguards, not proof that account takeover is impossible.

Google [documents its OIDC parameters](https://developers.google.com/identity/openid-connect/openid-connect):
`prompt` supports `none`, `consent`, and `select_account`; optional `auth_time`
requires settings enablement. Do not assume that `max_age` or `prompt=login`
can force fresh credential entry. No provider settings change is authorized here.

## Authority boundary

| Fact | Authority | Never inferred from |
| --- | --- | --- |
| Existing Identity for an account | Server lookup of active exact `issuer` + `sub` link | Client actor ID, email, name, label, invitation claim |
| Fresh key possession | Signature by that exact pending key | Browser session or invitation bearer |
| Account ownership for this attempt | Verified provider result bound to original browser transaction; existing Google session permitted | Retained Google token, profile fields, or Codemem management cookie alone |
| Team membership / Project scope | Current peer-local recipient policy and authorized scope reconciliation | Device enrollment or browser sign-in |
| New-person admission | Reviewed invitation or operator bootstrap policy | Ordinary sign-in alone |
| Group enrollment / sync transport | Active server-trusted Identity group grant | Unreviewed enrollment actor claims or discovery-group membership as a Project grant |
| Controller review | Existing operator-reviewed link or privileged owner-admission authority | Fresh-key possession, owner enrollment, or a device claim as a new controller attestation |
| Device claim (planned) | Enrolled key with matching or unassigned Identity, plus verified Google, plus the guard in the [account-link protocol](coordinator-auth-protocol.md#device-claim-first-link-planned) | Admin review, grants, or owner-enrollment authority; it yields Google sign-in only |

The local backend retains its private key and local proofs. The coordinator stores server-owned request bindings, commitments, the validated private loopback destination, and redacted audit facts; no private proof is available by GET, polling, logs, or durable browser storage. A fresh-key signature proves possession only. It cannot authorize itself, an Identity, a Team, or an invite. The existing no-retained-Google-token rule applies unchanged.

## Entry paths

| Path | Identity result | Account/link rule | Device result |
| --- | --- | --- | --- |
| Attestation-backed existing-Identity first link | Existing Identity | Existing controller/admin review unchanged | Existing enrolled signer only; no new enrollment |
| Device-owned first link | Current local Identity, if no authoritative record contradicts it | Device claim committed with the link; not operator review | Existing enrolled signer only; matching or unassigned enrollment remains unchanged |
| Fresh device for active linked account | Existing linked Identity | Server resolves exact active `issuer` + `sub` with an attestation-backed or explicitly qualified link | Bind the pinned pending key after owner confirmation and signed completion |
| Existing authenticated Identity accepts another Team invite | Same existing Identity | Verify its current active attestation-backed link (`authority_kind = 'controller_attestation'`); do not create another link | Preserve device bindings; add only invited Team membership |
| New-person authenticated Team invite | New assigned Identity | Explicit verified-account binding in a separately reviewed admission ceremony | Bind invitation's pending device |
| Operator first owner | New first Identity | Operator- or invitation-trusted bootstrap, separately reviewed | Enroll in discovery group before a Team exists |

A discovery group is enrollment/discovery infrastructure, not a Team and grants nothing. The first-owner path must not create an auth-needs-Team cycle.

Existing `legacy_enrollment`, `project_share`, `add_device`, and `team_member` invitation paths retain their current behavior; this draft does not reroute them. Today's `team_member` path still mints a server-assigned Identity. Authentication requirements for legacy/unlinked invitation recipients remain a separate compatibility decision.

## Reviewed fresh-device registration boundary

Reuse existing OIDC, CSRF, signature, nonce and literal-loopback validation;
do not add another authentication protocol. Current `authorizeRequest` requires
an existing enabled enrollment, so a pending key needs a separately scoped
possession check. Creating a pending request grants nothing. Exact route/schema,
quotas and native D1 commit details still gate the endpoint.

1. The runtime checks local adoption eligibility, binds a literal loopback listener, and signs the pending request with the key being registered. The server verifies that signature without treating the key as enrolled, then derives the fingerprints from that exact signed public key before persisting an attempt. Compute the legacy `fingerprintPublicKey(publicKey)` for exact-text evidence and the canonical Ed25519 key ID from the verified key bytes for revocation and collision checks. The new request need not carry either fingerprint; if a compatibility wire format includes a legacy fingerprint, reject any supplied mismatch. Neither value is caller-selected authority. Coordinator/origin, purpose, exact key, derived fingerprints, device ID, attempt ID and callback address are fixed at start. No client-selected Identity or group grants are accepted.
2. The server creates one ten-minute, single-use request and persists its coordinator/origin, purpose, exact pending public key, server-derived legacy fingerprint and canonical key ID, device ID, attempt ID, browser-start commitment, deadline, and validated loopback destination as immutable fields. Validate that destination at creation with the existing literal-loopback rules: `http://127.0.0.1:<port>/codemem/auth/complete` or `http://[::1]:<port>/codemem/auth/complete`, with a valid explicit port and no hostname, user information, query or fragment. Once OIDC resolves an Identity, pin the active account-link row and trusted Identity-group grant revision set. This path consumes no invitation.
3. The original browser claims the request through a CSRF/Origin-protected POST presenting the raw one-time browser-start value. The server hashes the decoded value and matches the stored commitment before atomically recording the browser-cookie binding and starting OIDC; an attempt ID or caller-supplied hash alone cannot claim it. Reject an incorrect, missing, expired or already-claimed start value without changing the binding or starting OIDC. Use the documented `prompt=select_account` to make the selected account visible; this is not forced password entry. An existing Google session is accepted. State, nonce, PKCE and normal ID-token validation remain required; an existing Codemem session must not skip this purpose-bound transaction.
4. The server resolves only the verified exact `issuer` + `sub` to an active attestation-backed or explicitly qualified device-claim link. Unknown, revoked, conflicting, replacement, or bare device-claim links deny the attempt; they do not reserve or preclaim an Identity indefinitely.
5. The CSRF/Origin-protected confirmation names the account, resolved Identity, device label and short server-derived canonical key fingerprint. The local viewer or CLI independently derives and shows the same canonical fingerprint. Warn: continue only if this computer started enrollment; never paste a callback URL or completion code. Deliver the one-use completion secret only to the validated destination persisted at creation; confirmation and later requests cannot supply or replace that destination. Only server-generated handoff parameters may be appended to the saved URI.
6. Finalization is signed by the exact pending key and carries that completion secret, the purpose, coordinator ID and immutable request bindings. The server commits only after current-state checks pass. The original-cookie browser receives safe status after finalization; registration mints no new browser session.

The pending-key signature binds completion to the requested key. Intercepting a
completion secret alone cannot register another key. A separate runtime verifier
is optional defense-in-depth for this new operation, not a replacement for key
proof or a requirement to invent another credential. The existing first-account
link flow retains both of its reviewed secrets unchanged.

Neither a runtime verifier nor a signature stops an attacker who starts their own
request and persuades the owner to paste its completion URL back. Explicit
key/device confirmation, warnings, visible enrollment history and revocation are
required; do not claim loopback or PKCE prevents that social-engineering case.

## Attempt state and failure rules

| State | Allowed transition | Effect |
| --- | --- | --- |
| `pending` | CSRF/Origin-protected claim matches the raw browser-start value to its stored commitment, within the deadline, then atomically binds the original browser cookie | No Identity or grant mutation |
| `browser_claimed` | Verified OIDC resolves an active link only while the request is still in this state and unexpired | Account binding becomes immutable |
| `oidc_verified` | Same browser confirms only while the request is still in this state and unexpired | Completion commitment written once |
| `confirmed` | Pending key signs completion; the winning write matches `confirmed`, an unconsumed request and the unexpired deadline, then consumes it | Atomic enrollment and redacted audit event |
| `finalized` | Original browser observes signed result | Safe status only; no new browser session |
| `expired` / `failed` / `retired` | Terminal | No grant change |

Attempts are short lived, single purpose, and idempotent only for the exact attempt/key/account tuple. Invitation attempts additionally bind their reviewed invitation snapshot. Cancellation racing commit returns the actual outcome; cancellation that wins retires the request. A failure may retire an attempt, including a proof failure; clients must not assume every invalid proof leaves it reusable. Restart reconciliation returns a safe status and never reconstructs browser secrets.

Every transition that claims the browser, records verified OIDC ownership or
confirms the device checks the expected current state, original browser binding
where applicable, and trusted-time deadline in its atomic write. Expired, failed
and retired requests cannot be revived by a late provider callback or confirmation.
If expiry or cancellation wins while OIDC verification is in progress, discard
the transient provider result without persisting an ownership binding or issuing
a completion secret. Expiry cleanup may mark the request terminal, never advance it.

Public status contains no proof, provider claim, private loopback destination, or admission inference. Do not poll or log private handoff URLs, form bodies, proofs, tokens, or browser secrets.

## Atomic commit and eligibility

This section applies to fresh-device enrollment for an already-linked Identity,
not invitation admission. SQLite and D1 must make the same guarded decision
atomically. The winning write must match `state = 'confirmed'`, an unconsumed
request, and a deadline strictly later than trusted coordinator time evaluated
for that commit. It atomically consumes the request and transitions it to
`finalized`; expired, failed or retired requests, including a winning cancellation,
cannot enroll.
The same compare checks only coordinator-owned facts: request and completion
commitment, pinned exact key and server-derived canonical key ID, exact active account link, Identity-group grant
revision set, auth configuration revision, unarchived groups, no device/key
collision, and no coordinator-wide revocation record. The coordinator does not
store local Team membership versions or verify local database adoption eligibility.
A stale or zero-row compare is not success. An unconfirmed commit is unknown,
never success or a claim that nothing changed; reconcile through authorized status.

The winning transition, durable device/key ownership binding, device/group
enrollment writes and one durable redacted
`owner_device_enrolled` audit event must commit in the same SQLite transaction or
guarded D1 batch. The audit records the coordinator, Identity, device/key
fingerprint, attempt reference, trusted grant revisions and server time, not raw
start/completion secrets, handoff URLs, cookies, Google tokens or provider claims.
Audit insertion failure rolls back the transition and enrollment writes; it is
not a best-effort post-commit log. Dependent writes are gated on this transaction's
winning transition, so a losing cancellation/finalization race writes neither
an enrollment nor an audit event.

An exact retry may reconcile an already-committed result for the same immutable
request/key/account tuple, but must not re-consume the request, re-enroll the key
or append another event. A lost commit response is reported as unknown until
reconciled; it does not prove rollback.

Commit may bind the fresh key to the resolved Identity only when all remain true:

- The link is active and exact, not replaced, switched, or revoked.
- No coordinator-wide device/key-revocation tombstone blocks it.
- The Identity's existing grants are preserved without adding Team-wide Project scope.

The runtime checks local adoption eligibility before starting and again before
local materialization. If local data changes after remote finalization, report
that the coordinator binding exists but local adoption failed; do not sync or
claim the remote binding was rolled back.

### Durable device/key ownership

Owner enrollment must retain an authoritative coordinator-level binding of the
device ID, server-derived canonical key ID and verified Identity. A compact record
in the durable owner-enrollment ledger can provide this authority; it does not
require a separate identity or recovery framework.

Device-ID and canonical-key uniqueness are enforced against this ledger, not
only against `enrolled_devices`. The binding commits atomically with enrollment
and audit, and has no cascading dependency on a group enrollment, browser session,
short-lived attempt or audit-retention cleanup. Removing the last group enrollment
does not remove, release or transfer ownership. Key/device revocation also retains
the ownership association rather than making the identifiers available to another
Identity.

Every enrollment writer, including invite acceptance and join approval, compares
the retained binding in its guarded write. A different Identity cannot claim the
same device ID or canonical key after group rows disappear; matching names,
account sign-in or possession of the key alone cannot overwrite the binding.
A writer may attach a ledger-bound device ID or canonical key only when it
resolves the same verified Identity. An unresolved or different Identity is
rejected, as is the same device ID under a different canonical key.
Ownership transfer remains a separately reviewed migration, never an enrollment
upsert. The owner management path reads this durable authority rather than deriving
ownership from remaining group rows or the audit actor of a revocation record.
An explicit legacy migration writes the ledger binding under the same canonical
uniqueness and verified-ownership checks; it does not create a second authority source.

This ledger is a prerequisite for the new owner-enrollment and management paths.
Existing Identity-group transport grants and revocation subjects are not device
ownership records and must not be repurposed as that authority.

#### Inert storage foundation

`coordinator_device_ownership_bindings` retains immutable device ID, canonical key
ID, Identity, coordinator metadata, binding ID, provenance/reference, and binding
time. Device IDs and canonical keys are globally unique within the coordinator
database; nominating different coordinator metadata cannot evade a collision.
One Identity may own many devices with distinct keys. Reusing a bound key under a
new device ID is denied even for the same Identity; it is not a new-device clone
or ownership-transfer mechanism.
All columns require text storage, preventing binary copies of identifiers from
bypassing text uniqueness or collision comparisons.

The table has no cascading reference to enrollment, groups, accounts, sessions,
attempts, grants, or audit records. Its insert-only constraints reject updates,
deletes, and replacement inserts that would release an existing binding. A future
verified retry must compare the retained tuple and stage a conditional insert in
the winning commit, never use replacement or an ownership-changing upsert.

This first foundation only adds aligned schema and migration source. It does not
issue bindings, backfill legacy rows, enforce enrollment ownership, or expose an
owner-management route. Existing unbound legacy behavior remains unchanged.
Schema constraints and provenance labels are not proof of verified ownership.
Verified-source resolution, every enrollment/repair/reactivation writer guard,
and atomic binding/enrollment/audit commitment must be implemented and validated
before ledger issuance or an explicit legacy migration can activate. Applying
the live migration remains a separate approval gate.

#### Verified owner evidence and final commit

This is the required evidence shape for the future owner-enrollment attempt. It
is not a new route, schema migration, or activation approval. The attempt must
persist the independently verified `issuer` and `subject`, the resolved
Identity, and the exact active account-link tuple (`coordinator_id`, `link_id`,
`issuer`, `subject`, `identity_id`, `attempt_id`,
`controller_attestation_id`, `auth_config_revision`).

That link revision is historical creation provenance. Separately pin the current
verifier configuration revision for the owner attempt and the active Identity-group-grant
revision set.

In that tuple, `attempt_id` is the **link-creation** attempt, not the future
owner-enrollment attempt. The link-creation attempt, controller attestation,
and link-creation configuration revision are historical equality pins against
the active link row only. Finalization must not require the old controller,
device, or signer to remain active, enrolled, reachable, or unrevoked.

Revoking an old signing device does not erase an account link, its sessions, or issued
grants.

Attestation-backed links qualify without changing their historical pins. A
device-claim link requires the explicit reviewed qualification described below;
independent grants alone are insufficient. Resolved attempts retain the original
controller reference XOR the qualification ID, with exact nullable equality in
confirmation, finalization and receipts. Unresolved attempts retain neither.

Build that record only from the trusted provider-verification result followed by
the server lookup of the active exact account link. A public
`verifiedIdentityId`, server-actor hint, browser session row, profile field, or
stored link provenance is not a substitute. Link provenance records how a link
was created; it is not cryptographic proof recovered from the database.

The ceremony additionally retains these facts, immutable once recorded:

- the exact pending public key, its server-derived canonical key ID, legacy
  text fingerprint, device ID, coordinator, origin, literal loopback URI, and
  browser capability;
- purpose, deadline, browser-start commitment and original browser binding;
- the confirmation commitment, one-use completion-secret commitment created by
  confirmation, and the pending key's final signature proof; and
- trusted Identity-group-grant revisions needed for the groups that may receive
  enrollment.

The final SQLite transaction or D1 batch must recheck all pinned facts
at commit time. In particular, it must require an unexpired confirmed attempt,
the current active exact link, and the current verifier configuration revision
that the owner attempt captured. It must not require an active link's historical
creation revision to equal the current verifier revision.

It must require the same verified `issuer`/`subject`/Identity, an active grant for
each target group at its pinned revision, and each group to remain unarchived. It must also
deny a coordinator-wide revocation. Group and coordinator scope checks must
prevent a grant from one coordinator or group from authorizing another.

For a fresh owner enrollment, any existing ownership binding **or**
`enrolled_devices` row for the device ID or server-derived canonical key ID
denies before enrollment, even when it names the same verified Identity. An
exact retry of its own prior committed binding is handled by the prior-commit
rule below before this fresh collision check.

Same-Identity attachment must meet the separate writer rules; it is not a
positive proof for the fresh owner path. The commit must derive canonical-key
collision evidence from actual stored public keys, not raw fingerprint equality. The required predicate
and its evidence representation remain pending schema approval where current
storage cannot express them.

Only the winning transition whose checks all pass may write these together:

1. transition the attempt to its terminal committed state;
2. insert the immutable ownership binding;
3. add the permitted group enrollments;
4. insert exactly one durable redacted `owner_device_enrolled` audit event; and
5. retain the compact outcome receipt on the finalized owner-attempt row.

The winning attempt update must retain the outcome in that same transaction or
batch; a SQL failure aborts and rolls back the whole write set. A later standalone
receipt write or a separate receipt table is not needed.

The terminal committed state is `finalized`. No dependent write may follow a
zero-row transition or a separate ownership-binding write.

There is no standalone ownership bind, replacement upsert, or ownership
transfer. One Identity may add many devices with distinct keys. Existing local
use and direct-peer sync remain available without Google authentication.

An exact retry may reconcile only a retained ownership binding and compact
outcome receipt that match the original owner-attempt ID, device ID, exact public
key and canonical key ID, verified `issuer`/`subject`/Identity, and account-link
reference. It compares the attempt, enrollment, and audit rows only while those
rows still exist. After cleanup, a matching receipt returns a read-only
prior-commit result; missing cleaned rows never authorize a new commit, restore
an enrollment, re-enable a device, or add grants.

A verifier configuration revision change still blocks an uncommitted attempt.
It does not block an exact retry of an already finalized attempt: that retry
checks the retained revision and signed proof against the immutable receipt,
without consulting current grant authority or writing again.

The receipt must retain the original completion and key commitments, or protected
proof references, needed for that match. Its proposed schema and public output
remain privacy-redacted. The wire status and error vocabulary are pending
approval.

An unknown or lost response remains **unknown until reconciled**.
Do not claim rollback or start a replacement attempt merely because the caller
did not receive a response.

An exact receipt proves a prior commit, not current group permission. It cannot
create authority from fresh state or turn revoked grants into authority.

The ownership ledger and finalized owner-attempt receipt outlive group enrollment,
browser session, unfinished-attempt, and audit-retention cleanup. Identity-group grants remain
transport authority only; they are not Team or Project permissions. A legacy
migration may write a binding only after review of actual retained evidence.

Missing, ambiguous, or different-owner evidence denies without a hint, guess,
or automatic backfill.

| Current source | What it can support | Why it is not an owner-attempt proof |
| --- | --- | --- |
| [`coordinator-auth-link.ts`](../../packages/core/src/coordinator-auth-link.ts) | Legacy first-link finalization writes link and audit rows together after its attempt and authority checks pass, recording controller evidence, the creation configuration revision, and the resolved account subject. | `recordAuthLinkOidcVerified` accepts claims from an already trusted caller and does not verify a JWT; its controller-attestation evidence is for first linking, not owner enrollment. |
| [`coordinator-oidc.ts`](../../packages/core/src/coordinator-oidc.ts) | The maintained OIDC client performs authorization-code verification with expected state, nonce, PKCE, required ID token, exact issuer and subject parsing. | It returns a transient verified account result; it does not resolve or persist the future owner attempt. |
| [`coordinator-auth-browser-transaction.ts`](../../packages/core/src/coordinator-auth-browser-transaction.ts) | A one-use browser transaction stores a `state_hash` commitment plus nonce and PKCE verifier material for `signin` or `link`; consumption burns the secret material. | The schema now reserves `owner_enroll`, but legacy start/consume/resolve reject it. No owner ceremony is implemented; consumption alone is not verification. |
| [`coordinator-auth-session.ts`](../../packages/core/src/coordinator-auth-session.ts) | Sign-in joins a verified subject to an active account link and writes a purgeable, attempt-less session receipt. | A management session is insufficient for owner enrollment; the callback can retain an already-live session while verifying a different account. |
| [`coordinator-identity-group-grant.ts`](../../packages/core/src/coordinator-identity-group-grant.ts) | Revisioned active grants can provide a transport-enrollment snapshot. | A grant is device/transport control authority, not proof of account ownership or a Team/Project permission. |

The user approved local/fake-provider schema work: one owner-attempt table with
finalized rows serving as the retained outcome receipt, and an `owner_enroll`
browser-transaction purpose. That does not approve live migration or activation.

**Pending approval boundary:** collision evidence, error vocabulary, endpoint
paths, quotas, and the reviewed legacy-evidence process. Reuse the existing
OIDC and browser flow by default, keep the owner path off, and do not add a
signing framework or provider OAuth server.

#### Owner-attempt storage foundation

`coordinator_owner_enrollment_attempts` stores provisional ceremony facts and
state-dependent proof commitments; finalized rows retain the compact outcome.
It has no cascading references, and finalized receipts cannot be updated,
deleted, or erased by replacement.

`browser_binder_hash` retains the original browser-cookie commitment separately
from the browser transaction hash, including after transaction cleanup. Both
commitments are populated when the pending attempt is claimed and remain pinned.

Birth facts and recorded browser, account/link, and confirmation commitments
cannot be rewritten or cleared by later updates. The intended one-time recording
steps and nonfinal same-value retries remain allowed. Terminal cleanup may clear
the loopback destination, but cannot replace or restore it or revive an attempt
in place. Deleted unfinished attempts are not tombstoned.

The schema keeps current verifier configuration separate from historical link
provenance and requires finalized handoff material to be cleared. Schema checks
validate storage shape, not signatures, provider verification, or owner authority.

Migration `0029` reserves the browser purpose; `0030` adds owner-attempt storage.
The browser migration and atomic local SQLite upgrade preserve existing sign-in
and link browser rows, uniqueness, indexes, and purge counters. Legacy handlers
reject the reserved owner purpose without consuming its nonce or PKCE material.

The ordinary browser routes still reject `owner_enroll`. Only explicit local-test
composition can create an owner attempt; it does not mount an owner route.
Applying the live migration, deploying, and testing real Google sign-in remain
separate approval gates.

#### Explicitly qualified owner links

`coordinator_owner_enrollment_qualifications` retains reviewed owner-enrollment
evidence. A bare device-claim link remains ineligible: the existing owner consumer
requires an issued, nonrevoked qualification, canonical ledger storage, the complete
connection-history schema and explicit migration 0036 owner-attempt authority pins.
The configured Worker mounts an authenticated
[preview/issue route](coordinator-identity-group-grants.md#owner-qualification-api)
for `codemem coordinator owner qualify` only with valid browser authentication
and owner enrollment enabled. Default Workers and local serving cannot issue
qualifications. Neither the route nor CLI installs storage or automatically
rebuilds owner attempts. This source stack includes qualified owner consumption,
not a live deployment or a verified live two-device journey. The
[first-owner A/B recipe](../user-guide.md#first-owner-bootstrap-before-teams)
keeps operator review, qualification and the independent transport grant separate.
Migration `0035_add_owner_enrollment_qualifications.sql` creates only an empty
table and its constraints, with the same SQL available as complete Core
statements for fresh SQLite and native Worker/D1 schema construction.

Issuance must server-resolve the exact committed device-claim link and
genuine operator-reviewed attestation, retaining their immutable birth facts.
The internal preview/issue/revoke capability implements those source checks;
its API and schema restrictions are described in the authentication protocol.
The row pins the exact link and claim IDs, Identity, source group/device, exact
public key, fingerprint and canonical key ID; the real attestation ID, revision
and original creation text; review receipt, evidence digest and nullable
enrollment Identity snapshot; and the link creation attempt, configuration
revision and creation time. It stores its own creation and optional revocation
timestamps, but no duplicate account subject or email. The exact link and claim
facts support later server-side account resolution, not a caller's account label.

Birth facts cannot change, including storage classes and null snapshots. Global
qualification-ID uniqueness and coordinator/link uniqueness include revoked rows.
Delete, UPSERT and REPLACE cannot erase or rewrite those rows, even with recursive
triggers disabled; collision probes use the qualification primary key and
coordinator/link unique index. The table uses `WITHOUT ROWID`, removing hidden
rowid writes and any reliance on an undefined preassignment rowid value. Inserts
require null revocation. Only explicit UPDATE can advance revocation from null
to a valid timestamp at or after creation, or repeat the same timestamp.
If the clock moves backward, revocation uses the later of the current time and
the stored creation time. Exact retries preserve the first revocation timestamp
without requiring the clock to catch up.
No cascading foreign key ties retained evidence to an old
device's enrollment or history.

The exception is owner-enrollment-only; privileged invitation and grant consumers
still deny device-claim links. Migration 0036 enforces original controller pins XOR
qualification pins. OIDC resolves and pins the exact qualification; confirmation
and the atomic final write repeat live generation, account revocation, retained
claim/review birth, and independent eligible group-grant checks. Receipt reads
compare the exact nullable qualification pin but remain historical, not current
permission. Qualified confirmations alone add the qualification hash domain;
existing controller/operator hashes and receipt payloads are unchanged.
Neither issuance nor consumption rewrites the original link as an attestation,
and later consumption does not require the old source device or controller to
remain active. Real management-session admission, fresh OIDC, pending-key proof,
CSRF/Origin checks, owner commitment and literal loopback delivery remain required.
Explicit approval to apply migrations or deploy is still separate from this source.

#### Private signed start and browser claim for local testing

A pending device signs the exact owner-start tuple, including coordinator,
origin, issuer, configuration revision, device/key, loopback destination, and
one-use browser-start code. The private start handler validates that signature,
the literal loopback URI, current revocation and ownership collisions, and
per-device attempt limits before storing an expiring pending attempt. It derives
the canonical key ID and exact-text fingerprint from the submitted public key.
Start admission requires a client key supplied by the trusted transport caller,
not the signed request body. Before signature verification or database work, a
per-client in-memory token bucket permits a burst of 20 starts and refills at
20 starts per 60 seconds with the default limiter. It does not replace
deployment-wide abuse controls.
Coordinator-wide counts allow at most 1,000 active attempts, exclude expired
attempts, and stop selecting rows at that limit. A separate ceiling of 10,000
retained nonfinalized rows denies new starts when full.
Expired owner attempts remain stored: deleting them would allow an old signed
start, which has no issuance timestamp, to create a fresh attempt. No owner purge
or public route is enabled by these admission checks.

The original browser must present the start code, its start cookie, and a valid
same-origin CSRF form. Claiming stores the cookie binding alongside an
`owner_enroll` transaction with SDK-generated state, nonce, and PKCE verifier.
It refuses an already active transaction cookie, clears the start cookie after
committing, and adds `prompt=select_account` to the provider URL.
The browser transaction and attempt transition commit atomically; a lost race
or write-count failure cannot return an authorization URL. A claim only starts
provider navigation. It does not verify an account, confirm ownership, grant
access, or enroll a device; callback and finalization remain separate work.

Owner and account-link creation reserve attempt IDs across both purposes,
including retained terminal rows. Account-link creation reports a reserved owner
ID as `attempt_conflict` (HTTP 409), not a retryable rate limit (HTTP 429).
An otherwise valid exact link retry also rejects a legacy overlap with retained
owner history; it cannot return `existing` for that reserved ID.
The ordinary shared callback rejects owner
transactions without consuming their nonce or PKCE material, even when a legacy
link row shares the attempt ID and browser hash. Legacy link/sign-in retirement
does not retire owner transactions; global expiry maintenance still clears
expired owner nonce and PKCE material without deleting their rows.
Public owner callback dispatch remains a
separate integration gate; these checks do not mount it.

The private callback handler admits only the original transaction cookie and
one matching state for the configured redirect. It consumes that transaction
once, clearing the stored nonce and PKCE verifier, before the maintained OIDC
client verifies the provider response. The verified issuer and subject must
resolve to the exact active account link; its historical attempt, controller,
and revision references and the eligible group-grant revisions are pinned on
the attempt. A Team exclusion removes only that Team from the server-derived
eligible set; the callback rechecks the exact filtered set at its write, and
denies confirmation when none remain. The link creation time is checked at this
transition but is not retained for the final commit. The handler
returns a confirmation view and browser CSRF token, not an enrollment or browser
session. Failed verification, link drift, replay, or expiry grants nothing.

The same original transaction cookie and a valid Origin/CSRF form must then
confirm the displayed Identity, pending key, and pinned group list. Confirmation
records only a hash of a fresh completion secret and uses the loopback address
saved at signed start; a form cannot choose a new destination. The owner-only
loopback receiver delivers the secret and the browser-approved confirmation hash
as three exact parameters (`attempt_id`, `completion`, `confirmation`); the
existing account-link receiver still accepts only its original two parameters.
The pending key signs a version-2 message containing its signed-start pins, that
confirmation hash, and the secret. It does not need a privileged read of the
coordinator's account or link rows. The writer recomputes the confirmation hash
from the pinned account, browser, and grant facts before accepting a new commit;
version-1 final signatures are not accepted. The pending key's proof then reaches the private
atomic writer below. An exact lost-response retry reads the retained receipt
without restoring group enrollment or current permission. These handlers are
unmounted; loopback delivery, the viewer, native D1 parity, and live provider
activation remain separate work.

The future browser route must clear the transaction cookie after successful
confirmation, send the completion secret and confirmation hash only to the saved loopback destination
(never render it in a page), and set `Cache-Control: no-store` and
`Referrer-Policy: no-referrer`. Route-level admission limits must also cover
finalization; the private proof helper is not a public rate limiter.

#### Private atomic commit for local testing

The internal owner commit consumes an already confirmed, pinned attempt and
independently verifies the pending key's final signature and completion secret.
The trusted caller supplies the current verifier revision and clock; the winning
statement compares them with the stored revision and attempt deadline. It also
rechecks the active account link, grant revisions, group state, revocations,
ownership collisions, and the scanned enrollment-key set. The scan denies a new
commit when more than 500 existing group enrollments need examination; it is not
a general enrollment quota. Historical link/controller facts are equality pins,
not a requirement that the old controller device remain active.

The attempt, ownership binding, permitted existing group enrollments, audit event,
and retained outcome commit in one atomic backend batch. On native SQLite,
unexpected dependent-write counts abort the batch; native D1 parity remains a
separate validation step. The receipt reader compares the caller's attempt fields
with the stored finalized attempt and retained binding without restoring missing
enrollment, re-enabling devices, or adding grants.

This module is not exported from the package entrypoint and has no public route
or standalone ownership-binding operation. Test composition installs its audit
table explicitly; no production schema hook or audit migration is added. Tests
at this layer supply confirmed attempt metadata and do not prove an OIDC callback
or a working owner ceremony. SDK verification, browser confirmation, runtime
adoption, viewer integration, and real-provider approval remain separate steps.

#### Legacy enrollment and reactivation guards

Direct enrollment, replacement, and reactivation now check retained device-ID
and canonical-key bindings in the actual write. Existing legacy entrypoints
carry no verified owner proof, so any retained identifier is denied—even when
the supplied Identity hint matches the binding. Unbound legacy behavior remains
unchanged; a fingerprint or caller-supplied Identity cannot substitute for proof.
Enrollment replacement checks both the incoming key and the captured currently
stored key. An unrelated incoming key cannot overwrite an existing alias whose
stored key is retained under another device ID. The final write pins the current
public key or row absence across hashing; changed evidence cannot refresh an
unconfirmed attempt into success.

The admin enable action has a narrower check, because it writes no key or person. It
refuses only an ownership record that disagrees with the enrollment, as described under
"Turning a device on" in `coordinator-device-revocations.md`.

Ownership denial uses `device_ownership_requires_verified_identity` (HTTP 403)
after existing admission and rate limits. Revocation retains its earlier denial
priority and reactivation behavior. Missing or unconfirmed ownership storage uses
the fixed `device_ownership_authorization_unavailable` error (HTTP 503), without
database diagnostics. An unavailable receipt is not proof that no write committed;
callers must reconcile state rather than infer rollback or success from a later read.
Unconfirmed storage/receipt failures intentionally share this code; this slice
does not add operator logging or expose the original database cause.

Disabling or removing enrollment still does not release ownership. SQLite's
shared helper guards the enrollment write used by Project-invitation acceptance
and join approval inside their existing transactions. Project acceptance, retry
repairs, and join approval now have the separate guards described below.
Cross-writer retention checks and verified commitment remain required before issuance.

Worker deployments of these guards require migration `0028` first. An absent
ledger is unavailable, not evidence that identifiers are unbound. Local SQLite
initialization creates the empty ledger automatically. Verified-source resolution,
all remaining writer guards, and the atomic enrollment/audit commit remain required
before owner enrollment or an explicit legacy migration can activate.

#### SQLite recipient invitation guards

SQLite recipient acceptance checks retained ownership in consumption, enrollment,
Identity-label repair, and dependent bootstrap grant writes, including retries and
grant recovery. Server-assigned or target Identity labels are not owner proof.
An owned recipient is denied without consuming an invitation or changing its
enrollment; the existing immediate transaction rolls back a late guard failure.

Ownership checks target the recipient being enrolled or repaired, not the inviter
whose enrollment is only read. An already-owned inviter may still invite an
unbound recipient. Inviter revocation checks and captured key evidence remain in
force, and invalid invitation/key bindings retain their earlier private errors.
Raw inspection and independently issued grants remain readable.

The SQLite slice landed separately from the D1 adoption below. Cross-writer
retention checks must still pass before binding issuance can activate.

#### D1 recipient invitation guards

D1 checks the same recipient ownership boundary on acceptance, enrollment,
Identity repair, retries, and bootstrap grant recovery. Every write pins the
captured invitation and participant evidence. Enrollment follows the winning
consume through `changes() = 1`, and a final SQL assertion aborts a batch if its
authority guard drifts. Owned inviters remain usable; their revocation and
current-tuple checks are retained.

Unconfirmed or malformed receipts fail closed with the fixed unavailable error.
A SQL assertion failure rolls back its batch, but a bad or lost receipt may arrive
after commit; a later read cannot manufacture success or prove rollback.
Binding issuance, verified owner proof, and live activation remain disabled.

#### Project invitation guards

Both stores check retained recipient device-ID and incoming/current canonical-key
ownership on Project acceptance, enrollment, retry Identity repair, and dependent
bootstrap effects. A matching recipient actor label is not owner proof. Owned
inviters remain usable, with their revocation and captured-key checks unchanged.
The reviewed Project intent remains pinned; these checks do not grant new access.

SQLite keeps these effects inside its immediate transaction and rolls back late
ownership denial. D1 chains fresh enrollment to the winning consume and performs
retry repair in the guarded batch, ending with an SQL assertion. Invalid receipts
remain unavailable outcomes, not proof of rollback. Fresh grant insertion requires
the winning claim; D1 retry recovery can restore only the exact captured grant
pointer. SQLite retains its existing behavior of not recreating a missing grant
row whose pointer already exists.

These guards close Project invitation writes, not join approval or verified-owner
enrollment. Binding issuance and live activation remain disabled until the
remaining writer checks and atomic verified ownership commitment pass.

#### Join approval guards

Both stores deny approval for retained recipient device IDs and incoming/current
canonical keys. Reviewer labels and seed ownership are not recipient owner proof;
an owned seed may still help enroll an unbound recipient. Rejection remains usable,
and a completed review can still be read as a no-transition history result.

Approval pins the pending request, seed tuple, and current recipient key or row
absence. SQLite checks these inside its immediate transaction. D1 chains dependent
enrollment and bootstrap writes to the winning compare-and-set, not merely a shared
timestamp; its final SQL assertion checks ownership and revocation even when the
change-count chain becomes zero. A failed SQL assertion rolls back that batch.

Ownership decisions require confirmed numeric values and fail privately when
storage is unavailable. Lost or malformed batch receipts remain incomplete outcomes
and do not prove rollback. These join guards do not issue bindings or implement
verified-owner enrollment. Cross-writer retention checks, verified proof resolution,
and atomic binding/enrollment/audit commitment remain activation prerequisites.

#### Cross-writer retention verification

The production enrollment writers are confined to the two coordinator stores:
direct enrollment, reactivation, recipient acceptance and Identity repair,
Project acceptance and Identity repair, and join approval. SQLite shares its
legacy upsert across direct, Project, and join paths. Rename, disable, and removal
change labels or lifecycle state; they do not create owner authority.

The shared test matrix connects different writers across disable/removal,
fixture-only last-group deletion/recreation, and transient-history cleanup.
Retained device IDs, incoming canonical aliases, and captured current keys deny
the next writer without changing application rows. Clean controls normalize
fixture Identity labels to avoid unrelated tuple conflicts; this is not a claim
that production cleanup clears those labels.

Existing writer-specific contracts cover hashing/write races, private admission
errors, and unknown receipts.

Core tests close and reopen real SQLite files; their SQLite-backed D1 adapter is
not native restart evidence. The Worker pool separately runs the shared matrix
against native D1. Cold HTTP tests dispose and recreate Miniflare on persistent
D1 storage, check the unchanged snapshot before any new write, and execute
compiled Core guards in the new Worker's request context without reseeding.

Representative cleanup retains separately issued Identity grants, account links,
controller records, and raw history. None becomes a positive owner credential.
These checks verify negative legacy-writer retention only: verified proof,
atomic owner commitment, scope-authority filtering, device exclusions, and
onboarding integration remain separate activation gates, and no bindings are issued.

### Trusted Identity-group grants

Add a coordinator-owned, revisioned Identity/group grant independent of device
rows. Its reviewed issuance and revocation survive an old device going offline,
being disabled or removed. This is transport enrollment authority, not Team or
Project access. Finalization inserts only the pinned key into groups authorized
by current active grants; it does not create controller attestations or scopes.

Allowed initial provenance is an admin-reviewed controller attestation or a
consumed `team_member` invitation with a server-assigned Identity. A device claim
is never grant provenance. Future
admin-issued `add_device` provenance must be recorded explicitly at issuance.
Existing `add_device` receipts cannot be distinguished reliably by issuer and
are not a safe automatic backfill source. Never infer grants from
`enrolled_devices.identity_id`, caller actor claims, `project_share`, or legacy
enrollment. Materializing a grant from old evidence requires explicit review of
that evidence, not a background guess.

### Coordinator-wide device revocation

Add durable device-ID and canonical-key-ID revocation records independent of
enrollment rows. Group removal hard-deletes rows, and a disabled enrollment
applies to one group only; neither is global revocation.
Every enrollment writer, invite acceptance, join approval and signed-device
authorization must check the new record. Writers must compare it atomically with
their writes on both SQLite and D1. New owner registration is insert-only and
refuses existing device/key collisions; no silent resurrection or key replacement.

Canonical key IDs use the standard SHA-256 fingerprint of the canonical SSH
Ed25519 wire blob, stored and exchanged as 64 lowercase hexadecimal characters.
The confirmation's short fingerprint is a prefix of that same hex value, not a
separately nominated or differently encoded comparison value.
Legacy `fingerprintPublicKey` hashes the full key text and
remains unchanged for existing evidence; it is not sufficient for key revocation.
Do not accept a client-nominated canonical key ID.
At creation and finalization, use the server-derived canonical ID so comments,
whitespace, alternate accepted encodings or a new device ID cannot evade a key
tombstone. An accepted key whose actual verified bytes cannot be canonicalized
must fail closed, never fall back to a caller hash or device-ID-only check.
Retained key tombstones remain enforceable after an enrollment row is removed.
For an older enrollment with only stored public-key text, derive the canonical
ID from that server-held text. A legacy key that no supported verifier accepts
may receive a device-ID tombstone only, with that limited effect made explicit
to the operator. Never substitute its legacy text hash as a key tombstone or
silently treat a verified-but-unparseable key as unsupported.

### Revocation authority and audit

Only these principals may create coordinator-wide device/key tombstones:

- **Verified Identity owner:** an authenticated OIDC-derived management session
  whose current active account link resolves to that Identity. The target must
  have a server-verified ownership binding from owner enrollment or an explicitly
  migrated, unambiguous legacy binding. Names, email, enrollment actor hints, possession of
  an invitation, and a device signature alone are not ownership authorization.
- **Coordinator-wide operator:** the existing coordinator-wide administrative
  authority, authenticated with its configured admin credential and acting after
  an explicit target/impact review. A Team role or per-group approval alone does
  not confer this authority, and Team privileges never union into it.

The ownership authority must remain current and must not have been revoked or
reassigned. Device liveness or a historical actor hint cannot substitute for that
check; losing a signing key does not by itself transfer the Identity's ownership.

The pilot owner path covers only an unambiguous, server-recorded ownership binding.
It must prove exclusive device-ID and canonical-key ownership; an exact raw
key-text match or a historical controller row alone is insufficient. Maintain
that uniqueness at enrollment and subsequent writes rather than constructing
a new ownership graph when the owner clicks Revoke.
Every enrollment writer, including invite acceptance and join approval, must
refuse reuse of an owner-bound device ID or canonical key under another Identity.
The owner revocation commit checks in the same transaction that no conflicting
binding exists; otherwise it denies the owner action and routes to the operator.

A Team admin can remove membership or exclude a device through that Team's
policy, not globally revoke a device's unrelated memberships or direct grants.
Owner revocation needs no signature or approval from the device being revoked;
losing that device must not prevent its verified owner from acting.

The server derives the fixed device-ID and canonical-key subjects from verified
bindings, not caller-supplied IDs or hashes. Shared, conflicting or unreviewed
legacy bindings are denied to the owner and handled by the coordinator operator;
do not infer ownership or let one Identity revoke another's key aliases. Operator
confirmation states that these subjects are blocked across all coordinator groups.
No universal alias-review or recovery framework is required for the pilot. An owner
response must not disclose another Identity's private membership details.

Browser management actions require CSRF/Origin protection and explicit target
confirmation. The commit rechecks the principal's current authority, verified
ownership and reviewed target/subject snapshot together with the tombstone writes
and one durable redacted revocation audit event. Changes to aliases or authority
stale the review rather than silently expanding its scope. Audit failure rolls
back the transaction; a lost response is unknown, and exact retries do not append
duplicate events. The audit records the authority kind and the verified Identity
for owner actions, affected subject references, reviewed evidence and server time,
never credentials, cookies, provider tokens, raw proof secrets or private callback
URLs. A shared operator credential identifies only coordinator-operator authority,
not an individual person; a caller-supplied actor ID is not verified attribution.

No supported principal or API may clear, expire, overwrite or automatically revive
a revocation tombstone. Signing in again does not restore a revoked key. Replacement
uses a fresh device/key through the reviewed enrollment path, preserving existing
memberships and historical authorship. Management endpoints remain gated until
this authority/audit contract, the central signed-device authorization guard,
and all enrollment-writer and discovery/bootstrap guards are implemented and
verified; an internal store method is not itself an authorization boundary.

Use a small transaction-local audit record following the existing link-audit
pattern, not a separate audit service or event framework. Internal tombstone rows
already retain durable effect evidence; public management additionally needs
verified authority and idempotent action attribution in that same transaction.

Per-Team exclusions do not block the Identity binding. In `person_all_devices`,
a valid `excluded` decision removes only that device ID from the Team's derived
eligibility. Other active devices and member Identities remain eligible.

The exclusion persists across assignment-version changes; enrollment or upsert
cannot clear it. `included` and `unresolved` remain incompatible with this mode,
and malformed, duplicate, or conflicting decisions still block the policy.

`reviewed_allowlist` still requires an `included` decision matching the device's
current assignment version, with no automatic mode conversion. Exclusion from
one Team does not remove direct grants or access supplied by another Team.

The normal authenticated-Team default must accept owner-enrolled devices. An existing `reviewed_allowlist` is not widened silently; retaining it or converting it to the default needs an explicit policy choice. Coordinator-wide device/key tombstones block re-enrollment; Team exclusions block only access through that Team. The approved 24-hour permission ceiling does not make permissions implemented: issuer, wire format, bindings, and enforcement remain separate gates.

Revocation before commit denies. After commit it follows the actual revocation mechanism; this contract makes no promise of instant offline erasure. Delivered replicas remain physical data. Browser logout and eight-hour session expiry do not revoke a device.

## Invitations, stores, and memory

An existing authenticated Identity accepting another Team invitation must add only the reviewed snapshot's Team membership and must not mint an actor or rebind a device. A verified provider result for this attempt must resolve to an existing active link with `authority_kind = 'controller_attestation'`; no new link is created. A device-claim link is not sufficient account-ownership proof for this path.

Invite possession is not account ownership; provider ownership is not admission. The commit needs the server-reviewed invite, verified ownership, and a scoped key-possession proof. Which existing enrolled key is eligible, and how a pending new device first enrolls, must be fixed in the separate invite protocol before implementation; until then device-claim links are denied by default.

For a new person joining an authenticated Team, a separate invitation admission commit assigns the new Identity, binds its verified account and pending device, and adds exactly the reviewed invitation's membership. Unlike ordinary fresh-device enrollment, this path may admit an unknown account using explicit invitation/operator authority. Its proof and atomic first-binding contract remain unresolved. Ordinary sign-in cannot claim any known Identity. Admin/invite authority must come from server-reviewed policy, not an unauthenticated new key.

Do not migrate `actor_id` or `origin_device_id`, merge by email/name, or infer ownership from a device. A populated local store refuses automatic adoption. A fresh store may install its local actor only after a distinct reviewed eligibility guard checks more than “zero memories”: existing grants, keys, and assignments also matter.

## Current seams and delivery order

Source evidence, not shipped enrollment evidence:

- [`authorizeRequest`](../../packages/core/src/coordinator-api.ts) loads an existing enrollment before checking its signature; it cannot authorize a pending unknown device.
- `POST /v1/admin/invites` forbids caller-supplied `assigned_identity_id`, and current invite kinds are limited to legacy, project-share, Team-member, and add-device paths in [`coordinator-api.ts`](../../packages/core/src/coordinator-api.ts).
- Current recipient acceptance calls `assertAddDeviceIdentityAdoptionAllowed` in [`coordinator-actions.ts`](../../packages/core/src/coordinator-actions.ts); the new populated-store guard needs review rather than assumption.
- The existing account-link flow and its SQLite/D1 guarded pattern are in the [coordinator auth protocol](coordinator-auth-protocol.md) and [link storage contract](coordinator-auth-link-storage.md).

1. Reviewed registration boundary, bounded endpoint contract (unmounted) and source-only foundation.
2. Trusted Identity-group grants and coordinator-wide revocation checks in central signed-device authorization, every enrollment writer and discovery/bootstrap reads, with SQLite/D1 parity tests.
3. Owner registration and browser integration, including purpose/schema separation from first-account linking.
4. Device-eligibility semantics and existing-Identity invitation path.
5. Sign-in/enrollment UI, retaining the legacy reviewed-first-link exception.
6. Fake-provider browser, restart/offline, and direct-sync compatibility tests.
7. Live configuration approvals, then a live pilot.

No Team may claim required-auth readiness until the separate permission policy is built and approved. Reusable paused core helpers are unvalidated. Helpful debt work is limited to shared ownership checks across CLI/viewer, centralized validation, one DTO/protocol source, and SQLite/D1 parity tests—not unrelated refactors or a generic job framework.

## Acceptance matrix

| Scenario | Expected result | Source seam / test boundary |
| --- | --- | --- |
| Active linked owner + pinned pending-key signature + one-use completion | One eligible binding; no new membership or Project grant | New registration store contract; SQLite/D1 parity |
| Browser sign-in only, key signature only, or completion without pending-key signature | No binding or grant | Browser transaction + finalization integration |
| Unknown or revoked account attempts normal sign-in | No session, Identity claim, or reserved first link | Exact link lookup and tombstone tests |
| Fresh key calls existing signed route | Denied as unknown device | `authorizeRequest` behavior |
| Existing Identity accepts second Team invite | Same actor/devices; invited membership only | Invite create/accept shared contract |
| Invite bearer lacks provider binding or key proof | No admission or consumption success | Invite snapshot/commit race tests |
| Coordinator-wide device revocation before commit | No binding or access resurrection | Version compare and tombstone tests |
| Team exclusion before/after enrollment | Binding and unrelated access preserved; excluded Team access denied | Team eligibility and upsert tests |
| Populated local store attempts adoption | Conflict; no actor/provenance rewrite | Local eligibility guard tests |
| Cancellation, replay, restart, SQLite/D1 outage | Actual safe outcome; grants unchanged unless commit won | Idempotency and fault-injection parity tests |
| Creation nominates a non-literal or malformed loopback URI, or confirmation attempts to replace the saved destination | Creation rejects invalid destinations; later substitution never redirects the proof | Destination persistence and tampering tests |
| Attempt ID leaks; another browser lacks the correct raw browser-start value | Claim rejects without browser rebinding or starting OIDC | Browser-start commitment and concurrent-claim tests |
| Finalization reaches commit at/after expiry or after cancellation won | No enrollment or audit event; a zero-row winning transition is not success | State/deadline guards and cancellation-race SQLite/D1 parity |
| Audit insertion fails, or a committed response is lost and retried | Audit failure rolls back the whole transaction; reconciliation of a committed retry yields one enrollment and one redacted event | Audit fault injection and exact-retry SQLite/D1 parity |
| Team admin attempts coordinator-wide revocation | Denied; only that Team's membership/exclusion policy may change | Principal/scope separation tests |
| Verified owner requests revocation of a device with conflicting or unreviewed aliases | No global write; coordinator-operator impact review required, with no private cross-Identity details disclosed to the owner | Ownership and alias-snapshot race tests |
| Authorized revocation audit fails, or sign-in attempts to clear its tombstones | Revocation transaction rolls back on audit failure; sign-in cannot clear or revive retained tombstones | Revocation-audit parity and no-reactivation tests |
| Pending request supplies a fingerprint mismatch, or reuses a revoked key with a new ID/text encoding after its old enrollment is removed | Reject the mismatch before persistence; derive the canonical ID from signed key bytes and deny retained key tombstones at creation and commit | Server-derived fingerprint and canonical-key alias SQLite/D1 parity |
| Provider callback or confirmation arrives after expiry or a winning cancellation | No state revival, durable owner binding or completion secret | Intermediate-transition deadline/state SQLite/D1 parity |
| Revoked device signs a scope, reciprocal-approval or bootstrap read | Central authorization denies admission; management cannot activate before this guard and all writer/read guards pass | Signed-route coverage and activation-gate tests |
| Last group enrollment is removed, then an invite or enrollment tries to assign the old device ID or an alias of its key to another Identity | Durable ownership remains with the original Identity; the guarded writer rejects rebind with no ownership overwrite or new grant | Delete-then-rebind and canonical-alias SQLite/D1 parity |
| Attacker's start URL opened on owner's computer | Confirmation shows the attacker's key fingerprint and warns against pasting; enrollment cannot finish without loopback completion. If the owner pastes that secret to the attacker, enrollment can succeed and must be visible and revocable | Phishing, audit and revocation fixtures |
| Old device revoked after reviewed Identity-group grant | Grant persists; fresh owner registration needs no old-device approval | Transport-grant lifecycle tests |

## Unresolved decisions

- Exact pending-device endpoint shapes, rate limits, storage schema, and safe public error vocabulary.
- Existing-Identity invite targeting/redemption, eligible signing key, new-person first-binding proof, legacy unlinked-recipient compatibility, and first-owner bootstrap detail.
- Identity-group grant issuance/revocation revision protocol and native D1 compare/write implementation. Identity binding alone is insufficient for existing group-signed APIs.
- `reviewed_allowlist` conversion/default policy.
- Auth-required scope and overlapping Team/direct-grant policy; strictest Project rule is not approved.
- Signed permission issuer/wire format/enforcement and historical memory-control migration.
